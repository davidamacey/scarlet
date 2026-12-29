import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdjustmentClip, applyOp, ColorClip, createProject, makeMediaClip, type Clip, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFilterGraph, lutFileStamps, resolveFfmpeg, runCapture, segmentKey, type GraphOptions } from "./index.js";
import { nativePlan } from "./nativePlan.js";

const W = 320, H = 180, FPS = 30;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-adjustment-"));
  await runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", "-f", "lavfi", "-i", `testsrc2=s=${W}x${H}:r=${FPS}:d=4`,
    "-vf", "scale=out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-crf", "4", join(dir, "camera.mp4")]);
}, 60_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

const camera: MediaAsset = { id: "camera", kind: "video", name: "camera", path: "camera.mp4", hash: "camera", duration: 4, fps: FPS, width: W, height: H, hasAudio: false, hasAlpha: false };
const project = () => ({ ...createProject("Looks", { width: W, height: H, fps: FPS, aspect: "custom" }), media: [camera] });
const edit = (...tracks: Clip[][]): Timeline => ({ version: "draft", parent: null, projectId: "one", name: "Main", background: "#000000", markers: [],
  tracks: tracks.map((clips, i) => ({ id: `v${i + 1}`, kind: "video" as const, name: `v${i + 1}`, muted: false, hidden: false, clips })) });
const colour = (id: string, color: string, more: Partial<ColorClip> = {}) => ColorClip.parse({ id, kind: "color", color, timelineIn: 0, timelineOut: 4, ...more });
const look = (type: string, params: Record<string, unknown>, more: Partial<AdjustmentClip> = {}) =>
  AdjustmentClip.parse({ id: "look", kind: "adjustment", timelineIn: 0, timelineOut: 4, effects: [{ type, params }], ...more });
/** Half as large, on the right. */
const right = { x: 0.25, scale: 0.5 } as never;
const key = (time: number, opacity: number) => ({ time, opacity, ease: "linear" as const });

/** The same effect on each track, which draws it on each picture there by itself. */
const onTracks = (timeline: Timeline, effect: AdjustmentClip["effects"][number]): Timeline => ({ ...timeline, tracks: timeline.tracks.map(track => ({ ...track, effects: [effect] })) });

