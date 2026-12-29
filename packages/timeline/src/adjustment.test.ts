import { describe, expect, it } from "vitest";
import {
  adjustCut, applyOp, applyOps, AdjustmentClip, changedSpots, changesUnder, createProject, emptyTimeline, findClip, fromOtio, handoffLosses, makeMediaClip, mapStagedCut, planTransitions,
  putBackCut, putBackPassages, toEdl, toFcpxml, toOtio, toPremiereXml, WritableTimeline,
  type HandoffSource, type Timeline, type TimelineOp,
} from "./index.js";

const FPS = 30;
const saturation = { type: "saturation", params: { value: 1.4 } };
const adjustment = (from: number, to: number, over: Partial<AdjustmentClip> = {}): AdjustmentClip =>
  AdjustmentClip.parse({ id: "grade", kind: "adjustment", timelineIn: from, timelineOut: to, effects: [saturation], ...over });

/** Two shots that meet at 4 s, a picture over them, and an adjustment clip above both. */
function graded(over: Partial<AdjustmentClip> = {}, from = 1, to = 9): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks = [
    { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [
      makeMediaClip("cam", 0, 4, 0, { id: "a" }), makeMediaClip("cam", 10, 18, 4, { id: "b" })] },
    { id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [] },
    { id: "v3", kind: "video", name: "Look", muted: false, hidden: false, clips: [adjustment(from, to, over)] },
  ];
  return tl;
}
const laid = (tl: Timeline) => tl.tracks[2]!.clips as AdjustmentClip[];
const spans = (tl: Timeline) => laid(tl).map(c => [c.id, c.timelineIn, c.timelineOut]);
const key = (time: number, opacity: number) => ({ time, opacity, ease: "linear" as const });
const moving = { ...saturation, keyframes: { value: [{ time: 1, value: 1, ease: "linear" as const }, { time: 7, value: 2, ease: "linear" as const }] } };

function project() {
  const made = createProject("p");
  made.id = "project";
  made.media = [{ id: "cam", kind: "video", name: "cam.mp4", path: "media/cam.mp4", duration: 60, fps: FPS, hasAudio: true, width: 1920, height: 1080 } as never];
  return made;
}
const sources = new Map<string, HandoffSource>([["cam", { url: "file:///m/cam.mp4", fileName: "cam.mp4", hasVideo: true, hasAudio: true, duration: 60, rate: { num: 30, den: 1 } }]]);

describe("an adjustment clip", () => {
  it("is a clip of its own kind, at full strength unless told otherwise, and old timelines still parse", () => {
    expect(adjustment(1, 9)).toMatchObject({ kind: "adjustment", enabled: true, opacity: 1, effects: [{ type: "saturation", enabled: true }] });
    const old = graded();
    old.tracks[2]!.clips = [];
    expect(WritableTimeline.parse(JSON.parse(JSON.stringify(old)))).toEqual(old);
    expect(WritableTimeline.parse(JSON.parse(JSON.stringify(graded())))).toEqual(graded());
  });

  it.each([
    { type: "chromaKey", params: {} }, { type: "stabilize", params: {} }, { type: "fromLog", params: {} }, { type: "eq", params: {} },
    { type: "grade", params: { mask: { shape: "ellipse", keyframes: [{ time: 0 }, { time: 1 }] } } },
  ])("refuses an effect that needs a recording: $type", effect => {
    expect(AdjustmentClip.safeParse({ ...adjustment(1, 9), effects: [effect] }).success).toBe(false);
    expect(() => applyOp(graded(), { op: "updateClip", clipId: "grade", patch: { effects: [effect] } })).toThrow();
  });

  it("goes on picture tracks only", () => {
    const tl = graded();
    tl.tracks.push({ id: "a1", kind: "audio", name: "A1", muted: false, hidden: false, clips: [] }, { id: "c1", kind: "caption", name: "C1", muted: false, hidden: false, clips: [] });
    const clip = { ...adjustment(2, 3), id: "new" };
    expect(findClip(applyOp(tl, { op: "addClip", trackId: "v2", clip }), "new")).toEqual(clip);
    for (const trackId of ["a1", "c1"]) expect(() => applyOp(tl, { op: "addClip", trackId, clip })).toThrow(/cannot go on/);
  });

  it("splits into two whose moves go on as they were", () => {
    const tl = applyOp(graded({ effects: [moving as never], opacityKeyframes: [key(0, 0), key(8, 1)] }), { op: "splitClip", clipId: "grade", at: 4, newClipId: "later" });
    expect(spans(tl)).toEqual([["grade", 1, 4], ["later", 4, 9]]);
    expect(laid(tl)[1]!.opacityKeyframes!.map(k => k.time)).toEqual([-3, 5]);
    expect(laid(tl)[1]!.effects[0]!.keyframes!.value!.map(k => k.time)).toEqual([-2, 4]);
  });
});

