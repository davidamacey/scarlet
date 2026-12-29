import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, makeMediaClip, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFilterGraph, makeProxy, probeMedia, probeToAssetFields, renderFullCached, resolveFfmpeg, runCapture, segmentKey, type GraphOptions } from "./index.js";
import { directExportPicture, opaqueOriginal } from "./graphOptimize.js";
import { nativePlan } from "./nativePlan.js";

const W = 320, H = 180, FPS = 30, SIDE = 60;
let dir: string;

/** A white square that moves four pixels a picture, on black. The camera shows it, and so does its mask: worn right, no black is left. */
const square = (from = 0, seconds = 6, size = `${W}x${H}`, k = 1) =>
  `color=c=black:s=${size}:r=${FPS}:d=${seconds},format=gray,geq=lum='255*between(X\\,${k}*(20+4*mod(N+${from}\\,50))\\,${k}*(20+4*mod(N+${from}\\,50)+${SIDE})-1)*between(Y\\,${k * 40}\\,${k * (40 + SIDE)}-1)'`;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-matte-"));
  const make = (source: string, ...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", "-f", "lavfi", "-i", source, ...args]);
  // As a camera writes it, with a key picture every second and B-pictures.
  const video = ["-vf", "scale=out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-g", "30"];
  await Promise.all([
    make(square(), ...video, "-crf", "4", join(dir, "camera.mp4")),
    make(square(0, 6, "640x360", 2), ...video, "-crf", "4", join(dir, "large.mp4")),
    make(square(), ...video, "-crf", "4", join(dir, "mask.mp4")),
    make(square(), "-c:v", "ffv1", join(dir, "mask-gray.mkv")),
    // A mask of the camera's third and fourth second alone.
    make(square(60, 2), ...video, "-crf", "4", join(dir, "part.mp4")),
    make(`color=c=blue:s=${W}x${H}:r=${FPS}:d=8`, ...video, join(dir, "lower.mp4")),
    make(`testsrc2=s=${W}x${H}:r=${FPS}:d=6`, ...video, "-crf", "4", join(dir, "busy.mp4")),
    make(`color=c=#808080:s=${W}x${H}:r=${FPS}:d=1`, ...video, "-crf", "4", join(dir, "grey.mp4")),
    make(`color=c=white:s=${W}x${H}:r=${FPS}:d=1`, ...video, "-crf", "4", join(dir, "white.mp4")),
    // Pictures that come unevenly, times in whole milliseconds, a clock that starts late with no index, and another rate.
    make(square(), "-vf", video[1] + ",select='gt(mod(n+2\\,7)\\,1)'", ...video.slice(2), "-fps_mode", "vfr", "-crf", "4", join(dir, "uneven.mkv")),
    make(square(), ...video, "-crf", "4", join(dir, "rounded.mkv")),
    make(square(), ...video, "-crf", "4", join(dir, "late.ts")),
    make(square().replace("r=30", "r=24"), ...video, "-crf", "4", join(dir, "film.mp4")),
    make(square().replace("r=30", "r=24"), "-c:v", "ffv1", join(dir, "film-mask.mkv")),
    make(square(10, 1), "-frames:v", "1", join(dir, "photo.png")),
    // A panorama whose left half is the subject.
    make(`color=c=white:s=512x256:r=${FPS}:d=3`, ...video, "-crf", "4", join(dir, "panorama.mp4")),
    make(`color=c=black:s=512x256:r=${FPS}:d=3,drawbox=w=256:h=256:c=white:t=fill`, ...video, "-crf", "4", join(dir, "left.mp4")),
  ]);
  await makeProxy(join(dir, "large.mp4"), join(dir, "copy.mp4"), { height: H });
}, 120_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

const video = (id: string, more: Partial<MediaAsset> = {}): MediaAsset =>
  ({ id, kind: "video", name: id, path: `${id}.mp4`, hash: id, duration: 6, fps: FPS, width: W, height: H, hasAudio: false, hasAlpha: false, ...more });