async function frames(timeline: Timeline, start = 0, end = start + 2 / FPS, options: Partial<GraphOptions> = {}) {
  const graph = await buildFilterGraph(project(), timeline, { start, end }, { mediaRoot: dir, pictureOnly: true, ...options });
  try {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { maxStdout: 256 << 20 });
    const size = W * H * 3;
    return { warnings: graph.warnings, pictures: Array.from({ length: stdout.length / size }, (_, i) => stdout.subarray(i * size, (i + 1) * size)) };
  } finally { await graph.cleanup(); }
}
const at = (rgb: Buffer, x: number, y = H / 2) => [...rgb.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
const LEFT = 40, OVER = 240;
const near = (a: number[], b: number[], by = 3) => a.forEach((n, i) => expect(Math.abs(n - b[i]!), `${a} against ${b}`).toBeLessThanOrEqual(by));
const furthest = (a: Buffer, b: Buffer) => a.reduce((most, n, i) => Math.max(most, Math.abs(n - b[i]!)), 0);

describe("an adjustment clip", { timeout: 60_000 }, () => {
  it("draws its effects on all the tracks under it as one picture", async () => {
    const under = [[colour("lower", "#804040")], [colour("upper", "#406080", { transform: right })]];
    const [bare, graded, each] = await Promise.all([
      frames(edit(...under)), frames(edit(...under, [look("saturation", { value: 0 })])),
      frames(onTracks(edit(...under), { type: "saturation", params: { value: 0 }, enabled: true })),
    ]);
    expect(at(bare.pictures[0]!, LEFT)[0]).toBeGreaterThan(110);
    for (const x of [LEFT, OVER]) {
      const [r, g, b] = at(graded.pictures[0]!, x) as [number, number, number];
      expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(3);
      near(at(graded.pictures[0]!, x), at(each.pictures[0]!, x));
    }
    // A blur takes the lower picture into the upper one over their seam, which one on either alone doesn't.
    const seam = (rgb: Buffer) => [at(rgb, 158)[0]!, at(rgb, 161)[0]!];
    const [soft, sharp] = [seam((await frames(edit(...under, [look("blur", { sigma: 8 })]))).pictures[0]!), seam(bare.pictures[0]!)];
    expect(sharp[0]! - sharp[1]!).toBeGreaterThan(50);
    expect(soft[0]! - soft[1]!).toBeLessThan(20);
  });

  it("leaves the tracks above it, and the pictures before and after it, as they are", async () => {
    const top = colour("top", "#c03030", { transform: right });
    const grey = look("saturation", { value: 0 }, { timelineIn: 0.5, timelineOut: 1 });
    const { pictures } = await frames(edit([colour("lower", "#804040")], [grey], [top]), 0, 1.5);
    const bare = (await frames(edit([colour("lower", "#804040")], [], [top]))).pictures[0]!;
    expect(pictures).toHaveLength(45);
    pictures.forEach((rgb, i) => {
      near(at(rgb, OVER), at(bare, OVER));
      const [r, , b] = at(rgb, LEFT) as [number, number, number];
      expect(r - b > 40, `picture ${i}`).toBe(i < 15 || i >= 30);
    });
  });

  it("is on the pictures of a recording as the same effect on the clip is", async () => {
    const clip = (effects: AdjustmentClip["effects"] = []) => makeMediaClip("camera", 0.5, 3, 0, { id: "shot", effects });
    const effects = [{ type: "contrast", params: { value: 1.3 }, enabled: true }, { type: "grade", params: { exposure: 0.3, saturation: 1.2 }, enabled: true }];
    const [over, on] = await Promise.all([frames(edit([clip()], [look("contrast", {}, { effects })]), 0.5, 1), frames(edit([clip(effects)]), 0.5, 1)]);
    expect(over.pictures).toHaveLength(15);
    over.pictures.forEach((rgb, i) => expect(furthest(rgb, on.pictures[i]!), `picture ${i}`).toBeLessThanOrEqual(12));
  });

  it("mixes with the unchanged picture by its strength, still and moving, wherever a section starts", async () => {
    const red = (opacity: Partial<AdjustmentClip>) => edit([colour("lower", "#404040")], [look("brightness", { value: 0.4 }, { timelineIn: 0.5, timelineOut: 3.5, ...opacity })]);
    const level = async (timeline: Timeline, start: number) => at((await frames(timeline, start)).pictures[0]!, LEFT)[0]!;
    const [none, full, half] = [await level(red({}), 0), await level(red({}), 1), await level(red({ opacity: 0.5 }), 1)];
    expect(full - none).toBeGreaterThan(80);
    expect(Math.abs(half - (none + full) / 2)).toBeLessThanOrEqual(3);
    const rising = red({ opacityKeyframes: [key(0, 0), key(2, 1)] });
    const whole = (await frames(rising, 0, 4)).pictures.map(rgb => at(rgb, LEFT)[0]!);
    for (const [t, share] of [[0.5, 0], [1.5, 0.5], [2.5, 1], [3, 1]] as const) {
      expect(Math.abs(whole[t * FPS]! - (none + (full - none) * share)), `at ${t}`).toBeLessThanOrEqual(5);
      expect(Math.abs(await level(rising, t) - whole[t * FPS]!), `a section from ${t}`).toBeLessThanOrEqual(2);
    }
  });

  it("moves a setting on the clip's own time, wherever a section starts", async () => {
    const effects = [{ type: "brightness", params: { value: 0 }, enabled: true, keyframes: { value: [{ time: 0, value: 0, ease: "linear" as const }, { time: 2, value: 0.4, ease: "linear" as const }] } }];
    const timeline = edit([colour("lower", "#404040")], [look("brightness", {}, { timelineIn: 0.5, timelineOut: 3.5, effects })]);
    const whole = (await frames(timeline, 0, 4)).pictures.map(rgb => at(rgb, LEFT)[0]!);
    expect(whole[75]! - whole[15]!).toBeGreaterThan(80);
    expect(Math.abs(whole[45]! - (whole[15]! + whole[75]!) / 2)).toBeLessThanOrEqual(4);
    for (const t of [1, 1.5, 2]) expect(Math.abs(at((await frames(timeline, t)).pictures[0]!, LEFT)[0]! - whole[t * FPS]!), `a section from ${t}`).toBeLessThanOrEqual(1);
  });

  it("does nothing turned off, on a hidden track or without effects", async () => {
    const bare = (await frames(edit([colour("lower", "#804040")]))).pictures[0]!;
    const grey = look("saturation", { value: 0 });
    const hidden = edit([colour("lower", "#804040")], [grey]);
    hidden.tracks[1]!.hidden = true;
    const off = { ...grey, effects: grey.effects.map(e => ({ ...e, enabled: false })) };
    for (const timeline of [edit([colour("lower", "#804040")], [{ ...grey, enabled: false }]), hidden, edit([colour("lower", "#804040")], [{ ...grey, effects: [] }]), edit([colour("lower", "#804040")], [off])]) {
      expect((await frames(timeline)).pictures[0]!.equals(bare)).toBe(true);
    }
  });

  it("grades an HDR video as it grades one in SDR", async () => {
    const under = [colour("lower", "#806040")];
    const timeline = edit(under, [look("saturation", { value: 0 }, { opacity: 1 })]);
    const [r, g, b] = at((await frames(timeline, 0, 2 / FPS, { outputHdr: "hlg" })).pictures[0]!, LEFT) as [number, number, number];
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(4);
    near([r, g, b], at((await frames(onTracks(edit(under), { type: "saturation", params: { value: 0 }, enabled: true }), 0, 2 / FPS, { outputHdr: "hlg" })).pictures[0]!, LEFT), 12);
  });
});

describe("an adjustment clip that moves, masks or blends what is under it", { timeout: 120_000 }, () => {
  const frame = (more: object): AdjustmentClip => AdjustmentClip.parse({ id: "look", kind: "adjustment", timelineIn: 0, timelineOut: 4, effects: [], ...more });
  const shot = (more: object = {}) => makeMediaClip("camera", 0, 4, 0, { id: "shot", ...more } as never);
  const pose = (time: number, transform: object, more: object = {}) => ({ time, ease: "linear" as const, transform, ...more });
  const grey = [{ type: "saturation", params: { value: 0 }, enabled: true }];
  const isGrey = (rgb: Buffer, x: number, y?: number) => { const c = at(rgb, x, y); return Math.max(...c) - Math.min(...c) <= 4; };
  /** How far two pictures are apart on average: a picture drawn anew in another place is not the same to the last code. */
  const apart = (a: Buffer, b: Buffer) => a.reduce((sum, n, i) => sum + Math.abs(n - b[i]!), 0) / a.length;
  const two = [[colour("lower", "#a04040")], [colour("upper", "#4060c0", { transform: right })]];
  const blue = (timeline: Timeline) => ({ ...timeline, background: "#103050" });

  it("places all the tracks under it as one picture, on the video's background, and leaves those above it", async () => {
    const top = [colour("top", "#20c020", { transform: { x: -0.4, y: -0.4, scale: 0.1 } as never })];
    const bare = (await frames(edit(...two))).pictures[0]!, small = (await frames(blue(edit(...two, [frame({ transform: { scale: 0.5 } })], top)))).pictures[0]!;
    near(at(small, 100), at(bare, LEFT));
    near(at(small, 200), at(bare, OVER));
    for (const [x, y] of [[40, 90], [280, 90], [160, 20], [160, 160]] as const) near(at(small, x, y), [0x10, 0x30, 0x50]);
    near(at(small, 32, 18), [0x20, 0xc0, 0x20]);
  });

  it.each([
    ["still", { transform: { scale: 1.6, x: 0.1, y: -0.05, rotation: 8 } }],
    ["cropped", { transform: { cropLeft: 0.25, cropTop: 0.2, scale: 1.2 } }],
    ["moving", { keyframes: [pose(0, { scale: 1, x: 0 }), pose(3, { scale: 2, x: 0.2 })] }],
    ["turning, with a mask that moves", { keyframes: [pose(0, { scale: 2, rotation: 0 }, { mask: { centerX: 0.2 } }), pose(3, { scale: 2, rotation: 25 }, { mask: { centerX: 0.7 } })], mask: { shape: "circle", radius: 0.5, feather: 0.05 } }],
  ])("places and masks a recording as the same settings on the clip do: %s", async (_name, set) => {
    // Outside the mask is the picture as it was.
    const under = "mask" in set ? [shot()] : [];
    const [over, on] = await Promise.all([frames(edit([shot()], [frame(set)]), 1, 1.5), frames(edit(under, [shot({ ...set, id: "own" })]), 1, 1.5)]);
    over.pictures.forEach((rgb, i) => expect(apart(rgb, on.pictures[i]!), `picture ${i}`).toBeLessThan(3));
    const bare = await frames(edit([shot()]), 1, 1.5);
    expect(apart(over.pictures[0]!, bare.pictures[0]!)).toBeGreaterThan(3);
  });

  it("moves on its own time, wherever a section starts, and in a still picture", async () => {
    const timeline = edit([shot({ freezeFrame: true })], [frame({ timelineIn: 0.5, keyframes: [pose(0, { scale: 1 }), pose(2, { scale: 2, x: 0.3 })], effects: grey, mask: { shape: "rect", width: 0.5, x: 0.25 } })]);
    const whole = (await frames(timeline, 0, 4)).pictures;
    expect(apart(whole[20]!, whole[70]!)).toBeGreaterThan(5);
    for (const t of [1, 2]) {
      expect(apart((await frames(timeline, t)).pictures[0]!, whole[t * FPS]!), `a section from ${t}`).toBeLessThan(1);
      expect(apart((await frames(timeline, t, t + 1 / FPS, { singleFrame: true })).pictures[0]!, whole[t * FPS]!), `a still at ${t}`).toBeLessThan(1);
    }
  });

  it("changes the pictures inside its mask alone, still and moving", async () => {
    const lower = colour("lower", "#a04040"), half = { shape: "rect", x: 0.25, width: 0.5 };
    const still = (await frames(edit([lower], [frame({ effects: grey, transform: { scale: 0.9 }, mask: half })]))).pictures[0]!;
    expect([isGrey(still, 40), isGrey(still, 150), isGrey(still, 170), isGrey(still, 280)]).toEqual([true, true, false, false]);
    near(at(still, 317), at((await frames(edit([lower]))).pictures[0]!, 317));
    near(at(still, 3), [0, 0, 0]);
    const window = edit([lower], [frame({ effects: grey, mask: { ...half, width: 0.3 }, keyframes: [pose(0, {}, { mask: { x: 0.2 } }), pose(2, {}, { mask: { x: 0.8 } })] })]);
    const { pictures } = await frames(window, 0, 3);
    expect([0, 30, 75].map(i => [64, 160, 256].map(x => isGrey(pictures[i]!, x)))).toEqual([[true, false, false], [false, true, false], [false, false, true]]);
    expect([64, 160, 256].map(x => isGrey(pictures[30]!, x))).toEqual(await frames(window, 1).then(s => [64, 160, 256].map(x => isGrey(s.pictures[0]!, x))));
  });

  it.each(["screen", "multiply", "overlay", "add"] as const)("blends like the same clip laid over itself: %s", async blendMode => {
    for (const more of [{}, { opacity: 0.5 }, { mask: { shape: "circle", radius: 0.4 } }, { transform: { scale: 0.6 } }]) {
      const twice = "transform" in more ? edit([shot()], [colour("ground", "#000000", { blendMode })], [shot({ id: "own", blendMode, ...more })]) : edit([shot()], [shot({ id: "own", blendMode, ...more })]);
      // What the transform uncovers is the background, black here, and black mixes in like any colour.
      if ("transform" in more && blendMode !== "screen" && blendMode !== "add") continue;
      const [over, own] = await Promise.all([frames(edit([shot()], [frame({ blendMode, ...more })])), frames(twice)]);
      expect(apart(over.pictures[0]!, own.pictures[0]!), JSON.stringify(more)).toBeLessThan(2);
    }
    expect(apart((await frames(edit([shot()], [frame({ blendMode })]))).pictures[0]!, (await frames(edit([shot()]))).pictures[0]!)).toBeGreaterThan(3);
  });

  it("starts and ends with its clip", async () => {
    const { pictures } = await frames(edit(...two, [frame({ timelineIn: 0.5, timelineOut: 1, transform: { scale: 0.5 }, blendMode: "screen" })]), 0, 1.5);
    const bare = at((await frames(edit(...two))).pictures[0]!, 100);
    expect(pictures).toHaveLength(45);
    pictures.forEach((rgb, i) => i < 15 || i >= 30 ? near(at(rgb, 100), bare) : expect(at(rgb, 100)[0]!, `picture ${i}`).toBeGreaterThan(bare[0]! + 20));
  });

  it("does nothing with a mask alone or a transform that is none", async () => {
    const bare = (await frames(edit(...two))).pictures[0]!;
    for (const more of [{ mask: { shape: "circle", radius: 0.3 } }, { transform: { scale: 1 } }, { blendMode: "normal" }, { transform: { scale: 2 }, opacity: 0 }]) {
      expect((await frames(edit(...two, [frame(more)]))).pictures[0]!.equals(bare)).toBe(true);
    }
  });

  it.each(["hlg", "pq"] as const)("keeps the colours of an HDR video (%s) through each of them", async outputHdr => {
    const hdr = async (...looks: AdjustmentClip[]) => (await frames(edit(...two, looks), 0, 2 / FPS, { outputHdr })).pictures[0]!;
    const bare = await hdr();
    for (const more of [{ transform: { scale: 1.01 } }, { keyframes: [pose(0, { scale: 1 }), pose(4, { scale: 1.2 })] }, { transform: { scale: 1.01 }, mask: { shape: "circle", radius: 0.6 } }, { transform: { scale: 1.01 }, opacity: 0.5 }]) {
      const rgb = await hdr(frame(more));
      for (const x of [LEFT, OVER]) near(at(rgb, x), at(bare, x), 5);
    }
    expect(at(await hdr(frame({ blendMode: "screen" })), LEFT)[0]).toBeGreaterThan(at(bare, LEFT)[0]! + 15);
  });

  it("moves what is see-through with the picture, in a compound clip drawn on its own", async () => {
    const clear = async (more: object) => {
      const graph = await buildFilterGraph(project(), edit([colour("upper", "#4060c0", { transform: right })], [frame(more)]), { start: 0, end: 2 / FPS }, { mediaRoot: dir, pictureOnly: true, seeThrough: true });
      try {
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", ...graph.args, "-pix_fmt", "rgba", "-f", "rawvideo", "-"], { maxStdout: 256 << 20 });
        return (x: number) => [...stdout.subarray((90 * W + x) * 4, (90 * W + x) * 4 + 4)];
      } finally { await graph.cleanup(); }
    };
    const colourOf = [0x40, 0x60, 0xc0];
    const half = await clear({ transform: { scale: 0.5 }, effects: [{ type: "contrast", params: { value: 1 }, enabled: true }] });
    expect([40, 100, 280].map(x => half(x)[3])).toEqual([0, 0, 0]);
    near(half(200), [...colourOf, 255], 4);
    const faint = await clear({ transform: { scale: 0.5, x: -0.25 }, opacity: 0.5 });
    near(faint(240), [...colourOf, 128], 5); // Half gone from where it was,
    near(faint(120), [...colourOf, 128], 5); // and half there where it is now.
    const beside = await clear({ transform: { x: -0.5 }, mask: { shape: "rect", x: 0.25, width: 0.5 } });
    near(beside(80), [...colourOf, 255], 4);
    near(beside(240), [...colourOf, 255], 4);
    for (const more of [{ blendMode: "screen" }, { blendMode: "screen", transform: { x: -0.5 } }, { effects: grey, mask: { shape: "circle", radius: 0.9 } }]) {
      const rgba = await clear(more);
      expect(rgba("transform" in more ? 80 : 240)[3]).toBe(255);
      expect(rgba("transform" in more ? 150 : 40)[3]).toBe("transform" in more ? 255 : 0);
    }
  });
});

describe("the sections an adjustment clip is over", () => {
  const under = () => [makeMediaClip("camera", 0, 4, 0, { id: "shot" })];
  const of = (clip: AdjustmentClip, start = 1, more = {}) => segmentKey(project(), edit(under(), [clip]), { start, end: start + 1 }, { quality: "preview", height: H, ...more } as never);

  it("are drawn again when it changes, and only those", () => {
    const warm = look("saturation", { value: 1.2 }, { timelineIn: 1, timelineOut: 2 });
    const other = { ...warm, effects: [{ type: "saturation", params: { value: 1.3 }, enabled: true }] };
    expect(of(warm)).not.toEqual(of(other));
    expect(of(warm)).not.toEqual(of({ ...warm, opacity: 0.5 }));
    expect(of(warm)).not.toEqual(of({ ...warm, enabled: false }));
    expect(of(warm, 2)).toEqual(of(other, 2));
    expect(of(warm)).toEqual(of({ ...warm, label: "Warm" }));
    for (const more of [{ transform: { scale: 2 } }, { mask: { shape: "circle" } }, { blendMode: "add" }]) expect(of(warm)).not.toEqual(of({ ...warm, ...more } as AdjustmentClip));
  });

  it("stay as they were when a cut moves them, and tell parts of a move apart", () => {
    const still = look("saturation", { value: 1.2 }), moving = { ...still, opacityKeyframes: [key(0, 0), key(4, 1)] };
    const plain = (clip: AdjustmentClip) => edit([colour("lower", "#804040")], [clip]);
    const section = (tl: Timeline, start: number) => segmentKey(project(), tl, { start, end: start + 1 }, { quality: "preview", height: H } as never);
    expect(section(plain(still), 1)).toEqual(section(plain(still), 2));
    expect(section(plain(moving), 1)).not.toEqual(section(plain(moving), 2));
    const zooming = { ...still, keyframes: [{ time: 0, ease: "linear" as const, transform: { scale: 1 } }, { time: 4, ease: "linear" as const, transform: { scale: 2 } }] };
    expect(section(plain(zooming), 1)).not.toEqual(section(plain(zooming), 2));
    const cut = applyOp(plain(still), { op: "rippleDelete", start: 0, end: 1 });
    expect(section(cut, 1)).toEqual(section(plain(still), 2));
  });

  it("are told apart under a colour whose opacity moves, too", () => {
    const section = (tl: Timeline, start: number) => segmentKey(project(), tl, { start, end: start + 1 }, { quality: "preview", height: H } as never);
    const rising = colour("top", "#ffffff", { opacityKeyframes: [key(0, 0), key(4, 1)] });
    expect(section(edit([rising]), 1)).not.toEqual(section(edit([rising]), 2));
  });

  it("are drawn again when the file of its LUT changes", async () => {
    const file = join(dir, "look.cube"), timeline = edit(under(), [look("lut", { file: "look.cube" })]);
    await writeFile(file, "LUT_3D_SIZE 2\n" + "0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n");
    const before = lutFileStamps(timeline, dir);
    expect(before).toHaveLength(1);
    await utimes(file, new Date(1e12), new Date(1e12));
    expect(lutFileStamps(timeline, dir)).not.toEqual(before);
  });

  it("are not drawn by the GPU helper, which doesn't know it", async () => {
    const reasons: string[] = [];
    const plan = (clips: Clip[]) => nativePlan(project(), edit([colour("lower", "#804040")], clips), { width: W, height: H, start: 0, count: 2, format: "bgra", mediaRoot: dir, onFallback: reason => reasons.push(reason) });
    expect(await plan([look("saturation", { value: 0 })])).toBeUndefined();
    expect(reasons).toEqual(["adjustment clip"]);
  });

  describe("moved closer by it", () => {
    const zoom = (more: object): AdjustmentClip => AdjustmentClip.parse({ id: "zoom", kind: "adjustment", timelineIn: 0, timelineOut: 4, effects: [], ...more });
    const drawn = async (tracks: Clip[][], reasons: string[] = []) => (await nativePlan(project(), edit(...tracks), { width: W, height: H, start: 1, count: 3, format: "bgra", mediaRoot: dir, onFallback: reason => reasons.push(reason) }))?.frames;
    const shot = (more: object = {}) => makeMediaClip("camera", 0, 4, 0, { id: "shot", ...more } as never);
    const keys = [{ time: 0, ease: "linear", transform: { scale: 1 } }, { time: 4, ease: "easeInOut", transform: { scale: 2, x: 0.2 } }];

    it.each([["still", { transform: { scale: 1.5, x: 0.1, y: -0.05 } }], ["moving", { keyframes: keys }]])("are drawn by the helper where the clip's own zoom puts them: %s", async (_name, set) => {
      const [over, own] = [await drawn([[shot()], [zoom(set)]]), await drawn([[shot(set)]])];
      expect(over).toHaveLength(3);
      over!.forEach((layers, i) => {
        expect(layers).toHaveLength(1);
        for (const side of ["x", "y", "w", "h", "time", "step"] as const) expect(layers[0]![side] ?? 0, side).toBeCloseTo(own![i]![0]![side] ?? 0, 4);
      });
    });

    it("grow with what is on them, about the middle of the picture, and leave the track above", async () => {
      const upper = colour("upper", "#4060c0", { transform: right }), top = colour("top", "#20c020", { transform: right });
      const [layers] = (await drawn([[colour("lower", "#804040")], [upper], [zoom({ transform: { scale: 2 } })], [top]]))!;
      expect(layers!.map(({ x, y, w, h }) => [x, y, w, h])).toEqual([[-160, -90, 640, 360], [160, -2, 320, 180], [160, 44, 160, 90]]);
      const twice = (await drawn([[upper], [zoom({ transform: { scale: 2 } })], [zoom({ id: "more", transform: { scale: 1.5, x: 0.1 } })]]))![0]!.at(-1)!;
      expect([twice.x, twice.w]).toEqual([192, 480]);
    });

    it.each([{ transform: { scale: 0.9 } }, { transform: { scale: 1.2, x: 0.2 } }, { transform: { scale: 2, rotation: 5 } }, { transform: { scale: 1, rotation: 180 } }, { transform: { scale: 2, cropLeft: 0.1 } }, { transform: { scale: 2 }, opacity: 0.5 },
      { transform: { scale: 2 }, mask: { shape: "circle" } }, { transform: { scale: 2 }, blendMode: "add" }, { transform: { scale: 2 }, effects: [{ type: "blur", params: { sigma: 3 } }] }])("are left to FFmpeg otherwise: %j", async more => {
      const reasons: string[] = [];
      expect(await drawn([[shot()], [zoom(more)]], reasons)).toBeUndefined();
      expect(reasons).toEqual(["adjustment clip"]);
    });
  });
});
