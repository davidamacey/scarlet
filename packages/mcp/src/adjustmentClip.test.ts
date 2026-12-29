import { expect, it } from "vitest";
import { AdjustmentClip, createProject, makeMediaClip, makeTrack, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { summarizeTimeline } from "./analysis.js";
import { pictureAlone } from "./clip-framing.js";
import { findEmptySideShifts } from "./framing-plan.js";
import type { FramingResult } from "./framing.js";
import { pictureEntranceReader } from "./picture-entrance.js";
import { unreadOpFields, validateOps } from "./timeline-validation.js";

const look = (more: object = {}) => AdjustmentClip.parse({ id: "look", kind: "adjustment", timelineIn: 0, timelineOut: 10,
  effects: [{ type: "grade", params: {} }, { type: "vignette", params: { amount: 0.3 } }], ...more });
const cam = (id: string, sourceIn: number, at: number) => makeMediaClip("cam", sourceIn, sourceIn + 5, at, { id });
const media: MediaAsset[] = [{ id: "cam", kind: "video", name: "cam", path: "cam.mp4", duration: 60, width: 1920, height: 1080, fps: 30, hasAlpha: false, hasAudio: true } as MediaAsset];
const timeline = (over?: AdjustmentClip): Timeline => {
  const project = createProject("Graded");
  return { version: "v", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [], tracks: [
    { ...makeTrack("video", "Video", "v1"), clips: [cam("a", 0, 0), cam("b", 20, 5)] },
    { ...makeTrack("video", "Look", "v2"), clips: over ? [over] : [] },
  ] };
};

it("names the effects and the strength of an adjustment clip", () => {
  const line = (clip: AdjustmentClip) => summarizeTimeline(timeline(clip), 30).split("\n").find(l => l.includes("look"))!;
  expect(line(look())).toMatch(/adjustment effects grade,vignette$/);
  expect(line(look({ opacity: 0.4, enabled: false }))).toMatch(/effects grade,vignette opacity 0.4 \(disabled\)$/);
  expect(line(look({ effects: [], transform: { scale: 1.5, x: 0.1 }, mask: { shape: "circle" }, blendMode: "screen", keyframes: [{ time: 0, transform: { scale: 1 } }] })))
    .toMatch(/adjustment effects none framed scale 1\.5 x 0\.1 mask circle moves 1 keys blend screen$/);
});

it("keeps the look over the picture it is laid on, and counts it as nothing laid over", () => {
  expect(pictureAlone(timeline(look()), media, 2, { width: 1920, height: 1080 })).toBeUndefined();
});

it("doesn't take a look for something beside a shifted speaker", () => {
  const plan = { frames: [{ at: 1, settles: 1, holds: 3 }] } as unknown as FramingResult;
  const found = (clip?: AdjustmentClip) => findEmptySideShifts(timeline(clip), "cam", "v1", [{ at: 1, align: "left" } as never], plan).map(s => s.kind);
  expect(found()).toEqual(["none"]);
  expect(found(look())).toEqual(["none"]);
});

it("still finds the cut under it", () => {
  const read = pictureEntranceReader(timeline(look()), media, 30);
  const side = { out: { clipId: "a" }, in: { clipId: "b" } } as Parameters<typeof read>[0];
  expect(read(side, [{ text: "Hello", start: 20.5, end: 20.8 }] as never)).toMatchObject({ pictureAt: 5 });
});

it("takes one from the assistant, and says what it can't carry", () => {
  const add = (more: object) => [{ op: "addClip", trackId: "v2", clip: { id: "look", kind: "adjustment", timelineIn: 0, timelineOut: 10, effects: [], ...more } }];
  expect(validateOps(add({ effects: [{ type: "grade", params: {} }] }))).toMatchObject({ ok: true });
  expect(validateOps(add({ effects: [{ type: "chromaKey", params: {} }] }))).toMatchObject({ ok: false, error: expect.stringMatching(/adjustment clip can't carry chromaKey/) });
  const all = add({ blendMode: "screen", transform: { scale: 2 }, mask: { shape: "circle" }, keyframes: [{ time: 0, transform: { scale: 1 } }] }), whole = validateOps(all);
  expect(whole.ok && unreadOpFields(all, whole.ops)).toEqual([]);
  expect(validateOps(add({ transform: { scale: 2, shadow: true } }))).toMatchObject({ ok: false, error: expect.stringMatching(/shadow/) });
  const given = add({ volume: 2 }), read = validateOps(given);
  expect(read.ok && unreadOpFields(given, read.ops).join(" ")).toMatch(/volume/);
});
