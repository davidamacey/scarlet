/**
 * A CMX 3600 edit decision list, which Resolve, Premiere, Avid and most finishing tools read: the cuts of the main
 * picture track and up to two channels of sound. An event names its footage, where it reads from and where it lands,
 * in timecode. A speed change is an `M2` line giving the source frames played a second (negative backward, zero for a
 * held frame) and, as Avid writes it, the source range is the footage used, longer or shorter than the event. A
 * dissolve or wipe is a pair of lines under one number. Everything else an EDL has no place for is named in comments at
 * the top.
 */
import { plays } from "./audible.js";
import { withoutCompounds } from "./compoundExport.js";
import {
  exactRate, framesTimecode, isDropFrameRate, recordingRate, type ExactRate, type HandoffSource,
} from "./handoff.js";
import type { MediaAsset } from "./mediaSchema.js";
import { trackLayers } from "./otio.js";
import type { Project } from "./projectSchema.js";
import { wholeFrame } from "./rational.js";
import { sourceOffsetAt } from "./speedRamp.js";
import { clipEnd } from "./time.js";
import type { ColorClip, MediaClip, Timeline, Track } from "./timelineSchema.js";

/** CMX 3600's channel codes: the picture, its sound with it (`B`), and the first and second sound channels. */
type Channel = "V" | "B" | "A" | "A2";

/** One clip on its way into the list: where it lands in record frames, and where it reads in source frames. */
type Event = {
  clip: MediaClip | ColorClip; channel: Channel; reel: "AX" | "BL"; name: string;
  from: number; to: number; rate: ExactRate; drop: boolean; sourceIn: number;
  /** Source seconds a record second plays, negative backward and zero for a held frame. */
  speed: number;
  /** The dissolve or wipe in from the event before it on the picture, in record frames. */
  transition?: { out: Event; frames: number; code: string };
};

/** Names and notes are one line each: a line break would start another event. */
const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();

