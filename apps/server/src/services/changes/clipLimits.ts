import { type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { badRequest } from "../../errors.js";

const EPS = 1e-6;

type Asset = Pick<MediaAsset, "kind" | "duration">;

const mediaClips = (tl: Timeline) => tl.tracks.flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media"));
const changed = <K extends keyof MediaClip>(clip: MediaClip, was: MediaClip | undefined, keys: readonly K[]) =>
  !was || keys.some(k => JSON.stringify(clip[k]) !== JSON.stringify(was[k]));

/**
 * Refuse a proposal that gives a media clip something nothing can play, which would otherwise be saved and show as
 * black or silence. Only what this proposal sets is checked, so a version saved before these checks can still be
 * edited: a source range that is empty, or that runs more than a frame past the end of its recording (an image, a
 * graphic and a held frame have no end).
 */
export function assertClipLimits(next: Timeline, base: Timeline, asset: (mediaId: string) => Asset | undefined, fps: number) {
  const was = new Map(mediaClips(base).map(c => [c.id, c] as const));
  const assets = new Map<string, Asset | undefined>();
  const assetOf = (id: string) => assets.has(id) ? assets.get(id) : assets.set(id, asset(id)).get(id);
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
  }
}
