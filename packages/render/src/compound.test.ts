import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdjustmentClip, applyOp, ColorClip, createProject, makeMediaClip, type Clip, type MediaAsset, type MediaClip, type Timeline, type TimelineOp } from "@scarlet/timeline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFilterGraph, lutFileStamps, played, renderFullCached, renderPlaybackSegment, renderProgramAudio, resolveFfmpeg, runCapture, segmentKey, type GraphOptions } from "./index.js";
import { nativePlan } from "./nativePlan.js";

const W = 320, H = 180, FPS = 30, SR = 48000;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-compound-"));
  const make = (name: string, picture: string, hz: number) => runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", "-f", "lavfi", "-i", picture,
    "-f", "lavfi", "-i", `sine=f=${hz}:r=${SR}:d=4,volume=2,pan=stereo|c0=c0|c1=c0`,
    "-vf", "scale=out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
    "-c:v", "libx264", "-crf", "4", "-c:a", "pcm_s16le", join(dir, name)]);
  await Promise.all([make("camera.mov", `testsrc2=s=${W}x${H}:r=${FPS}:d=4`, 440), make("second.mov", `testsrc=s=${W}x${H}:r=${FPS}:d=4`, 1000)]);
}, 60_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

const file = (id: string): MediaAsset => ({ id, kind: "video", name: id, path: `${id}.mov`, hash: id, duration: 4, fps: FPS, width: W, height: H, hasAudio: true, hasAlpha: false });
const project = () => ({ ...createProject("Nests", { width: W, height: H, fps: FPS, sampleRate: SR, aspect: "custom" }), media: [file("camera"), file("second")] });
const edit = (...tracks: Clip[][]): Timeline => ({ version: "draft", parent: null, projectId: "one", name: "Main", background: "#000000", markers: [],
  tracks: tracks.map((clips, i) => ({ id: `v${i + 1}`, kind: "video" as const, name: `v${i + 1}`, muted: false, hidden: false, clips })) });
const colour = (id: string, color: string, more: Partial<ColorClip> = {}) => ColorClip.parse({ id, kind: "color", color, timelineIn: 0, timelineOut: 4, ...more });
const right = { x: 0.25, scale: 0.5 } as never;
const op = (timeline: Timeline, ...ops: TimelineOp[]) => ops.reduce((tl, one) => applyOp(tl, one), timeline);
/** `clipIds` made one compound clip, called "nest", with `set` on it. */
const nest = (timeline: Timeline, clipIds: string[], set: Partial<MediaClip> = {}): Timeline => {
  const made = op(timeline, { op: "makeCompound", clipIds, compoundId: "compound_a", clipId: "nest", name: "Opening" });
  return { ...made, tracks: made.tracks.map(track => ({ ...track, clips: track.clips.map(clip => clip.id === "nest" ? { ...clip, ...set } as Clip : clip) })) };
};