export function toEdl(project: Project, timeline: Timeline, sources: ReadonlyMap<string, HandoffSource> = new Map(),
  colorStills: ReadonlyMap<string, HandoffSource> = new Map(),
  /** The mix it is exported for, which titles it in place of the timeline's own name: mixes can share a version. */
  opts: { mixName?: string } = {}): string {
  const whole = withoutCompounds(timeline);
  timeline = whole.timeline;
  const rate = exactRate(project.settings.fps).rate, fps = rate.num / rate.den;
  const recordDrop = isDropFrameRate(rate);
  const frameOf = (seconds: number) => wholeFrame(seconds * fps);
  const media = new Map<string, MediaAsset>(project.media.map(asset => [asset.id, asset]));

  const event = (clip: MediaClip | ColorClip, channel: Channel): Event | undefined => {
    const from = frameOf(clip.timelineIn), to = frameOf(clipEnd(clip));
    if (to <= from) return;
    if (clip.kind === "color") {
      // Black is CMX's own reel; any other solid is a source to make again.
      const black = /^#?0{6}(ff)?$|^black$/i.test(clip.color);
      return { clip, channel, reel: black ? "BL" : "AX", name: black ? "" : colorStills.get(clip.color)?.fileName ?? `Solid ${clip.color}`, from, to, rate,
        drop: recordDrop, sourceIn: 0, speed: 1 };
    }
    const source = sources.get(clip.mediaId), asset = media.get(clip.mediaId);
    const own = source?.rate ?? (asset && asset.kind !== "audio" && asset.fps ? recordingRate(asset.fps) : rate);
    const drop = source?.timecode?.dropFrame ?? (recordDrop && isDropFrameRate(own));
    const seconds = (to - from) / fps;
    const ramp = !!clip.speedKeyframes?.length;
    const average = ramp ? sourceOffsetAt(clip, seconds) / seconds : clip.speed;
    const still = source?.still || asset?.kind === "image";
    return { clip, channel, reel: "AX", name: source?.fileName ?? asset?.name ?? clip.mediaId, from, to, rate: own, drop,
      // A reversed clip's range starts at its lowest frame too: the `M2` line says it plays backward.
      sourceIn: still ? 0 : (source?.timecode?.frames ?? 0) + wholeFrame(clip.sourceIn * own.num / own.den),
      speed: still ? 1 : clip.freezeFrame ? 0 : clip.reverse ? -average : average };
  };

  const missing: string[] = whole.losses.filter(loss => /without its|left out/.test(loss.what)).map(loss => loss.what);
  const pictureTracks = timeline.tracks.filter(t => t.kind === "video" && !t.hidden && t.clips.length);
  const soundTracks = timeline.tracks.filter(t => t.kind === "audio" && !t.muted && t.clips.length);
  const layers = (track: Track) => trackLayers(track.clips, false, track.kind === "audio").filter(lane => lane.length);
  for (const track of pictureTracks) if (track.clips.some(c => c.kind === "adjustment" && c.enabled !== false)) missing.push(`adjustment clips, on ${track.name}`);
  const [main, ...overlays] = pictureTracks.flatMap(track => layers(track).map(clips => ({ track, clips })));
  for (const { track } of overlays) missing.push(`video above the main track, on ${track.name}`);

  const heard = (track: Track, clip: MediaClip | ColorClip): boolean => {
    if (clip.kind !== "media" || clip.freezeFrame || !plays(track, clip)) return false;
    const source = sources.get(clip.mediaId), asset = media.get(clip.mediaId);
    return source ? source.hasAudio && !source.still : asset?.kind !== "image" && asset?.hasAudio !== false;
  };
  const events: Event[] = [];
  let previous: Event | undefined;
  for (const clip of [...main?.clips ?? []].sort((a, b) => a.timelineIn - b.timelineIn)) {
    if (clip.kind === "caption") continue;
    const next = event(clip, heard(main!.track, clip) ? "B" : "V");
    if (!next) continue;
    const transition = clip.kind === "media" ? clip.transitionIn : undefined;
    if (transition && previous?.to === next.from) {
      // Three digits of frames, and no longer than either side has room for.
      const length = Math.min(999, frameOf(transition.duration), (previous.to - previous.from) * 2 - 2, (next.to - next.from) * 2 - 2);
      if (length >= 2) {
        // It sits centred on the join, as Scarlet plays it, where the incoming footage has something before the cut.
        const half = Math.floor(length / 2);
        const before = wholeFrame(half / fps * next.speed * next.rate.num / next.rate.den);
        const centred = clip.kind === "media" && !clip.reverse && !clip.speedKeyframes?.length && next.speed > 0 &&
          clip.sourceIn >= half / fps * next.speed - 1e-6;
        if (centred) {
          previous.to -= half;
          next.from -= half;
          next.sourceIn -= before;
        }
        next.transition = { out: previous, frames: length, code: transition.type === "wipe" ? "W001" : "D" };
      }
    }
    events.push(next);
    previous = next;
  }

  // Picture sound takes the first channel where there is any; separate sound tracks take what is left.
  const channels: Channel[] = events.some(e => e.channel === "B") ? ["A2"] : ["A", "A2"];
  for (const track of soundTracks) {
    for (const clips of layers(track)) {
      const channel = channels.shift();
      if (!channel) {
        missing.push(`sound on ${track.name}`);
        continue;
      }
      for (const clip of clips) {
        if (clip.kind !== "media" || !heard(track, clip)) continue;
        const next = event(clip, channel);
        if (next) events.push(next);
      }
    }
  }
  events.sort((a, b) => a.from - b.from);

  const lines = [
    `TITLE: ${oneLine(`${project.name} - ${opts.mixName ?? timeline.name}`)}`,
    `FCM: ${recordDrop ? "DROP FRAME" : "NON-DROP FRAME"}`,
    ...[...new Set(missing)].map(what => `* NOT IN THIS EDL: ${oneLine(what)}`),
  ];
  // A later `FCM` line changes how the source timecodes after it count, so one is written wherever that changes.
  let counting = recordDrop;
  const record = (frame: number) => framesTimecode(frame, rate, recordDrop);
  events.forEach((e, i) => {
    const number = String(i + 1).padStart(3, "0");
    // The source frames an event uses over a length counted on the timeline: a held frame is one.
    const used = (of: Event, length: number) => of.speed === 0 ? Math.min(1, length)
      : wholeFrame(length / fps * Math.abs(of.speed) * of.rate.num / of.rate.den);
    const source = (of: Event, frame: number) => framesTimecode(frame, of.rate, of.drop);
    const line = (of: Event, code: string, sourceIn: number, length: number, recordIn: number) =>
      `${number}  ${of.reel.padEnd(8)} ${e.channel.padEnd(5)} ${code.padEnd(9)}${source(of, sourceIn)} ` +
      `${source(of, sourceIn + used(of, length))} ${record(recordIn)} ${record(recordIn + length)}`;
    if (isDropFrameRate(e.rate) && e.drop !== counting) {
      counting = e.drop;
      lines.push(`FCM: ${counting ? "DROP FRAME" : "NON-DROP FRAME"}`);
    }
    const out = e.transition?.out;
    if (e.transition && out) {
      // The outgoing shot as a cut of no length where the dissolve begins, then the incoming one dissolving in.
      lines.push(line(out, "C", out.sourceIn + (out.speed > 0 ? used(out, out.to - out.from) : 0), 0, e.from));
      lines.push(line(e, `${e.transition.code} ${String(e.transition.frames).padStart(3, "0")}`, e.sourceIn, e.to - e.from, e.from));
    } else {
      lines.push(line(e, "C", e.sourceIn, e.to - e.from, e.from));
    }
    if (e.speed !== 1) {
      // Speed in frames a second on the timeline's whole-number base, then the source timecode it starts from. An `M2`
      // timecode is read with colons, its drop-frame counting set by `FCM`.
      const framesPerSecond = e.speed * Math.round(fps);
      const speed = `${framesPerSecond < 0 ? "-" : ""}${Math.abs(framesPerSecond).toFixed(1).padStart(5, "0")}`;
      lines.push(`M2   ${e.reel.padEnd(8)} ${speed}                ${source(e, e.sourceIn).replace(/;/g, ":")}`);
    }
    const held = e.clip.kind === "media" && e.speed === 0;
    if (out?.name) lines.push(`* FROM CLIP NAME: ${oneLine(out.name)}`);
    if (e.name) lines.push(`* ${out ? "TO" : "FROM"} CLIP NAME: ${oneLine(e.name)}${held ? " FF" : ""}`);
    if (held) lines.push("* * FREEZE FRAME");
    if (e.clip.kind === "media" && e.clip.speedKeyframes?.length) lines.push("* SPEED RAMP WRITTEN AT ITS AVERAGE SPEED");
  });
  return `${lines.join("\n")}\n`;
}
