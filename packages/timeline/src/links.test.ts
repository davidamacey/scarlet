import { describe, expect, it } from "vitest";
import {
  applyOp, applyOps, Clip, clipEnd, diffTimelines, emptyTimeline, findClip, linkedPartners, makeMediaClip, replayOps,
  type MediaClip, type Timeline,
} from "./index.js";

/**
 * V1 holds the camera picture a (cam 0–10 at 0) and b (cam 30–40 at 10); A1 holds the recorder's sound for each, linked
 * to it, from another file that started 2 s earlier (rec 2–12 and 32–42); A2 holds music (0–20), linked to nothing.
 */
function synced(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "a", link: "la", volume: 0 }), makeMediaClip("cam", 30, 40, 10, { id: "b", link: "lb", volume: 0 })];
  tl.tracks[1]!.clips = [makeMediaClip("rec", 2, 12, 0, { id: "a-snd", link: "la" }), makeMediaClip("rec", 32, 42, 10, { id: "b-snd", link: "lb" })];
  tl.tracks.push({ id: "a2", kind: "audio", name: "A2", muted: false, hidden: false, clips: [makeMediaClip("music", 0, 20, 0, { id: "music" })] });
  return tl;
}
const span = (tl: Timeline, id: string) => {
  const c = findClip(tl, id) as MediaClip;
  return [c.timelineIn, clipEnd(c), c.sourceIn, c.sourceOut];
};
/** The camera and recorder sources a moment of the picture plays, which stay 2 s apart while the two are in sync. */
const inSync = (tl: Timeline, picture: string, sound: string) => {
  const p = findClip(tl, picture) as MediaClip, s = findClip(tl, sound) as MediaClip;
  return p.timelineIn === s.timelineIn && clipEnd(p) === clipEnd(s) && s.sourceIn - p.sourceIn === 2;
};

describe("linked clips", () => {
  it("takes a link on any clip and finds each one's partner on the other tracks", () => {
    expect(Clip.parse({ ...makeMediaClip("cam", 0, 1, 0, { id: "x" }), link: "l1" }).link).toBe("l1");
    const tl = synced();
    expect(linkedPartners(tl, findClip(tl, "a")!).map(p => p.clip.id)).toEqual(["a-snd"]);
    expect(linkedPartners(tl, findClip(tl, "music")!)).toEqual([]);
  });

  it("moves, slips, slides and removes the sound with its picture", () => {
    const moved = applyOp(synced(), { op: "moveClip", clipId: "b", timelineIn: 12 });
    expect(span(moved, "b-snd")).toEqual([12, 22, 32, 42]);
    const slipped = applyOp(synced(), { op: "slipClip", clipId: "a-snd", delta: 1 });
    expect(span(slipped, "a")).toEqual([0, 10, 1, 11]);
    expect(inSync(slipped, "a", "a-snd")).toBe(true);
    const slid = applyOp(synced(), { op: "slideClip", clipId: "b", delta: -1 });
    expect(span(slid, "b-snd")).toEqual([9, 19, 32, 42]);
    expect(inSync(slid, "a", "a-snd")).toBe(true);
    const removed = applyOp(synced(), { op: "removeClip", clipId: "a" });
    expect(findClip(removed, "a-snd")).toBeUndefined();
    expect(findClip(removed, "music")).toBeDefined();
  });

  it("rolls the sound's own cut with the picture's", () => {
    const rolled = applyOp(synced(), { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 1 });
    expect(inSync(rolled, "a", "a-snd")).toBe(true);
    expect(inSync(rolled, "b", "b-snd")).toBe(true);
    expect(span(rolled, "b-snd")).toEqual([11, 20, 33, 42]);
  });

  it("splits the sound where the picture splits, pairing the pieces, with ids the edit can be replayed to", () => {
    const split = applyOps(synced(), [
      { op: "splitClip", clipId: "a", at: 4, newClipId: "a2" },
      { op: "moveClip", clipId: "a2", timelineIn: 30 },
    ]);
    expect(span(split, "a-snd")).toEqual([0, 4, 2, 6]);
    expect(span(split, "a2-a-snd")).toEqual([30, 36, 6, 12]);
    expect(span(split, "a")).toEqual([0, 4, 0, 4]);
  });

  it("ripple-trims and extends the sound with the picture, and keeps it when the ripple names only the picture's track", () => {
    const shorter = applyOp(synced(), { op: "rippleTrim", clipId: "a", edge: "tail", delta: -2, trackIds: ["v1"] });
    expect(inSync(shorter, "a", "a-snd")).toBe(true);
    expect(inSync(shorter, "b", "b-snd")).toBe(true);
    expect(span(shorter, "music")).toEqual([0, 20, 0, 20]);
    const longer = applyOp(synced(), { op: "rippleTrim", clipId: "b", edge: "head", delta: -1 });
    expect(span(longer, "b")).toEqual([10, 21, 29, 40]);
    expect(inSync(longer, "b", "b-snd")).toBe(true);
    const cut = applyOp(synced(), { op: "rippleDelete", start: 3, end: 5, trackIds: ["v1"] });
    expect(inSync(cut, "b", "b-snd")).toBe(true);
    expect(span(cut, "music")).toEqual([0, 20, 0, 20]);
  });

  it("leaves clips that share no link alone, and an edit to one linked clip by updateClip to that clip", () => {
    const tl = synced();
    const patched = applyOp(tl, { op: "updateClip", clipId: "a", patch: { opacity: 0.5 } });
    expect(findClip(patched, "a-snd")).toEqual(findClip(tl, "a-snd"));
    const unlinked = applyOps(tl, [{ op: "updateClip", clipId: "a", patch: { link: null } }, { op: "moveClip", clipId: "a", timelineIn: 30 }]);
    expect(span(unlinked, "a-snd")).toEqual([0, 10, 2, 12]);
  });

  it("carries a linked move onto a cut that moved since, and says the link changed in a diff without marking a changed stretch", () => {
    const base = synced();
    const head = applyOp(base, { op: "rippleDelete", start: 1, end: 2 });
    const moved = replayOps(base, [{ op: "slipClip", clipId: "b", delta: 1 }], head);
    expect(inSync(moved, "b", "b-snd")).toBe(true);
    const linked = applyOp(base, { op: "updateClip", clipId: "music", patch: { link: "lm" } });
    const diff = diffTimelines(base, linked);
    expect(diff.clips).toMatchObject([{ type: "modified", fields: ["link"] }]);
    expect(diff.ranges).toEqual([]);
  });
});
