import { describe, expect, it } from "vitest";
import {
  applyOps, changedSpots, clipEnd, createProject, compoundTimeline, contentHash, diffTimelines, emptyTimeline, findClip, flattened, handoffLosses, makeMediaClip, mergeSave, planPlaybackSegments, planTransitions,
  replayHistoryEdit, replayOps, sameContent, timelineDuration, timelineMediaIds, toEdl, toFcpxml, toOtio, toPremiereXml, Track, usedMedia, WritableTimeline, type HandoffSource, type MediaClip, type Timeline, type TimelineOp,
} from "./index.js";

const ID = "compound_a";
const track = (id: string, kind: "video" | "audio" | "caption", clips: Track["clips"], over: Partial<Track> = {}): Track =>
  Track.parse({ id, kind, name: id.toUpperCase(), clips, ...over });
const clipOf = (tl: Timeline, id: string) => findClip(tl, id) as MediaClip;

/** Two shots that meet at 4 s, a logo over the join, music, and a third shot after them. */
function scene(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks = [
    track("v1", "video", [makeMediaClip("cam", 0, 4, 0, { id: "a" }), makeMediaClip("cam", 10, 14, 4, { id: "b" }), makeMediaClip("cam", 20, 25, 8, { id: "c" })]),
    track("v2", "video", [makeMediaClip("logo", 0, 2, 3, { id: "logo", transform: { x: 0.2, y: 0, scale: 0.4, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } })]),
    track("a1", "audio", [makeMediaClip("song", 0, 13, 0, { id: "song" })], { volume: 0.5 }),
  ];
  return tl;
}
const make = (clipIds: string[], over: Partial<Extract<TimelineOp, { op: "makeCompound" }>> = {}): TimelineOp =>
  ({ op: "makeCompound", clipIds, compoundId: ID, clipId: "group", name: "Opening", ...over });
const made = (clipIds = ["b", "logo", "a"], tl = scene()) => applyOps(tl, [make(clipIds)]);
const inside = (...ops: TimelineOp[]): TimelineOp => ({ op: "editCompound", compoundId: ID, ops });
const shape = (tl: Timeline) => tl.tracks.map(t => [t.id, t.clips.map(c => [c.id, c.timelineIn, clipEnd(c)])]);
/** What plays, without the ids the flattening gives. */
const plays = (tl: Timeline) => flattened(tl).tracks.filter(t => t.clips.length).map(t => t.clips.map(({ id: _id, link: _link, ...clip }) => clip));