const media = () => [video("camera"), video("large", { width: 640, height: 360 }), video("mask"), video("mask-gray", { path: "mask-gray.mkv" }), video("part", { duration: 2 }),
  video("lower", { duration: 8 }), video("busy"), video("grey", { duration: 1 }), video("white", { duration: 1 }), video("photo", { kind: "image", path: "photo.png", duration: undefined, fps: undefined })];
const project = () => ({ ...createProject("Masks", { width: W, height: H, fps: FPS, aspect: "custom" }), media: media() });
const edit = (...tracks: MediaClip[][]): Timeline => ({ version: "draft", parent: null, projectId: "one", name: "Main", background: "#000000", markers: [],
  tracks: tracks.map((clips, i) => ({ id: `v${i + 1}`, kind: "video" as const, name: `v${i + 1}`, muted: false, hidden: false, clips })) });
const lower = () => [makeMediaClip("lower", 0, 8, 0, { id: "lower" })];
const mask = (more = {}) => ({ mediaId: "mask", sourceStart: 0, ...more }) as NonNullable<MediaClip["subjectMask"]>;

/** Every frame of a part of the edit, in RGB. */
async function frames(timeline: Timeline, start: number, end: number, options: Partial<GraphOptions> = {}, more: MediaAsset[] = []) {
  const graph = await buildFilterGraph({ ...project(), media: [...media(), ...more] }, timeline, { start, end }, { mediaRoot: dir, pictureOnly: true, ...options });
  try {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", ...graph.args, ...(options.singleFrame ? ["-frames:v", "1"] : []), "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { maxStdout: 256 << 20 });
    const size = W * H * 3;
    return { graph, pictures: Array.from({ length: stdout.length / size }, (_, i) => stdout.subarray(i * size, (i + 1) * size)) };
  } finally { await graph.cleanup(); }
}
type Kind = "white" | "black" | "blue" | "other";
const kindOf = (rgb: Buffer, x: number, y: number): Kind => {
  const [r, g, b] = rgb.subarray((y * W + x) * 3) as unknown as [number, number, number];
  return r > 200 && g > 200 && b > 200 ? "white" : r < 50 && g < 50 && b < 50 ? "black" : r < 60 && g < 60 && b > 180 ? "blue" : "other";
};
function count(rgb: Buffer) {
  const n = { white: 0, black: 0, blue: 0, other: 0 };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) n[kindOf(rgb, x, y)]++;
  return n;
}
/** Where the square begins, from the left. */
const left = (rgb: Buffer) => { let x = 0; while (x < W && kindOf(rgb, x, 70) !== "white") x++; return x; };
/** The square alone over the lower track, but for the pixel or two at its edge that the codec and the colours' half size take. */
function expectCutOut(pictures: Buffer[], bare?: Buffer[]) {
  pictures.forEach((rgb, i) => {
    const seen = count(rgb), at = `picture ${i}: ${JSON.stringify(seen)}`;
    expect(seen.black, at).toBeLessThan(30);
    expect(seen.white, at).toBeGreaterThan(SIDE * SIDE - 6 * SIDE);
    expect(seen.blue, at).toBeGreaterThan(W * H - SIDE * SIDE - 6 * SIDE);
    if (bare) expect(Math.abs(left(rgb) - left(bare[i]!)), at).toBeLessThanOrEqual(2);
  });
}