async function frames(timeline: Timeline, start = 0, end = start + 2 / FPS, options: Partial<GraphOptions> = {}) {
  const graph = await buildFilterGraph(project(), timeline, { start, end }, { mediaRoot: dir, pictureOnly: true, ...options });
  try {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { maxStdout: 512 << 20 });
    const size = graph.width * graph.height * 3;
    return { warnings: graph.warnings, pictures: Array.from({ length: stdout.length / size }, (_, i) => stdout.subarray(i * size, (i + 1) * size)) };
  } finally { await graph.cleanup(); }
}
async function sound(timeline: Timeline, start = 0, end = 4) {
  const graph = await buildFilterGraph(project(), timeline, { start, end }, { mediaRoot: dir, audioOnly: true, audioSamples: Math.round((end - start) * SR) });
  try {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", ...graph.args, "-c:a", "pcm_f32le", "-ac", "1", "-f", "f32le", "-"], { maxStdout: 64 << 20 });
    return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length));
  } finally { await graph.cleanup(); }
}
const at = (rgb: Buffer, x: number, y = H / 2) => [...rgb.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
const LEFT = 40, OVER = 240;
const near = (a: number[], b: number[], by = 4) => a.forEach((n, i) => expect(Math.abs(n - b[i]!), `${a} against ${b}`).toBeLessThanOrEqual(by));
/** How far two pictures are apart, on average: codecs and one more overlay leave a little. */
const apart = (a: Buffer, b: Buffer) => { expect(a.length).toBe(b.length); return a.reduce((sum, n, i) => sum + Math.abs(n - b[i]!), 0) / a.length; };
const loudest = (a: Float32Array, b: Float32Array) => { expect(a.length).toBe(b.length); return a.reduce((most, n, i) => Math.max(most, Math.abs(n - b[i]!)), 0); };

const two = () => edit(
  [makeMediaClip("camera", 0.5, 2, 0, { id: "one" }), makeMediaClip("second", 1, 3, 1.5, { id: "two" })],
  [makeMediaClip("second", 0, 1, 1, { id: "over", transform: right, volume: 0.5 })]);
const ALL = ["one", "two", "over"];

describe("a compound clip with nothing set on it", { timeout: 60_000 }, () => {
  it("plays the frames and the samples that were there before it was made", async () => {
    const before = two(), after = nest(before, ALL);
    expect(after.tracks.flatMap(t => t.clips)).toHaveLength(1);
    const [a, b] = await Promise.all([frames(before, 0, 3.5), frames(after, 0, 3.5)]);
    expect(a.pictures).toHaveLength(105);
    a.pictures.forEach((rgb, i) => expect(rgb.equals(b.pictures[i]!), `picture ${i}`).toBe(true));
    expect(loudest(await sound(before, 0, 3.5), await sound(after, 0, 3.5))).toBe(0);
  });

  it("has the keys of the sections that were there before", () => {
    const key = (timeline: Timeline) => segmentKey(project(), timeline, { start: 1, end: 2 }, { quality: "preview", height: H } as never);
    expect(key(nest(two(), ALL))).toBe(key(two()));
  });
});

describe("a compound clip with something set on it", { timeout: 120_000 }, () => {
  const ground = () => colour("ground", "#204080");
  /** The compound clip over a blue ground. */
  const over = (inside: Clip[][], set: Partial<MediaClip>) => {
    const timeline = edit([ground()], ...inside);
    return nest(timeline, inside.flat().map(c => c.id), set);
  };

  it("is moved and faded as one picture, and what is under it shows where it is empty", async () => {
    const inside = [[colour("box", "#c02020", { transform: right })], [colour("top", "#20c020", { transform: right })]];
    const { pictures: [half], warnings } = await frames(over(inside, { opacity: 0.5 }));
    expect(warnings).toEqual([]);
    near(at(half!, LEFT), [0x20, 0x40, 0x80]);
    // Faded each by itself, the red under the green would show.
    near(at(half!, OVER), [0x20, 0x80, 0x50], 5);
    const { pictures: [moved] } = await frames(over(inside, { transform: { ...makeMediaClip("camera", 0, 1, 0).transform, x: -0.5 } as never }));
    near(at(moved!, 80), [0x20, 0xc0, 0x20]);
    near(at(moved!, OVER), [0x20, 0x40, 0x80]);
  });

  it("looks as the same thing done to its one recording, wherever a section starts", async () => {
    const plain = (set: Partial<MediaClip>) => edit([ground()], [makeMediaClip("camera", 0.5, 3.5, 0.5, { id: "one", ...set })]);
    const small = { ...makeMediaClip("camera", 0, 1, 0).transform, scale: 0.5, rotation: 10 } as never;
    const mask = { type: "ellipse", x: 0, y: 0, width: 0.5, height: 0.5, feather: 0.1 } as never;
    const grey = { effects: [{ type: "saturation", params: { value: 0 }, enabled: true }] } as never;
    for (const set of [{ transform: small }, { mask }, { effects: (grey as { effects: never }).effects }, { videoFadeIn: 1 }] as Partial<MediaClip>[]) {
      const [a, b] = await Promise.all([frames(plain(set), 1, 1.5), frames(nest(plain({}), ["one"], set), 1, 1.5)]);
      expect(b.pictures).toHaveLength(15);
      a.pictures.forEach((rgb, i) => expect(apart(rgb, b.pictures[i]!), `${Object.keys(set)} ${i}`).toBeLessThan(2.5));
    }
  });

  it("plays faster, backwards, at a ramped speed and held as its one recording does", async () => {
    const plain = (set: Partial<MediaClip>) => edit([ground()], [makeMediaClip("camera", 0, 3, 0, { id: "one", ...set })]);
    const sets: Partial<MediaClip>[] = [{ speed: 2, opacity: 0.999 }, { reverse: true }, { freezeFrame: true, sourceIn: 1 },
      { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 1.5, speed: 2, ease: "linear" }] as never }];
    for (const set of sets) {
      const [a, b] = await Promise.all([frames(plain(set), 0.5, 1), frames(nest(plain({}), ["one"], set), 0.5, 1)]);
      a.pictures.forEach((rgb, i) => expect(apart(rgb, b.pictures[i]!), `${Object.keys(set)} ${i}`).toBeLessThan(2.5));
    }
  });

  it("goes into the next clip by a transition as one picture", async () => {
    const next = makeMediaClip("second", 1, 3, 2, { id: "two" }), bare = edit([makeMediaClip("camera", 2, 4, 0, { id: "one" }), next]);
    const dissolving = (timeline: Timeline) => ({ ...timeline, tracks: timeline.tracks.map(t => ({ ...t, clips: t.clips.map(c => c.id === "two" ? { ...c, transitionIn: { type: "dissolve", duration: 1 } } as never : c) })) });
    const [a, b] = await Promise.all([frames(dissolving(bare), 1.5, 2.5), frames(dissolving(nest(bare, ["one"])), 1.5, 2.5)]);
    expect(b.pictures).toHaveLength(30);
    // Like a recording cut at its last picture, it has nothing more to go on with under the dissolve.
    a.pictures.forEach((rgb, i) => expect(apart(rgb, b.pictures[i]!), `picture ${i}`).toBeLessThan(3));
  });

  it("shows the same picture on a frame by itself as in a section", async () => {
    const timeline = nest(edit([ground()], [makeMediaClip("camera", 0, 3, 0.5, { id: "one" })], [colour("box", "#c02020", { transform: right, timelineIn: 1, timelineOut: 2 })]), ["one", "box"], { opacity: 0.8 });
    const { pictures } = await frames(timeline, 0, 3);
    for (const t of [0.5, 1, 1.9, 2, 2.9]) {
      const single = (await frames(timeline, t, t + 1 / FPS, { singleFrame: true })).pictures[0]!;
      expect(apart(single, pictures[Math.round(t * FPS)]!), `at ${t}`).toBeLessThan(2);
    }
  });

  it("holds adjustment clips and blended pictures to what is inside it", async () => {
    const box = colour("box", "#c04040", { transform: right });
    const grey = AdjustmentClip.parse({ id: "grey", kind: "adjustment", timelineIn: 0, timelineOut: 4, effects: [{ type: "saturation", params: { value: 0 } }] });
    const [r, g, b] = at((await frames(over([[box], [grey]], { opacity: 0.999 }))).pictures[0]!, OVER) as [number, number, number];
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(4);
    near(at((await frames(over([[box], [grey]], { opacity: 0.999 }))).pictures[0]!, LEFT), [0x20, 0x40, 0x80]);
    const half = AdjustmentClip.parse({ ...grey, opacity: 0.5 });
    near(at((await frames(over([[box], [half]], { opacity: 0.999 }))).pictures[0]!, LEFT), [0x20, 0x40, 0x80]);
    // On an empty ground a blended picture is itself; over the red one it is multiplied.
    const white = colour("top", "#808080", { blendMode: "multiply" } as never);
    const { pictures: [mixed] } = await frames(over([[box], [white]], { opacity: 0.999 }));
    near(at(mixed!, LEFT), [0x80, 0x80, 0x80]);
    near(at(mixed!, OVER), [0x60, 0x20, 0x20], 5);
  });

  it("stays sharp made larger, and has nothing past its end", async () => {
    const larger = { ...makeMediaClip("camera", 0, 1, 0).transform, scale: 2 } as never;
    const plain = (set: Partial<MediaClip>) => edit([ground()], [makeMediaClip("camera", 0, 2, 0, { id: "one", ...set })]);
    const options = { width: 160, height: 90 };
    const [a, b] = await Promise.all([frames(plain({ transform: larger }), 0, 2 / FPS, options), frames(nest(plain({}), ["one"], { transform: larger }), 0, 2 / FPS, options)]);
    expect(apart(a.pictures[0]!, b.pictures[0]!)).toBeLessThan(4);
    const long = nest(plain({}), ["one"], { sourceOut: 3, opacity: 0.999 });
    near(at((await frames(long, 2.5)).pictures[0]!, LEFT), [0x20, 0x40, 0x80]);
  });

  it("fills a canvas rounded to whole pixels as its recording does", async () => {
    const wide = { ...project(), settings: { ...project().settings, width: 1920, height: 1080 } };
    const draw = async (timeline: Timeline) => {
      const graph = await buildFilterGraph(wide, timeline, { start: 0, end: 1 / FPS }, { mediaRoot: dir, pictureOnly: true, width: 426, height: 240 });
      try { return (await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { maxStdout: 64 << 20 })).stdout; } finally { await graph.cleanup(); }
    };
    const timeline = edit([colour("ground", "#ffffff")], [colour("card", "#202020")]);
    const drawn = await draw(nest(timeline, ["card"], { opacity: 0.999 }));
    expect(drawn.reduce((most, n) => Math.max(most, n), 0)).toBeLessThan(0x30);
  });

  it("holds another one, drawn first", async () => {
    const inner = nest(edit([ground()], [colour("box", "#c02020", { transform: right })]), ["box"], { opacity: 0.5 });
    const outer = op(inner, { op: "makeCompound", clipIds: ["nest"], compoundId: "compound_b", clipId: "outer", name: "Outer" });
    const faded = { ...outer, tracks: outer.tracks.map(t => ({ ...t, clips: t.clips.map(c => c.id === "outer" ? { ...c, opacity: 0.5 } as Clip : c) })) };
    near(at((await frames(faded)).pictures[0]!, OVER), [0x48, 0x38, 0x68], 5);
    near(at((await frames(faded)).pictures[0]!, LEFT), [0x20, 0x40, 0x80]);
  });

  it("is in an HDR video as a picture in SDR, and says so", async () => {
    const timeline = over([[colour("box", "#806040")]], { opacity: 0.999 });
    const { pictures: [rgb], warnings } = await frames(timeline, 0, 2 / FPS, { outputHdr: "hlg" });
    near(at(rgb!, LEFT), at((await frames(edit([colour("box", "#806040")]), 0, 2 / FPS, { outputHdr: "hlg" })).pictures[0]!, LEFT), 6);
    expect(warnings.join()).toMatch(/“Opening”.*standard/);
  });

  it("is left to FFmpeg by the graphics card's renderer", async () => {
    const { project: p, timeline } = played(project(), nest(two(), ALL, { opacity: 0.5 }));
    expect(await nativePlan(p, timeline, { range: { start: 0, end: 1 }, width: W, height: H, mediaRoot: dir } as never)).toBeUndefined();
  });
});

