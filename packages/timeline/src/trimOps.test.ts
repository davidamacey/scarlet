import { describe, expect, it } from "vitest";
import {
  applyOp, applyOps, clipEnd, diffTimelines, emptyTimeline, findClip, makeMediaClip, ProposedOp, replayOps, TimelineOp,
  type CaptionClip, type MediaClip, type Timeline,
} from "./index.js";

const caption = (id: string, start: number, end: number): CaptionClip => ({ id, kind: "caption", enabled: true, timelineIn: start, timelineOut: end, text: id });

/** V1 holds a (cam 0–10 at 0) and b (cam 30–40 at 10), A1 holds music (0–20 at 0), and a marker sits at 15. */
function cut(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "a" }), makeMediaClip("cam", 30, 40, 10, { id: "b" })];
  tl.tracks[1]!.clips = [makeMediaClip("music", 0, 20, 0, { id: "music" })];
  tl.markers = [{ id: "m", time: 15, kind: "note", text: "m", resolved: false }];
  return tl;
}
const media = (tl: Timeline, id: string) => findClip(tl, id) as MediaClip;
const spans = (tl: Timeline, track: number) => tl.tracks[track]!.clips.map(c =>
  [c.id, c.timelineIn, clipEnd(c), ...(c.kind === "media" ? [c.sourceIn, c.sourceOut] : [])]);

describe("op shapes", () => {
  it("parses each trim op as stored and as proposed", () => {
    const ops = [
      { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 0.5 },
      { op: "slipClip", clipId: "b", delta: -1 },
      { op: "slideClip", clipId: "b", delta: 2 },
      { op: "rippleTrim", clipId: "a", edge: "tail", delta: -1.5, trackIds: ["v1"] },
      { op: "insertClip", trackId: "v1", clip: makeMediaClip("cam", 50, 53, 10, { id: "ins" }) },
      { op: "overwriteClip", trackId: "v1", clip: makeMediaClip("cam", 50, 53, 10, { id: "ow" }) },
    ];
    for (const op of ops) {
      expect(TimelineOp.parse(op).op).toBe(op.op);
      expect(ProposedOp.parse(op).op).toBe(op.op);
    }
    expect(TimelineOp.safeParse({ op: "rippleTrim", clipId: "a", edge: "middle", delta: 1 }).success).toBe(false);
  });
});

describe("rollEdit", () => {
  it("moves the cut later or earlier with the runtime and everything else as it was", () => {
    const later = applyOp(cut(), { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 2 });
    expect(spans(later, 0)).toEqual([["a", 0, 12, 0, 12], ["b", 12, 20, 32, 40]]);
    expect(spans(later, 1)).toEqual(spans(cut(), 1));
    const earlier = applyOp(cut(), { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: -3 });
    expect(spans(earlier, 0)).toEqual([["a", 0, 7, 0, 7], ["b", 7, 20, 27, 40]]);
  });

  it("keeps a centred crossfade's overlap as the cut moves", () => {
    const tl = cut();
    tl.tracks[1]!.clips = [
      makeMediaClip("cam", 0, 10.5, 0, { id: "x", audioFadeOut: 1 }),
      makeMediaClip("cam", 29.5, 40, 9.5, { id: "y", audioFadeIn: 1 }),
    ];
    const rolled = applyOp(tl, { op: "rollEdit", leftClipId: "x", rightClipId: "y", delta: 1 });
    expect(spans(rolled, 1)).toEqual([["x", 0, 11.5, 0, 11.5], ["y", 10.5, 20, 30.5, 40]]);
  });

  it("refuses a roll past the footage, past a clip's end, or between clips that don't meet", () => {
    const tl = cut();
    tl.tracks[0]!.clips[1] = makeMediaClip("cam", 0.5, 10.5, 10, { id: "b" });
    expect(() => applyOp(tl, { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: -1 })).toThrow("clip b needs 0.500 s more footage");
    expect(() => applyOp(cut(), { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 10 })).toThrow("clip b would have no length left");
    expect(() => applyOp(cut(), { op: "rollEdit", leftClipId: "b", rightClipId: "a", delta: 1 })).toThrow("no cut between them");
    expect(() => applyOp(cut(), { op: "rollEdit", leftClipId: "a", rightClipId: "music", delta: 1 })).toThrow("different tracks");
  });
});