describe("making a compound clip", () => {
  it("leaves a timeline without one as it was, hash and all", () => {
    const old = WritableTimeline.parse(scene());
    expect(Object.keys(old)).not.toContain("compounds");
    expect(contentHash(old)).toBe(contentHash(WritableTimeline.parse(JSON.parse(JSON.stringify(scene())))));
    expect(flattened(old)).toBe(old);
  });

  it("puts one clip where the chosen ones were and keeps them inside", () => {
    const tl = made();
    expect(shape(tl)).toEqual([["v1", [["group", 0, 8], ["c", 8, 13]]], ["v2", []], ["a1", [["song", 0, 13]]]]);
    expect(clipOf(tl, "group")).toMatchObject({ kind: "media", mediaId: ID, sourceIn: 0, sourceOut: 8, speed: 1 });
    expect(tl.compounds).toMatchObject([{ id: ID, name: "Opening" }]);
    expect(shape(compoundTimeline(tl, ID)!)).toEqual([["v1", [["a", 0, 4], ["b", 4, 8]]], ["v2", [["logo", 3, 5]]]]);
  });

  it("plays what was there before", () => {
    const before = scene();
    before.tracks[1]!.effects = [{ type: "saturation", params: { value: 0 }, enabled: true }];
    before.tracks[0]!.volume = 0.8;
    expect(plays(made(["a", "b", "logo"], before)).flat()).toEqual(expect.arrayContaining(plays(before).flat().map(clip => expect.objectContaining({ timelineIn: clip.timelineIn }))));
    const [a, b, logo] = flattened(made(["a", "b", "logo"], before)).tracks.flatMap(t => t.clips).filter(c => c.id.startsWith("group/"));
    expect([a, b, logo].map(c => [c!.id, c!.timelineIn, clipEnd(c!)])).toEqual([["group/a", 0, 4], ["group/b", 4, 8], ["group/logo", 3, 5]]);
    expect(changedSpots(before, made(["a", "b", "logo"], before))).toEqual([]);
  });

  it("is cut into the same sections to play as the clips inside it", () => {
    // The player plans them from the saved timeline and the engine from the one it draws: a section only one has is refused.
    const { settings } = createProject("p", {}), before = scene();
    before.tracks[0]!.clips = [makeMediaClip("cam", 0, 3, 0, { id: "a" }), makeMediaClip("cam", 5, 8, 3, { id: "b" }), makeMediaClip("cam", 1, 3, 6, { id: "c" })];
    before.tracks[1]!.clips = [{ ...before.tracks[1]!.clips[0]!, timelineIn: 4 }];
    const tl = made(["b", "c", "logo"], before), sections = planPlaybackSegments({ settings }, tl);
    expect(sections).toEqual(planPlaybackSegments({ settings }, flattened(tl)));
    expect(sections).toEqual(planPlaybackSegments({ settings }, before));
  });

  it("lasts as long as it is on the timeline, shown or not", () => {
    const tl = made(["b", "c"]);
    const longer = applyOps(tl, [{ op: "updateClip", clipId: "group", patch: { sourceOut: 15 } }, { op: "removeClip", clipId: "song" }]);
    expect(timelineDuration(longer)).toBe(19);
    for (const version of [longer, applyOps(longer, [{ op: "updateClip", clipId: "group", patch: { enabled: false } }])]) {
      expect(timelineDuration(flattened(version))).toBe(19);
      expect(flattened(version).compounds).toBeUndefined();
    }
  });

  it("starts at the first clip chosen and takes a clip's linked sound along", () => {
    const tl = scene();
    tl.tracks.push(track("a2", "audio", [makeMediaClip("cam", 10, 14, 4, { id: "b-sound", link: "l" })]));
    Object.assign(clipOf(tl, "b"), { link: "l", volume: 0 });
    const out = made(["b", "c"], tl);
    expect(clipOf(out, "group")).toMatchObject({ timelineIn: 4, sourceOut: 9 });
    expect(shape(compoundTimeline(out, ID)!)).toEqual([["v1", [["b", 0, 4], ["c", 4, 9]]], ["a2", [["b-sound", 0, 4]]]]);
  });

  it("goes on a track of its own where the chosen ones aren't free or change what is on them", () => {
    const tl = scene();
    tl.tracks[0]!.effects = [{ type: "saturation", params: { value: 0 }, enabled: true }];
    const out = made(["a", "b"], tl);
    expect(out.tracks.map(t => t.id)).toEqual(["v1", expect.stringMatching(/^track_/), "v2", "a1"]);
    expect(out.tracks[1]!.clips.map(c => c.id)).toEqual(["group"]);
    expect(changedSpots(tl, out)).toEqual([]);
  });

  it("makes one of sound alone", () => {
    const out = made(["song"]);
    expect(findClip(out, "group")).toBeDefined();
    expect(out.tracks.find(t => t.clips.some(c => c.id === "group"))!.kind).toBe("audio");
    expect(changedSpots(scene(), out)).toEqual([]);
  });

  it.each<[string, (tl: Timeline) => string[], RegExp]>([
    ["a caption", tl => { tl.tracks.push(track("c1", "caption", [{ id: "cap", kind: "caption", enabled: true, timelineIn: 0, timelineOut: 1, text: "Hi" }])); return ["a", "cap"]; }, /caption/i],
    ["a picture left out between two chosen ones", tl => { tl.tracks.splice(1, 0, track("v1b", "video", [makeMediaClip("other", 0, 2, 3, { id: "between" })])); return ["a", "b", "logo"]; }, /between/i],
    ["a transition with a clip left out", tl => { clipOf(tl, "c").transitionIn = { type: "dissolve", duration: 1 } as never; return ["a", "b"]; }, /transition/i],
    ["a clip on a locked track", tl => { tl.tracks[0]!.locked = true; return ["a", "b"]; }, /locked/i],
    ["a solo", tl => { tl.tracks[2]!.solo = true; return ["a", "b"]; }, /solo/i],
    ["no clip", () => ["nothing"], /not found/i],
  ])("refuses %s", (_what, prepare, message) => {
    const tl = scene();
    const ids = prepare(tl);
    expect(() => made(ids, tl)).toThrow(message);
  });
});