describe("the sound of a compound clip", { timeout: 60_000 }, () => {
  it("fades, slows and turns round as the mix of what is inside", async () => {
    const before = two(), whole = await sound(before, 0, 3.5);
    const faded = await sound(nest(before, ALL, { audioFadeIn: 1 }), 0, 3.5);
    let worst = 0;
    for (let i = 0; i < whole.length; i += 97) worst = Math.max(worst, Math.abs(faded[i]! - whole[i]! * Math.min(1, i / SR)));
    expect(worst).toBeLessThan(0.002);
    const back = await sound(nest(before, ALL, { reverse: true }), 0, 3.5);
    expect(loudest(back, Float32Array.from(whole).reverse())).toBeLessThan(0.002);
    // A section that starts inside it goes on where the one before stopped.
    const part = await sound(nest(before, ALL, { audioFadeIn: 1 }), 0.5, 1.5);
    expect(loudest(part, faded.subarray(SR / 2, SR * 1.5))).toBeLessThan(0.002);
  });

  it("is mixed in parts when it holds many clips, to the same samples", async () => {
    const many = edit(Array.from({ length: 40 }, (_, i) => makeMediaClip(i % 2 ? "camera" : "second", 0.25, 0.75, i * 0.5, { id: `c${i}` })));
    const ids = many.tracks[0]!.clips.map(c => c.id);
    const whole = await sound(many, 0, 20), nested = await sound(nest(many, ids, { audioFadeIn: 0.01 }), 0, 20);
    expect(loudest(nested.subarray(SR), whole.subarray(SR))).toBeLessThan(0.001);
  });

  it("is in the whole video's mix", async () => {
    const file = await renderProgramAudio(project(), nest(two(), ALL, { audioFadeOut: 0.5 }), dir, { mediaRoot: dir } as never);
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-ac", "1", "-c:a", "pcm_f32le", "-f", "f32le", "-"], { maxStdout: 64 << 20 });
    const heard = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length));
    expect(Math.max(...heard.subarray(SR, SR + 4000))).toBeGreaterThan(0.1);
  });
});

