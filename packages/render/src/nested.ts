/**
 * The files of the compound clips that are drawn first (`compound.ts`): only the part a graph reads, without loss, in
 * that graph's own temporary folder. The picture has transparency where nothing is.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { asHeard, clipEnd, type Effect, type MediaAsset, type MediaClip, type Project, type SourceWindow, type Timeline, type TimeRange } from "@scarlet/timeline";
import { hasPixelSizedEffect } from "./effects.js";
import { even, rateArg, runFfmpeg, sampleCount, withStreamInfoFallback } from "./exec.js";
import type { buildFilterGraph, GraphOptions } from "./graph.js";
import { hasLoudnessEffects } from "./masterSound.js";
import { resolveLoudness } from "./programAudio.js";

type Build = typeof buildFilterGraph;
interface Nest {
  project: Project; timeline: Timeline; opts: GraphOptions; build: Build; warn: (message: string) => void;
  /** Where its files go. */
  dir: string;
  signal?: AbortSignal;
}
/** `start`: the second of the compound clip that the file begins at. */
export interface DrawnNest { asset: MediaAsset; file: string; start: number }

/** Pictures read around a window: a seek can want the one before, and a trim the one after. */
const SPARE = 3;
/** More clips than this are mixed a few seconds at a time, so their files aren't all open at once. */
const MOST_CLIPS = 16, PART_SECONDS = 10;
const MOST_PIXELS = 8192;

/** What of the options is about the picture or the sound of what is inside, whatever is around it. */
function inside({ opts }: Nest): GraphOptions {
  return {
    mediaRoot: opts.mediaRoot, lutRoots: opts.lutRoots, transitionPacks: opts.transitionPacks, pictureSource: opts.pictureSource,
    indexedInputs: opts.indexedInputs, rowThreads: opts.rowThreads, signal: opts.signal, soundCacheDir: opts.soundCacheDir,
    ffmpegPath: opts.ffmpegPath, ffprobePath: opts.ffprobePath, chromePath: opts.chromePath, captionRenderer: opts.captionRenderer,
    fontFile: opts.fontFile, fontDirs: opts.fontDirs,
  };
}

/** The size to draw it at: the video's, or larger when it is shown larger, so that it isn't enlarged from a small picture. */
function drawnSize(clip: MediaClip, effects: readonly Effect[], { width, height }: Project["settings"], W: number, H: number) {
  if (hasPixelSizedEffect(effects)) return { width: even(width), height: even(height) };
  const scale = Math.max(1, clip.transform?.scale ?? 1, ...(clip.keyframes ?? []).map(key => key.transform.scale ?? 1));
  const most = Math.max(1, Math.min(Math.ceil(scale), 2 * Math.max(1, width / W), MOST_PIXELS / Math.max(W, H)));
  return { width: even(W * most), height: even(H * most) };
}

/** A canvas rounded to whole pixels is a hair off the video's shape: its pixels are then a hair off square. */
function pixelShape({ width, height }: Project["settings"], drawn: { width: number; height: number }) {
  const across = width * drawn.height, down = height * drawn.width;
  return across === down ? undefined : `setsar=r=${across}/${down}:max=100000000`;
}

const heardIn = (timeline: Timeline, { start, end }: TimeRange) => asHeard(timeline).tracks.reduce((n, track) => n + (track.muted ? 0
  : track.clips.filter(clip => clip.kind === "media" && clip.enabled !== false && clip.volume > 0 && clip.timelineIn < end && clipEnd(clip) > start).length), 0);

async function run(graph: Awaited<ReturnType<Build>>, nest: Nest, args: string[]) {
  try {
    for (const warning of graph.warnings) nest.warn(warning);
    await withStreamInfoFallback(["-y", ...graph.args, "-map_chapters", "-1", ...args], nest.signal,
      actual => runFfmpeg(actual, { ffmpegPath: nest.opts.ffmpegPath, signal: nest.signal }));
  } finally { await graph.cleanup(); }
}

/** Draw what `clip` shows between two seconds of it, for a canvas of `W` by `H`. */
export async function drawNest(nest: Nest, asset: MediaAsset, clip: MediaClip, effects: readonly Effect[], window: Pick<SourceWindow, "start" | "end">, W: number, H: number): Promise<DrawnNest> {
  const { project, dir } = nest, { fps } = project.settings;
  const first = Math.max(0, Math.floor(window.start * fps + 1e-6) - SPARE), end = Math.max(first + 1, Math.ceil(window.end * fps - 1e-6) + SPARE);
  const range: TimeRange = { start: first / fps, end: end / fps };
  const size = drawnSize(clip, effects, project.settings, W, H);
  const file = path.join(dir, `nest-${clip.id.replace(/[^\w-]/g, "_")}-${first}.mov`);
  const graph = await nest.build(project, nest.timeline, range, { ...inside(nest), ...size, tempDir: dir, pictureOnly: true, seeThrough: true, pictureFilter: pixelShape(project.settings, size) });
  await run(graph, nest, ["-frames:v", String(end - first), "-c:v", "ffv1", "-level", "3", "-g", "1", "-pix_fmt", "yuva420p", "-r", rateArg(fps), file]);
  return { file, start: range.start, asset: { ...asset, id: file, path: file, ...size, duration: range.end + 1 } };
}

/** Mix what `clip` plays between two seconds of it, on the samples a whole mix would have there. */
export async function mixNest(nest: Nest, clip: MediaClip, from: number, to: number): Promise<{ file: string; start: number }> {
  const { project, dir, opts } = nest, { sampleRate, audioChannels } = project.settings;
  const start = Math.max(0, Math.floor(from)), end = Math.max(start + 1, Math.ceil(to));
  const levelled = hasLoudnessEffects(nest.timeline)
    ? await resolveLoudness(project, nest.timeline, opts.soundCacheDir ?? dir, { ...inside(nest), tempDir: dir }) : nest.timeline;
  const name = path.join(dir, `nest-${clip.id.replace(/[^\w-]/g, "_")}-${start}`);
  const wave = ["-ar", String(sampleRate), "-ac", String(audioChannels)];
  const mix = async (range: TimeRange, output: string[]) => run(await nest.build(project, levelled, range, {
    ...inside(nest), tempDir: dir, audioOnly: true, audioSamples: sampleCount(range.start, range.end, sampleRate), audioJoined: range,
  }), nest, ["-c:a", "pcm_f32le", ...wave, ...output]);
  const file = name + ".wav";
  if (heardIn(levelled, { start, end }) <= MOST_CLIPS) {
    await mix({ start, end }, ["-rf64", "auto", file]);
    return { file, start };
  }
  const whole = name + ".f32", part = name + ".part";
  for (let at = start; at < end; at += PART_SECONDS) {
    await mix({ start: at, end: Math.min(end, at + PART_SECONDS) }, ["-f", "f32le", part]);
    await fs.appendFile(whole, await fs.readFile(part));
  }
  await runFfmpeg(["-y", "-f", "f32le", "-ar", String(sampleRate), "-ac", String(audioChannels), "-i", whole, "-c", "copy", "-rf64", "auto", file],
    { ffmpegPath: opts.ffmpegPath, signal: nest.signal });
  await Promise.all([whole, part].map(f => fs.rm(f, { force: true })));
  return { file, start };
}
