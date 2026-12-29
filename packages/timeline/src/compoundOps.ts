/** The edits that make a compound clip, change what is inside it and take it apart (`compoundClips.ts`). */
import { COMPOUND_PREFIX, compoundIssue, compoundsPlayed, compoundTimeline, findCompound, isCompoundClip } from "./compoundClips.js";
import { laidIn } from "./compoundPlay.js";
import { newId, sameJson } from "./ids.js";
import { linkedPartners } from "./links.js";
import { MEET, OpError, shiftClip, sortClips, type TimelineOp } from "./ops.js";
import { clipEnd, findClipLocation, meets, pictureOrder, uniqueId } from "./time.js";
import { MediaClip, type Clip, type Timeline, type Track } from "./timelineSchema.js";

type Make = Extract<TimelineOp, { op: "makeCompound" }>;
type Break = Extract<TimelineOp, { op: "breakCompound" }>;
type Edit = Extract<TimelineOp, { op: "editCompound" }>;

const together = (a: Clip, b: Clip) => a.timelineIn < clipEnd(b) - MEET && clipEnd(a) > b.timelineIn + MEET;
const isFree = (track: Track, clip: Clip) => !track.clips.some(other => other !== clip && together(other, clip));

/** What a track does to its clips. Two that agree in it show and play a clip alike. */
const does = ({ kind, muted, hidden, volume, pan, effects }: Track) => [kind, muted, hidden, volume ?? 1, pan ?? 0, effects ?? []];
const doesNothing = (track: Track) => sameJson(does(track), [track.kind, false, false, 1, 0, []]);

function checked(tl: Timeline, op: TimelineOp): Timeline {
  const issue = compoundIssue(tl);
  if (issue) throw new OpError(issue, op);
  return tl;
}

/** Between which tracks a clip that takes the place of the chosen ones goes, or nothing when a picture left out lies among them. */
function placeAmong(tl: Timeline, chosen: ReadonlySet<Clip>): { over: number; under: number } | undefined {
  const pictures = tl.tracks.flatMap((track, index) => track.kind === "video" ? pictureOrder(track.clips).map(clip => ({ clip, index })) : []);
  let over = -1, under = tl.tracks.length;
  for (const [at, { clip, index }] of pictures.entries()) {
    if (chosen.has(clip)) continue;
    const meetsAt = (from: number, to: number) => pictures.slice(from, to).some(p => chosen.has(p.clip) && together(p.clip, clip));
    // A chosen picture lies over it, so it goes under the new clip, and the other way round.
    if (meetsAt(at + 1, pictures.length)) over = Math.max(over, index);
    if (meetsAt(0, at)) under = Math.min(under, index);
  }
  return over < under ? { over, under } : undefined;
}