describe("a video with a compound clip", { timeout: 60_000 }, () => {
  it("is rendered in sections, and only what an edit inside changed is drawn again", async () => {
    const cache = join(dir, "cache"), output = join(dir, "video.mp4"), opts = { mediaRoot: dir, quality: "preview", height: H, hwaccel: "none", segmentSeconds: 1 } as never;
    const long = edit([makeMediaClip("second", 0, 4, 0, { id: "before" }), makeMediaClip("camera", 0, 2, 4, { id: "one" })]);
    const timeline = nest(long, ["one"], { opacity: 0.5, audioFadeIn: 0.5 });
    expect(await renderFullCached(project(), timeline, cache, output, opts)).toMatchObject({ rendered: 6, reused: 0, warnings: [] });
    expect(await renderFullCached(project(), timeline, cache, output, opts)).toMatchObject({ rendered: 0, reused: 6 });
    const changed = op(timeline, { op: "editCompound", compoundId: "compound_a", ops: [{ op: "updateClip", clipId: "one", patch: { opacity: 0.5 } }] });
    expect(await renderFullCached(project(), changed, cache, output, opts)).toMatchObject({ rendered: 2, reused: 4 });
    const part = join(dir, "part.mp4");
    expect(await renderPlaybackSegment(project(), changed, { start: 4, end: 6 }, cache, part, opts)).toMatchObject({ warnings: [] });
  });
});

