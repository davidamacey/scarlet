/**
 * Linked clips: one shot on several tracks, such as a picture and the sound recorded with it on an audio track, that
 * clip edits keep together. Clips share a `link` id; a clip's partner on another track is the clip there with the same
 * id that plays alongside it the longest, so the pieces a cut leaves on every track pair up again by themselves.
 */
import type { Clip, Timeline, Track } from "./timelineSchema.js";
import { clipEnd, findClipLocation, meets } from "./time.js";
import { MEET, shiftClip, sortClips, type PieceId, type TimelineOp } from "./ops.js";
import { playsInto, withHeadAt, withTailAt } from "./trimOps.js";

/** The clips linked to `clip`: on each other track, the one with its link that plays alongside it the longest. */
export function linkedPartners(tl: Timeline, clip: Clip): Array<{ track: Track; clip: Clip }> {
  if (!clip.link) return [];
  const out: Array<{ track: Track; clip: Clip }> = [];
  for (const track of tl.tracks) {
    let best: Clip | undefined, most = MEET;
    for (const other of track.clips) {
      if (other === clip || other.link !== clip.link) continue;
      const together = Math.min(clipEnd(clip), clipEnd(other)) - Math.max(clip.timelineIn, other.timelineIn);
      if (together > most) [best, most] = [other, together];
    }
    if (best && !track.clips.includes(clip)) out.push({ track, clip: best });
  }
  return out;
}

const hasLinks = (tl: Timeline) => tl.tracks.some(track => track.clips.some(clip => clip.link));

/** The tracks a ripple on `trackIds` must take along: those of the partners of every clip it cuts or moves on them. */
function withPartnerTracks(tl: Timeline, trackIds: readonly string[], from: number): string[] {
  const ids = new Set(trackIds);
  for (const track of tl.tracks) {
    if (!trackIds.includes(track.id)) continue;
    for (const clip of track.clips) {
      if (clipEnd(clip) <= from + MEET) continue;
      for (const partner of linkedPartners(tl, clip)) ids.add(partner.track.id);
    }
  }
  return [...ids];
}

function put(tl: Timeline, id: string, next: (clip: Clip) => Clip) {
  const found = findClipLocation(tl, id);
  if (!found) return;
  found.track.clips[found.index] = next(found.clip);
  sortClips(found.track);
}

/**
 * Apply `op` with the clips linked to the one it names: a move, a slip or a slide moves them the same, a removal removes
 * them, a split splits them at the same time, a roll rolls their own cut where they have one, and a ripple that names
 * tracks takes their tracks along, so no linked clip goes out of sync. `apply` runs one op on the timeline as it is.
 */
export function applyLinked(tl: Timeline, op: TimelineOp, splitId: PieceId, apply: (step: TimelineOp) => Timeline): Timeline {
  if (!hasLinks(tl)) return apply(op);
  const partnersOf = (id: string) => {
    const found = findClipLocation(tl, id);
    return found ? linkedPartners(tl, found.clip).map(p => p.clip) : [];
  };
  switch (op.op) {
    case "moveClip": {
      const found = findClipLocation(tl, op.clipId);
      const partners = partnersOf(op.clipId);
      apply(op);
      if (found) for (const p of partners) put(tl, p.id, c => shiftClip(c, op.timelineIn - found.clip.timelineIn));
      return tl;
    }
    case "removeClip": {
      const partners = partnersOf(op.clipId);
      apply(op);
      for (const p of partners) {
        const at = findClipLocation(tl, p.id);
        if (at) at.track.clips.splice(at.index, 1);
      }
      return tl;
    }
    case "splitClip": {
      const partners = partnersOf(op.clipId).filter(p => p.timelineIn < op.at - MEET && clipEnd(p) > op.at + MEET);
      apply(op);
      // A piece named by the split names its partners' pieces after it, so the edit can be replayed to the same ids.
      for (const p of partners) apply({ op: "splitClip", clipId: p.id, at: op.at, newClipId: op.newClipId ? `${op.newClipId}-${p.id}` : splitId(p, op) });
      return tl;
    }
    case "slipClip": {
      const found = findClipLocation(tl, op.clipId);
      const partners = partnersOf(op.clipId);
      apply(op);
      const speed = found?.clip.kind === "media" ? found.clip.speed : 1;
      // The same moment later in each: a partner at another speed slips by its own footage for that time.
      for (const p of partners) if (p.kind === "media") apply({ op: "slipClip", clipId: p.id, delta: op.delta / speed * p.speed });
      return tl;
    }
    case "slideClip": {
      const partners = partnersOf(op.clipId);
      apply(op);
      for (const p of partners) apply({ op: "slideClip", clipId: p.id, delta: op.delta });
      return tl;
    }
    case "rollEdit": {
      const left = partnersOf(op.leftClipId), right = partnersOf(op.rightClipId);
      const pairs = left.flatMap(l => right.filter(r => r !== l && playsInto(l, r)).map(r => [l, r] as const));
      apply(op);
      for (const [l, r] of pairs) apply({ op: "rollEdit", leftClipId: l.id, rightClipId: r.id, delta: op.delta });
      return tl;
    }
    case "rippleTrim": {
      const found = findClipLocation(tl, op.clipId);
      if (!found) return apply(op);
      const { clip } = found;
      const edge = op.edge === "head" ? clip.timelineIn : clipEnd(clip);
      const edgeOf = (c: Clip) => op.edge === "head" ? c.timelineIn : clipEnd(c);
      // The partners that end (or start) with it get the footage it gets; a shorter clip's ripple cuts theirs already.
      const longer = op.edge === "tail" ? op.delta > 0 : op.delta < 0;
      const along = longer ? partnersOf(op.clipId).filter(p => meets(edgeOf(p), edge)) : [];
      // The ripple reaches back to where the clip's new end is, or to its start.
      const from = op.edge === "tail" ? edge + Math.min(0, op.delta) : clip.timelineIn;
      apply(op.trackIds ? { ...op, trackIds: withPartnerTracks(tl, op.trackIds, from) } : op);
      for (const p of along) {
        if (op.edge === "tail") put(tl, p.id, c => withTailAt(c, clipEnd(c) + op.delta));
        else put(tl, p.id, c => withHeadAt(c, c.timelineIn + op.delta));
      }
      return tl;
    }
    case "rippleDelete":
      return apply(op.trackIds ? { ...op, trackIds: withPartnerTracks(tl, op.trackIds, op.start) } : op);
    case "rippleInsertGap":
      return apply(op.trackIds ? { ...op, trackIds: withPartnerTracks(tl, op.trackIds, op.at) } : op);
    case "insertClip":
      return apply(op.trackIds ? { ...op, trackIds: withPartnerTracks(tl, op.trackIds, op.clip.timelineIn) } : op);
    default:
      return apply(op);
  }
}