describe("taking one apart", () => {
  const back = (tl: Timeline) => applyOps(tl, [{ op: "breakCompound", clipId: "group" }]);

  it("gives back the clips it was made of", () => {
    const out = back(made());
    expect(out.compounds).toBeUndefined();
    expect(contentHash(out)).toBe(contentHash(WritableTimeline.parse(scene())));
  });

  it("gives back only the part that shows, on new tracks where the old ones are taken", () => {
    let tl = applyOps(made(), [{ op: "updateClip", clipId: "group", patch: { sourceIn: 2, sourceOut: 7, timelineIn: 2 } }]);
    tl.tracks[1]!.clips.push(makeMediaClip("logo", 0, 5, 2, { id: "taken" }));
    tl = back(tl);
    expect(clipOf(tl, "a")).toMatchObject({ timelineIn: 2, sourceIn: 2, sourceOut: 4 });
    expect(clipOf(tl, "b")).toMatchObject({ timelineIn: 4, sourceIn: 10, sourceOut: 13 });
    expect(tl.tracks.find(t => t.clips.some(c => c.id === "logo"))!.id).not.toBe("v2");
  });

  it("keeps the definition while another clip plays it, and gives the second set ids of its own", () => {
    let tl = applyOps(made(), [{ op: "splitClip", clipId: "group", at: 4, newClipId: "rest" }]);
    tl = back(tl);
    expect(tl.compounds).toHaveLength(1);
    tl = applyOps(tl, [{ op: "breakCompound", clipId: "rest" }]);
    expect(tl.compounds).toBeUndefined();
    expect(tl.tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.mediaId === "logo").map(c => [c.timelineIn, clipEnd(c)])).toEqual([[3, 4], [4, 5]]);
  });

  it("times a 360° camera inside again when it is retimed", () => {
    const pose = { yaw: 0, pitch: 0, roll: 0, fov: 90 }, tl = scene();
    tl.tracks[0]!.clips[0] = makeMediaClip("cam", 0, 4, 0, { id: "a", sphericalCamera: { ...pose, keyframes: [{ ...pose, time: 0, ease: "linear" }, { ...pose, yaw: 40, time: 4, ease: "linear" }] } });
    const fast = back(applyOps(made(["a", "b", "logo"], tl), [{ op: "updateClip", clipId: "group", patch: { speed: 2 } }]));
    expect(clipOf(fast, "a").sphericalCamera?.keyframes).toMatchObject([{ time: 0, yaw: 0 }, { time: 2, yaw: 40 }]);
  });

  it("keeps a steady speed and refuses one its parts can't have", () => {
    const fast = back(applyOps(made(), [{ op: "updateClip", clipId: "group", patch: { speed: 2 } }]));
    expect(clipOf(fast, "b")).toMatchObject({ timelineIn: 2, speed: 2, sourceIn: 10, sourceOut: 14 });
    for (const patch of [{ reverse: true }, { freezeFrame: true }, { speedKeyframes: [{ time: 0, speed: 1 }, { time: 4, speed: 2 }] }]) {
      expect(() => back(applyOps(made(), [{ op: "updateClip", clipId: "group", patch }]))).toThrow(/apart/);
    }
    expect(() => applyOps(scene(), [{ op: "breakCompound", clipId: "a" }])).toThrow(/compound/);
  });
});

