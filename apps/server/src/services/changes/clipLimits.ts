import { effectKind } from "@scarlet/render";
import { clipDuration, tracksHeld, type Effect, type MediaAsset, type MediaClip, type Timeline, type TimelineOp } from "@scarlet/timeline";
import { badRequest } from "../../errors.js";

/** The most a clip's volume may raise its sound: +24 dB, as far as a volume keyframe may (`VolumeKeyframe.db`). */
export const MAX_CLIP_GAIN = 10 ** (24 / 20);
const EPS = 1e-6;

type Asset = Pick<MediaAsset, "kind" | "duration">;
type Fade = "audioFadeIn" | "audioFadeOut" | "videoFadeIn" | "videoFadeOut";

const mediaClips = (tl: Timeline) => tracksHeld(tl).flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media"));
/** Every effect list of a timeline: its master sound, each track's and each clip's. */
const effectLists = (tl: Timeline): Effect[][] => [tl.audioEffects ?? [], ...tracksHeld(tl).flatMap(t => [t.effects ?? [],
  ...t.clips.flatMap(c => "effects" in c ? [c.effects] : [])])];
const changed = <K extends keyof MediaClip>(clip: MediaClip, was: MediaClip | undefined, keys: readonly K[]) =>
  !was || keys.some(k => JSON.stringify(clip[k]) !== JSON.stringify(was[k]));

/**
 * Refuse a proposal that gives a media clip something nothing can play, which would otherwise be saved and show as
 * black, silence or a clip that never reaches its level. Only what this proposal sets is checked, so a version saved
 * before these checks can still be edited:
 * - a source range that is empty, or that runs more than a frame past the end of its recording (an image, a graphic
 *   and a held frame have no end);
 * - a volume above +24 dB;
 * - fades in and out that together outlast the clip;
 * - an effect Scarlet doesn't have, which the render would skip without a word (one the base version already holds
 *   is let be).
 *
 * Gain and fades count as set where an op adds the clip or patches them (`ops`), or, for a whole timeline, where a clip
 * is new or has them raised. A split or a removal carries a clip's fades onto a shorter piece, and isn't refused for it.
 */
export function assertClipLimits(next: Timeline, base: Timeline, asset: (mediaId: string) => Asset | undefined, fps: number, ops?: readonly TimelineOp[]) {
  const was = new Map(mediaClips(base).map(c => [c.id, c] as const));
  const assets = new Map<string, Asset | undefined>();
  const assetOf = (id: string) => assets.has(id) ? assets.get(id) : assets.set(id, asset(id)).get(id);
  // Each clip the ops add (true), or the fields they patch on it.
  const setBy = new Map<string, true | Set<string>>();
  const inside = (all: readonly TimelineOp[]): TimelineOp[] => all.flatMap(op => op.op === "editCompound" ? inside(op.ops) : [op]);
  for (const op of inside(ops ?? [])) {
    if (op.op === "addClip") setBy.set(op.clip.id, true);
    else if (op.op === "updateClip" && op.patch) {
      const keys = setBy.get(op.clipId) ?? new Set<string>();
      if (keys !== true) setBy.set(op.clipId, new Set([...keys, ...Object.keys(op.patch)]));
    }
  }
  const sets = (clip: MediaClip, before: MediaClip | undefined, keys: readonly ("volume" | Fade)[]) => {
    if (!ops) return !before || keys.some(k => clip[k] > before[k] + EPS);
    const set = setBy.get(clip.id);
    return set === true || (!!set && keys.some(k => set.has(k)));
  };
  for (const clip of mediaClips(next)) {
    const before = was.get(clip.id);
    if (changed(clip, before, ["mediaId", "sourceIn", "sourceOut", "freezeFrame"])) {
      if (!(clip.sourceOut > clip.sourceIn)) {
        throw badRequest("source_out_of_range", `Clip ${clip.id} ends at ${clip.sourceOut} s of its source, not after where it starts (${clip.sourceIn} s).`,
          { clipId: clip.id, sourceIn: clip.sourceIn, sourceOut: clip.sourceOut });
      }
      const media = assetOf(clip.mediaId);
      // A cut ending on the last frame can round a little past the end of the file.
      if (!clip.freezeFrame && (media?.kind === "video" || media?.kind === "audio") && media.duration !== undefined &&
          clip.sourceOut > media.duration + 1 / fps + EPS) {
        throw badRequest("source_out_of_range", `Clip ${clip.id} ends at ${clip.sourceOut} s of ${clip.mediaId}, which is only ${media.duration} s long.`,
          { clipId: clip.id, sourceOut: clip.sourceOut, duration: media.duration });
      }
    }
    if (sets(clip, before, ["volume"]) && clip.volume > MAX_CLIP_GAIN + EPS) {
      throw badRequest("gain_out_of_range", `Clip ${clip.id} has volume ${clip.volume}; the most is ${MAX_CLIP_GAIN.toFixed(2)} (+24 dB).`,
        { clipId: clip.id, volume: clip.volume, max: MAX_CLIP_GAIN });
    }
    for (const [fadeIn, fadeOut] of [["audioFadeIn", "audioFadeOut"], ["videoFadeIn", "videoFadeOut"]] as const) {
      if (!sets(clip, before, [fadeIn, fadeOut])) continue;
      const length = clipDuration(clip);
      if (clip[fadeIn] + clip[fadeOut] > length + EPS) {
        throw badRequest("fade_too_long", `Clip ${clip.id} lasts ${length.toFixed(3)} s, less than its ${fadeIn} ${clip[fadeIn]} s and ${fadeOut} ${clip[fadeOut]} s together.`,
          { clipId: clip.id, duration: length, [fadeIn]: clip[fadeIn], [fadeOut]: clip[fadeOut] });
      }
    }
  }
  const had = new Set(effectLists(base).flat().map(e => e.type));
  const unknown = [...new Set(effectLists(next).flat().map(e => e.type))].filter(type => !had.has(type) && !effectKind(type));
  if (unknown.length) {
    throw badRequest("unknown_effect", `Scarlet has no effect ${unknown.map(t => `"${t}"`).join(", ")}, so it would do nothing.`, { types: unknown });
  }
}
