/**
 * The trim family (roll, slip, slide, ripple trim) and three-point insert and overwrite. Each is one stored op, so a
 * change keeps the edit the editor made, and a rebase carries that edit onto a cut that moved since, rather than the
 * clip updates it comes to: those name times and footage the other edit may have changed.
 */
import { Clip as ClipSchema } from "./timelineSchema.js";
import type { Clip, Timeline, Track } from "./timelineSchema.js";
import { timelineOffsetForSource } from "./speedRamp.js";
import { shiftSphericalCamera } from "./sphericalCamera.js";
import { isAdjustment } from "./adjustmentClips.js";
import { clipDuration, clipEnd, findClipLocation, meets, sourceAt } from "./time.js";
import {
  CROSSFADE_TOL, MEET, OpError, SLIVER, clipFitsTrack, cutPieces, keysFromStart, shiftClip, sortClips, splitClip, straightenCrossfades, trimHead,
  trimTail, withoutSplitAt, type PieceId, type TimelineOp,
} from "./ops.js";

export type EditOp = Extract<TimelineOp, { op: "rollEdit" | "slipClip" | "slideClip" | "rippleTrim" | "insertClip" | "overwriteClip" }>;

/** Two clips of a track that play one after the other: they meet, or overlap by exactly the centred crossfade they carry. */
export function playsInto(left: Clip, right: Clip): boolean {
  const end = clipEnd(left);
  if (right.timelineIn <= left.timelineIn + MEET) return false;
  if (meets(end, right.timelineIn)) return true;
  const overlap = end - right.timelineIn;
  return overlap > 0 && left.kind === "media" && right.kind === "media" &&
    Math.abs(left.audioFadeOut - overlap) <= CROSSFADE_TOL && Math.abs(right.audioFadeIn - overlap) <= CROSSFADE_TOL;
}

/** The clips either side of `clip` on its track that it plays out of and into, as a slide moves them. */
export function slideNeighbours(track: Track, clip: Clip): { before?: Clip; after?: Clip } {
  return {
    before: track.clips.find(c => c !== clip && c.enabled !== false && playsInto(c, clip)),
    after: track.clips.find(c => c !== clip && c.enabled !== false && playsInto(clip, c)),
  };
}

/** The clip starting at `at`: trimmed when that is later, given more of its footage when earlier. */
export function withHeadAt<T extends Clip>(clip: T, at: number): T {
  if (at >= clip.timelineIn) return trimHead(clip, at);
  if (clip.kind === "caption") return { ...clip, timelineIn: at };
  // Keyframe times count from the clip's start, which is now `more` seconds earlier.
  const more = clip.timelineIn - at;
  const keys = keysFromStart(clip, -more);
  if (clip.kind !== "media") return { ...clip, timelineIn: at, ...keys };
  const footage = clip.freezeFrame ? { sourceOut: clip.sourceOut + more * (clip.speed ?? 1) }
    : clip.reverse ? { sourceOut: sourceAt(clip, at) } : { sourceIn: sourceAt(clip, at) };
  return withoutSplitAt({ ...clip, timelineIn: at, ...footage, ...keys }, "leads") as T;
}

/** The clip ending at `at`: trimmed when that is earlier, given more of its footage when later. */
export function withTailAt<T extends Clip>(clip: T, at: number): T {
  if (at <= clipEnd(clip)) return trimTail(clip, at);
  if (clip.kind !== "media") return { ...clip, timelineOut: at };
  const footage = clip.freezeFrame ? { sourceOut: clip.sourceIn + (at - clip.timelineIn) * (clip.speed ?? 1) }
    : clip.reverse ? { sourceIn: sourceAt(clip, at) } : { sourceOut: sourceAt(clip, at) };
  return withoutSplitAt({ ...clip, ...footage }, "trails") as T;
}

/**
 * A clip an edit made must still play something, and footage from the start of its recording on. How long the recording
 * runs isn't known here: the server checks the end against the media.
 */
function checked<T extends Clip>(clip: T, op: TimelineOp): T {
  if (clipDuration(clip) < SLIVER) throw new OpError(`clip ${clip.id} would have no length left`, op);
  if (clip.kind === "media" && !clip.freezeFrame && clip.sourceIn < -MEET) {
    throw new OpError(`clip ${clip.id} needs ${(-clip.sourceIn).toFixed(3)} s more footage before its recording starts`, op);
  }
  return clip;
}

function located(tl: Timeline, clipId: string, op: TimelineOp) {
  const found = findClipLocation(tl, clipId);
  if (!found) throw new OpError(`clip ${clipId} not found`, op);
  return found;
}

function replace(track: Track, before: Clip, after: Clip) {
  track.clips[track.clips.indexOf(before)] = after;
}

function overlap(a: Clip, b: Clip): number {
  return Math.min(clipEnd(a), clipEnd(b)) - Math.max(a.timelineIn, b.timelineIn);
}

/**
 * Apply one op of the trim family to a timeline the caller owns. `apply` runs a stored op on the same timeline: a ripple
 * trim and an insert make their room as rippleDelete and rippleInsertGap do, so every track moves the same way.
 */
