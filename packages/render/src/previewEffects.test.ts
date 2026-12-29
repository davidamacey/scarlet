import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Effect, type Project, type Timeline } from "@scarlet/timeline";
import { buildFilterGraph, effectFilters, probeMedia, probeToAssetFields, resolveFfmpeg, runCapture, segmentKey, type GraphOptions } from "./index.js";

const width = 320, height = 180, fps = 10;
let dir: string, original: string, copy: string, project: Project;

const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-preview-effects-"));
  original = join(dir, "camera.mp4");
  copy = join(dir, "camera-180.mp4");
  await ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=10:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-g", "10", "-pix_fmt", "yuv420p", original);
  // A preview copy, as Scarlet makes them: the whole recording, smaller.
  await ff("-i", original, "-vf", "scale=320:180:flags=area", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-g", "10", "-pix_fmt", "yuv420p", copy);
  const probe = await probeMedia(original);
  project = createProject("Preview effects", { width, height, fps });
  project.media.push({ id: "cam", name: "Camera", kind: "video", path: original, hash: "fixture", ...probeToAssetFields(probe), previewClock: probe.previewClock });
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const blur = (sigma: number): Effect => ({ type: "blur", params: { sigma }, enabled: true });
const cut = (effects: Effect[], trackEffects?: Effect[]): Timeline => {
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip("cam", 0, 1, 0, { effects })];
  if (trackEffects) timeline.tracks[0]!.effects = trackEffects;
  return timeline;
};
const copies: GraphOptions["pictureSource"] = async (_asset, _from, _to, minimumHeight) => minimumHeight <= height ? { file: copy, start: 0 } : undefined;

async function graphOf(timeline: Timeline, pictureSource?: GraphOptions["pictureSource"]) {
  const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true, pictureSource });
  try {
    const frame = await ff(...graph.args, "-ss", "0.5", "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-");
    return { recipe: graph.graph, reads: graph.args.filter(arg => arg === original || arg === copy), frame };
  } finally { await graph.cleanup(); }
}

/** How far apart two grey pictures are on average, out of 255. */
const apart = (a: Buffer, b: Buffer) => {
  expect(a.length).toBe(b.length);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
};

describe("pixel-sized effects in a preview", () => {
  it("scales a blur's reach, a region's blur and a block's size by the picture it is drawn on", () => {
    const ctx = { mediaRoot: "/", warn: () => {} };
    const region = { left: .1, top: .1, right: .5, bottom: .5 };
    const effects: Effect[] = [
      blur(20),
      { type: "spotBlur", params: { ...region, sigma: 24 }, enabled: true },
      { type: "spotBlur", params: { ...region, mode: "pixelate", blockSize: 16 }, enabled: true },
      { type: "pixelate", params: { blockSize: 32 }, enabled: true },
    ];
    const full = effectFilters(effects, "video", ctx).join(";");
    const quarter = effectFilters(effects, "video", { ...ctx, pixelScale: .25 }).join(";");
    expect(full).toMatch(/^gblur=sigma=20;/);
    expect(full).toContain("gblur=sigma=24:steps=2");
    expect(quarter).toMatch(/^gblur=sigma=5;/);
    expect(quarter).toContain("gblur=sigma=6:steps=2");
    // As many blocks across the copy as across the original.
    expect(full).toContain("trunc(iw/16)");
    expect(quarter).toContain("trunc(iw/4)");
    expect(full).toContain("trunc(iw/32)");
    expect(quarter).toContain("trunc(iw/8)");
    // Drawn on the source itself, each is as it always was.
    expect(effectFilters(effects, "video", { ...ctx, pixelScale: 1 }).join(";")).toBe(full);
  });

  it("reads the preview copy of a blurred clip and blurs it as much less as the copy is smaller", async () => {
    const preview = await graphOf(cut([blur(8)]), copies);
    expect(preview.reads).toEqual([copy]);
    expect(preview.recipe).toContain("gblur=sigma=2");
    expect(preview.recipe).not.toContain("gblur=sigma=8");
    // A track's blur too.
    const track = await graphOf(cut([], [blur(8)]), copies);
    expect(track.reads).toEqual([copy]);
    expect(track.recipe).toContain("gblur=sigma=2");
  });

  it("reads the original for an effect that can't be drawn smaller", async () => {
    for (const effect of [{ type: "sharpen", params: { amount: 1 }, enabled: true }, { type: "grain", params: {}, enabled: true }, { type: "videoDenoise", params: {}, enabled: true }]) {
      const { reads, recipe } = await graphOf(cut([blur(8), effect]), copies);
      expect(reads, effect.type).toEqual([original]);
      expect(recipe, effect.type).toContain("gblur=sigma=8");
    }
  });

  it("exports a blurred clip from the original at its full reach", async () => {
    const exported = await graphOf(cut([blur(8)]));
    expect(exported.reads).toEqual([original]);
    expect(exported.recipe).toContain("gblur=sigma=8");
    expect(exported.recipe).not.toContain("gblur=sigma=2");
  });

  it("looks in the preview as the export does at the preview's size", async () => {
    const exported = await graphOf(cut([blur(8)]));
    const preview = await graphOf(cut([blur(8)]), copies);
    // What the copy looked like with the blur drawn on it at the original's reach: four times as far.
    const tooStrong = await ff("-ss", "0.5", "-i", copy, "-vf", "gblur=sigma=8", "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-");
    const near = apart(preview.frame, exported.frame), far = apart(tooStrong, exported.frame);
    expect(near).toBeLessThan(1.5);
    expect(far).toBeGreaterThan(4 * near);
  });
});

describe("cache keys of previews with pixel-sized effects", () => {
  const range = { start: 0, end: 1 };
  const preview = { quality: "preview" as const, height, encoder: "libx264", pictureOnly: true, allowProxy: true };
  const exported = { quality: "delivery" as const, height, encoder: "libx264", pictureOnly: true };
  // A preview drawn on a copy looks as one drawn on the original, as it does for a clip without effects: they share a key.
  it("never takes a preview section that may be drawn on a copy for an export", () => {
    const key = (timeline: Timeline, format: Parameters<typeof segmentKey>[3]) => segmentKey(project, timeline, range, format);
    for (const timeline of [cut([blur(8)]), cut([], [blur(8)])]) {
      expect(key(timeline, preview)).not.toBe(key(timeline, exported));
      expect(key(timeline, preview)).not.toBe(key(timeline, { ...preview, allowProxy: undefined }));
    }
  });
});