/** Ways to play the camera. Each clip starts a second into the edit. */
const plays: [string, () => MediaClip][] = [
  ["plain", () => makeMediaClip("camera", 0, 3, 1, { id: "top" })],
  ["trimmed", () => makeMediaClip("camera", 1.37, 4, 1, { id: "top" })],
  ["at double speed", () => makeMediaClip("camera", 0.5, 5.5, 1, { id: "top", speed: 2 })],
  ["at a third of its speed", () => makeMediaClip("camera", 1, 2, 1, { id: "top", speed: 1 / 3 })],
  ["reversed", () => makeMediaClip("camera", 1, 4, 1, { id: "top", reverse: true })],
  ["reversed at double speed", () => makeMediaClip("camera", 1, 5, 1, { id: "top", reverse: true, speed: 2 })],
  ["frozen", () => makeMediaClip("camera", 1.7, 4, 1, { id: "top", freezeFrame: true })],
  ["with a changing speed", () => makeMediaClip("camera", 0.5, 5, 1, { id: "top", speedKeyframes: [{ time: 0, speed: 1 }, { time: 1.5, speed: 2 }] as never })],
  ["zooming a little", () => makeMediaClip("camera", 1, 4, 1, { id: "top", keyframes: [{ time: 0, transform: { x: 0 }, ease: "linear" }, { time: 2, transform: { x: 0.0001 }, ease: "linear" }] })],
];
const worn = (clip: MediaClip, more = {}): MediaClip => ({ ...clip, subjectMask: mask(more) });

describe.each(["mask", "mask-gray"])("cuts the subject out with %s", mediaId => {
  it.each(plays)("%s", async (_, play) => {
    const timeline = edit(lower(), [worn(play(), { mediaId })]), bare = edit(lower(), [play()]);
    // One section from the clip's start, one that begins inside it, and frames drawn alone.
    for (const [start, end] of [[1, 1.5], [1.7, 2.3]] as const) {
      const { pictures, graph } = await frames(timeline, start, end);
      expect(graph.warnings).toEqual([]);
      expect(pictures).toHaveLength(Math.round((end - start) * FPS));
      expectCutOut(pictures, (await frames(bare, start, end)).pictures);
    }
    for (const at of [1, 1.4, 2.1]) {
      const alone = { singleFrame: true };
      expectCutOut((await frames(timeline, at, at + 1 / FPS, alone)).pictures, (await frames(bare, at, at + 1 / FPS, alone)).pictures);
    }
  });
});

describe("cuts it out of a recording", () => {
  const recordings = [["whose pictures come unevenly", "uneven.mkv"], ["with its times in whole milliseconds", "rounded.mkv"], ["whose clock starts late", "late.ts"],
    ["at another rate than the video's", "film.mp4", "film-mask.mkv"]] as const;
  it.each(recordings)("%s", async (_, path, own = "mask-gray.mkv") => {
    const read = async (id: string, path: string) => ({ id, name: id, path, hash: id, ...probeToAssetFields(await probeMedia(join(dir, path))) }) as MediaAsset;
    const more = [await read("other", path), await read("own", own)];
    for (const play of [{}, { speed: 2 }, { reverse: true }, { freezeFrame: true }]) {
      const clip = makeMediaClip("other", 0.7, 0.7 + 2 * (play.speed ?? 1), 1, { id: "top", ...play });
      for (const [start, end, alone] of [[1, 1.6], [1.5, 2.1], [1.8, 1.8 + 1 / FPS, true]] as const) {
        const { pictures, graph } = await frames(edit(lower(), [worn(clip, { mediaId: "own" })]), start, end, { singleFrame: !!alone }, more);
        expect(graph.warnings).toEqual([]);
        expectCutOut(pictures);
      }
    }
  });
});

it("cuts the subject out of a preview copy", async () => {
  const clip = (start: number) => makeMediaClip("large", start, start + 3, 1, { id: "top" });
  let copies = 0;
  const pictureSource: GraphOptions["pictureSource"] = async asset => asset.id === "large" ? (copies++, { file: join(dir, "copy.mp4"), start: 0 }) : undefined;
  for (const start of [0, 1.4]) {
    expectCutOut((await frames(edit(lower(), [worn(clip(start))]), 1.2, 1.8, { pictureSource })).pictures, (await frames(edit(lower(), [clip(start)]), 1.2, 1.8, { pictureSource })).pictures);
    expectCutOut((await frames(edit(lower(), [worn(clip(start))]), 1.2, 1.8)).pictures);
  }
  expect(copies).toBeGreaterThan(0);
});

