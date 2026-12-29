/**
 * What a timeline with compound clips plays. A compound clip with nothing set on it is the clips inside it, laid in where
 * it is: the renderer then sees the timeline that was there before the clip was made. One that is moved, faded, graded or
 * retimed stays one clip, as its parts can't have that done to each and look the same; it has to be drawn first.
 */
import { SOUND_EFFECTS } from "./audible.js";
import { compoundsPlayed, compoundTimeline, isCompoundClip } from "./compoundClips.js";
import { hasEffectKeys, movedKeys } from "./keyedValues.js";
import { MEET, shiftClip, trimHead, trimTail } from "./ops.js";
import { clipEnd, meets } from "./time.js";
import type { Clip, Effect, MediaClip, Timeline, Track, Transform } from "./timelineSchema.js";
import { isSettled, reading, settle } from "./settled.js";
import { asHeard } from "./trackMix.js";

/** The clip that plays only the sound of a compound clip whose picture and sound are played apart. */
export const SOUND_OF = "~sound";

const on = (effects: readonly Effect[] | undefined, sound: boolean) =>
  (effects ?? []).filter(e => e.enabled !== false && SOUND_EFFECTS.has(e.type) === sound);

const PLACED = ["x", "y", "rotation", "cropLeft", "cropRight", "cropTop", "cropBottom", "cornerRadius", "flipX", "flipY", "borderWidth", "shadow"] as const;
const placed = (t: Transform | undefined) => !!t && (t.scale !== 1 || PLACED.some(key => t[key]));

/** Its parts would not play on the clock it plays on. */
const retimed = (clip: MediaClip) => clip.speed !== 1 || !!clip.speedKeyframes?.length || !!clip.reverse || !!clip.freezeFrame;

const inTransition = (track: Track, clip: MediaClip) => !!clip.transitionIn ||
  track.clips.some(c => c !== clip && c.kind === "media" && c.enabled !== false && c.transitionIn && meets(clipEnd(clip), c.timelineIn));

const overlapped = (track: Track, clip: Clip) =>
  track.clips.some(c => c !== clip && c.enabled !== false && c.timelineIn < clipEnd(clip) - MEET && clipEnd(c) > clip.timelineIn + MEET);

/** Whether an end of the clip lies inside a fade or a transition of what it plays, which would then start or stop halfway. */
function endsInFade(tracks: readonly Track[], clip: MediaClip, sound: boolean): boolean {
  const cuts = (from: number, to: number) => [clip.sourceIn, clip.sourceOut].some(edge => edge > from + MEET && edge < to - MEET);
  return tracks.some(track => track.clips.some(c => {
    if (c.kind !== "media" || c.enabled === false) return false;
    const start = c.timelineIn, end = clipEnd(c);
    if (sound) return cuts(start, start + c.audioFadeIn) || cuts(end - c.audioFadeOut, end);
    const half = (c.transitionIn?.duration ?? 0) / 2;
    return cuts(start, start + c.videoFadeIn) || cuts(end - c.videoFadeOut, end) || (half > 0 && cuts(start - half, start + half));
  }));
}

/** Something set on the clip or its track is done to the picture inside as a whole. */
const pictureSet = (track: Track, clip: MediaClip, inside: readonly Track[]) => !track.hidden && (retimed(clip) || placed(clip.transform) || !!clip.mask ||
  !!clip.subjectMask || !!clip.keyframes?.length || clip.opacity !== 1 || !!clip.opacityKeyframes?.length || (clip.blendMode ?? "normal") !== "normal" ||
  clip.videoFadeIn > 0 || clip.videoFadeOut > 0 || on(clip.effects, false).length > 0 || on(track.effects, false).length > 0 ||
  inTransition(track, clip) || overlapped(track, clip) || endsInFade(inside, clip, false));

/** The same for its sound. A level and a pan are the same on each sound as on all of them mixed. */
const soundSet = (track: Track, clip: MediaClip, inside: readonly Track[]) => retimed(clip) || !!clip.volumeKeyframes?.length ||
  clip.audioFadeIn > 0 || clip.audioFadeOut > 0 || on(clip.effects, true).length > 0 ||
  on(track.effects, true).some(e => e.type !== "pan" || hasEffectKeys([e])) || endsInFade(inside, clip, true);

