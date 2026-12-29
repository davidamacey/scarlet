import { describe, expect, it } from "vitest";
import {
  applyOp, applyOps, asHeard, changedSpots, diffTimelines, emptyTimeline, makeMediaClip, makeTrack, replayOps, Track,
  trackHeard, UpdateTrackOp, type MediaClip, type Timeline,
} from "./index.js";

/** V1 holds the take (0–10), A1 music (0–10), and A2 a voice-over (2–6). */
function mix(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "take" })];
  tl.tracks[1]!.clips = [makeMediaClip("music", 0, 10, 0, { id: "music", volume: 0.5 })];
  tl.tracks.push({ ...makeTrack("audio", "A2", "a2"), clips: [makeMediaClip("vo", 0, 4, 2, { id: "vo" })] });
  return tl;
}
const update = (trackId: string, patch: UpdateTrackOp["patch"]) => ({ op: "updateTrack" as const, trackId, patch });

describe("track fields", () => {
  it("takes lock, solo, level and pan, and refuses a level over +24 dB or a pan past either side", () => {
    expect(Track.parse({ ...makeTrack("audio", "A1", "a1"), locked: true, solo: true, volume: 2, pan: -0.5 })).toMatchObject({ locked: true, solo: true, volume: 2, pan: -0.5 });
    expect(Track.safeParse({ ...makeTrack("audio", "A1", "a1"), volume: 20 }).success).toBe(false);
    expect(Track.safeParse({ ...makeTrack("audio", "A1", "a1"), pan: 1.5 }).success).toBe(false);
    expect(UpdateTrackOp.parse(update("a1", { solo: true, volume: 0.5, pan: 1 })).patch).toEqual({ solo: true, volume: 0.5, pan: 1 });
  });
});

describe("solo, level and pan as heard", () => {
  it("leaves a timeline that sets none of them as it is", () => {
    const tl = mix();
    expect(asHeard(tl)).toBe(tl);
  });

  it("mutes every track but the soloed ones while any is soloed", () => {
    const tl = applyOp(mix(), update("a2", { solo: true }));
    expect(tl.tracks.map(t => trackHeard(t, tl.tracks))).toEqual([false, false, true]);
    expect(asHeard(tl).tracks.map(t => t.muted)).toEqual([true, true, false]);
    const muted = applyOps(mix(), [update("a2", { solo: true, muted: true }), update("a1", { solo: true })]);
    expect(asHeard(muted).tracks.map(t => t.muted)).toEqual([true, false, true]);
  });

  it("turns a track's level into its clips' volume and its pan into a pan after its own effects", () => {
    const tl = applyOp(mix(), update("a1", { volume: 0.5, pan: -0.25, effects: [{ type: "eq", params: {}, enabled: true }] }));
    const heard = asHeard(tl).tracks[1]!;
    expect((heard.clips[0] as MediaClip).volume).toBe(0.25);
    expect(heard.effects).toEqual([{ type: "eq", params: {}, enabled: true }, { type: "pan", params: { value: -0.25 }, enabled: true }]);
    expect(heard).not.toHaveProperty("volume");
    expect(asHeard(tl).tracks[0]).toEqual(tl.tracks[0]);
  });

  it("marks where the sound changed when a track is soloed or its level moves", () => {
    const base = mix();
    expect(changedSpots(base, applyOp(base, update("a2", { solo: true })), { fps: 30 }).map(s => s.after))
      .toEqual([{ start: 0, end: 10 }]);
    expect(changedSpots(base, applyOp(base, update("a2", { volume: 0.5 })), { fps: 30 }).map(s => s.after))
      .toEqual([{ start: 2, end: 6 }]);
    expect(changedSpots(base, applyOp(base, update("a2", { pan: 0.5 })), { fps: 30 }).map(s => s.after))
      .toEqual([{ start: 2, end: 6 }]);
    expect(diffTimelines(base, applyOp(base, update("a2", { solo: true }))).tracks).toEqual([{ type: "trackModified", trackId: "a2", fields: ["solo"] }]);
  });
});

describe("track lock", () => {
  const locked = () => applyOp(mix(), update("a1", { locked: true }));

  it("refuses any edit that would change, move or remove a locked track's clips", () => {
    const tl = locked();
    expect(() => applyOp(tl, { op: "updateClip", clipId: "music", patch: { volume: 1 } })).toThrow("track a1 is locked");
    expect(() => applyOp(tl, { op: "removeClip", clipId: "music" })).toThrow("track a1 is locked");
    expect(() => applyOp(tl, { op: "addClip", trackId: "a1", clip: makeMediaClip("music", 0, 1, 12, { id: "more" }) })).toThrow("track a1 is locked");
    expect(() => applyOp(tl, { op: "moveClip", clipId: "vo", timelineIn: 0, trackId: "a1" })).toThrow("track a1 is locked");
    expect(() => applyOp(tl, { op: "rippleDelete", start: 1, end: 2 })).toThrow("track a1 is locked");
    expect(() => applyOps(tl, [{ op: "rippleDelete", start: 8, end: 9 }, { op: "rippleDelete", start: 1, end: 2 }])).toThrow("track a1 is locked");
    expect(() => applyOp(tl, { op: "rippleTrim", clipId: "take", edge: "tail", delta: -1 })).toThrow("track a1 is locked");
    expect(() => applyOp(tl, update("a1", { effects: [{ type: "eq", params: {}, enabled: true }] }))).toThrow("track a1 is locked");
    expect(() => applyOp(tl, { op: "removeTrack", trackId: "a1" })).toThrow("track a1 is locked");
  });

  it("lets edits that leave it alone through, and its mix and lock still change", () => {
    const tl = locked();
    const cut = applyOp(tl, { op: "rippleDelete", start: 1, end: 2, trackIds: ["v1", "a2"] });
    expect(cut.tracks[1]!.clips).toEqual(tl.tracks[1]!.clips);
    const mixed = applyOps(tl, [update("a1", { muted: true, solo: false, volume: 0.5, pan: 0.2, name: "Music" }), update("a1", { locked: false })]);
    expect(mixed.tracks[1]).toMatchObject({ muted: true, volume: 0.5, pan: 0.2, name: "Music", locked: false });
    expect(applyOp(mixed, { op: "removeClip", clipId: "music" }).tracks[1]!.clips).toEqual([]);
  });

  it("refuses an edit made before the lock when it is replayed onto the locked track", () => {
    const base = mix();
    expect(() => replayOps(base, [{ op: "updateClip", clipId: "music", patch: { volume: 1 } }], locked())).toThrow("track a1 is locked");
  });
});
