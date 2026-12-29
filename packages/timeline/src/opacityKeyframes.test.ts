import { describe, expect, it } from "vitest";
import {
  Clip, applyOp, changedSpots, emptyTimeline, findClip, makeMediaClip, opacityAt, replayOps, seeThrough,
  type ColorClip, type MediaClip, type Timeline,
} from "./index.js";

/** A picture (cam 0–10 at 0) that fades in over its first 2 s, and a colour card (10–14) that fades out over its last 2. */
function fading(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [
    makeMediaClip("cam", 0, 10, 0, { id: "a", opacityKeyframes: [{ time: 0, opacity: 0, ease: "linear" }, { time: 2, opacity: 1, ease: "linear" }] }),
    Clip.parse({ id: "card", kind: "color", timelineIn: 10, timelineOut: 14, color: "#ffffff",
      opacityKeyframes: [{ time: 2, opacity: 1 }, { time: 4, opacity: 0 }] }),
  ];
  return tl;
}
const keys = (tl: Timeline, id: string) => (findClip(tl, id) as MediaClip | ColorClip).opacityKeyframes?.map(k => [k.time, k.opacity]);

describe("opacity keyframes", () => {
  it("are kept on a picture and a colour, and give the opacity at each moment", () => {
    const tl = fading();
    const a = findClip(tl, "a") as MediaClip, card = findClip(tl, "card") as ColorClip;
    expect(keys(tl, "card")).toEqual([[2, 1], [4, 0]]);
    expect([opacityAt(a, -1), opacityAt(a, 0.5), opacityAt(a, 2), opacityAt(a, 9)]).toEqual([0, 0.25, 1, 1]);
    expect(opacityAt({ ...card, opacity: 0.5 }, 3)).toBe(0.25);
    expect(seeThrough(a)).toBe(true);
    expect(seeThrough({ opacity: 1, opacityKeyframes: [{ time: 0, opacity: 1, ease: "linear" }] })).toBe(false);
  });

  it("stay on the moment they were on when a clip is split or its start is trimmed", () => {
    const split = applyOp(fading(), { op: "splitClip", clipId: "a", at: 1, newClipId: "a2" });
    expect(keys(split, "a2")).toEqual([[-1, 0], [1, 1]]);
    expect(opacityAt(findClip(split, "a2") as MediaClip, 0)).toBe(0.5);
    const card = applyOp(fading(), { op: "splitClip", clipId: "card", at: 13, newClipId: "card2" });
    expect(keys(card, "card2")).toEqual([[-1, 1], [1, 0]]);
    const trimmed = applyOp(fading(), { op: "rippleTrim", clipId: "a", edge: "head", delta: 1 });
    expect(keys(trimmed, "a")).toEqual([[-1, 0], [1, 1]]);
  });

  it("are taken away by updateClip with null, and a change to them is a changed stretch", () => {
    const cleared = applyOp(fading(), { op: "updateClip", clipId: "a", patch: { opacityKeyframes: null } });
    expect(keys(cleared, "a")).toBeUndefined();
    expect(changedSpots(fading(), cleared).map(s => [s.after.start, s.after.end])).toEqual([[0, 10]]);
    const card = applyOp(fading(), { op: "updateClip", clipId: "card", patch: { opacityKeyframes: [{ time: 1, opacity: 0, ease: "linear" }] } });
    expect(changedSpots(fading(), card).map(s => [s.after.start, s.after.end])).toEqual([[10, 14]]);
  });

  it("rebase with the clip onto a version that moved it", () => {
    const base = fading();
    const theirs = applyOp(base, { op: "rippleInsertGap", at: 0, duration: 5 });
    const ops = [{ op: "updateClip" as const, clipId: "a", patch: { opacityKeyframes: [{ time: 1, opacity: 0.5, ease: "linear" as const }] } }];
    const merged = replayOps(base, ops, theirs);
    expect(keys(merged, "a")).toEqual([[1, 0.5]]);
    expect((findClip(merged, "a") as MediaClip).timelineIn).toBe(5);
  });
});