it("cuts it out of a recording that a graphics chip decoded", async ({ skip }) => {
  const list = (await runCapture(resolveFfmpeg(), ["-v", "error", "-hwaccel", "cuda", "-i", join(dir, "camera.mp4"), "-frames:v", "1", "-f", "null", "-"]).catch(() => undefined));
  if (!list) return skip("no NVIDIA decoder here");
  const asset = { originalPlaybackType: 'video/mp4; codecs="avc1.640028"' };
  const cut = { ...project(), media: media().map(m => m.id === "camera" ? { ...m, ...asset } : m) };
  const graph = await buildFilterGraph(cut, edit(lower(), [worn(plays[1]![1]())]), { start: 1.2, end: 1.8 }, { mediaRoot: dir, pictureOnly: true, decoder: "cuda" });
  try {
    expect(graph.args).toContain("cuda");
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { maxStdout: 64 << 20 });
    expectCutOut(Array.from({ length: 18 }, (_, i) => stdout.subarray(i * W * H * 3, (i + 1) * W * H * 3)));
  } finally { await graph.cleanup(); }
});

it("cuts it out in an HDR export too", async () => {
  for (const outputHdr of ["hlg", "pq"] as const) {
    const { pictures } = await frames(edit(lower(), [worn(plays[1]![1]())]), 1.2, 1.5, { outputHdr });
    for (const rgb of pictures) {
      let bright = 0;
      for (let i = 0; i < rgb.length; i += 3) if (Math.min(rgb[i]!, rgb[i + 1]!, rgb[i + 2]!) > 110) bright++;
      expect(count(rgb).black).toBeLessThan(30);
      expect(bright).toBeGreaterThan(SIDE * SIDE - 6 * SIDE);
      expect(bright).toBeLessThan(SIDE * SIDE + 6 * SIDE);
    }
  }
});

it("reads a mask of a part of the recording from where that part begins, and holds its ends", async () => {
  const at = (sourceIn: number, end: number) => edit(lower(), [worn(makeMediaClip("camera", sourceIn, end, 1, { id: "top" }), { mediaId: "part", sourceStart: 2 })]);
  const inside = await frames(at(2.2, 3.8), 1, 2.2);
  expect(inside.graph.warnings).toEqual([]);
  expectCutOut(inside.pictures);
  // Before it, the mask of its first picture. After it, that of its last. Never the whole picture.
  const past = await frames(at(1.5, 4.5), 1, 4);
  expect(past.graph.warnings).toEqual([expect.stringContaining("mask")]);
  expectCutOut(past.pictures.slice(16, 74));
  for (const rgb of [past.pictures[3]!, past.pictures[85]!]) expect(count(rgb).blue).toBeGreaterThan(W * H - SIDE * SIDE - 6 * SIDE);
  // A mask can say that it begins before the recording does.
  const before = edit(lower(), [worn(makeMediaClip("camera", 0, 1, 1, { id: "top" }), { sourceStart: -0.5 })]);
  const ahead = (await frames(before, 1, 1.2)).pictures.map(rgb => count(rgb));
  for (const seen of ahead) expect(seen.black + seen.white).toBeGreaterThan(SIDE * SIDE - 6 * SIDE);
  expect(ahead[0]!.black).toBeGreaterThan(30 * SIDE);
});

it("cuts a photo out", async () => {
  const clip = makeMediaClip("photo", 0, 2, 1, { id: "top", subjectMask: mask({ sourceStart: -10 / FPS }) });
  expectCutOut((await frames(edit(lower(), [clip]), 1, 1.5)).pictures);
  expectCutOut((await frames(edit(lower(), [clip]), 2, 2 + 1 / FPS, { singleFrame: true })).pictures);
});