const keyed = (effects: Effect[], to: (time: number) => number) => effects.map(effect => !effect.keyframes ? effect : {
  ...effect, keyframes: Object.fromEntries(Object.entries(effect.keyframes).map(([param, keys]) => [param, movedKeys(keys, to)])),
});

/** A clip as it plays `speed` times as fast, from the same first second. */
function quicker<T extends Clip>(clip: T, speed: number): T;
function quicker(clip: Clip, speed: number): Clip {
  if (speed === 1 || clip.kind === "caption") return clip;
  const to = (time: number) => time / speed, timelineIn = to(clip.timelineIn);
  const opacityKeyframes = clip.opacityKeyframes && { opacityKeyframes: movedKeys(clip.opacityKeyframes, to) };
  if (clip.kind === "color") return { ...clip, ...opacityKeyframes, timelineIn, timelineOut: to(clip.timelineOut) };
  if (clip.kind === "adjustment") return { ...clip, ...opacityKeyframes, timelineIn, timelineOut: to(clip.timelineOut), effects: keyed(clip.effects, to) };
  return {
    ...clip, ...opacityKeyframes, timelineIn, speed: clip.speed * speed, effects: keyed(clip.effects, to),
    audioFadeIn: to(clip.audioFadeIn), audioFadeOut: to(clip.audioFadeOut), videoFadeIn: to(clip.videoFadeIn), videoFadeOut: to(clip.videoFadeOut),
    ...(clip.keyframes && { keyframes: movedKeys(clip.keyframes, to) }),
    ...(clip.sphericalCamera?.keyframes && { sphericalCamera: { ...clip.sphericalCamera, keyframes: movedKeys(clip.sphericalCamera.keyframes, to) } }),
    ...(clip.volumeKeyframes && { volumeKeyframes: movedKeys(clip.volumeKeyframes, to) }),
    ...(clip.speedKeyframes && { speedKeyframes: movedKeys(clip.speedKeyframes, to).map(key => ({ ...key, speed: key.speed * speed })) }),
    ...(clip.transitionIn && { transitionIn: { ...clip.transitionIn, duration: to(clip.transitionIn.duration) } }),
  };
}

/** The part of `inner` between two seconds of the compound clip, without what belonged to an end that was cut off. */
function part(inner: Clip, from: number, to: number): Clip | undefined {
  if (clipEnd(inner) <= from + MEET || inner.timelineIn >= to - MEET) return undefined;
  let clip = inner;
  if (inner.timelineIn < from - MEET) {
    clip = trimHead(clip, from);
    if (clip.kind === "media") {
      const { transitionIn: _gone, ...rest } = clip;
      clip = { ...rest, audioFadeIn: 0, videoFadeIn: 0 };
    }
  }
  if (clipEnd(inner) > to + MEET) {
    clip = trimTail(clip, to);
    if (clip.kind === "media") clip = { ...clip, audioFadeOut: 0, videoFadeOut: 0 };
  }
  return clip;
}

/** The tracks inside a compound clip as they play in the timeline: the part it shows, at its place, speed and level. */
export function laidIn(inside: readonly Track[], clip: MediaClip): Track[] {
  return inside.map(track => ({
    ...track,
    clips: track.clips.flatMap(inner => {
      const shown = part(inner, clip.sourceIn, clip.sourceOut);
      if (!shown) return [];
      const at = shiftClip(quicker(shiftClip(shown, -clip.sourceIn), clip.speed), clip.timelineIn);
      return [{
        ...at, ...(clip.enabled === false && { enabled: false }),
        ...(at.kind === "media" && clip.volume !== 1 && { volume: at.volume * clip.volume }),
      } as Clip];
    }),
  }));
}

/** Clips of one compound clip, told apart from those of the next that plays the same. */
const named = (tracks: Track[], track: Track, clip: MediaClip): Track[] => tracks.map(inner => ({
  ...inner, id: `${track.id}/${clip.id}/${inner.id}`,
  clips: inner.clips.map(c => ({ ...c, id: `${clip.id}/${c.id}`, ...(c.link && { link: `${clip.id}/${c.link}` }) })),
}));