describe("editing inside one", () => {
  it("changes every clip that plays it and nothing else", () => {
    const tl = applyOps(made(), [{ op: "splitClip", clipId: "group", at: 4, newClipId: "rest" }]);
    const out = applyOps(tl, [inside({ op: "removeClip", clipId: "logo" })]);
    expect(out.tracks).toEqual(tl.tracks);
    expect(compoundTimeline(out, ID)!.tracks[1]!.clips).toEqual([]);
    expect(diffTimelines(tl, out).ranges).toMatchObject([{ start: 3, end: 5 }]);
    expect(sameContent(tl, out)).toBe(false);
  });

  it("keeps the clip's length, and what is past the end shows nothing", () => {
    const out = applyOps(made(), [inside({ op: "rippleDelete", start: 0, end: 4 })]);
    expect(clipEnd(clipOf(out, "group"))).toBe(8);
    expect(timelineDuration(compoundTimeline(out, ID)!)).toBe(4);
    expect(flattened(out).tracks.flatMap(t => t.clips).filter(c => c.id.startsWith("group/")).map(clipEnd).sort()).toEqual([1, 4]);
  });

  it("renames it, and leaves the look of the whole video alone", () => {
    expect(applyOps(made(), [inside({ op: "setTimeline", patch: { name: "Titles" } })]).compounds![0]!.name).toBe("Titles");
    expect(() => applyOps(made(), [inside({ op: "setTimeline", patch: { background: "#FFFFFF" } })])).toThrow(/background/);
  });

  it("refuses to empty it, or to put captions or itself inside", () => {
    expect(() => applyOps(made(), [inside(...["a", "b", "logo"].map(clipId => ({ op: "removeClip" as const, clipId })))])).toThrow(/empty/);
    expect(() => applyOps(made(), [inside({ op: "addTrack", track: track("c1", "caption", []) })])).toThrow(/caption/i);
    expect(() => applyOps(made(), [inside({ op: "addClip", trackId: "v2", clip: makeMediaClip(ID, 0, 1, 0, { id: "self" }) })])).toThrow(/itself/);
    expect(() => applyOps(made(), [inside(inside({ op: "removeClip", clipId: "a" }))])).toThrow();
    expect(() => applyOps(made(), [{ op: "editCompound", compoundId: "compound_x", ops: [] }])).toThrow(/not found/);
  });

  it("holds others three deep and no deeper, and never itself through another", () => {
    let tl = made();
    const ids = [ID, "compound_b", "compound_c"];
    for (const [i, compoundId] of ids.slice(1).entries()) tl = applyOps(tl, [make([i ? `g${i - 1}` : "group"], { compoundId, clipId: `g${i}` })]);
    expect(flattened(tl).tracks.flatMap(t => t.clips).map(c => c.id)).toContain("g1/g0/group/logo");
    expect(() => applyOps(tl, [make(["g1"], { compoundId: "compound_d", clipId: "g3" })])).toThrow(/deep/);
    expect(() => applyOps(tl, [inside({ op: "addClip", trackId: "v2", clip: makeMediaClip("compound_c", 0, 1, 0, { id: "loop" }) })])).toThrow(/itself/);
  });

  it("refuses a clip whose compound isn't there, and two of one id", () => {
    const tl = made();
    expect(() => WritableTimeline.parse({ ...tl, compounds: undefined })).toThrow(/compound/);
    expect(() => WritableTimeline.parse({ ...tl, compounds: [...tl.compounds!, ...tl.compounds!] })).toThrow(/compound/);
  });
});