it("cuts out everything but the subject", async () => {
  const { pictures } = await frames(edit(lower(), [worn(plays[0]![1](), { invert: true })]), 1, 1.4);
  for (const rgb of pictures) {
    const seen = count(rgb);
    expect(seen.white).toBeLessThan(30);
    expect(seen.blue).toBeGreaterThan(SIDE * SIDE - 6 * SIDE);
    expect(seen.black).toBeGreaterThan(W * H - SIDE * SIDE - 6 * SIDE);
  }
});

it("grows, shrinks and softens the edge by parts of the shorter side", async () => {
  const shown = async (more: object) => (await frames(edit(lower(), [worn(makeMediaClip("busy", 0, 2, 1, { id: "top" }), more)]), 1.4, 1.4 + 1 / FPS)).pictures[0]!;
  /** How much of the row through the square's middle isn't the lower track. */
  const wide = (rgb: Buffer) => Array.from({ length: W }, (_, x) => kindOf(rgb, x, 70)).filter(kind => kind !== "blue").length;
  const plain = wide(await shown({}));
  expect(Math.abs(wide(await shown({ grow: 0.05 })) - plain - 18)).toBeLessThanOrEqual(3);
  expect(Math.abs(wide(await shown({ grow: -0.05 })) - plain + 18)).toBeLessThanOrEqual(3);
  const camera = (more: object) => frames(edit(lower(), [worn(makeMediaClip("grey", 0, 1, 1, { id: "top" }), more)]), 1.1, 1.1 + 1 / FPS);
  // How blue the picture is across the edge: at once without a feather, and slowly over a tenth of the side with one.
  const ramp = (rgb: Buffer) => Array.from({ length: W }, (_, x) => rgb[(70 * W + x) * 3]!).slice(0, 80).filter(red => red > 12 && red < 116).length;
  expect(ramp((await camera({})).pictures[0]!)).toBeLessThanOrEqual(4);
  const soft = ramp((await camera({ feather: 0.1 })).pictures[0]!);
  expect(soft).toBeGreaterThan(8);
  expect(soft).toBeLessThan(26);
  // The picture's own border isn't an edge of the subject: a mask that is white all over takes nothing off it.
  for (const more of [{ feather: 0.1 }, { grow: -0.05 }]) expect(count((await camera({ mediaId: "white", ...more })).pictures[0]!).blue + ramp((await camera({ mediaId: "white", ...more })).pictures[0]!)).toBe(
    ramp((await camera({ mediaId: "white" })).pictures[0]!));
});