export function makeCompound(tl: Timeline, op: Make): Timeline {
  const chosen = new Set<Clip>();
  for (const id of op.clipIds) {
    const found = findClipLocation(tl, id);
    if (!found) throw new OpError(`clip ${id} not found`, op);
    if (found.track.kind === "caption") throw new OpError("Captions can't go in a compound clip: leave them out.", op);
    chosen.add(found.clip);
    for (const { clip } of linkedPartners(tl, found.clip)) if (clip.kind !== "caption") chosen.add(clip);
  }
  const from = tl.tracks.filter(track => track.clips.some(clip => chosen.has(clip)));
  if (from.some(track => track.locked)) throw new OpError("A chosen clip is on a locked track: unlock it first.", op);
  if (tl.tracks.some(track => track.solo)) throw new OpError("Turn solo off first: a compound clip keeps what each track plays.", op);
  for (const track of from) for (const clip of track.clips) {
    if (clip.kind !== "media" || !clip.transitionIn) continue;
    const before = track.clips.filter(c => c !== clip && meets(clipEnd(c), clip.timelineIn));
    if (before.some(c => chosen.has(c) !== chosen.has(clip))) {
      throw new OpError("A transition joins a chosen clip to one left out: choose both, or take the transition off.", op);
    }
  }
  const place = placeAmong(tl, chosen);
  if (!place) throw new OpError("A picture you left out lies between the chosen ones: choose it too, or move it.", op);

  const start = Math.min(...[...chosen].map(c => c.timelineIn)), end = Math.max(...[...chosen].map(clipEnd));
  const id = op.compoundId ?? newId(COMPOUND_PREFIX.slice(0, -1));
  if (findCompound(tl, id)) throw new OpError(`compound clip ${id} already exists`, op);
  const kind = from.some(track => track.kind === "video") ? "video" : "audio";
  const tracks = from.map(({ locked: _locked, solo: _solo, ...track }) => ({
    ...track, clips: track.clips.filter(clip => chosen.has(clip)).map(clip => shiftClip(clip, -start)),
  }));
  tl.compounds = [...tl.compounds ?? [], { id, name: op.name ?? "Compound clip", tracks, markers: [] }];
  for (const track of from) track.clips = track.clips.filter(clip => !chosen.has(clip));
  const clip = MediaClip.parse({ id: op.clipId ?? newId("clip"), kind: "media", mediaId: id, timelineIn: start, sourceIn: 0, sourceOut: end - start });
  if (findClipLocation(tl, clip.id)) throw new OpError(`clip ${clip.id} already exists`, op);

  const among = (index: number) => kind === "audio" || (index > place.over && index < place.under);
  let host = tl.tracks.find((track, index) => from.includes(track) && track.kind === kind && among(index) && doesNothing(track) && isFree(track, clip));
  if (!host) {
    const lowest = tl.tracks.findIndex(track => from.includes(track) && track.kind === kind);
    host = { id: op.trackId ?? newId("track"), kind, name: op.name ?? "Compound clip", muted: false, hidden: false, clips: [] };
    if (tl.tracks.some(track => track.id === host!.id)) throw new OpError(`track ${host.id} already exists`, op);
    tl.tracks.splice(kind === "audio" ? lowest + 1 : Math.min(place.under, Math.max(place.over, lowest) + 1), 0, host);
  }
  host.clips.push(clip);
  sortClips(host);
  return checked(tl, op);
}