describe("another editor's files", () => {
  const project = { ...createProject("p"), id: "project", media: ["cam", "logo", "song"].map(id => ({ id, kind: id === "song" ? "audio" : "video", name: `${id}.mp4`, path: `media/${id}.mp4`,
    duration: 60, fps: 30, hasAudio: true, width: 1920, height: 1080 })) as never };
  const sources = new Map<string, HandoffSource>(["cam", "logo", "song"].map(id => [id, { url: `file:///m/${id}.mp4`, fileName: `${id}.mp4`, hasVideo: id !== "song", hasAudio: true, duration: 60, rate: { num: 30, den: 1 } }]));
  const framed: TimelineOp = { op: "updateClip", clipId: "group", patch: { transform: { scale: 0.5 }, videoFadeIn: 1 } };

  it.each<[string, (tl: Timeline) => string]>([
    ["EDL", tl => toEdl(project, tl, sources)], ["Final Cut XML", tl => toFcpxml(project, tl, sources)], ["Premiere XML", tl => toPremiereXml(project, tl, sources)],
    ["OTIO", tl => JSON.stringify(toOtio(project, tl, { sources }), null, 1).replaceAll(/v1\/group\/|group\//g, "")],
  ])("writes the same %s as before one was made", (_name, write) => {
    // The logo's own track is left empty, and OTIO would list it too.
    expect(write(applyOps(made(), [{ op: "removeTrack", trackId: "v2" }]))).toBe(write(scene()));
  });

  it("says what is left out", () => {
    expect(handoffLosses(project, made(), sources).map(l => l.what)).toContain("Compound clip “Opening”: written as the clips inside it");
    const set = applyOps(made(), [framed]);
    expect(handoffLosses(project, set, sources).map(l => l.what)).toContain("Compound clip “Opening”: written as the clips inside it, without its framing, fades");
    expect(toEdl(project, set, sources)).toContain("* NOT IN THIS EDL: Compound clip “Opening”: written as the clips inside it, without its framing, fades");
    const back = applyOps(made(), [{ op: "updateClip", clipId: "group", patch: { reverse: true } }]);
    expect(handoffLosses(project, back, sources).map(l => l.what)).toContain("Compound clip “Opening”: it plays backwards, so it is left out");
    expect(toEdl(project, back, sources)).not.toContain("logo.mp4");
    expect(usedMedia(project, made()).map(m => m.id).sort()).toEqual(["cam", "logo", "song"]);
  });
});

describe("two edits at once", () => {
  const at = (tl: Timeline, version: string): Timeline => ({ ...tl, version });
  const quiet = (clipId: string): TimelineOp => ({ op: "updateClip", clipId, patch: { volume: 0.2 } });

  it("keeps a change inside and one beside it, and two inside", () => {
    const base = at(made(), "1");
    const inner = at(applyOps(base, [inside(quiet("a"))]), "2");
    for (const [other, reads] of [
      [quiet("song"), (tl: Timeline) => clipOf(tl, "song").volume], [inside(quiet("b")), (tl: Timeline) => clipOf(compoundTimeline(tl, ID)!, "b").volume],
    ] as const) {
      const merged = mergeSave(base, inner, at(applyOps(base, [other]), "3"))!;
      expect(reads(merged)).toBe(0.2);
      expect(clipOf(compoundTimeline(merged, ID)!, "a").volume).toBe(0.2);
    }
    expect(mergeSave(base, inner, at(applyOps(base, [inside({ ...quiet("a"), patch: { volume: 0.7 } } as TimelineOp)]), "3"))).toBeNull();
  });

  it("takes back an edit inside from under a later one", () => {
    const base = at(made(), "1"), inner = at(applyOps(base, [inside(quiet("a"))]), "2"), later = at(applyOps(inner, [quiet("song")]), "3");
    const undone = replayHistoryEdit(inner, base, later, null, 30);
    expect(clipOf(compoundTimeline(undone, ID)!, "a").volume).toBe(1);
    expect(clipOf(undone, "song").volume).toBe(0.2);
  });

  it("carries an edit inside onto a version where the inside was cut", () => {
    const base = made(), cut = applyOps(base, [inside({ op: "rippleDelete", start: 0, end: 1 })]);
    const out = replayOps(base, [inside({ op: "splitClip", clipId: "b", at: 6, newClipId: "b2" })], cut);
    expect(clipOf(compoundTimeline(out, ID)!, "b2")).toMatchObject({ timelineIn: 5, sourceIn: 12 });
    expect(() => replayOps(base, [inside(quiet("a"))], applyOps(base, [{ op: "breakCompound", clipId: "group" }]))).toThrow(/no longer/);
  });

  it("follows footage into a compound clip made meanwhile", () => {
    const base = scene();
    expect(clipOf(replayOps(base, [{ op: "splitClip", clipId: "song", at: 5, newClipId: "song2" }], made()), "song2").timelineIn).toBe(5);
  });
});

describe("what plays", () => {
  const set = (patch: Record<string, unknown>) => flattened(applyOps(made(), [{ op: "updateClip", clipId: "group", patch }]));
  const ids = (tl: Timeline) => tl.tracks.flatMap(t => t.clips.map(c => `${t.kind[0]}:${c.id}`));

  it("lays its clips in where nothing is set on it, level included", () => {
    const quiet = set({ volume: 0.5, label: "Mine" });
    expect(ids(quiet)).toEqual(["v:c", "v:group/a", "v:group/b", "v:group/logo", "a:song"]);
    expect(quiet.compounds).toBeUndefined();
    expect((quiet.tracks[1]!.clips[0] as MediaClip).volume).toBe(0.5);
    // Turned off it plays nothing, and still takes its place.
    expect(ids(set({ enabled: false }))).toEqual(["v:group", "v:c", "a:song"]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["moved", { transform: { x: 0.1 } }], ["faded", { videoFadeIn: 1 }], ["see-through", { opacity: 0.5 }], ["blended", { blendMode: "screen" }],
    ["graded", { effects: [{ type: "saturation", params: { value: 0 } }] }], ["masked", { mask: { shape: "circle" } }],
  ])("keeps one whose picture is %s, and lays only its sound in", (_what, patch) => {
    const tl = set(patch);
    expect(ids(tl)).toEqual(["v:group", "v:c", "a:group/a", "a:group/b", "a:group/logo", "a:song"]);
    expect((tl.tracks[0]!.clips[0] as MediaClip).volume).toBe(0);
    expect(tl.compounds).toHaveLength(1);
  });

  it("keeps one whose sound is set, and lays only its picture in", () => {
    const tl = set({ audioFadeIn: 1 });
    expect(ids(tl)).toEqual(["v:c", "v:group/a", "v:group/b", "v:group/logo", "a:group~sound", "a:song"]);
    expect(tl.tracks[1]!.muted && tl.tracks[2]!.muted).toBe(true);
  });

  it("keeps one that is retimed whole", () => {
    for (const patch of [{ speed: 2 }, { reverse: true }]) expect(ids(set(patch))).toEqual(["v:group", "v:c", "a:group~sound", "a:song"]);
    expect(ids(set({ freezeFrame: true }))).toEqual(["v:group", "v:c", "a:song"]);
  });

  it("keeps one trimmed through a fade inside, and lays in one trimmed through a plain clip", () => {
    const trim = { op: "updateClip", clipId: "group", patch: { sourceIn: 1, timelineIn: 1 } } as const;
    expect(ids(flattened(applyOps(made(), [trim])))).toContain("v:group/a");
    const faded = applyOps(made(), [inside({ op: "updateClip", clipId: "a", patch: { videoFadeIn: 2 } }), trim]);
    expect(ids(flattened(faded))).toContain("v:group");
  });

  it("keeps one in a transition, whose footage is as long as its inside", () => {
    let tl = applyOps(made(), [{ op: "updateClip", clipId: "group", patch: { sourceOut: 6 } }, { op: "moveClip", clipId: "c", timelineIn: 6 }]);
    tl = applyOps(tl, [{ op: "updateClip", clipId: "c", patch: { transitionIn: { type: "dissolve", duration: 1 } } }]);
    expect(ids(flattened(tl))).toContain("v:group");
    expect(planTransitions(tl, new Map([["cam", { kind: "video", duration: 60 }]]), 30).joins[0]).toMatchObject({ start: 5.5, end: 6.5 });
  });

  it("names every file it plays", () => {
    expect([...timelineMediaIds(made())].sort()).toEqual(["cam", "logo", "song"]);
    expect([...timelineMediaIds(applyOps(made(), [{ op: "removeClip", clipId: "group" }]))].sort()).toEqual(["cam", "song"]);
  });
});