describe("an adjustment clip across an edit", () => {
  const cut: TimelineOp = { op: "rippleDelete", start: 3, end: 5 };
  const keyed = { effects: [moving as never], opacityKeyframes: [key(0, 0), key(3, 0.5), key(8, 1)] };

  it("stays one clip through a cut, shorter by what came out, with its moves on the pictures they were on", () => {
    const tl = applyOp(graded(keyed), cut);
    expect(spans(tl)).toEqual([["grade", 1, 7]]);
    expect(laid(tl)[0]!.opacityKeyframes).toEqual([key(0, 0), key(2, 0.5), key(6, 1)]);
    expect(laid(tl)[0]!.effects[0]!.keyframes!.value!.map(k => k.time)).toEqual([1, 5]);
  });

  it("stays one clip through several cuts at once, as one after another", () => {
    const cuts: TimelineOp[] = [{ op: "rippleDelete", start: 8, end: 10 }, cut, { op: "rippleDelete", start: 0.5, end: 1.5 }];
    const once = applyOps(graded(keyed), cuts), each = cuts.reduce((tl, op) => applyOp(tl, op), graded(keyed));
    expect(spans(once)).toEqual([["grade", 0.5, 5]]);
    expect(laid(once)).toEqual(laid(each));
  });

  it("covers a gap opened under it, and what is put there", () => {
    const tl = applyOp(graded(keyed), { op: "rippleInsertGap", at: 4, duration: 2 });
    expect(spans(tl)).toEqual([["grade", 1, 11]]);
    expect(laid(tl)[0]!.opacityKeyframes!.map(k => k.time)).toEqual([0, 5, 10]);
    const put = applyOp(graded(), { op: "insertClip", trackId: "v1", clip: makeMediaClip("cam", 30, 32, 4, { id: "in" }) });
    expect(spans(put)).toEqual([["grade", 1, 11]]);
  });

  it("makes way for a clip put into it on its own track", () => {
    const clip = makeMediaClip("cam", 30, 32, 4, { id: "in" });
    for (const [op, ends] of [["insertClip", 11], ["overwriteClip", 9]] as const) {
      const tl = applyOp(graded(), { op, trackId: "v3", clip });
      expect(spans(tl).map(s => s.slice(1))).toEqual([[1, 4], [4, undefined], [6, ends]]);
    }
  });

  it("comes back as it was when the cut is put back", () => {
    const base = graded({ opacityKeyframes: [key(0, 0), key(1, 0.5), key(8, 1)] }), head = applyOp(base, cut), original = { timeline: base, start: 3 };
    for (const back of [putBackCut(head, 3, 2, FPS, original), putBackPassages(head, [{ base, removed: { start: 3, end: 5 }, at: 3 }], FPS).timeline]) {
      expect(back && spans(back)).toEqual([["grade", 1, 9]]);
      expect(laid(back!)[0]!.opacityKeyframes!.map(k => k.time)).toEqual([0, 1, 8]);
    }
  });

  it.each([[-0.5, 0, 6.5], [0, 0.5, 6.5], [0.5, 0, 7.5], [0, -0.5, 7.5], [-0.5, -0.5, 7]])("follows a cut whose edges are dragged %f and %f", (start, end, to) => {
    const base = graded({ opacityKeyframes: [key(0, 0), key(1, 0.5), key(8, 1)] });
    const dragged = adjustCut(applyOp(base, { op: "rippleDelete", start: 5, end: 7 }), 5, 2, start, end, FPS, undefined, { original: { timeline: base, start: 5 } });
    expect(dragged && spans(dragged)).toEqual([["grade", 1, to]]);
    expect(laid(dragged!)[0]!.opacityKeyframes!.map(k => k.time)).toEqual([0, 1, to - 1]);
  });

  it("has no transition: a picture's dissolve beside it is not one out of it", () => {
    const tl = graded();
    tl.tracks[1]!.clips = [adjustment(1, 4), makeMediaClip("cam", 30, 34, 4, { id: "c", transitionIn: { type: "dissolve", duration: 1, direction: "left" } })];
    tl.tracks[2]!.clips = [];
    const media = new Map([["cam", { kind: "video", duration: 60 }]]) as never;
    const { joins } = planTransitions(tl, media, FPS);
    expect(joins).toHaveLength(1);
    expect(joins[0]).not.toHaveProperty("outgoingClipId");
    expect(joins[0]).toMatchObject({ start: 4, end: 4 });
  });
});

