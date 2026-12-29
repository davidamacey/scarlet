/**
 * Compound clips for another editor's timeline file: the clips inside each, laid where they play. What was set on the
 * compound clip itself can't be set on its parts, so it is left out and named.
 */
import { findCompound, isCompoundClip } from "./compoundClips.js";
import { laidIn } from "./compoundPlay.js";
import type { HandoffLoss } from "./handoff.js";
import { sameJson } from "./ids.js";
import { MEET, sortClips } from "./ops.js";
import { reading } from "./settled.js";
import { clipEnd } from "./time.js";
import type { Clip, MediaClip, Timeline, Track } from "./timelineSchema.js";

const settings = ({ clips: _clips, id: _id, name: _name, locked: _locked, ...rest }: Track) => ({ ...rest, volume: rest.volume ?? 1, pan: rest.pan ?? 0, effects: rest.effects ?? [] });
const fits = (track: Track, clips: readonly Clip[]) => !track.clips.some(a => clips.some(b => a.timelineIn < clipEnd(b) - MEET && clipEnd(a) > b.timelineIn + MEET));

/** What was set on a compound clip that its parts go without when it is taken apart or written out. */
export function setOnCompound(clip: MediaClip, track: Track): string[] {
  const names: Array<[string, unknown]> = [
    ["framing", clip.transform || clip.keyframes?.length], ["mask", clip.mask || clip.subjectMask], ["opacity", clip.opacity !== 1 || clip.opacityKeyframes?.length],
    ["blend mode", clip.blendMode && clip.blendMode !== "normal"], ["fades", clip.videoFadeIn || clip.videoFadeOut || clip.audioFadeIn || clip.audioFadeOut],
    ["effects", clip.effects.some(e => e.enabled !== false)], ["level keyframes", clip.volumeKeyframes?.length], ["transition", track.kind === "video" && clip.transitionIn],
  ];
  return names.flatMap(([name, set]) => set ? [name] : []);
}

function layApart(timeline: Timeline): { timeline: Timeline; losses: HandoffLoss[] } {
  const losses: HandoffLoss[] = [];
  const apart = (tracks: readonly Track[], told: boolean): Track[] => tracks.flatMap(track => {
    if (!track.clips.some(isCompoundClip)) return [track];
    const stays: Track = { ...track, clips: track.clips.filter(clip => !isCompoundClip(clip)) }, lanes = [stays];
    for (const clip of track.clips) {
      const compound = isCompoundClip(clip) && clip.enabled !== false ? findCompound(timeline, clip.mediaId) : undefined;
      if (!compound || clip.kind !== "media") continue;
      const note = (what: string) => { if (told) losses.push({ at: clip.timelineIn, what: `Compound clip “${compound.name}”${what}` }); };
      if (clip.reverse || clip.freezeFrame || clip.speedKeyframes?.length) {
        note(clip.freezeFrame ? ": it holds a frame, so it is left out" : clip.reverse ? ": it plays backwards, so it is left out" : ": it changes speed, so it is left out");
        continue;
      }
      const set = setOnCompound(clip, track);
      note(`: written as the clips inside it${set.length ? `, without its ${set.join(", ")}` : ""}`);
      let lane = 0;
      for (const inner of laidIn(apart(compound.tracks, false), clip)) {
        const kind = track.kind === "audio" ? "audio" : inner.kind;
        const clips = inner.clips.filter(c => kind === "video" || c.kind === "media").map(c => ({ ...c, id: `${clip.id}/${c.id}`, ...(c.link && { link: `${clip.id}/${c.link}` }) }));
        if (!clips.length) continue;
        const { volume: outer = 1, pan: side = 0 } = track, volume = (inner.volume ?? 1) * outer, pan = Math.max(-1, Math.min(1, (inner.pan ?? 0) + side));
        const effects = [...inner.effects ?? [], ...track.effects ?? []];
        const laid: Track = { id: `${track.id}/${clip.id}/${inner.id}`, name: inner.name, kind, muted: inner.muted || track.muted, hidden: inner.hidden || track.hidden,
          ...(track.solo && { solo: true }), ...(volume !== 1 && { volume }), ...(pan && { pan }), ...(effects.length && { effects }), clips };
        // The lowest goes back on the track itself, which is the one other apps cut on, and the rest share tracks above it.
        const free = lanes.findIndex((track, i) => i >= lane && sameJson(settings(track), settings(laid)) && fits(track, clips));
        if (free < 0) lanes.push(laid);
        else lanes[free] = { ...lanes[free]!, clips: [...lanes[free]!.clips, ...clips] };
        if (kind === "video") lane = (free < 0 ? lanes.length - 1 : free) + 1;
      }
    }
    lanes.forEach(sortClips);
    return lanes;
  });
  const { compounds: _compounds, ...rest } = timeline;
  return { timeline: { ...rest, tracks: apart(timeline.tracks, true) }, losses };
}

/** The timeline another editor is given, without compound clips, and what they lost. The timeline itself where it has none. */
export function withoutCompounds(timeline: Timeline): { timeline: Timeline; losses: HandoffLoss[] } {
  return timeline.compounds?.length ? reading(timeline, "without compounds", () => layApart(timeline)) : { timeline, losses: [] };
}