describe("slipClip", () => {
  it("plays other footage in the same place and length", () => {
    const slipped = applyOp(cut(), { op: "slipClip", clipId: "b", delta: -4 });
    expect(spans(slipped, 0)).toEqual([["a", 0, 10, 0, 10], ["b", 10, 20, 26, 36]]);
  });

  it.each([{ speed: 1 }, { speed: 2 }, { speed: 1, reverse: true }])("keeps a 360° camera on what it shows, as updating the clip does (%o)", over => {
    const tl = cut(), pose = { pitch: 0, roll: 0, fov: 90, ease: "linear" as const };
    tl.tracks[0]!.clips = [makeMediaClip("sphere", 10, 20, 0, { id: "a", ...over,
      sphericalCamera: { yaw: 0, pitch: 0, roll: 0, fov: 90, keyframes: [{ ...pose, time: 0, yaw: 0 }, { ...pose, time: 4, yaw: 40 }] } })];
    const slipped = applyOp(tl, { op: "slipClip", clipId: "a", delta: 2 });
    expect(slipped.tracks[0]!.clips).toEqual(applyOp(tl, { op: "updateClip", clipId: "a", patch: { sourceIn: 12, sourceOut: 22 } }).tracks[0]!.clips);
    expect(slipped.tracks[0]!.clips[0]).not.toMatchObject({ sphericalCamera: { keyframes: [{ time: 0 }, { time: 4 }] } });
  });

  it("refuses footage before the recording starts, and clips that hold no footage", () => {
    expect(() => applyOp(cut(), { op: "slipClip", clipId: "a", delta: -1 })).toThrow("needs 1.000 s more footage");
    const tl = cut();
    tl.tracks.push({ id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [caption("line", 2, 4)] });
    expect(() => applyOp(tl, { op: "slipClip", clipId: "line", delta: 1 })).toThrow("only footage slips");
  });
});

describe("slideClip", () => {
  const three = () => {
    const tl = cut();
    tl.tracks[0]!.clips.push(makeMediaClip("cam", 60, 70, 20, { id: "c" }));
    return tl;
  };

  it("moves a clip between its neighbours, which give and take the time", () => {
    const slid = applyOp(three(), { op: "slideClip", clipId: "b", delta: 2 });
    expect(spans(slid, 0)).toEqual([["a", 0, 12, 0, 12], ["b", 12, 22, 30, 40], ["c", 22, 30, 62, 70]]);
    const back = applyOp(three(), { op: "slideClip", clipId: "b", delta: -1 });
    expect(spans(back, 0)).toEqual([["a", 0, 9, 0, 9], ["b", 9, 19, 30, 40], ["c", 19, 30, 59, 70]]);
  });

  it("moves into a free gap and refuses to cover another clip", () => {
    const tl = cut();
    tl.tracks[0]!.clips.push(makeMediaClip("cam", 60, 65, 25, { id: "c" }));
    const slid = applyOp(tl, { op: "slideClip", clipId: "b", delta: 3 });
    expect(spans(slid, 0)).toEqual([["a", 0, 13, 0, 13], ["b", 13, 23, 30, 40], ["c", 25, 30, 60, 65]]);
    expect(() => applyOp(tl, { op: "slideClip", clipId: "b", delta: 6 })).toThrow("clip b would slide over clip c");
    expect(() => applyOp(tl, { op: "slideClip", clipId: "a", delta: -1 })).toThrow("before the start of the video");
  });
});

