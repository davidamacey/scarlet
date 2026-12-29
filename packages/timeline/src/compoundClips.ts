/**
 * Compound clips: a clip that plays a small timeline of its own. The definitions are part of the timeline
 * (`Timeline.compounds`), and a compound clip is a media clip whose `mediaId` is a definition's id, so whatever edits
 * footage edits it too. Several clips can play one definition.
 */
import { pictureMedia } from "./subjectMask.js";
import type { Clip, Compound, MediaClip, Timeline, Track } from "./timelineSchema.js";

export const COMPOUND_PREFIX = "compound_";
/** How deep compound clips can hold one another. */
export const MAX_COMPOUND_DEPTH = 3;
/** Between a timeline's version and the definition that is opened as a timeline of its own. */
const OPENED = "~";

export const isCompoundId = (mediaId: string): boolean => mediaId.startsWith(COMPOUND_PREFIX);

export const isCompoundClip = (clip: Clip): clip is MediaClip => clip.kind === "media" && isCompoundId(clip.mediaId);

type Holder = Pick<Timeline, "compounds">;

export const findCompound = (tl: Holder, id: string): Compound | undefined => tl.compounds?.find(c => c.id === id);

const playedIn = (tracks: readonly Track[]) => new Set(tracks.flatMap(track => track.clips.filter(isCompoundClip).map(clip => clip.mediaId)));

/** The version id by which a definition is read as a timeline of its own. */
export const openedVersion = (version: string, compoundId: string): string => `${version}${OPENED}${compoundId}`;

/** The stored version and the definition an opened one names. */
export function splitOpenedVersion(version: string): { version: string; compoundId?: string } {
  const at = version.indexOf(OPENED);
  return at < 0 ? { version } : { version: version.slice(0, at), compoundId: version.slice(at + OPENED.length) };
}

/** A definition as a timeline of its own: the video's canvas, without its captions or the effects on its whole mix. */
export function compoundTimeline(tl: Timeline, id: string): Timeline | undefined {
  const compound = findCompound(tl, id);
  return compound && {
    version: openedVersion(tl.version, id), parent: null, projectId: tl.projectId, name: compound.name,
    tracks: compound.tracks, markers: compound.markers, background: tl.background, compounds: tl.compounds,
    ...(tl.createdAt && { createdAt: tl.createdAt }),
  };
}

/** The definitions that `tracks` play, those inside them included, each once. */
export function compoundsPlayed(tl: Holder, tracks: readonly Track[]): Compound[] {
  const found = new Map<string, Compound>();
  const read = (inside: readonly Track[]) => {
    for (const id of playedIn(inside)) {
      const compound = findCompound(tl, id);
      if (!compound || found.has(id)) continue;
      found.set(id, compound);
      read(compound.tracks);
    }
  };
  read(tracks);
  return [...found.values()];
}

/** Every track that can play: the timeline's own, and those of each definition it plays. */
export const tracksPlayed = (tl: Pick<Timeline, "tracks" | "compounds">): Track[] =>
  tl.compounds?.length ? [...tl.tracks, ...compoundsPlayed(tl, tl.tracks).flatMap(c => c.tracks)] : tl.tracks;

/** Every track the timeline holds, played or not: its own and those of each definition. */
export const tracksHeld = (tl: Pick<Timeline, "tracks" | "compounds">): Track[] =>
  tl.compounds?.length ? [...tl.tracks, ...tl.compounds.flatMap(c => c.tracks)] : tl.tracks;

/** The project's media the timeline plays, inside its compound clips too, and the masks its clips wear. */
export function timelineMediaIds(tl: Pick<Timeline, "tracks" | "compounds">): Set<string> {
  const ids = new Set<string>();
  for (const track of tracksPlayed(tl)) for (const clip of track.clips) if (clip.kind === "media") {
    for (const id of pictureMedia(clip)) if (!isCompoundId(id)) ids.add(id);
  }
  return ids;
}

/** The project's media that `clip` is made from: its recording and mask, or what a compound clip holds. */
export function clipMediaIds(tl: Holder, clip: MediaClip): string[] {
  const compound = isCompoundClip(clip) ? findCompound(tl, clip.mediaId) : undefined;
  return compound ? [...new Set([...pictureMedia(clip).slice(1), ...timelineMediaIds({ tracks: compound.tracks, compounds: tl.compounds })])] : pictureMedia(clip);
}

/** What is wrong with a timeline's compound clips, as a sentence, if anything is. */
export function compoundIssue(tl: Pick<Timeline, "tracks" | "compounds">): string | undefined {
  const compounds = tl.compounds ?? [];
  const byId = new Map(compounds.map(c => [c.id, c]));
  if (byId.size < compounds.length) return "Two compound clips have the same id.";
  const depths = new Map<string, number>(), open = new Set<string>();
  const depth = (id: string): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    const compound = byId.get(id);
    if (!compound) throw new Error(`The compound clip ${id} isn't in this timeline.`);
    if (open.has(id)) throw new Error(`The compound clip “${compound.name}” can't hold itself.`);
    open.add(id);
    const inside = 1 + Math.max(0, ...[...playedIn(compound.tracks)].map(depth));
    open.delete(id);
    if (inside > MAX_COMPOUND_DEPTH) throw new Error(`Compound clips can be ${MAX_COMPOUND_DEPTH} deep: “${compound.name}” would hold more.`);
    depths.set(id, inside);
    return inside;
  };
  try {
    for (const compound of compounds) {
      if (compound.tracks.some(t => t.kind === "caption")) return `Captions can't go in a compound clip (“${compound.name}”).`;
      depth(compound.id);
    }
    for (const id of playedIn(tl.tracks)) depth(id);
  } catch (error) { return (error as Error).message; }
}