const blur = { id: "fx", type: "blur", enabled: true, params: { sigma: 12 } } as MediaClip["effects"][number];
describe("limits the clip's effects", () => {
  const clip = (more: Partial<MediaClip> = {}) => makeMediaClip("busy", 0, 3, 1, { id: "top", ...more });
  /** The largest and the mean difference of two pictures, inside the square and outside, away from its edge. */
  const apart = (a: Buffer, b: Buffer, n: number) => {
    const x0 = 20 + 4 * n, far = { inside: 0, outside: 0 }, sum = { inside: 0, outside: 0 };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const dx = Math.max(x0 - x, x - (x0 + SIDE - 1)), dy = Math.max(40 - y, y - (40 + SIDE - 1)), d = Math.max(dx, dy);
      if (Math.abs(d) < 6) continue;
      const side = d < 0 ? "inside" : "outside";
      for (let c = 0; c < 3; c++) {
        const by = Math.abs(a[(y * W + x) * 3 + c]! - b[(y * W + x) * 3 + c]!);
        far[side] = Math.max(far[side], by);
        sum[side] += by;
      }
    }
    return { far, sum };
  };

  it.each([["the subject", false], ["what is around it", true]] as const)("to %s", async (_, invert) => {
    const [plain, all, part] = await Promise.all([clip(), clip({ effects: [blur] }), clip({ effects: [blur], subjectMask: mask({ mediaId: "mask-gray", use: "effects", invert }) })]
      .map(async c => (await frames(edit(lower(), [c]), 1, 1.5)).pictures));
    for (const n of [0, 7, 14]) {
      const kept = invert ? "inside" : "outside", changed = invert ? "outside" : "inside";
      expect(apart(part![n]!, plain![n]!, n).far[kept]).toBe(0);
      expect(apart(part![n]!, all![n]!, n).far[changed]).toBeLessThanOrEqual(2);
      expect(apart(part![n]!, plain![n]!, n).sum[changed]).toBeGreaterThan(10_000);
    }
  });

  it("turns the mask with the picture, which it flips whole", async () => {
    const flip = { id: "flip", type: "flip", enabled: true, params: { horizontal: true } } as MediaClip["effects"][number];
    const camera = makeMediaClip("camera", 0, 3, 1, { id: "top", effects: [flip] });
    expectCutOut((await frames(edit(lower(), [worn(camera)]), 1, 1.4)).pictures, (await frames(edit(lower(), [camera]), 1, 1.4)).pictures);
    const grade = { id: "dark", type: "brightness", enabled: true, params: { value: -1 } } as MediaClip["effects"][number];
    const dark = await frames(edit(lower(), [worn({ ...camera, effects: [flip, grade] }, { use: "effects" })]), 1, 1.4);
    for (const rgb of dark.pictures) expect(count(rgb).white).toBeLessThan(60);
    // A flip of the whole track comes after the clip's own effects, and turns them with the picture.
    const track = edit(lower(), [worn({ ...camera, effects: [grade] }, { use: "effects" })]);
    track.tracks[1]!.effects = [flip];
    for (const rgb of (await frames(track, 1, 1.4)).pictures) expect(count(rgb).white).toBeLessThan(60);
  });

  it("leaves a clip with no effects as it is", async () => {
    const [bare, masked] = await Promise.all([clip(), clip({ subjectMask: mask({ use: "effects" }) })].map(c => frames(edit(lower(), [c]), 1, 1.2)));
    expect(masked!.graph.graph).toBe(bare!.graph.graph);
  });
});

it("shows what is under a cut-out that fills the frame, and never copies its recording into an export", () => {
  const asset = video("camera", { originalPlaybackType: 'video/mp4; codecs="avc1.640028"' });
  const clip = makeMediaClip("camera", 0, 2, 0, { id: "top" });
  expect(opaqueOriginal(clip, asset)).toBe(true);
  expect(opaqueOriginal(worn(clip), asset)).toBe(false);
  expect(directExportPicture(worn(clip), { local0: 0, pos: 0, vis: 2, clipDur: 2 } as never, asset, undefined as never, W, H, FPS, 2)).toBe(false);
});

it("leaves a masked clip to FFmpeg, as the GPU helper draws none", async () => {
  const reasons: string[] = [];
  expect(await nativePlan(project(), edit(lower(), [worn(plays[0]![1]())]), { width: W, height: H, start: 1, count: 2, format: "bgra", mediaRoot: dir, onFallback: reason => reasons.push(reason) })).toBeUndefined();
  expect(reasons).toEqual(["subject mask"]);
});

it("draws a mask that is gone from the project as none, and says so", async () => {
  const { graph, pictures } = await frames(edit(lower(), [worn(plays[0]![1](), { mediaId: "gone" })]), 1, 1.1);
  expect(graph.warnings).toEqual([expect.stringContaining("mask")]);
  expect(count(pictures[0]!).blue).toBe(0);
});