describe("rippleTrim", () => {
  it("takes the trimmed stretch out of every track, closing up after it", () => {
    const shorter = applyOp(cut(), { op: "rippleTrim", clipId: "a", edge: "tail", delta: -2 });
    expect(spans(shorter, 0)).toEqual([["a", 0, 8, 0, 8], ["b", 8, 18, 30, 40]]);
    expect(shorter.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[0, 8], [8, 18]]);
    expect(shorter.markers[0]!.time).toBe(13);
    const head = applyOp(cut(), { op: "rippleTrim", clipId: "b", edge: "head", delta: 2 });
    expect(spans(head, 0)).toEqual([["a", 0, 10, 0, 10], ["b", 10, 18, 32, 40]]);
  });

  it("lengthens a clip and pushes what follows later, opening a gap in the other tracks", () => {
    const longer = applyOp(cut(), { op: "rippleTrim", clipId: "a", edge: "tail", delta: 2 });
    expect(spans(longer, 0)).toEqual([["a", 0, 12, 0, 12], ["b", 12, 22, 30, 40]]);
    expect(longer.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[0, 10], [12, 22]]);
    expect(longer.markers[0]!.time).toBe(17);
    const head = applyOp(cut(), { op: "rippleTrim", clipId: "b", edge: "head", delta: -3 });
    expect(spans(head, 0)).toEqual([["a", 0, 10, 0, 10], ["b", 10, 23, 27, 40]]);
  });

  it("ripples only the tracks it names, which must hold the clip", () => {
    const one = applyOp(cut(), { op: "rippleTrim", clipId: "a", edge: "tail", delta: -2, trackIds: ["v1"] });
    expect(spans(one, 0)).toEqual([["a", 0, 8, 0, 8], ["b", 8, 18, 30, 40]]);
    expect(spans(one, 1)).toEqual(spans(cut(), 1));
    expect(() => applyOp(cut(), { op: "rippleTrim", clipId: "a", edge: "tail", delta: -2, trackIds: ["a1"] })).toThrow("must include track v1");
    expect(() => applyOp(cut(), { op: "rippleTrim", clipId: "a", edge: "head", delta: -1 })).toThrow("needs 1.000 s more footage");
    expect(() => applyOp(cut(), { op: "rippleTrim", clipId: "a", edge: "tail", delta: -10 })).toThrow("no length left");
  });
});

describe("three-point edits", () => {
  const shot = (id: string) => makeMediaClip("cam", 50, 53, 10, { id });

  it("inserts a clip, pushing everything after its start later on every track", () => {
    const tl = applyOp(cut(), { op: "insertClip", trackId: "v1", clip: shot("ins") });
    expect(spans(tl, 0)).toEqual([["a", 0, 10, 0, 10], ["ins", 10, 13, 50, 53], ["b", 13, 23, 30, 40]]);
    expect(tl.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[0, 10], [13, 23]]);
    expect(tl.markers[0]!.time).toBe(18);
    const inside = applyOp(cut(), { op: "insertClip", trackId: "v1", clip: makeMediaClip("cam", 50, 53, 4, { id: "ins" }), trackIds: ["v1"] });
    expect(spans(inside, 0).map(s => s.slice(0, 3))).toEqual([["a", 0, 4], ["ins", 4, 7], [expect.any(String), 7, 13], ["b", 13, 23]]);
    expect(spans(inside, 1)).toEqual(spans(cut(), 1));
  });

  it("overwrites what plays on its track, trimming or splitting it, with nothing moving", () => {
    const tl = applyOp(cut(), { op: "overwriteClip", trackId: "v1", clip: makeMediaClip("cam", 50, 54, 8, { id: "ow" }) });
    expect(spans(tl, 0)).toEqual([["a", 0, 8, 0, 8], ["ow", 8, 12, 50, 54], ["b", 12, 20, 32, 40]]);
    expect(spans(tl, 1)).toEqual(spans(cut(), 1));
    const within = applyOp(cut(), { op: "overwriteClip", trackId: "v1", clip: makeMediaClip("cam", 50, 52, 3, { id: "ow" }) });
    expect(spans(within, 0).map(s => s.slice(0, 3))).toEqual([["a", 0, 3], ["ow", 3, 5], [expect.any(String), 5, 10], ["b", 10, 20]]);
  });

  it("refuses a clip that is already there or doesn't fit the track", () => {
    expect(() => applyOp(cut(), { op: "insertClip", trackId: "v1", clip: makeMediaClip("cam", 0, 1, 0, { id: "a" }) })).toThrow("clip a already exists");
    const tl = cut();
    tl.tracks.push({ id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [] });
    expect(() => applyOp(tl, { op: "overwriteClip", trackId: "cap", clip: shot("x") })).toThrow("cannot go on caption track");
  });
});