describe("a review of an adjustment clip", () => {
  const spots = (a: Timeline, b: Timeline) => changedSpots(a, b, { fps: FPS }).map(s => [s.after.start, s.after.end]);
  const strength = (opacity: number) => ({ opacityKeyframes: [key(0, 0), key(8, opacity)] });

  it("is where the clip changed, and not where a cut before it moved it", () => {
    expect(spots(graded(strength(1)), graded(strength(0.5)))).toEqual([[1, 9]]);
    const before = graded(strength(1), 6, 9), after = applyOp(before, { op: "rippleDelete", start: 1, end: 2 });
    expect(spots(before, after)).toEqual(spots(graded({}, 6, 9), applyOp(graded({}, 6, 9), { op: "rippleDelete", start: 1, end: 2 })));
  });

  it("leaves a waiting cut under it as it was: a look laid over footage takes none of it away", () => {
    const from = graded(), head = applyOp(from, { op: "addClip", trackId: "v1", clip: { ...adjustment(4.5, 8), id: "on-it" } });
    expect(mapStagedCut(from, head, { start: 5, end: 6 }, FPS)).toEqual({ kind: "exact", range: { start: 5, end: 6 } });
  });
});

describe("an adjustment clip in another editor's files", () => {
  const plain = () => { const tl = graded(); tl.tracks[2]!.clips = []; return tl; };
  const both = () => graded({ label: "Warm", effects: [saturation, { type: "blur", params: { radius: 4 } }] as never });

  it("is left out of every file, whose pictures stay as they are without it", () => {
    expect(toFcpxml(project(), both(), sources)).toEqual(toFcpxml(project(), plain(), sources));
    expect(JSON.stringify(toOtio(project(), both(), { sources }))).toEqual(JSON.stringify(toOtio(project(), plain(), { sources })));
    expect(toPremiereXml(project(), both(), sources)).toEqual(toPremiereXml(project(), plain(), sources));
    const events = (tl: Timeline) => toEdl(project(), tl, sources).split("\n").filter(line => !line.includes("NOT IN THIS EDL"));
    expect(events(both())).toEqual(events(plain()));
  });

  it("does not take a layer from the pictures on its own track", () => {
    const beside = (on: boolean) => { const tl = plain(); if (on) tl.tracks[0]!.clips.push(adjustment(1, 9)); return tl; };
    expect(toFcpxml(project(), beside(true), sources)).toEqual(toFcpxml(project(), beside(false), sources));
    expect(JSON.stringify(toOtio(project(), beside(true), { sources }))).toEqual(JSON.stringify(toOtio(project(), beside(false), { sources })));
  });

  it("is listed as left out, with what it did", () => {
    const lost = (tl: Timeline) => handoffLosses(project(), tl, sources).filter(l => /adjustment/i.test(l.what));
    expect(lost(both())).toEqual([{ at: 1, what: expect.stringMatching(/“Warm”.*Saturation.*Blur/) }]);
    expect(lost(plain())).toEqual([]);
    expect(lost(graded({ enabled: false }))).toEqual([]);
    expect(toEdl(project(), both(), sources)).toMatch(/NOT IN THIS EDL: adjustment clip/);
  });

  it("comes back over the same pictures when a timeline edited elsewhere is brought in", () => {
    const base = graded(keyedLook);
    expect(laid(fromOtio(toOtio(project(), base, { sources }), project(), base))).toEqual(laid(base));
    // The other editor took 3–4 s out of the first shot, and left its empty track behind.
    const shorter = applyOp(base, { op: "rippleDelete", start: 3, end: 4 });
    const otio = toOtio(project(), shorter, { sources }) as { tracks: { children: Array<{ metadata: { scarlet: { id?: string } } }> } };
    otio.tracks.children = otio.tracks.children.filter(t => !["v2", "v3"].includes(t.metadata.scarlet.id!));
    const back = fromOtio(otio, project(), base);
    const clips = back.tracks.filter(t => t.kind === "video").at(-1)!.clips;
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ id: "grade", kind: "adjustment", timelineIn: 1, timelineOut: 8 });
  });
  const keyedLook = { opacityKeyframes: [key(0, 0), key(1, 1)] };
});