describe("the sections a compound clip is over", () => {
  const key = (timeline: Timeline, start = 0) => segmentKey(project(), timeline, { start, end: start + 1 }, { quality: "preview", height: H } as never);
  const inside = (timeline: Timeline, ...ops: TimelineOp[]) => op(timeline, { op: "editCompound", compoundId: "compound_a", ops });

  it("are drawn again when something inside it changes, and with nothing set on it only the ones that show that", () => {
    const plain = nest(two(), ALL), set = nest(two(), ALL, { opacity: 0.5 });
    const change = (timeline: Timeline) => inside(timeline, { op: "updateClip", clipId: "two", patch: { opacity: 0.5 } });
    expect(key(change(plain), 2)).not.toBe(key(plain, 2));
    expect(key(change(plain), 0)).toBe(key(plain, 0));
    expect(key(change(set), 2)).not.toBe(key(set, 2));
    const renamed = inside(set, { op: "setTimeline", patch: { name: "Another name" } });
    expect(key(renamed, 2)).toBe(key(set, 2));
  });

  it("are drawn again when a file inside it is another", () => {
    const set = nest(two(), ALL, { opacity: 0.5 }), other = project();
    other.media[1]!.hash = "another";
    expect(segmentKey(other, set, { start: 0, end: 1 }, { quality: "preview", height: H } as never)).not.toBe(key(set));
  });

  it("know the LUT files inside it", () => {
    const lut = { type: "lut", params: { file: "look.cube" }, enabled: true };
    const timeline = nest(edit([makeMediaClip("camera", 0, 2, 0, { id: "one", effects: [lut] })]), ["one"], { opacity: 0.5 });
    expect(lutFileStamps(timeline, dir).map(([name]) => name)).toEqual(["look.cube"]);
  });
});