describe("merging with other edits", () => {
  /** An intro (cam 100–104) before a and b, and another edit that took 1–3 out of every track since the trims were asked for. */
  const withIntro = () => {
    const tl = cut();
    tl.tracks[0]!.clips = [makeMediaClip("cam", 100, 104, 0, { id: "intro" }), makeMediaClip("cam", 0, 10, 4, { id: "a" }), makeMediaClip("cam", 30, 40, 14, { id: "b" })];
    tl.tracks[1]!.clips = [makeMediaClip("music", 0, 24, 0, { id: "music" })];
    return tl;
  };
  const cutSince = () => applyOp(withIntro(), { op: "rippleDelete", start: 1, end: 3 });

  it("carries each trim onto a cut that moved, by the same amount", () => {
    const base = withIntro(), head = cutSince();
    const rolled = replayOps(base, [{ op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 1 }], head);
    expect(spans(rolled, 0).filter(([id]) => id === "a" || id === "b")).toEqual([["a", 2, 13, 0, 11], ["b", 13, 22, 31, 40]]);
    const slip: TimelineOp = { op: "slipClip", clipId: "b", delta: 2 };
    expect(replayOps(base, [slip], head)).toEqual(applyOp(head, slip));
    const trimmed = replayOps(base, [{ op: "rippleTrim", clipId: "b", edge: "tail", delta: -3 }], head);
    expect(clipEnd(findClip(trimmed, "b")!)).toBe(19);
    expect(media(trimmed, "b").sourceOut).toBe(37);
  });

  it("places an insert and an overwrite where their footage moved", () => {
    const base = withIntro();
    const inserted = replayOps(base, [{ op: "insertClip", trackId: "v1", clip: makeMediaClip("cam", 50, 53, 14, { id: "ins" }) }], cutSince());
    expect(findClip(inserted, "ins")!.timelineIn).toBe(12);
    expect(findClip(inserted, "b")!.timelineIn).toBe(15);
    const over = replayOps(base, [{ op: "overwriteClip", trackId: "v1", clip: makeMediaClip("cam", 50, 52, 16, { id: "ow" }) }], cutSince());
    expect(findClip(over, "ow")!.timelineIn).toBe(14);
  });

  it("refuses a trim of a clip whose footage changed since", () => {
    const base = cut();
    const head = applyOp(base, { op: "updateClip", clipId: "b", patch: { sourceIn: 31 } });
    expect(() => replayOps(base, [{ op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 1 }], head)).toThrow("the footage under clip b changed since");
    expect(() => replayOps(base, [{ op: "slipClip", clipId: "b", delta: 1 }], head)).toThrow("the footage under clip b changed since");
  });

  it("refuses a slide whose neighbours changed since", () => {
    const base = cut();
    base.tracks[0]!.clips.push(makeMediaClip("cam", 60, 70, 20, { id: "c" }));
    const head = applyOp(base, { op: "removeClip", clipId: "c" });
    expect(() => replayOps(base, [{ op: "slideClip", clipId: "b", delta: 1 }], head)).toThrow("the clips beside clip b changed since");
  });
});

describe("diffs", () => {
  it("reports each trim as the clip fields it changed, around the place it changed", () => {
    const base = cut();
    const rolled = diffTimelines(base, applyOp(base, { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 1 }));
    expect(rolled.clips.map(c => c.type === "modified" ? [c.after.id, c.fields.sort()] : c.type)).toEqual([["a", ["sourceOut"]], ["b", ["sourceIn", "timelineIn"]]]);
    expect(rolled.ranges).toEqual([{ start: 10, end: 11 }]);
    const slipped = diffTimelines(base, applyOp(base, { op: "slipClip", clipId: "b", delta: 1 }));
    expect(slipped.ranges).toEqual([{ start: 10, end: 20 }]);
    expect(slipped.durationAfter).toBe(slipped.durationBefore);
  });
});

it("applies a batch of trims in order as one at a time does", () => {
  const ops: TimelineOp[] = [
    { op: "rollEdit", leftClipId: "a", rightClipId: "b", delta: 1 },
    { op: "slipClip", clipId: "b", delta: -2 },
    { op: "rippleTrim", clipId: "b", edge: "tail", delta: -1 },
  ];
  expect(applyOps(cut(), ops)).toEqual(ops.reduce(applyOp, cut()));
});