describe("an adjustment clip that moves, masks or blends what is under it", () => {
  const at = (time: number, scale: number, centerX: number) => ({ time, ease: "linear" as const, transform: { scale }, mask: { centerX } });
  const framed = { effects: [], transform: { scale: 1.5, x: 0.1, rotation: 5, cropTop: 0.1 } as never, mask: { shape: "circle", radius: 0.4 } as never,
    keyframes: [at(0, 1, 0.2), at(1, 1.5, 0.5), at(8, 2, 0.8)], blendMode: "screen" as const };

  it("keeps all of it, and takes it off again", () => {
    const tl = graded(framed);
    expect(WritableTimeline.parse(JSON.parse(JSON.stringify(tl)))).toEqual(tl);
    expect(laid(tl)[0]).toMatchObject({ transform: { scale: 1.5, x: 0.1, y: 0, rotation: 5, cropTop: 0.1 }, mask: { shape: "circle", radius: 0.4 }, blendMode: "screen" });
    const off = laid(applyOp(tl, { op: "updateClip", clipId: "grade", patch: { mask: null, keyframes: null, blendMode: null } }))[0]!;
    expect([off.mask, off.keyframes, off.blendMode]).toEqual([undefined, undefined, undefined]);
  });

  it.each(["shadow", "borderWidth", "cornerRadius", "flipX"])("refuses what dresses a layer, since it has none: %s", field => {
    expect(() => applyOp(graded(), { op: "updateClip", clipId: "grade", patch: { transform: { [field]: field === "shadow" || field === "flipX" ? true : 0.2 } } })).toThrow(/nrecognized/);
  });

  it("changes the picture by what it does, not by where or how much", () => {
    const does = (over: object) => changesUnder(adjustment(0, 1, { effects: [], ...over }));
    expect([does({}), does({ mask: framed.mask }), does({ keyframes: [{ time: 0, mask: { centerX: 0.2 } }] }), does({ transform: { scale: 1 } }), does({ blendMode: "normal" }),
      does({ ...framed, opacity: 0 }), does({ effects: [{ ...saturation, enabled: false }] })]).toEqual(Array(7).fill(false));
    expect([does({ effects: [saturation] }), does({ transform: { rotation: 3 } }), does({ keyframes: [{ time: 0, transform: { scale: 2 } }] }), does({ blendMode: "add" })]).toEqual(Array(4).fill(true));
  });

  it("keeps its moves on the pictures they were on through a trim, a split, a cut, a gap and back", () => {
    const times = (tl: Timeline) => laid(tl).map(c => c.keyframes!.map(k => k.time));
    const tl = graded(framed);
    expect(times(applyOp(tl, { op: "splitClip", clipId: "grade", at: 4, newClipId: "later" }))).toEqual([[0, 1, 8], [-3, -2, 5]]);
    const cut = applyOp(tl, { op: "rippleDelete", start: 3, end: 5 });
    expect(times(cut)).toEqual([[0, 1, 6]]);
    expect(times(putBackCut(cut, 3, 2, FPS, { timeline: tl, start: 3 })!)).toEqual([[0, 1, 8]]);
    expect(times(applyOp(tl, { op: "rippleInsertGap", at: 5, duration: 2 }))).toEqual([[0, 1, 10]]);
  });

  it("is a change where it is set, and is named in a hand-off", () => {
    const spots = (tl: Timeline) => changedSpots(graded(), tl, { fps: FPS }).map(s => [s.after.start, s.after.end]);
    const move = applyOp(graded(), { op: "updateClip", clipId: "grade", patch: { transform: { scale: 2 } } });
    expect(spots(move)).toEqual([[1, 9]]);
    expect(spots(applyOp(graded(), { op: "updateClip", clipId: "grade", patch: { blendMode: "add" } }))).toEqual([[1, 9]]);
    expect(handoffLosses(project(), graded(framed), sources).map(l => l.what).join("\n")).toMatch(/Adjustment clip \(.*transform.*mask.*screen blend.*\)/);
    expect(laid(fromOtio(toOtio(project(), graded(framed), { sources }), project(), graded(framed)))).toEqual(laid(graded(framed)));
  });
});