export function applyEditOp(tl: Timeline, op: EditOp, splitId: PieceId, apply: (step: TimelineOp) => Timeline): Timeline {
  switch (op.op) {
    case "rollEdit": {
      const left = located(tl, op.leftClipId, op), right = located(tl, op.rightClipId, op);
      if (left.track !== right.track) throw new OpError(`clips ${op.leftClipId} and ${op.rightClipId} are on different tracks`, op);
      if (!playsInto(left.clip, right.clip)) throw new OpError(`clip ${op.leftClipId} doesn't play into ${op.rightClipId}, so there is no cut between them to roll`, op);
      const out = checked(withTailAt(left.clip, clipEnd(left.clip) + op.delta), op);
      const into = checked(withHeadAt(right.clip, right.clip.timelineIn + op.delta), op);
      replace(left.track, left.clip, out);
      replace(left.track, right.clip, into);
      sortClips(left.track);
      return tl;
    }
    case "slipClip": {
      const { track, clip } = located(tl, op.clipId, op);
      if (clip.kind !== "media") throw new OpError(`clip ${op.clipId} is a ${clip.kind} clip, and only footage slips`, op);
      // A 360° camera is aimed at what the footage shows, so it goes with it, as when `updateClip` slips a clip.
      const camera = shiftSphericalCamera(clip.sphericalCamera, -timelineOffsetForSource(clip, clip.reverse ? -op.delta : op.delta));
      replace(track, clip, checked({ ...clip, sourceIn: clip.sourceIn + op.delta, sourceOut: clip.sourceOut + op.delta, ...(camera && { sphericalCamera: camera }) }, op));
      return tl;
    }
    case "slideClip": {
      const { track, clip } = located(tl, op.clipId, op);
      if (clip.timelineIn + op.delta < -MEET) throw new OpError(`clip ${op.clipId} can't slide before the start of the video`, op);
      const { before, after } = slideNeighbours(track, clip);
      const moved = shiftClip(clip, op.delta);
      for (const other of track.clips) {
        if (other === clip || other === before || other === after || other.enabled === false) continue;
        if (overlap(moved, other) > Math.max(0, overlap(clip, other)) + MEET) {
          throw new OpError(`clip ${op.clipId} would slide over clip ${other.id}`, op);
        }
      }
      if (before) replace(track, before, checked(withTailAt(before, clipEnd(before) + op.delta), op));
      if (after) replace(track, after, checked(withHeadAt(after, after.timelineIn + op.delta), op));
      replace(track, clip, moved);
      sortClips(track);
      return tl;
    }
    case "rippleTrim": {
      const found = located(tl, op.clipId, op);
      if (op.trackIds && !op.trackIds.includes(found.track.id)) {
        throw new OpError(`the ripple must include track ${found.track.id}, which holds clip ${op.clipId}`, op);
      }
      // A centred crossfade at the edge goes back to its straight cut first, as a ripple's does: the edge is the cut.
      const edge = op.edge === "head" ? found.clip.timelineIn : clipEnd(found.clip);
      straightenCrossfades(found.track, edge, edge);
      const { clip } = located(tl, op.clipId, op);
      const { trackIds } = op;
      if (op.edge === "tail") {
        const end = clipEnd(clip);
        if (op.delta < 0) {
          checked(withTailAt(clip, end + op.delta), op);
          return apply({ op: "rippleDelete", start: end + op.delta, end, ...(trackIds && { trackIds }) });
        }
        if (op.delta === 0) return tl;
        const longer = checked(withTailAt(clip, end + op.delta), op);
        apply({ op: "rippleInsertGap", at: end, duration: op.delta, ...(trackIds && { trackIds }) });
        const now = located(tl, op.clipId, op);
        replace(now.track, now.clip, longer);
        sortClips(now.track);
        return tl;
      }
      const start = clip.timelineIn;
      if (op.delta > 0) {
        checked(withHeadAt(clip, start + op.delta), op);
        return apply({ op: "rippleDelete", start, end: start + op.delta, ...(trackIds && { trackIds }) });
      }
      if (op.delta === 0) return tl;
      // The gap pushes the clip along by the footage it gets, and that footage fills the gap back to where it started.
      const longer = checked(withHeadAt(clip, start + op.delta), op);
      apply({ op: "rippleInsertGap", at: start, duration: -op.delta, ...(trackIds && { trackIds }) });
      const now = located(tl, op.clipId, op);
      replace(now.track, now.clip, shiftClip(longer, -op.delta));
      sortClips(now.track);
      return tl;
    }
    case "insertClip":
    case "overwriteClip": {
      const track = tl.tracks.find(t => t.id === op.trackId);
      if (!track) throw new OpError(`track ${op.trackId} not found`, op);
      if (findClipLocation(tl, op.clip.id)) throw new OpError(`clip ${op.clip.id} already exists`, op);
      if (!clipFitsTrack(op.clip, track)) throw new OpError(`clip kind ${op.clip.kind} cannot go on ${track.kind} track`, op);
      const clip = checked(ClipSchema.parse(op.clip), op);
      const start = clip.timelineIn, end = clipEnd(clip);
      if (op.op === "insertClip") {
        if (op.trackIds && !op.trackIds.includes(track.id)) throw new OpError(`the insert must include track ${track.id}, which the clip goes on`, op);
        // An adjustment clip goes on over a gap, where the new clip would lie under it on this track: it makes way as footage does.
        track.clips = track.clips.flatMap(under => isAdjustment(under) && under.timelineIn < start - SLIVER && clipEnd(under) > start + SLIVER
          ? splitClip(under, start, splitId(under, op)) : [under]);
        apply({ op: "rippleInsertGap", at: start, duration: end - start, ...(op.trackIds && { trackIds: op.trackIds }) });
      } else {
        straightenCrossfades(track, start, end);
        const kept: Clip[] = [];
        for (const under of track.clips) {
          const [left, right] = cutPieces(under, { op: "rippleDelete", start, end }, splitId);
          if (left) kept.push(left);
          if (right) kept.push(right);
        }
        track.clips = kept;
      }
      track.clips.push(clip);
      sortClips(track);
      return tl;
    }
  }
}
