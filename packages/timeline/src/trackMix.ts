/** A track's place in the mix (solo, level and pan) and its lock. */
import type { Clip, Timeline, Track } from "./timelineSchema.js";
import { sameJson } from "./ids.js";

/** Whether a track's sound is heard: not muted, and soloed whenever any track is. Captions have none. */
export function trackHeard(track: Track, tracks: readonly Track[]): boolean {
  if (track.kind === "caption" || track.muted) return false;
  return !!track.solo || !tracks.some(t => t.solo && t.kind !== "caption");
}

/**
 * The timeline as it is heard, in the terms every renderer and cache key already reads: a track solo leaves the others
 * muted, a track's level multiplies each of its clips' volume (applied after their effects and the track's, as a fader
 * is), and its pan is a `pan` effect after the track's own. The same timeline when no track sets any of them.
 */
export function asHeard(timeline: Timeline): Timeline {
  const soloed = timeline.tracks.some(t => t.solo && t.kind !== "caption");
  if (!soloed && !timeline.tracks.some(t => (t.volume ?? 1) !== 1 || t.pan)) return timeline;
  return {
    ...timeline,
    tracks: timeline.tracks.map((track): Track => {
      if (track.kind === "caption") return track;
      const { solo: _solo, volume = 1, pan, ...rest } = track;
      const level = (clip: Clip): Clip => clip.kind === "media" ? { ...clip, volume: clip.volume * volume } : clip;
      return {
        ...rest,
        muted: !trackHeard(track, timeline.tracks),
        ...(pan ? { effects: [...track.effects ?? [], { type: "pan", params: { value: pan }, enabled: true }] } : {}),
        clips: volume === 1 ? track.clips : track.clips.map(level),
      };
    }),
  };
}

/** What a lock keeps: the track's clips and what it does to them. Its mix, name and lock can still change. */
function lockedState(track: Track) {
  return [track.kind, track.clips, track.effects ?? [], track.captionStyle ?? null];
}

/** The locked tracks of a timeline about to be edited, with what their lock keeps, to compare after the edit. */
export function lockedTracks(tl: Timeline): Map<string, unknown> | undefined {
  let held: Map<string, unknown> | undefined;
  for (const track of tl.tracks) if (track.locked) (held ??= new Map()).set(track.id, structuredClone(lockedState(track)));
  return held;
}

/** The id of a locked track (from `lockedTracks`) that an edit removed or changed, if any. */
export function brokenLock(held: Map<string, unknown>, tl: Timeline): string | undefined {
  for (const [id, state] of held) {
    const track = tl.tracks.find(t => t.id === id);
    if (!track || !sameJson(lockedState(track), state)) return id;
  }
}