it("exports the cut-out in sections, and draws only those that show it again for another mask", async () => {
  const timeline = edit([makeMediaClip("lower", 0, 6, 0, { id: "lower" })], [worn(makeMediaClip("camera", 1, 3, 2, { id: "top" }))]), output = join(dir, "export.mp4");
  const made = async (hash: string, more = {}) => {
    const { rendered, reused } = await renderFullCached({ ...project(), media: media().map(m => m.id === "mask" ? { ...m, hash, ...more } : m) }, timeline, join(dir, "sections"), output,
      { mediaRoot: dir, quality: "preview", height: H, hwaccel: "none", segmentSeconds: 1 });
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", output, "-vf", "trim=2:4,setpts=PTS-STARTPTS", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { maxStdout: 64 << 20 });
    return { rendered, reused, seen: Array.from({ length: stdout.length / (W * H * 3) }, (_, i) => count(stdout.subarray(i * W * H * 3, (i + 1) * W * H * 3))) };
  };
  const first = await made("one");
  expect([first.rendered, first.seen.length]).toEqual([6, 60]);
  for (const seen of first.seen) {
    expect(seen.black).toBeLessThan(120);
    expect(seen.white).toBeGreaterThan(SIDE * SIDE - 10 * SIDE);
  }
  expect(await made("one")).toMatchObject({ rendered: 0, reused: 6 });
  const other = await made("two", { path: "white.mp4", duration: 1 });
  expect([other.rendered, other.reused]).toEqual([2, 4]);
  expect(other.seen[30]!.blue).toBe(0);
});

it("draws a section again when its mask's file changes, and keeps the names of sections without one", () => {
  const key = (clip: MediaClip, hash = "mask", more = {}) => segmentKey({ ...project(), media: media().map(m => m.id === "mask" ? { ...m, hash } : m) },
    edit(lower(), [clip]), { start: 0, end: 4 }, { quality: "preview", height: 540, encoder: "libx264", ...more });
  const plain = plays[0]![1]();
  expect(key(worn(plain))).not.toBe(key(plain));
  expect(key(worn(plain), "other")).not.toBe(key(worn(plain)));
  expect(key(worn(plain, { feather: 0.02 }))).not.toBe(key(worn(plain)));
  expect(key(plain, "other")).toBe(key(plain));
});

describe("a mask of a 360° recording", () => {
  const more = [video("panorama", { width: 512, height: 256, duration: 3, projection: "equirectangular" }), video("left", { width: 512, height: 256, duration: 3 })];
  const pose = { yaw: -80, pitch: 0, roll: 0, fov: 60 };
  const camera = { ...pose, keyframes: [{ ...pose, time: 0.5, ease: "linear" as const }, { ...pose, yaw: 80, time: 1.5, ease: "linear" as const }] };
  const turned = (over = {}) => makeMediaClip("panorama", 0, 2, 1, { id: "top", sphericalCamera: camera, subjectMask: mask({ mediaId: "left" }), ...over });

  it.each([["plain", {}], ["reversed", { reverse: true }], ["frozen", { freezeFrame: true }]])("turns with the camera, %s", async (_, over) => {
    const { pictures, graph } = await frames(edit(lower(), [turned(over)]), 1, 3, {}, more);
    expect(graph.warnings).toEqual([]);
    expect(pictures).toHaveLength(2 * FPS);
    // Looking left it sees the subject, straight ahead half of it, and to the right only what is under the clip.
    expect(count(pictures[0]!).white).toBe(W * H);
    const ahead = count(pictures[FPS]!);
    expect(Math.abs(ahead.white - ahead.blue)).toBeLessThan(W * H * 0.05);
    expect(kindOf(pictures[FPS]!, 20, 90)).toBe("white");
    expect(kindOf(pictures[FPS]!, W - 20, 90)).toBe("blue");
    expect(count(pictures.at(-1)!).blue).toBe(W * H);
  });

  it("limits an effect to the subject, and shows the same picture paused", async () => {
    const timeline = edit(lower(), [turned({ subjectMask: mask({ mediaId: "left", use: "effects" }), effects: [{ type: "brightness", params: { value: -1 }, enabled: true }] })]);
    const { pictures } = await frames(timeline, 1, 3, {}, more);
    expect(count(pictures[0]!).black).toBe(W * H);
    expect(count(pictures.at(-1)!).white).toBe(W * H);
    const paused = (await frames(timeline, 2, 2 + 1 / FPS, { singleFrame: true }, more)).pictures[0]!;
    expect(paused.equals(pictures[FPS]!)).toBe(true);
  });
});