const soundOnly = (tracks: Track[]): Track[] => tracks.map((track): Track => ({ ...track, kind: "audio", hidden: false, clips: track.clips.filter(c => c.kind === "media") }))
  .filter(track => track.clips.length > 0);

/** What one compound clip on `track` plays: the clip that stays on the track, if one does, and the tracks laid above it. */
function plays(tl: Timeline, track: Track, clip: MediaClip): { stays?: MediaClip; laid: Track[] } {
  if (clip.enabled === false) return { stays: clip, laid: [] };
  const definition = compoundTimeline(tl, clip.mediaId);
  if (!definition) return { stays: clip, laid: [] };
  // As it is heard on its own: a solo, a level or a pan inside is about what is inside.
  const inside = asHeard(flattened(definition)).tracks;
  const pan = on(track.effects, true).filter(e => e.type === "pan");
  const tracks = named(laidIn(inside, clip), track, clip).map(inner => ({
    ...inner, muted: inner.muted || track.muted, hidden: inner.hidden || track.hidden,
    ...(pan.length && { effects: [...inner.effects ?? [], ...pan] }),
  })).filter(inner => inner.clips.length > 0);
  const picture = track.kind === "video", heard = !clip.freezeFrame && clip.volume > 0;
  const setPicture = picture && pictureSet(track, clip, inside), setSound = heard && soundSet(track, clip, inside);
  if (!setPicture && !setSound) {
    // One that goes on past what is in it is still as long as it was: the video can end with it.
    const lasts = tracks.some(inner => clipEnd(inner.clips.at(-1)!) >= clipEnd(clip) - MEET);
    return { ...(!lasts && { stays: { ...clip, enabled: false } }), laid: picture ? tracks : soundOnly(tracks) };
  }
  const sound: Track[] = !heard ? [] : !setSound ? soundOnly(tracks) : [{
    ...track, id: `${track.id}/${clip.id}${SOUND_OF}`, kind: "audio", hidden: false,
    clips: [{ ...clip, id: clip.id + SOUND_OF, transitionIn: undefined }],
  }];
  return setPicture ? { stays: { ...clip, volume: 0 }, laid: sound } : { laid: [...(picture ? tracks.map(t => ({ ...t, muted: true })) : []), ...sound] };
}

/** What `flattened` gave: what stays one clip in it is not laid in again. */
const flat = new WeakSet<Timeline>();

/** `played`, as `flattened` gave it, with other tracks: a part of it, whose compound clips are the ones that stay. */
export function withTracks(played: Timeline, tracks: Track[]): Timeline {
  const part = { ...played, tracks };
  if (flat.has(played)) flat.add(part);
  return part;
}

/**
 * The timeline as it plays: each compound clip's own clips in its place where that looks and sounds the same, and the
 * ones that have to be drawn first as clips still, picture and sound apart. The timeline itself when it has none.
 * Clips laid in are called `<compound clip>/<clip>`.
 */
export function flattened(timeline: Timeline): Timeline {
  if (!timeline.compounds?.length || flat.has(timeline)) return timeline;
  return reading(timeline, "flattened", () => {
    const { compounds: _all, ...rest } = asHeard(timeline);
    const tracks = rest.tracks.flatMap(track => {
      if (!track.clips.some(isCompoundClip)) return [track];
      const above: Track[] = [];
      const clips = track.clips.flatMap((clip): Clip[] => {
        if (!isCompoundClip(clip)) return [clip];
        const { stays, laid } = plays(timeline, track, clip);
        above.push(...laid);
        return stays ? [stays] : [];
      });
      return [{ ...track, clips }, ...above];
    });
    const compounds = compoundsPlayed(timeline, tracks.map(track => ({ ...track, clips: track.clips.filter(clip => clip.enabled !== false) })));
    const played: Timeline = { ...rest, tracks, ...(compounds.length && { compounds }) };
    flat.add(played);
    return isSettled(timeline) ? settle(played) : played;
  });
}
