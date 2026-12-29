/**
 * Compound clips as the renderer takes them. `played` is the first step of every render, cache key and mix: a compound
 * clip with nothing set on it has become the clips inside it, and one that has to be drawn first plays an asset of its
 * own, whose hash is of everything inside it. `nested.ts` makes that asset's file when a graph reads it.
 */
import { compoundsPlayed, compoundTimeline, flattened, isCompoundClip, isCompoundId, sha256, SOUND_OF, stableStringify, timelineDuration, timelineMediaIds, type MediaAsset, type Project, type Timeline, type Track } from "@scarlet/timeline";
import { rateArg } from "./exec.js";
import { renderSourceHash } from "./graphicKey.js";

/** Change it when a compound clip that is drawn first comes out another way. */
const NESTED_REVISION = 1;

const nested = Symbol("the timeline an asset plays");
type NestedAsset = MediaAsset & { [nested]?: Timeline };

/** The timeline that a compound clip's asset plays. */
export const nestedTimeline = (asset: NestedAsset | undefined): Timeline | undefined => asset?.[nested];

/** What a definition looks and sounds like, whatever it and its tracks are called. */
function contentHash(project: Project, timeline: Timeline, media: ReadonlyMap<string, MediaAsset>): string {
  const { width, height, fps, sampleRate, audioChannels } = project.settings;
  const tracks = (all: readonly Track[]) => all.map(({ name: _name, ...track }) => track);
  return sha256(stableStringify([NESTED_REVISION, width, height, fps, sampleRate, audioChannels, tracks(timeline.tracks),
    compoundsPlayed(timeline, timeline.tracks).map(c => [c.id, tracks(c.tracks)]).sort(([a], [b]) => String(a).localeCompare(String(b))),
    [...timelineMediaIds(timeline)].sort().map(id => [id, renderSourceHash(media.get(id)) ?? media.get(id)?.path ?? null])]));
}

function nestedAssets(project: Project, timeline: Timeline): MediaAsset[] {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const ids = new Set(timeline.tracks.flatMap(track => track.clips.filter(isCompoundClip).map(clip => clip.mediaId)));
  const { width, height, fps } = project.settings;
  return [...ids].flatMap((id): NestedAsset[] => {
    const inside = compoundTimeline(timeline, id);
    if (!inside) return [];
    const asset = { id, name: inside.name, path: `${id}.mov`, hash: contentHash(project, inside, media), duration: timelineDuration(inside), [nested]: inside };
    return [
      { ...asset, kind: "video", fps, width, height, hasAlpha: true, hasAudio: false, color: { read: 4 }, previewClock: { frameRate: rateArg(fps), startPts: 0, videoStart: 0 } } as NestedAsset,
      { ...asset, id: id + SOUND_OF, path: `${id}.wav`, hash: `${asset.hash}-sound`, kind: "audio", hasAudio: true } as NestedAsset,
    ];
  });
}

const last = new WeakMap<Timeline, { settings: Project["settings"]; media: Project["media"]; result: { project: Project; timeline: Timeline } }>();

/** The project and timeline a render reads. Both as they are when the timeline has no compound clips. */
export function played(project: Project, timeline: Timeline): { project: Project; timeline: Timeline } {
  if (!timeline.compounds) return { project, timeline };
  const known = last.get(timeline);
  if (known && known.settings === project.settings && known.media === project.media) return known.result;
  const { compounds: _drawn, ...flat } = flattened(timeline);
  const assets = nestedAssets(project, _drawn ? { ...flat, compounds: _drawn } : flat);
  const result = {
    project: assets.length ? { ...project, media: [...project.media.filter(asset => !isCompoundId(asset.id)), ...assets] } : project,
    timeline: assets.length ? { ...flat, tracks: flat.tracks.map(track => track.kind !== "audio" || !track.clips.some(isCompoundClip) ? track
      : { ...track, clips: track.clips.map(clip => isCompoundClip(clip) ? { ...clip, mediaId: clip.mediaId + SOUND_OF } : clip) }) } : flat,
  };
  last.set(timeline, { settings: project.settings, media: project.media, result });
  return result;
}