export function breakCompound(tl: Timeline, op: Break): Timeline {
  const found = findClipLocation(tl, op.clipId);
  if (!found) throw new OpError(`clip ${op.clipId} not found`, op);
  const { clip, track: host } = found;
  if (!isCompoundClip(clip)) throw new OpError("That clip isn't a compound clip.", op);
  const compound = findCompound(tl, clip.mediaId);
  if (!compound) throw new OpError(`compound clip ${clip.mediaId} not found`, op);
  if (clip.reverse || clip.freezeFrame || clip.speedKeyframes?.length) {
    throw new OpError("It can't be taken apart while it plays backwards, holds a frame or changes speed: set it to one speed first.", op);
  }
  const chosen = new Set<Clip>([clip]);
  const place = placeAmong(tl, chosen) ?? { over: -1, under: tl.tracks.length };
  host.clips.splice(found.index, 1);

  const taken = new Set(tl.tracks.flatMap(track => track.clips.map(c => c.id)));
  const renamed = new Map<string, string>();
  const pieces = laidIn(compound.tracks, clip).filter(track => track.clips.length > 0 && (host.kind === "video" || track.clips.some(c => c.kind === "media"))).map((track): Track => {
    const { id, name, kind, clips } = track, audio = host.kind === "audio";
    // What the clip's own track does, on top of what theirs does.
    const effects = [...track.effects ?? [], ...host.effects ?? []], volume = (track.volume ?? 1) * (host.volume ?? 1);
    const pan = Math.max(-1, Math.min(1, (track.pan ?? 0) + (host.pan ?? 0)));
    return {
      id, name, kind: audio ? "audio" : kind, muted: track.muted || host.muted, hidden: track.hidden || host.hidden,
      ...(volume !== 1 && { volume }), ...(pan && { pan }), ...(effects.length && { effects }),
      clips: clips.filter(c => !audio || c.kind === "media").map(c => {
        const next = uniqueId(c.id, taken);
        taken.add(next);
        renamed.set(c.id, next);
        return { ...c, id: next };
      }),
    };
  });

  // Back on the tracks they came from where every one of them is free there, does the same and keeps their order.
  let last = -1;
  const homes = pieces.map(piece => {
    const index = tl.tracks.findIndex(track => track.id === piece.id), home = tl.tracks[index];
    if (!home || home.locked || !sameJson(does(home), does(piece)) || !piece.clips.every(c => isFree(home, c))) return undefined;
    if (piece.kind !== "video") return home;
    if (index <= last || index <= place.over || index >= place.under) return undefined;
    last = index;
    return home;
  });
  const back = pieces.every((piece, i) => piece.kind !== "video" || homes[i]);
  const added: Track[] = [];
  for (const [i, piece] of pieces.entries()) {
    const home = piece.kind !== "video" || back ? homes[i] : undefined;
    if (home) {
      home.clips.push(...piece.clips);
      sortClips(home);
    } else added.push({ ...piece, id: uniqueId(piece.id, new Set([...tl.tracks, ...added].map(track => track.id))) });
  }
  tl.tracks.splice(tl.tracks.indexOf(host) + 1, 0, ...added);
  const markers = new Set(tl.markers.map(m => m.id)), at = (time: number) => clip.timelineIn + (time - clip.sourceIn) / clip.speed;
  for (const marker of compound.markers) {
    if (marker.time < clip.sourceIn - MEET || marker.time > clip.sourceOut + MEET) continue;
    tl.markers.push({ ...marker, id: uniqueId(marker.id, markers), time: at(marker.time), ...(marker.end !== undefined && { end: at(Math.min(marker.end, clip.sourceOut)) }) });
  }
  tl.markers.sort((a, b) => a.time - b.time);
  return withoutUnused(tl, clip.mediaId);
}

/** Drop a definition that no clip plays any more, and those that only it played. */
function withoutUnused(tl: Timeline, id: string): Timeline {
  const inUse = (tracks: readonly Track[]) => tracks.some(track => track.clips.some(c => isCompoundClip(c) && c.mediaId === id));
  if (inUse(tl.tracks) || tl.compounds?.some(c => c.id !== id && inUse(c.tracks))) return tl;
  const gone = findCompound(tl, id)!;
  tl.compounds = tl.compounds!.filter(c => c !== gone);
  for (const inner of compoundsPlayed(tl, gone.tracks)) if (findCompound(tl, inner.id)) withoutUnused(tl, inner.id);
  if (!tl.compounds.length) delete tl.compounds;
  return tl;
}

export function editCompound(tl: Timeline, op: Edit, apply: (inside: Timeline, step: TimelineOp) => Timeline): Timeline {
  let inside = compoundTimeline(tl, op.compoundId);
  if (!inside) throw new OpError(`compound clip ${op.compoundId} not found`, op);
  for (const step of op.ops) {
    if (step.op === "setTimeline" && Object.keys(step.patch).some(key => key !== "name")) {
      throw new OpError(`Only the name of a compound clip can be set, not ${Object.keys(step.patch).filter(key => key !== "name").join(", ")}: that is the whole video's.`, op);
    }
    if (step.op === "editCompound" && step.compoundId === op.compoundId) throw new OpError("A compound clip is edited once at a time.", op);
    inside = apply(inside, step);
  }
  if (!inside.tracks.some(track => track.clips.length)) throw new OpError("That would leave the compound clip empty: delete the clip itself instead.", op);
  const { name, tracks, markers } = inside;
  tl.compounds = (inside.compounds ?? []).map(c => c.id === op.compoundId ? { id: c.id, name, tracks, markers } : c);
  return checked(tl, op);
}
