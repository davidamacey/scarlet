import { describe, expect, it } from "vitest";
import { ZodError } from "zod/v3";
import {
  applyOp, applyOps, emptyTimeline, findClip, makeMediaClip, SubjectMask, type MediaClip, type Timeline,
} from "./index.js";
import { HistoryConflict, mergeFields } from "./mergeItems.js";

const mask = { mediaId: "mask-1", sourceStart: 4, use: "effects", invert: true, feather: 0.01, grow: -0.02 } as const;

/** A picture (cam 5–15 at 0) that wears the mask of its subject. */
function masked(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 5, 15, 0, { id: "a", subjectMask: { ...mask } })];
  return tl;
}
const worn = (tl: Timeline, id = "a") => (findClip(tl, id) as MediaClip).subjectMask;
const patched = (tl: Timeline, patch: Record<string, unknown>) => applyOp(tl, { op: "updateClip", clipId: "a", patch });

describe("a clip's subject mask", () => {
  it("is kept whole, and cuts the subject out unless told otherwise", () => {
    expect(worn(patched(masked(), { volume: 0.5 }))).toEqual(mask);
    expect(worn(patched(masked(), { subjectMask: { mediaId: "mask-2", sourceStart: 0 } })))
      .toEqual({ mediaId: "mask-2", sourceStart: 0, use: "cutout", invert: false, feather: 0, grow: 0 });
  });

  it.each([
    { mediaId: "" }, { sourceStart: Number.NaN }, { use: "blur" }, { feather: -0.01 }, { feather: 0.2 }, { grow: 0.1 }, { grow: -0.1 },
    { grow: Number.NaN },
  ])("refuses %j", wrong => {
    expect(SubjectMask.safeParse({ ...mask, ...wrong }).success).toBe(false);
    expect(() => patched(masked(), { subjectMask: { ...mask, ...wrong } })).toThrow(ZodError);
  });

  it("comes off with null", () => {
    expect(findClip(patched(masked(), { subjectMask: null }), "a")).not.toHaveProperty("subjectMask");
  });

  it("stays on the source: a split, a trim and a slip leave its start where it was", () => {
    const split = applyOps(masked(), [{ op: "splitClip", clipId: "a", at: 4, newClipId: "b" }]);
    expect([worn(split), worn(split, "b")]).toEqual([mask, mask]);
    expect(worn(patched(masked(), { sourceIn: 7, sourceOut: 12, timelineIn: 2 }))).toEqual(mask);
  });

  it("goes when the clip plays another file, unless the edit brings that file's own", () => {
    expect(findClip(patched(masked(), { mediaId: "take-2" }), "a")).not.toHaveProperty("subjectMask");
    expect(worn(patched(masked(), { mediaId: "cam", volume: 0.5 }))).toEqual(mask);
    const own = { ...mask, mediaId: "mask-2", sourceStart: 1 };
    expect(worn(patched(masked(), { mediaId: "take-2", subjectMask: own }))).toEqual(own);
    // A copy of a later part of the file: the mask starts before the copy does.
    const later = { ...mask, sourceStart: -1.5 };
    expect(worn(patched(masked(), { mediaId: "copy", sourceIn: 0, sourceOut: 10, subjectMask: later }))).toEqual(later);
  });

  it("is not put on by one edit while another swaps the file", () => {
    const base = makeMediaClip("cam", 5, 15, 0, { id: "a" });
    const followed = { ...base, subjectMask: { ...mask } }, swapped = { ...base, mediaId: "take-2" };
    expect(() => mergeFields(base, followed, swapped, "a")).toThrow(HistoryConflict);
    expect(() => mergeFields(base, swapped, followed, "a")).toThrow(HistoryConflict);
    expect(mergeFields(base, followed, { ...base, volume: 0.5 }, "a")).toEqual({ ...followed, volume: 0.5 });
  });
});
