/**
 * Cut list → ffmpeg filter graph.
 *
 * One range of the timeline becomes: a `color` canvas at the project size and
 * frame rate, every visible video/colour clip overlaid bottom track first,
 * captions drawn on top with drawtext, and every audible clip trimmed,
 * positioned with adelay and summed with amix. Each media clip is its own
 * `-ss/-t` input so long sources are only decoded where they are used.
 *
 * Time 0 of the output is `range.start`. Clip-local effects (fades, keyframes)
 * are evaluated in clip time by shifting PTS so that a clip's first visible
 * frame carries the timestamp it would have had if the clip were not trimmed.
 *
 * The graph is written to a temp file and passed with `-/filter_complex`
 * (ffmpeg >= 7; `-filter_complex_script` before that) to stay clear of the
 * Windows command-line length limit.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  asHeard,
  cutsOut,
  effectsFromStart,
  hasEffectKeys,
  mediaSourceWindow,
  movedKeys,
  pictureOrder,
  parseColor,
  speedAt,
  speedRampSlices,
  changesUnder,
  type AdjustmentClip,
  type BlendMode,
  type Clip,
  type ColorClip,
  type Effect,
  type MediaAsset,
  type MediaClip,
  type Project,
  type SourceWindow,
  type SpeedRampSlice,
  type Timeline,
  type TimeRange,
  type TransitionPlan,
} from "@scarlet/timeline";
import { fileInDirectoryAsync } from "./assetPath.js";
import { moviePcm, planAudioSeek } from "./audioSeek.js";
import { audioMixStreamsFilter, resolveAudioTrack, type ResolvedAudioTrack } from "./audioTrack.js";
import { AbortError, INDEXED_MP4_INPUT, LOCAL_MEDIA_INPUT, SOURCE_AUDIO_CLOCK, agreesColor, canDeleteAmbientViewing, even, failureReason, ffmpegMajor, fnum, forgetsEnds, forgetsRate, logReason, logRender, requireDrawtext, threadedAvcPreview } from "./exec.js";
import { removeTemporary } from "./heldFile.js";
import { seekInput } from "./matroskaSeek.js";
import { NO_INDEX, OWN_CLOCK, PICTURE_EDGE, ROUNDED, beatOf, breaksRate, counted, declaredRate, earlyEnd, exactRate, fromMoment, hair, hasSteadyRate, heldFrames, isUneven, nearsEnd, onScreenSeek, opensWithin, pictureAt, pictureEnd, pictureFrom, pictureOn, promisesRate, showsUntil, standsStill, timedHolds } from "./pictureSeek.js";
import { packedGraphicPath, restoreGraphicFile } from "./graphicRestore.js";
import { cutOut, limited, matteRead, matteShape, matteStream, pastMask, wornMask, type SubjectMask } from "./matte.js";
import { checkedGraphicFile } from "./graphicKey.js";
import { nestedTimeline, played } from "./compound.js";
import { drawNest, mixNest, type DrawnNest } from "./nested.js";
import { audioEffectDelay, effectFilters, effectKind, hasAlphaVaryingEffect, hasPixelSizedEffect, hasSdrGrade, logConversionFilters, onlyColors, playedEffects, staticOnStill } from "./effects.js";
import { convertTransfer, transferTag } from "./hdrConversion.js";
import { canZscale, stillLookFilters, toneMapChain, type HdrTransfer, type SdrLook } from "./hdr.js";
import { clipSoundContext, heardFades, isStretchedPart, masterSoundEffects, samplePlacement, sectionMixSpan, sourceSampleOverride, withSoundContext, type SectionClock } from "./masterSound.js";
import { soundClock } from "./streamStart.js";
import { STRETCH_JOIN, STRETCH_LOOKAHEAD, stretchedReads, usesRampAudio } from "./stretchedSound.js";
import { clipLogConversion, LOG_C3_TRANSPORT, logConversionOf, yuvInputFilters } from "./logConversion.js";
import { fromRgb, rec601Ink, recordingColors, STILL_COLORS, unpairedLayout, VIDEO_COLORS } from "./videoColors.js";
import type { FontOptions } from "./fonts.js";
import { hasVisibleCaptions } from "./captionCues.js";
import { renderChromeCaptions, resolveCaptionRenderer, type CaptionRendererMode } from "./chromeCaptions.js";
import { buildCaptionDrawtexts, wrapText } from "./graphCaptions.js";
import { adjacentPictureReads, checkCoverEdges, collectCanvasCovers, directExportPicture, heldPictures, onCanvasClock, opaqueCanvasSource, opaqueOriginal, overlayWindow, sectionPictureClock, shownToEnd, startsBetween } from "./graphOptimize.js";
import {
  COARSE_TICK,
  FRAME_SLACK,
  applyCanvasMask,
  atempoFactors,
  canPerspective,
  clipPlacement,
  endsAtCut,
  fadeOutLead,
  opacityFilters,
  ffColor,
  fillsFrames,
  holdsFrame,
  holdsSample,
  isAnimatedTransform,
  keyframeExpr,
  needsPerspectiveStage,
  layerSize,
  opaqueCanvasWindow,
  overlayPosition,
  previewCopyHeight,
  proxyHeightForClip,
  resolveTransform,
  roundedCanvasAspect,
  shrinksPicture,
  signed,
  smoothTransformStages,
  speedRampPtsExpr,
  stopsShort,
  transformChain,
  usesCanvasStage,
  videoClockStart,
  wholeFrameShift,
  type AnimatedTransform,
  type Placement,
} from "./graphTransform.js";
import { CUDA_FRAMES_INPUT, CUDA_INPUT, KEPT_GRAPH_INPUT, knownSize, PRORES_INPUT, takesAnySize, TILES_INPUT, VIDEOTOOLBOX_INPUT, webmAlphaInput } from "./mediaInput.js";
import { isPlatformDecoder, platformDecodeArgs, type PlatformDecoder } from "./platformDecode.js";
import { cudaDecodes, hasIndexedAvc, hasIndexedClock, hasPalette, isQuickTimeAvc, isStillAsset, parseRate, photoTiles, probeMedia, sampleAspectRatio, storedAsShown, unnamedMatrix, verifiedQuickTimeIndex, type ProbeResult } from "./probe.js";
import { sphericalLayerFilters } from "./spherical.js";
import { applyJoinOverlays, applyLayerMotions, motionOffsets, motionsIn, planTransitions, type TransitionMotion } from "./transitions.js";

/**
 * The preview copy a layer reads: one as tall as it needs, else, for a moving preview, a whole copy up to a third
 * smaller (`previewCopyHeight`) rather than the original. A still is read at the size it's shown.
 */
async function previewCopy(source: NonNullable<GraphOptions["pictureSource"]>, asset: MediaAsset, from: number, to: number, needed: number, still: boolean) {
  const copy = await source(asset, from, to, needed);
  const smaller = previewCopyHeight(needed);
  return copy ?? (still || smaller >= needed ? undefined : await source(asset, from, to, smaller, true));
}

export {
  atempoFactors,
  clipPlacement,
  directExportPicture,
  endsAtCut,
  ffColor,
  fillsFrames,
  holdsFrame,
  holdsSample,
  keyframeExpr,
  proxyHeightForClip,
  videoClockStart,
  wrapText,
};

export interface GraphOptions extends FontOptions {
  /** Fixed for every segment of a 10-bit Original quality export. */
  outputHdr?: HdrTransfer;
  /** Only a caller that checks coversComplete after decoding may omit layers behind untimed recordings. */
  verifyCoverEdges?: boolean;
  /** The caller can retry with ordinary overlays if a source changes shape during decoding. */
  copyOpaque?: boolean;
  decoder?: "videotoolbox" | "videotoolbox-hevc" | "cuda" | PlatformDecoder;
  /** Look for an original picture the delivery encoder can read directly. */
  directPicture?: boolean;
  /** When the timeline was sliced after planning, use the original transitions and picture-only layers. */
  transitions?: Pick<TransitionPlan, "motions" | "layers">;
  /** Map of imported custom transition pack id -> absolute video path on disk, or undefined for one that isn't here. */
  transitionPacks?: Readonly<Record<string, string | undefined>>;
  /** Reuse probed movie headers for seeks when the caller supports discovery fallback. */
  indexedInputs?: boolean;
  /**
   * A short read the editor waits on: an HEVC original with wavefront rows or tiles (`ProbeResult.rowParallel`) that
   * decodes on the CPU uses slice threads, which decode each picture's rows at once, instead of frame threads.
   */
  rowThreads?: boolean;
  signal?: AbortSignal;
  /** `stretched`: no copy as tall as the layer needs was found, and a moving preview asks again for a smaller whole one. */
  pictureSource?: (asset: MediaAsset, from: number, to: number, minimumHeight: number, stretched?: boolean) => Promise<{ file: string; start: number } | undefined>;
  /** Program mixes supply their own pre-roll. "range" auditions the exact mix of a standalone video preview. */
  audioOnly?: boolean | "range";
  /** Exact sample count for a lossless delivery mix segment. */
  audioSamples?: number;
  /** A playback section's sound is placed on its own sample clock (`sectionClock`). */
  sectionClock?: SectionClock;
  /** The part of the range whose sound is joined to other sections', so a clip that goes on in them has to meet itself there. */
  audioJoined?: TimeRange;
  /** Filters on the finished sound, after the master effects and the exact length: a pre-roll dropped, a measurement. */
  audioFilter?: string;
  pictureOnly?: boolean;
  /** Draw this clip alone, as it is drawn among the others. */
  only?: string;
  /** Nothing is under the pictures: the finished one is see-through where they are, and has the alpha of what they add up to. */
  seeThrough?: boolean;
  /** Where the levels measured inside a compound clip are kept. */
  soundCacheDir?: string;
  /** Internal analysis filters applied to the completed picture, before the output map. */
  pictureFilter?: string;
  /** Absolute directory that relative `MediaAsset.path`s resolve against. */
  mediaRoot: string;
  /** Optional extra trusted directories (such as library-wide style guides) for `.cube`/`.3dl` LUTs. */
  lutRoots?: readonly string[];
  /** Output canvas; defaults to the project settings. Previews pass a smaller size. */
  width?: number;
  height?: number;
  fps?: number;
  /** Sample a single picture at range.start, without decoding audio. */
  singleFrame?: boolean;
  /** Distinct output labels for alternative pictures sharing one FFmpeg input. */
  singleFrameIndex?: number;
  /** Where the filter script and caption text files are written (default os.tmpdir()). */
  tempDir?: string;
  /** Probe cache keyed by media id, consulted when an asset lacks `hasAudio`. */
  probes?: Map<string, ProbeResult>;
  ffprobePath?: string;
  ffmpegPath?: string;
  /** Explicit Chrome/chrome-headless-shell path for Chrome caption rendering. */
  chromePath?: string;
  /** Caption renderer mode: "auto" (default: Chrome with drawtext fallback), "chrome", or "drawtext". */
  captionRenderer?: CaptionRendererMode;
}

export interface FilterGraph {
  copiedOpaque?: boolean;
  /** If any cover ended early, render again without verifyCoverEdges before publishing this output. */
  coversComplete?: () => Promise<boolean>;
  /** A candidate for direct encoding. The encoder must verify its decoded frame clock before publishing. */
  directPicture?: { file: string; start: number; frames: number };
  /** ffmpeg argv after the binary: inputs, the filter script option and output maps. */
  args: string[];
  /** Keep the decoder and seek arguments separate when several graphs read the same frame. */
  inputArgs: string[];
  filterArgs: string[];
  /** Input files in `-i` order (one per media clip). */
  inputs: string[];
  /** The file each clip's picture comes from, how it is read, and what it goes through up to the canvas (`followSteps`). */
  pictures: Map<string, { file: string; args: string[]; steps: string[]; forgets: boolean }>;
  warnings: string[];
  /** The filter graph text (also written to `scriptPath`). */
  graph: string;
  scriptPath: string;
  videoLabel: string;
  audioLabel: string;
  /** False when the audio output is generated silence. */
  hasAudio: boolean;
  width: number;
  height: number;
  fps: number;
  duration: number;
  range: TimeRange;
  /** Chrome was to draw the captions and couldn't, so FFmpeg's text drew them. */
  captionFallback?: true;
  /** Remove the temp directory holding the script and caption files. */
  cleanup: () => Promise<void>;
}

/** How a media clip's picture enters the graph. */
interface MediaPicture {
  copyOpaque: ReturnType<typeof opaqueCanvasWindow>;
  still: boolean;
  /** The stream group that is the whole of a photo kept in tiles, whose first stream is one tile (`ProbeResult.tiles`). */
  tiles?: number;
  /** Shrink the CUDA frames on the GPU before they come back to memory. */
  cudaScale: boolean;
  /** An original recording, whose pictures may change their size on the way. */
  resizes?: boolean;
  /** The layout its pictures are brought to first, where FFmpeg would lose their colours in the one they come in (`unpairedLayout`). */
  unpaired?: string;
  /** Where the clip's first frame is in an input it shares with the clips beside it. */
  sharedStart?: number;
  /** What its pictures go through first, where they aren't as a seek to the clip should give them (`pictureSeek.ts`). */
  opening: string[];
  clock?: ReturnType<typeof sectionPictureClock>;
  /** A still read once and repeated in the graph. */
  held: boolean;
  /** A moving graphic whose visible window stays inside one recorded static hold, decoded once and repeated. */
  heldStatic?: boolean;
  /** A still or a held frame that would run out before its last frame (`stopsShort`). */
  short: boolean;
  /** One picture on every project frame (`fillsFrames`). */
  filled: boolean;
  /** Clamp unclocked mid-clip seeks by `trim=end` rather than `trim=duration` so a late seek never reads past `sourceOut`. */
  trimByEnd?: boolean;
  /** How much less than its own length a clip plays of its input, where that begins on a whole tick of the file's clock. */
  lag?: number;
  /** How often its last picture is repeated to reach the end of the clip (`heldPictures`). */
  repeats: number;
  sourceYuv?: boolean | string;
  /** Into the finished video's colours (`recordingColors`), before anything else is done to the picture. */
  colors: string[];
  toneMap: string[];
  /** Applied after a clip's own effects on SDR single-frame renders (e.g. lifting iPhone 1/1.96 codes to sRGB). */
  stillLook: string[];
  /** Drawn at half its pixels or fewer, from the recording itself: its colours are worked out on the small picture (`shrinksPicture`). */
  shrinks: boolean;
  sourceHdr?: HdrTransfer;
  /** Fully opaque until its corners are rounded (a picture without alpha and no effect that could give it some), over several frames. */
  opaque: boolean;
  /** Resolved transform (computed once so input setup and filter graph agree on smooth animation). */
  tf: AnimatedTransform;
  /** Render animated scale/x/y via subpixel `perspective` instead of integer `scale:eval=frame` + `overlay`. */
  smooth: boolean;
  /** Source metadata used for smooth working-size and canvas-coverage checks. */
  source?: { width?: number; height?: number; hasAlpha?: boolean; sar?: number };
  /** Merged clip + track effects. */
  effects: Effect[];
  /** Pixels of the preview copy read for each of the source's, where its effects are measured in pixels (`EffectContext.pixelScale`). */
  pixelScale?: number;
  /** Exact source window `[start, end]` read for this visible placement. */
  sourceWindow?: SourceWindow;
  /** Precomputed speed-ramp slices when `clip.speedKeyframes` is active. */
  rampSlices?: SpeedRampSlice[];
  /** The clip's subject mask, as `matteStream` pairs it with the pictures that are read. */
  matte?: { worn: SubjectMask; picture: string; mask: string; width: number; height: number; pixFmt?: string; unpaired?: string };
}

// Only restored projects carry these files. A backup never installs its packs in the shared library.
const restoredPacks = ".scarlet-transitions";
export function restoredTransitionNames(packId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(packId)) return [];
  return [".mov", ".mp4", ".m4v", ".webm", ".mkv", ".avi"].map(ext => restoredPacks + "/" + packId + ext);
}

export async function restoredTransitionFile(mediaRoot: string, packId: string) {
  const dir = await fs.lstat(path.join(mediaRoot, restoredPacks)).catch(() => undefined);
  if (!dir?.isDirectory()) return;
  for (const name of restoredTransitionNames(packId)) {
    const file = await fileInDirectoryAsync(mediaRoot, name);
    if (file) return file;
  }
}

export async function buildFilterGraph(
  project: Project,
  timeline: Timeline,
  range: TimeRange,
  opts: GraphOptions,
): Promise<FilterGraph> {
  const tmp = await fs.mkdtemp(path.join(opts.tempDir ?? os.tmpdir(), "scarlet-graph-"));
  const cleanup = () => removeTemporary(tmp);
  try {
    const read = played(project, timeline);
    return await writeFilterGraph(read.project, read.timeline, range, opts, tmp, cleanup);
  } catch (e) {
    await cleanup();
    throw e;
  }
}

async function writeFilterGraph(
  project: Project, timeline: Timeline, range: TimeRange, opts: GraphOptions,
  tmp: string, cleanup: () => Promise<void>,
): Promise<FilterGraph> {
  // A track's solo, level and pan, as its tracks' mutes, its clips' volume and a pan effect.
  timeline = asHeard(timeline);
  const settings = project.settings;
  const hdrOutput = opts.outputHdr;
  const overlayFormat = hdrOutput ? ":format=yuv420p10" : "";
  const hdrTags = hdrOutput ? "setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=" + transferTag(hdrOutput) : "";
  const W = even(opts.width ?? settings.width);
  const H = even(opts.height ?? settings.height);
  const frameAspect = roundedCanvasAspect(W, H, settings);
  const fps = opts.fps ?? settings.fps;
  const SR = settings.sampleRate;
  const layout = settings.audioChannels === 1 ? "mono" : "stereo";
  const R0 = range.start;
  const R1 = range.end;
  const D = R1 - R0;
  if (!(D > 0)) throw new Error(`empty render range ${R0}..${R1}`);

  const warnings: string[] = [];
  const warn = (m: string) => {
    if (!warnings.includes(m)) warnings.push(m);
  };
  // FFmpeg before 7 doesn't pass on which colours a picture is in, and draws in Rec. 601 itself.
  const old = !opts.audioOnly && !await agreesColor(opts.ffmpegPath);
  const forgets = !opts.audioOnly && await forgetsEnds(opts.ffmpegPath);
  const untimed = !opts.audioOnly && await forgetsRate(opts.ffmpegPath);
  // From 7 on, asking for the format in these colours makes every step before it agree on them.
  const inVideoColors = (format: string) => `format=${format}${old ? "" : ":color_spaces=bt709:color_ranges=tv"},${VIDEO_COLORS}`;
  const videoFormat = opts.seeThrough ? "yuva420p" : "yuv420p";
  /** Black, white and grey are the same in every standard. */
  const neutral = (color: string) => /^(?:black|white|0x(..)\1\1)(?:@|$)/i.test(color);
  /** Hold one picture of a colour as long as its source would: a tick rounded to microseconds must precede the end, even at a fractional cut. */
  const repeatColor = (seconds: number) => [`tpad=stop_mode=clone:stop=${Math.ceil(seconds * fps)}`, `select='lt(round(t*1000000),${Math.round(Number(fnum(seconds)) * 1e6)})'`];
  let labelN = 0;
  const label = (p: string) => `[${p}${labelN++}]`;
  const media = new Map(project.media.map((m) => [m.id, m]));
  const probes = opts.probes ?? new Map<string, ProbeResult>();
  const effectCtx = { tempDir: tmp, mediaRoot: opts.mediaRoot, lutRoots: opts.lutRoots, nextLabel: (p: string) => `${p}${labelN++}`, sampleRate: SR, warn };
  // Transitions add picture-only layers around their joins and move the clips either side.
  const transitions = opts.transitions
    ? { timeline, motions: opts.transitions.motions, layers: opts.transitions.layers }
    : planTransitions(timeline, media, fps);
  timeline = transitions.timeline;
  const motionsOf = (id: string): TransitionMotion[] => motionsIn(transitions.motions.get(id), R0, R1);

  // Lazy fallback resolver for imported global transition packs when callers didn't pass `transitionPacks` explicitly.
  let libraryPacks: Map<string, string> | undefined;
  const restored = new Map<string, string | undefined>();
  const packFileFor = async (packId: string | undefined): Promise<string | undefined> => {
    if (!packId) return undefined;
    if (!restored.has(packId)) restored.set(packId, await restoredTransitionFile(opts.mediaRoot, packId));
    const local = restored.get(packId);
    if (local) return local;
    if (opts.transitionPacks && packId in opts.transitionPacks) {
      // It can have been deleted since the caller looked.
      const file = opts.transitionPacks[packId];
      return file && fs.access(file).then(() => file, () => undefined);
    }
    const txDir = path.resolve(opts.mediaRoot, "../../../transitions");
    if (!libraryPacks) {
      libraryPacks = new Map();
      const raw = await fs.readFile(path.join(txDir, "index.json"), "utf8").catch(() => "");
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Array<{ id?: string; path?: string }>;
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item?.id === "string" && typeof item?.path === "string") {
                libraryPacks.set(item.id, item.path);
              }
            }
          }
        } catch { /* ignore invalid manifest */ }
      }
    }
    // The list can still name one whose file is gone.
    const listed = libraryPacks.get(packId);
    return listed && fileInDirectoryAsync(txDir, listed);
  };
  const packProbes = new Map<string, Promise<ProbeResult | undefined>>();
  const probePack = (file: string) => {
    const probe = packProbes.get(file) ?? probeMedia(file, { ffprobePath: opts.ffprobePath, signal: opts.signal }).catch(() => undefined);
    packProbes.set(file, probe);
    return probe;
  };
  /**
   * The pack as one layer or one track reads it. A stream can be read once: the second to name it was given the first
   * input's picture in its place. So each has a stream of its own, off the one input: a matte for the picture's lead-in
   * before the join and for the clip itself after it, an overlay for every track that changes picture through the pack.
   */
  const preparePackStream = async (m: TransitionMotion, mode: "alpha" | "screen" | "luma"): Promise<string | undefined> => {
    const file = await packFileFor(m.packId);
    if (!file) {
      warn(`transition pack ${m.packId} isn't here; its join plays without it`);
      return undefined;
    }
    const probed = await probePack(file);
    const joinDur = Math.max(1 / fps, m.end - m.start);
    const packDur = probed?.duration || joinDur;
    const visStart = Math.max(0, m.start);
    const visEnd = Math.min(D, m.end);
    if (visEnd <= visStart) return undefined;
    const speedRatio = packDur / joinDur;
    // A section can start partway through one of the pack's pictures. A seek to there gives the next one, which came ahead
    // of its time, as did all after it. So the read starts a quarter of a picture before the one on screen, which began
    // `behind` seconds of the pack ago.
    const from = Math.max(0, (visStart - m.start) * speedRatio), rate = probed?.fps;
    const behind = from && rate ? from - Math.floor(from * rate + 1e-4) / rate : 0;
    const seekPack = from && rate ? Math.max(0, from - behind - 0.25 / rate) : from;
    const readPack = Math.max(1 / fps, Math.min(packDur - seekPack, from - seekPack + (visEnd - visStart) * speedRatio + 1 / fps));
    const seeThrough = mode === "alpha" ? probed : undefined;
    // As footage is read.
    const colors = recordingColors(probed).map(step => step + ",").join("");
    const idx = addInput([...await webmAlphaInput(seeThrough, opts.ffmpegPath, warn), ...(seekPack > 0 ? ["-ss", fnum(seekPack)] : []), "-t", fnum(readPack)], file);
    // A matte gives only its brightness. In the stack's matrix, because the clip it covers takes the matte's (scale2ref).
    const fmt = mode === "alpha" ? "yuva444p" : mode === "luma" ? hdrOutput ? "gray" : "gray,setparams=colorspace=bt709" : hdrOutput ? "gbrp10le" : "gbrp";
    const out = label("pk");
    // Each of its pictures shows from the first frame after it comes. An overlay is put on the frames of the video. A matte
    // covers a layer, whose pictures keep their own times between those frames: a little ahead, the one for each of them is
    // there by then. Put on the video's frames too, its first came after the layer's own, which showed whole until then,
    // and the rest came a frame or two late. At the usual rates pictures come at a half, a quarter or a fifth of a frame,
    // and this much ahead or late none of them comes right on the edge, where rounding would decide. It stays on the last
    // frame it runs into, as footage does.
    const at = signed(visStart - behind / speedRatio + (mode === "luma" ? -0.23 : 0.23) / fps, "/TB");
    lines.push(
      `[${idx}:v]${colors}scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic,crop=${W}:${H},settb=AVTB,setpts=(PTS-STARTPTS)*${fnum(1 / speedRatio)}${at}${mode === "luma" ? "" : `,fps=${fnum(fps)}:eof_action=pass`},format=${fmt}${out}`,
    );
    return out;
  };

  const inputs: string[] = [];
  const inputArgs: string[][] = [];
  const pictures: FilterGraph["pictures"] = new Map();
  const opened = new Map<string, number>();
  const addInput = (pre: string[], file: string, source: string[] = [...LOCAL_MEDIA_INPUT, "-i", file], shared = true): number => {
    const key = JSON.stringify([file, pre]);
    const previous = opened.get(key);
    if (shared && previous !== undefined) return previous;
    opened.set(key, inputs.length);
    inputArgs.push([...pre, ...source]);
    inputs.push(file);
    return inputs.length - 1;
  };

  const lines: string[] = [];

  const mediaPath = (asset: MediaAsset) =>
    path.isAbsolute(asset.path) ? asset.path : path.join(opts.mediaRoot, asset.path);

  // A successful probe already opened the original. With saved metadata, even a complete
  // export can bypass that probe, so check those graphics once when they are actually read.
  const checkedGraphics = new Set<string>();
  const probeAsset = async (asset: MediaAsset) => {
    const cached = probes.get(asset.id);
    if (cached) return cached;
    const result = await probeMedia(mediaPath(asset), { ffprobePath: opts.ffprobePath, signal: opts.signal, imported: asset });
    if (asset.kind === "graphic") checkedGraphics.add(asset.id);
    probes.set(asset.id, result);
    return result;
  };

  const hasAudio = async (asset: MediaAsset, file: string): Promise<boolean> => {
    if (asset.kind === "audio") return true;
    if (asset.kind === "image") return false;
    if (asset.hasAudio !== undefined) return asset.hasAudio;
    if (isStillAsset(asset, file)) return false;
    try { return (await probeAsset(asset)).hasAudio; }
    catch (e) {
      opts.signal?.throwIfAborted();
      warn(`could not probe ${asset.path}: ${(e as Error).message.split("\n")[0]}`);
      return false;
    }
  };

  // Canvas.
  let blank = "";
  if (!opts.audioOnly) {
    // FFmpeg reads and draws a layer in the range and matrix of the picture under it. Without a label on the canvas
    // they were the first layer's, and a section of full-range footage or of a photo came out unlike the ones beside it.
    // A colour is made in RGB and converted, once.
    const background = opts.seeThrough ? "black@0" : ffColor(timeline.background);
    const canvas = hdrOutput ? /^(black|0x000000|#000000)$/i.test(background)
      ? "format=yuv420p10le," + hdrTags : convertTransfer("sdr", hdrOutput).join(",")
      : neutral(background) ? inVideoColors(videoFormat) : ["format=rgb24", "trim=end_frame=1", ...fromRgb("yuv420p"), ...repeatColor(D)].join(",");
    blank = `color=c=${background}:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(D)},${canvas}`;
    lines.push(`${blank}[base]`);
  }
  let stack = "[base]";
  // Only the initial stack of plain pictures has a known, opaque canvas beneath it.
  const copyCanvas = !!opts.copyOpaque && !!opts.pictureOnly && !opts.singleFrame && !hdrOutput && !frameAspect &&
    !opts.seeThrough && parseColor(timeline.background)?.alpha === 1;
  let opaqueStack = stack;
  const audioLabels: string[] = [];
  const includeAudio = !opts.singleFrame && !opts.pictureOnly;
  // Standalone range renders need the same surrounding mix as playback. Program mixes
  // already supply their expanded range and trim it themselves. Never widen the picture.
  const firstSample = Math.round(R0 * SR), lastSample = Math.round(R1 * SR);
  const span = includeAudio && opts.audioOnly !== true
    ? sectionMixSpan(firstSample, lastSample, masterSoundEffects(timeline), SR) : undefined;
  const mixRange = span && (span.from < firstSample || span.to > lastSample)
    ? { start: span.from / SR, end: span.to / SR } : range;
  let directPicture: FilterGraph["directPicture"];

  const BLEND_MODE_FFMPEG: Record<Exclude<BlendMode, "normal">, string> = {
    screen: "screen",
    multiply: "multiply",
    overlay: "overlay",
    add: "addition",
  };

  /** Change the colours of the stack. What is see-through in it stays so, which the filters that do it don't keep. */
  const onColors = async (change: () => void | Promise<void>) => {
    if (!opts.seeThrough) return change();
    const [colors, whole, mask, changed, out] = [label("sc"), label("sa"), label("sm"), label("sf"), label("s")], before = stack;
    stack = colors;
    await change();
    if (stack === colors) { stack = before; return; }
    lines.push(`${before}split=2${whole},format=yuv420p${colors}`, `${whole}alphaextract${mask}`,
      `${stack}format=yuv420p${changed}`, `${changed}${mask}alphamerge,format=yuva420p${out}`);
    stack = out;
  };

  /** Lay `layer` over the stack where its transform, at `localT`, and its transition `moves` put it. */
  const overlay = (layer: string, pos: { x: string; y: string }, moves: TransitionMotion[], p: Placement, blendMode?: BlendMode) => {
    directPicture = undefined;
    const moved = motionOffsets(moves, W, H);
    const x = moved.x ? (pos.x === "0" ? moved.x : `${pos.x}+${moved.x}`) : pos.x;
    const y = moved.y ? (pos.y === "0" ? moved.y : `${pos.y}+${moved.y}`) : pos.y;
    const { enable } = overlayWindow(p);
    const out = label("s");
    // Before FFmpeg 7 `enable` is asked at the time of the picture read last, which can be this layer's: near a cut a layer was on
    // for a frame too many. Where a layer lies is always asked at the video's own time, so outside its window it lies beside the canvas.
    const window = old ? `x='if(${enable},${x},W)':y='${y}':eof_action=pass` : `x='${x}':y='${y}':eof_action=pass:enable='${enable}'`;
    if (blendMode && blendMode !== "normal") {
      const ffMode = BLEND_MODE_FFMPEG[blendMode];
      const tb = label("bt");
      const topRgb = label("blr");
      const topA = label("bla");
      const topC = label("blc");
      const alphaM = label("blm");
      const botOrig = label("bo");
      const botC0 = label("bc0");
      const botC = label("bc");
      const blended = label("bm");
      const blendedA = label("bma");
      // FFmpeg 6 multiplies two bright values of 16 bits past what it can hold, and leaves black. It also has to be told the matrix
      // both ways, or it comes back from RGB by another.
      const [rgb, back] = !hdrOutput ? ["format=gbrp", ""] : !old ? ["format=gbrp16le", ""]
        : ["scale=in_color_matrix=bt2020:in_range=tv,format=gbrp14le", "scale=out_color_matrix=bt2020:out_range=tv,"];
      const ground = `color=c=black@0:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(D)},`;
      const place = `overlay=${window}:format=auto`;
      if (hdrOutput) {
        // In ten bits FFmpeg gets the colours wrong on a see-through ground, and only the transparency right. So the layer's
        // colours are placed on a solid one, as if it had no transparency. Both have a colour for every pixel, as RGB does:
        // with one for every four, a layer moves by two pixels at a time and its edge takes some of the ground's colour.
        // Only FFmpeg 6.1 and later can be told so: `auto` keeps what it is given there, and draws in eight bits before.
        const [clear, solid, picture, alpha] = [label("btc"), label("bts"), label("blp"), label("blt")];
        lines.push(`${ground}format=yuva444p10le,${hdrTags},split=2${clear},format=yuv444p10le${solid}`, `${layer}format=yuva444p10le,split=2${alpha},format=yuv444p10le${picture}`,
          `${solid}${picture}${place}${topRgb}`, `${clear}${alpha}${place},format=yuva444p10le${topA}`);
      } else {
        lines.push(`${ground}format=rgba${tb}`, `${tb}${layer}${place},split=2${topRgb}${topA}`);
      }
      lines.push(`${topRgb}${rgb}${topC}`);
      lines.push(`${topA}${hdrOutput ? "extractplanes=a" : "alphaextract"}${alphaM}`);
      const botA = opts.seeThrough ? label("boa") : "";
      lines.push(`${stack}split=${botA ? 3 : 2}${botOrig}${botC0}${botA}`);
      lines.push(`${botC0}${rgb}${botC}`);
      // Where the ground is see-through there is nothing to mix with, and the layer is as it is.
      let mix = `${botC}${topC}blend=all_mode=${ffMode}:enable='${enable}'`;
      if (opts.seeThrough) {
        const [upper, lone, mixed, share] = [label("blu"), label("bln"), label("blx"), label("bls")];
        lines.push(`${topC}split=2${upper}${lone}`, `${botA}format=yuva420p,alphaextract,format=gbrp${share}`, `${botC}${upper}blend=all_mode=${ffMode}:enable='${enable}'${mixed}`);
        mix = `${lone}${mixed}${share}maskedmerge`;
      }
      if (hdrOutput) {
        // alphamerge would take the picture down to eight bits, so its planes are joined instead (`repeatCoverageAlpha`).
        const yuv = [label("bmy"), label("bmu"), label("bmv")].join("");
        lines.push(`${mix},${back}format=yuv420p10le,extractplanes=y+u+v${yuv}`, `${yuv}${alphaM}mergeplanes=0x00102030:yuva420p10le${blendedA}`);
      } else {
        lines.push(`${mix},format=yuva420p${blended}`);
        lines.push(`${blended}${alphaM}alphamerge${blendedA}`);
      }
      lines.push(`${botOrig}${blendedA}overlay=0:0:eof_action=pass:enable='${enable}'${overlayFormat}${out}`);
      stack = out;
      return;
    }
    // Every layer shares the same half-open `[pos - FRAME_SLACK, pos + vis - FRAME_SLACK)` window, so two clips
    // meeting at a cut — even a fraction of a millisecond past a frame — hand off cleanly on the exact same frame.
    lines.push(
      `${stack}${layer}overlay=${window}${overlayFormat}${out}`,
    );
    stack = out;
  };

  /** Clips whose recording's pictures come unevenly, so none can be found by counting. */
  const uneven = new Set<string>();
  /** The record that each recording's pictures are counted by (`counted`). */
  const counts = new Map<string, MediaAsset>();
  // A reversed window ends just after its first displayed frame. Its grade and its preview
  // seek must start on that same source frame regardless of playback speed.
  const reverseFrameStart = (clip: MediaClip, end: number) => {
    const rate = uneven.has(clip.id) ? fps / clip.speed : counts.get(clip.mediaId)?.fps;
    return Math.max(clip.sourceIn, end - (rate ? 1 / rate : 0));
  };

  const videoForMedia = async (clip: MediaClip, idx: number, p: Placement, { copyOpaque, still, tiles, cudaScale, resizes, unpaired, sharedStart, opening, clock, held, heldStatic, short, filled, trimByEnd, lag = 0, repeats, sourceYuv, colors, toneMap, stillLook, shrinks, sourceHdr, tf, smooth, source, opaque, effects: clipEffects, pixelScale, sourceWindow, rampSlices, matte }: MediaPicture) => {
    const speed = clip.speed ?? 1;
    const tenBit = !!hdrOutput && !!sourceHdr;
    const freeze = Boolean(clip.freezeFrame) || Boolean(heldStatic);
    const reversed = Boolean(clip.reverse) && !freeze;
    const ramped = !freeze && Boolean(rampSlices?.length);
    const srcDur = sourceWindow?.duration ?? (still ? p.vis : p.vis * speed);
    /** Up to where it plays of its input, which holds one picture of it at least. */
    const taken = (length: number) => trimByEnd ? `trim=end=${fnum(length - lag)}` : `trim=duration=${fnum(Math.max(0.001, length - lag))}`;
    const moves = motionsOf(clip.id);
    const chain = [...opening];
    // What moves the picture in time, before its mask is laid on it, does the same to the mask (`matte.ts`).
    const times = [...opening];
    const inTime = (...steps: string[]) => { chain.push(...steps); times.push(...steps); };
    const div = speed !== 1 && !still ? `/${fnum(speed)}` : "";
    const localStart = videoClockStart(clip, p.local0, clipEffects);
    const effectContext = {
      ...effectCtx, sourceYuv, still, tenBit: tenBit && !source?.hasAlpha, constantAlpha: opaque && !still && !freeze && staticOnStill(clipEffects), pixelScale,
      gradeClock: {
        localStart, sourceStart: reversed ? reverseFrameStart(clip, sourceWindow?.end ?? clip.sourceOut) : (sourceWindow?.start ?? clip.sourceIn),
        speed: freeze || still || opts.singleFrame ? 0 : reversed ? -speed : speed, ramp: rampSlices,
      },
    };
    const worn = matte && { ...matte, ...(clip.sphericalCamera && { width: W, height: H }), mask: label("mz"), hdr: tenBit, name: () => `mt${labelN++}` };
    let pictureFilters: string[], beforeMask = clipEffects;
    if (!matte || !worn) pictureFilters = effectFilters(clipEffects, "video", effectContext);
    else {
      const steady = (e: Effect) => e.type === "stabilize" && e.enabled !== false;
      const alpha = source?.hasAlpha !== false || hasAlphaVaryingEffect(clipEffects, false);
      if (cutsOut(clip)) {
        if (clipEffects.some(steady)) warn(`clip ${clip.id}: stabilize ignored, as the clip's mask can't follow what it moves`);
        pictureFilters = effectFilters(clipEffects.filter(e => !steady(e)), "video", effectContext);
        stillLook = [...stillLook, cutOut({ ...worn, alpha })];
      } else {
        // The mask limits what is set on the clip. Its track's effects are for everything on the track, and a picture is steadied as a whole.
        const own = beforeMask = clipEffects.filter(e => clip.effects.includes(e) && !steady(e));
        pictureFilters = [limited(effectFilters(own, "video", effectContext), own, { ...worn, alpha }),
          ...effectFilters(clipEffects.filter(e => !own.includes(e)), "video", { ...effectContext, sourceYuv: false })];
      }
    }
    const dress = [...toneMap, ...pictureFilters, ...stillLook];
    // On a recording that is drawn small, they wait for the small picture. See `unpairedLayout` for the layout before it.
    // One whose colours have the wrong name (`yuvInputFilters`) gets the right one first: FFmpeg 9 doesn't scale it without.
    const small = shrinks ? [...colors, ...dress] : [];
    const large = shrinks ? [...(toneMap.includes(LOG_C3_TRANSPORT) ? [LOG_C3_TRANSPORT] : []), ...(unpaired && small.length ? [`format=${unpaired}`] : [])] : [...colors, ...dress];
    // A still's clock ticks once a frame and setpts drops the fraction, so 0.033333 s would land a frame early.
    // A take's clock ticks once a frame too where it has been put on the project's frames (`fps`) before it is moved,
    // as an animated or speed-ramped take is. A time written to six places is a hair under a whole number of such
    // ticks as often as over it, and the take then played a frame early, with nothing on its last frame. There, a
    // thousandth of a tick of give keeps a whole tick whole. A shift that is truly between two ticks still drops to
    // the one before, as it did, so a frame is never later than its time. On a finer clock the fraction dropped is far
    // inside a frame, and the shift is written as it was. A file's own is finer by here (`coarse`).
    let framed = false;
    // Footage put on the project's frames ends on the last frame whose time is before its end. FFmpeg's `fps` ended it
    // on the frame nearest its end, so a take that ran a few milliseconds into a frame had no picture there, and the
    // take after it on the track, which starts past that frame's time, isn't drawn on it either: the frame showed what
    // was under them. The overlay's window still takes off a frame the take only touches (`FRAME_SLACK`).
    const onFrames = `fps=${fnum(fps)}:eof_action=pass`;
    // Undo the exact whole ticks added to enter clip time. Subtracting the
    // fractional offset from each PTS instead truncates 0 and 1 to the same
    // output tick, skipping the second picture and advancing the entire shot.
    const offset = (seconds: number) => (still || freeze) ? `${seconds < 0 ? "-" : "+"}round(${fnum(Math.abs(seconds))}/TB)`
      : framed && !p.pos && seconds < 0 ? `-floor(${fnum(-seconds)}/TB+0.001)`
      : `${signed(seconds, "/TB")}${framed && seconds !== 0 ? "+0.001" : ""}`;
    const shift = p.pos - localStart;
    // A still's output clock rounds `p.pos` to the nearest frame tick; carry that same fractional offset into
    // `perspective`'s clip-local start time so segments stitch cleanly even when `timelineIn` is off-grid.
    const smoothStart = (still || freeze) && !opts.singleFrame
      ? localStart + (Math.round(p.pos * fps) / fps - p.pos)
      : localStart;

    // A recorded hold replaces decoded graphic frames. Its position and duration can
    // both round down, so supply one extra tick and let the overlay window own the cut.
    // Explicit freezes and stills keep their normal duration unless they would stop short.
    const loopTrim = heldStatic || short ? `trim=end_frame=${Math.ceil(p.vis * fps) + 1}` : `trim=duration=${fnum(p.vis)}`;
    // Effects whose settings move run on every picture, after it is on the clip's clock.
    const keyed = hasEffectKeys(clipEffects);
    const repeatFirst = ["loop=loop=-1:size=1:start=0", "settb=AVTB", `setpts=N/${fnum(fps)}/TB`, `fps=${fnum(fps)}`];
    if (clip.sphericalCamera) {
      // Reproject one picture per canvas tick, even when the same source
      // frame spans several ticks. Compute its camera time from the original
      // clip placement, so the first tick of a cached section has its pose.
      const firstFrame = Math.max(0, Math.ceil((p.pos - FRAME_SLACK) * fps));
      const endFrame = Math.ceil((p.pos + p.vis - FRAME_SLACK) * fps);
      if (opts.singleFrame && !clock) {
        inTime("trim=end_frame=1", "settb=AVTB", "setpts=PTS-STARTPTS");
      } else if (freeze) {
        inTime("trim=end_frame=1", "loop=loop=-1:size=1:start=0", "settb=AVTB",
          `setpts=round((N/${fnum(fps)}+${fnum(p.pos)})/TB)`);
      } else if (clock) {
        inTime(`settb=1/${fnum(clock.rate, 12)}`, `setpts=PTS+${clock.start}`);
        // Two independent microsecond roundings can put an exact half-tick
        // on different sides in different sections. Break that tie forward.
        if ("origin" in clock) {
          inTime(`trim=start_pts=${clock.origin}:end_pts=${clock.end}`, "settb=AVTB",
            `setpts=PTS+round((${fnum(p.pos - p.local0, 12)}-${clock.origin}/${fnum(clock.rate, 12)})/TB)+2`);
        } else {
          const trimStart = "minStart" in clock ? `start_pts=${clock.minStart}:` : "";
          const clockOffset = (clock.clipOffset ?? clock.offset ?? clock.graphicOffset ?? 0) + (clock.segmentShift ?? 0);
          inTime(`trim=${trimStart}end_pts=${clock.end}`, "tpad=stop_mode=clone:stop=1", "settb=AVTB",
            `setpts=round(PTS${div}+${fnum(clockOffset, 12)}/TB)+2`);
        }
      } else {
        inTime(trimByEnd ? `trim=end=${fnum(srcDur)}` : `trim=duration=${fnum(srcDur)}`, "setpts=PTS-STARTPTS");
        if (reversed) inTime("reverse", "setpts=PTS-STARTPTS");
        inTime("settb=AVTB");
        if (ramped && rampSlices) inTime(`setpts='round((${speedRampPtsExpr(rampSlices)}+${fnum(p.pos)})/TB)'`);
        else inTime(`setpts=round(PTS${div}+${fnum(p.pos)}/TB)`);
      }
      if (!opts.singleFrame || clock) {
        inTime(`${onFrames}:start_time=${fnum(firstFrame / fps, 12)}`, `trim=end_pts=${endFrame}`);
      }
      chain.push(...colors);
      const seen = async (name: string) => sphericalLayerFilters(clip.sphericalCamera!, W, H, name, path.join(tmp, `${name}.txt`),
        fps, opts.singleFrame ? 0 : firstFrame, opts.singleFrame ? 0 : endFrame,
        opts.singleFrame ? p.local0 : p.local0 - p.pos, opts.ffmpegPath);
      chain.push(...await seen(`camera${labelN++}`));
      // A subject mask is of the whole panorama, so the same camera looks at it.
      if (matte) times.push(...await seen(`camera${labelN++}`));

      // Put ordinary picture effects and transforms back on their clip-local clock.
      inTime("settb=AVTB");
      if (opts.singleFrame) inTime(`setpts=round(${fnum(localStart)}/TB)`);
      else if (shift) inTime(`setpts=PTS-round(${fnum(shift)}/TB)`);
      chain.push(...toneMap, ...pictureFilters, ...stillLook);
      if (smooth) {
        const stages = smoothTransformStages(tf, W, H, {
          tenBit, fps, startTime: opts.singleFrame ? localStart : firstFrame / fps - shift,
          source: { width: W, height: H, hasAlpha: source?.hasAlpha, sar: 1 }, frameAspect,
          constantAlpha: opaque, singleFrame: opts.singleFrame, nextName: () => `tf${labelN++}`,
        });
        chain.push(...stages.prepare, ...stages.animate);
      } else {
        chain.push(...transformChain(tf, W, H, { tenBit, opaque, singleFrame: opts.singleFrame, name: () => `round${labelN++}` }, frameAspect));
      }
    } else if (smooth && (still || freeze)) {
      // Static image or freeze frame: prepare frame 0 once (toneMap, effects, crop, pre-scale, pad).
      // When neither transform nor mask animates, finish the static transform and mask on frame 0
      // before looping so perspective and mask run once instead of on every output frame.
      const staticStill = !isAnimatedTransform(tf) && !keyed;
      const stages = smoothTransformStages(tf, W, H, {
        tenBit,
        fps,
        startTime: smoothStart,
        source,
        frameAspect,
        constantAlpha: opaque,
        singleFrame: opts.singleFrame || staticStill,
        nextName: () => `tf${labelN++}`,
      });
      const clipClock = [...repeatFirst, loopTrim, `setpts=(PTS-STARTPTS)${localStart > 0 ? offset(localStart) : ""}`];
      inTime("trim=end_frame=1");
      chain.push(...colors, ...toneMap);
      if (keyed) inTime(...clipClock);
      chain.push(...pictureFilters, ...stillLook);
      // A still's pixel-aspect tag is ignored as image viewers do, so the fit and the cover check agree.
      if (still) chain.push("setsar=1");
      chain.push(...stages.prepare);
      if (staticStill) chain.push(...stages.animate);
      if (!keyed) chain.push(...clipClock);
      if (!staticStill) chain.push(...stages.animate);
    } else if (smooth) {
      // Video clip with animated zoom/pan: normalize to project frame rate before `perspective` so `on` advances
      // smoothly by `1/fps` per frame even for VFR, non-project-fps, or slow-motion sources.
      const stages = smoothTransformStages(tf, W, H, {
        tenBit,
        fps,
        startTime: smoothStart,
        source,
        frameAspect,
        constantAlpha: opaque,
        singleFrame: opts.singleFrame,
        nextName: () => `tf${labelN++}`,
        colors: small,
      });
      if (cudaScale) chain.push(`scale_cuda=w=${W}:h=${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:format=yuv420p:interp_algo=bicubic`, "hwdownload", "format=yuv420p");
      if (opts.singleFrame && (reversed || ramped)) {
        inTime("trim=end_frame=1", "setpts=PTS-STARTPTS");
      } else {
        inTime(sharedStart === undefined ? taken(srcDur)
          : `trim=start=${fnum(sharedStart)}:end=${fnum(sharedStart + p.vis)}`);
        if (reversed) inTime("setpts=PTS-STARTPTS", "reverse", "setpts=PTS-STARTPTS");
        if (ramped && rampSlices) inTime(`setpts='(${speedRampPtsExpr(rampSlices)})/TB'`);
        else inTime(`setpts=(PTS-STARTPTS)${div}`);
        if (!opts.singleFrame) {
          // A ramp keeps its pictures' own times. The first can come more than half a frame after the cut: fill up to it.
          inTime(ramped ? `${onFrames}:start_time=0` : onFrames);
          if (ramped) inTime(`trim=duration=${fnum(p.vis)}`);
          framed = true;
        }
      }
      if (localStart > 0) inTime(`setpts=PTS${offset(localStart)}`);
      chain.push(...large);
      chain.push(...stages.prepare);
      chain.push(...stages.animate);
    } else if (freeze) {
      // Freeze frame without animated zoom: process frame 0 once, then repeat for the clip's visible duration.
      inTime("trim=end_frame=1");
      chain.push(...colors, ...toneMap);
      if (!keyed) chain.push(...pictureFilters, ...stillLook);
      // As for a photo, fit the held frame once. Fades and transitions still run on the clip's clock below.
      const fittedOnce = !keyed && (opaque || Boolean(heldStatic)) && !tf.base.shadow && !tf.base.borderWidth && !tf.mask && !isAnimatedTransform(tf);
      const fit = transformChain(tf, W, H, { tenBit, opaque, singleFrame: opts.singleFrame || fittedOnce, name: () => `round${labelN++}`, old }, frameAspect);
      if (fittedOnce) chain.push(...fit);
      const clipClock = [...(opts.singleFrame ? [] : [...repeatFirst, loopTrim]), `setpts=(PTS-STARTPTS)${localStart > 0 ? offset(localStart) : ""}`];
      if (keyed) inTime(...clipClock);
      else chain.push(...clipClock);
      if (keyed) chain.push(...pictureFilters, ...stillLook);
      if (!fittedOnce) chain.push(...fit);
    } else {
      // Filter and fit a stationary photo once. Fades still run on the clock below. Keep shadows on
      // every frame because FFmpeg can draw them differently on a layer with see-through edges.
      const fittedOnce = held && !cudaScale && !reversed && !ramped && sharedStart === undefined && !tf.mask && !tf.base.shadow &&
        !isAnimatedTransform(tf) && staticOnStill(clipEffects);
      const repeat = repeatFirst;
      // Repeat the first picture on the clock the image demuxer's loop gives a still: one tick a frame.
      if (held && !fittedOnce) {
        chain.push(...colors);
        inTime(...repeat);
      }
      // Download only the preview-sized picture for the CPU compositor.
      if (cudaScale) chain.push(`scale_cuda=w=${W}:h=${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:format=yuv420p:interp_algo=bicubic`, "hwdownload", "format=yuv420p");
      // Source → clip-local time (speed applied, shifted so the first visible frame
      // sits at local0, which keeps fades and keyframes in clip time).
      const clipTime: string[] = [];
      if (opts.singleFrame && (reversed || ramped)) {
        inTime("trim=end_frame=1", `setpts=(PTS-STARTPTS)${localStart > 0 ? offset(localStart) : ""}`);
      } else if (reversed || ramped) {
        inTime(taken(srcDur), "setpts=PTS-STARTPTS");
        if (reversed) inTime("reverse", "setpts=PTS-STARTPTS");
        if (ramped && rampSlices) {
          inTime(`setpts='(${speedRampPtsExpr(rampSlices)})/TB'`, onFrames, `trim=duration=${fnum(p.vis)}`);
          framed = true;
        } else {
          inTime(`setpts=(PTS-STARTPTS)${div}`);
        }
        if (localStart > 0) inTime(`setpts=PTS${offset(localStart)}`);
      } else if (clock && ("graphicOffset" in clock || "offset" in clock || "clipOffset" in clock)) {
        // Bound the source before extending its final frame: a trim must never pull in the
        // next picture (or a picture before `sourceIn`). One extra tick supplies the fps
        // filter's lookahead at EOF, including at slow speeds. The overlay window still owns
        // the exact end, and alpha is preserved.
        const trimSpec = "minStart" in clock ? `start_pts=${clock.minStart}:end_pts=${clock.end}` : `end_pts=${clock.end}`;
        // A picture exactly between two frames goes to the later one. Whole microseconds leave some of those a hair before
        // the middle, and they went to the earlier one, so that the shot stuttered.
        const ptsOffset = ("graphicOffset" in clock ? clock.graphicOffset : "offset" in clock ? clock.offset : clock.clipOffset) ?? 0;
        const pts = `PTS${div}${signed(ptsOffset + 5e-6, "/TB")}`;
        // The picture on screen as a clip begins can be from before it. The clip's fades take a time before zero for one
        // past their end: the clip faded to nothing at once, or came in without its fade.
        clipTime.push(`settb=1/${fnum(exactRate(clock.rate, fps), 12)}`, `setpts=PTS+${clock.start}`,
          `trim=${trimSpec}`, "tpad=stop_mode=clone:stop=1", "settb=AVTB",
          `setpts=${"clipOffset" in clock ? `'max(${pts},0)'` : pts}`);
      } else if (clock) {
        // Recover the source tick from each timestamp, including millisecond-rounded recordings
        // and their finer-clocked preview copies. Never count decoded frames across a gap.
        clipTime.push(`settb=1/${fnum(exactRate(clock.rate, fps), 12)}`, `setpts=PTS${signed(clock.start - clock.origin)}`,
          `trim=start_pts=0:end_pts=${clock.end - clock.origin}`);
      } else {
        clipTime.push(still ? loopTrim : sharedStart === undefined ? taken(p.vis * speed)
          : `trim=start=${fnum(sharedStart)}:end=${fnum(sharedStart + p.vis)}`);
        clipTime.push(`setpts=(PTS-STARTPTS)${div}${localStart > 0 ? offset(localStart) : ""}`);
      }
      if (!fittedOnce) inTime(...clipTime);
      // Standard outputs work in SDR. Original quality keeps the source's HDR signal through the transform, unless the
      // clip has a grade (`sdrGraded` below).
      chain.push(...(held && !fittedOnce ? dress : large));
      // A still's pixel-aspect tag is ignored as image viewers do, so the fit and the cover check agree.
      if (still) chain.push("setsar=1");
      chain.push(...transformChain(tf, W, H, { tenBit, opaque, copyOpaque: !!copyOpaque, singleFrame: opts.singleFrame || fittedOnce, name: () => `round${labelN++}`, colors: small, old }, frameAspect));
      if (copyOpaque?.crop) chain.push(copyOpaque.crop);
      if (fittedOnce) chain.push(...repeat, ...clipTime);
    }

    if (clip.videoFadeIn > 0) chain.push(`fade=t=in:st=0:d=${fnum(clip.videoFadeIn)}:alpha=1`);
    if (clip.videoFadeOut > 0) {
      const fade = `fade=t=out:st=${fnum(Math.max(0, p.clipDur - clip.videoFadeOut))}:d=${fnum(clip.videoFadeOut)}:alpha=1`;
      // The filter knows no time before zero, so a fade that began before its clip gets a clock that runs ahead.
      const lead = fadeOutLead(clip.videoFadeOut, p.clipDur);
      if (lead) chain.push(`setpts=PTS+round(${fnum(lead)}/TB)`, fade, `setpts=PTS-round(${fnum(lead)}/TB)`);
      else chain.push(fade);
    }
    chain.push(...opacityFilters(clip, { tenBit }));
    if (hdrOutput) chain.push(...convertTransfer(sourceHdr ?? "sdr", hdrOutput, true));
    // Overlay shows a layer's last picture for one project frame, however long its source showed it, and of two
    // pictures that land on one frame it shows the first. Filled, the layer has one picture on every frame: each
    // held until the next, and the last to the end of its stream.
    const onCanvasFrames = !clip.sphericalCamera && (filled || Boolean(clock)) && !smooth && !(ramped && !opts.singleFrame);
    // Convert the unshifted timestamps first so real gaps are preserved. The overlay
    // still owns the exact cut. When rounding down, it can need one last picture.
    const frameShift = onCanvasFrames && !clock ? wholeFrameShift(clip, counts.get(clip.mediaId), p, fps) : undefined;
    if (clip.sphericalCamera) {
      if (opts.singleFrame) chain.push(`setpts=round(${fnum(p.pos)}/TB)`);
      else {
        if (shift) chain.push(`setpts=PTS+round(${fnum(shift)}/TB)`);
        chain.push(`settb=1/${fnum(fps, 12)}`);
      }
    } else if (frameShift !== undefined) {
      chain.push(onFrames, `setpts=PTS+${frameShift}`);
      if (frameShift < (p.pos - FRAME_SLACK) * fps) chain.push("tpad=stop_mode=clone:stop=1");
    } else {
      if (clock && "segmentShift" in clock && clock.segmentShift) chain.push(`setpts=PTS${signed(clock.segmentShift, "/TB")}`);
      else if (!clock && shift !== 0) chain.push(`setpts=PTS${offset(shift)}`);
      if (onCanvasFrames) chain.push(onFrames);
    }
    if (clock && !clip.sphericalCamera) {
      if ("shift" in clock && clock.shift !== undefined) chain.push(`setpts=PTS${signed(clock.shift)}`);
      chain.push("trim=start_pts=0");
    }
    // The trim can run out before the last tick owned by this layer. Repeat
    // only its final in-range picture, after all timing and motion filters.
    // The overlay window still ends it exactly at the cut, including on a gap.
    if (repeats) chain.push(`tpad=stop_mode=clone:stop=${repeats}`);
    const check = onCanvasFrames ? coverChecks.get(clip) : undefined;
    const rawLbl = label("v");
    if (copyOpaque && old) chain.push(`settb=1/${fnum(fps)}`);
    // Where a step that puts the layer together from parts forgets when its last picture ends, a layer on the canvas's frames
    // showed the picture before in place of that one, or nothing. Another one of it, at its end, keeps the time.
    const joined = forgets && !opts.singleFrame ? chain.findIndex((step, i) => step.includes(";") && !chain.some((later, j) => j > i && later.startsWith("loop="))) : -1;
    if (joined >= 0 && chain.some((step, i) => i > joined && /^(?:fps|tpad)=/.test(step))) chain.splice(joined, 0, "tpad=stop_mode=clone:stop=1");
    pictures.set(clip.id, { file: inputs[idx]!, args: inputArgs[idx]!, steps: chain, forgets });
    const timed = untimed ? timedHolds(chain, media.get(clip.mediaId)?.fps || fps) : chain;
    if (matte && worn) {
      // Paired with the picture's, the mask's stream ends as its last picture begins, and a step that puts pictures on the
      // video's frames dropped that one. Another of it keeps the time. Backwards, the last one is there after the turn.
      if (!still && !freeze && !opts.singleFrame) times.splice(times.indexOf("reverse") + 1, 0, "tpad=stop_mode=clone:stop=1");
      const steps = [...(untimed ? timedHolds(times, media.get(clip.mediaId)?.fps || fps) : times), ...matteShape(matte.worn, worn, beforeMask, () => `ms${labelN++}`)];
      lines.push(`${matte.mask}${steps.join(",") || "null"}${worn.mask}`);
    }
    const srcPad = matte ? matte.picture : tiles === undefined ? `[${idx}:v]` : `[${idx}:g:${tiles}]`;
    // A recording that fills the frame can have another shape by now, but that fits inside the frame as well.
    const size = layerSize(tf, W, H, source, smooth, frameAspect), full = layerSize(tf, W, H, frameAspect ?? { width: W, height: H }, smooth, frameAspect);
    const certain = !resizes || size?.width === full?.width && size?.height === full?.height;
    // Before a transition each of its pictures then gets clear margins of its own. FFmpeg can expect another size than the
    // section starts with: while it waits for another file it reads on, and takes a size the recording has only later.
    const margins = resizes && certain && size && moves.length && !smooth && !copyOpaque && !check && takesAnySize(timed) &&
      timed.findLast(step => /^(?:scale|format)=/.test(step))?.startsWith("format=yuva");
    const steps = [...resizes ? knownSize(timed, !copyOpaque && !check && (!moves.length || !!margins), unpaired) : timed,
      ...margins ? [`pad=w=${size.width}:h=${size.height}:x=(ow-iw)/2:y=(oh-ih)/2:color=black@0:eval=frame`] : []].join(",");
    lines.push(`${srcPad}${steps}${check ? `,${check.filter}` : ""}${rawLbl}`);
    if (copyOpaque) {
      // With zero weight on the canvas, blend copies the second picture without making or
      // compositing a full alpha plane. As in overlay, the first input still supplies every
      // output tick, its tags and the picture outside the window or after an early EOF.
      const { enable } = overlayWindow(p);
      const out = label("s");
      lines.push(`${stack}${rawLbl}blend=all_mode=normal:all_opacity=0:eof_action=pass:enable='${enable}'${out}`);
      directPicture = undefined;
      opaqueStack = stack = out;
      return;
    }
    // Prepare any luma matte pack masks needed by incoming clips on this layer.
    const lumaMasks = new Map<TransitionMotion, string>();
    for (const m of moves) {
      if (m.type === "pack" && m.role === "in" && m.packMode === "luma") {
        const mask = await preparePackStream(m, "luma");
        if (mask) lumaMasks.set(m, mask);
      }
    }
    const lbl = applyLayerMotions(rawLbl, moves, W, H, c => ffColor(c), label, lines, m => lumaMasks.get(m), !!hdrOutput, certain ? size : undefined, resizes && !smooth);
    const pos = smooth ? { x: "0", y: "0" } : overlayPosition(tf, shift ? `(t${signed(-shift)})` : "t");
    overlay(lbl, pos, moves, p, clip.blendMode);
  };

  const videoForColor = (clip: ColorClip, p: Placement, short: boolean, trackEffects?: Effect[]) => {
    const tf = resolveTransform({ id: clip.id, transform: clip.transform, mask: clip.mask }, warn);
    // Pin an alpha format right at the source so the colour's alpha survives negotiation.
    const identity = !tf.base.x && !tf.base.y && tf.base.scale === 1 && !tf.base.rotation &&
      !tf.base.cropLeft && !tf.base.cropRight && !tf.base.cropTop && !tf.base.cropBottom &&
      !tf.base.cornerRadius && !tf.base.flipX && !tf.base.flipY && !tf.base.borderWidth && !tf.base.shadow;
    const constantAlpha = !opts.singleFrame && !hasAlphaVaryingEffect(trackEffects, true);
    let body: string[];
    let canvasAligned = false;
    if (tf.mask && identity) {
      body = [applyCanvasMask(tf.mask, W, H, {
        constantAlpha,
        tenBit: false,
        singleFrame: opts.singleFrame,
        nextName: () => `mask${labelN++}`,
      })];
      canvasAligned = true;
    } else if (tf.mask) {
      const stages = smoothTransformStages(tf, W, H, {
        fps,
        startTime: 0,
        source: { width: W, height: H, hasAlpha: true },
        constantAlpha,
        singleFrame: opts.singleFrame,
        nextName: () => `tf${labelN++}`,
      });
      body = [...stages.prepare, ...stages.animate];
      canvasAligned = true;
    } else {
      body = transformChain(tf, W, H, { opaque: constantAlpha, singleFrame: opts.singleFrame, name: () => `round${labelN++}` });
    }
    // A colour clip has no keyframes. Fit and mask it once, leaving any motion at its join
    // on the output clock. Shadows and time-varying track effects still need every frame.
    const effects = trackEffects?.length ? effectFilters(trackEffects, "video", effectCtx) : [];
    // Moving opacity is laid on every frame, timed from the clip's start, so the colour itself is opaque.
    const fading = clip.opacityKeyframes?.some(key => key.opacity !== clip.opacityKeyframes![0]!.opacity) ?? false;
    const color = ffColor(clip.color, fading ? 1 : clip.opacity * (clip.opacityKeyframes?.[0]?.opacity ?? 1)), convert = !hdrOutput && !neutral(color);
    const once = !opts.singleFrame && p.vis * fps > 1 && (!identity || tf.mask || effects.length || convert) &&
      !tf.base.shadow && staticOnStill(trackEffects ?? []);
    // The overlay's window takes off what the extra frame is past the cut.
    const length = short ? p.vis + 1 / fps : p.vis;
    const chain = [
      `color=c=${color}:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(length)}`,
      convert ? "format=rgba" : "format=yuva420p",
      ...(once ? ["trim=end_frame=1"] : []),
      ...(convert ? fromRgb("yuva420p") : []),
      ...effects,
      ...body,
      ...(hdrOutput ? convertTransfer("sdr", hdrOutput, true) : []),
    ];
    if (once) chain.push(...repeatColor(length));
    if (fading) chain.push(...opacityFilters(clip, { tenBit: false, clipTime: p.local0 }));
    if (p.pos > 0) chain.push(`setpts=PTS+round(${fnum(p.pos)}/TB)`);
    // A colour can be the picture a transition leaves: it fades, dips or moves on the output clock as footage does.
    const moves = motionsOf(clip.id);
    const rawLbl = label("c");
    lines.push(`${chain.join(",")}${rawLbl}`);
    const lbl = applyLayerMotions(rawLbl, moves, W, H, c => ffColor(c), label, lines, undefined, !!hdrOutput, identity || canvasAligned ? { width: W, height: H } : undefined);
    overlay(lbl, canvasAligned ? { x: "0", y: "0" } : overlayPosition(tf, "t"), moves, p, clip.blendMode);
  };

  /**
   * Change the stack as it is by now, the pictures under an adjustment clip already laid on one another, as the clip
   * says: its effects, where its transform puts it, its mask, its strength and its blend, in that order.
   * The stack has one picture on every frame from the section's start, so nothing is trimmed or moved in time: outside
   * the clip its changed copy just isn't shown.
   */
  const adjust = async (clip: AdjustmentClip, p: Placement) => {
    if (!changesUnder(clip)) return;
    const effects = playedEffects(clip.effects, effectCtx).filter(e => e.enabled !== false);
    // Its keyframes count from its start, and the stack's clock from the section's.
    const lead = p.local0 - p.pos;
    const sdrGraded = !!hdrOutput && hasSdrGrade(effects), tenBit = !!hdrOutput && !sdrGraded;
    const filters = effectFilters(hasEffectKeys(effects) ? effectsFromStart(effects, lead) : effects, "video", {
      ...effectCtx, sourceYuv: tenBit ? "yuv420p10le" : "yuv420p", tenBit, pixelScale: H / settings.height,
      gradeClock: { localStart: 0, sourceStart: 0, speed: 0 },
    });
    // As on a clip in an HDR video (`sdrGraded`): a grade is made on the SDR picture, whose highlights it can't bring back.
    const colors = !filters.length ? [] : [
      ...(sdrGraded ? await toneMapFor(hdrOutput, undefined) : []), ...filters,
      ...(sdrGraded ? convertTransfer("sdr", hdrOutput, true) : tenBit ? ["format=yuv420p10le", hdrTags] : fromRgb("yuv420p")),
    ];
    const moved = <K extends { time: number }>(keys: readonly K[] | undefined) => keys && movedKeys(keys, t => t - lead);
    const tf = resolveTransform({ id: clip.id, transform: clip.transform, mask: clip.mask, keyframes: moved(clip.keyframes) }, warn);
    const place: AnimatedTransform = { ...tf, mask: null }, { base } = place, moving = isAnimatedTransform(place);
    const framed = moving || needsPerspectiveStage(place) || !!(base.cropLeft || base.cropRight || base.cropTop || base.cropBottom);
    const blend = clip.blendMode && clip.blendMode !== "normal" ? clip.blendMode : undefined, hdr = !!hdrOutput;
    if (!colors.length && !framed && !blend) return;
    // Which of the changed picture shows, on a picture that is opaque until then.
    const strength = opacityFilters({ opacity: clip.opacity, opacityKeyframes: moved(clip.opacityKeyframes) }, { tenBit: hdr });
    const share = [
      ...(tf.mask || (strength.length && hdr) ? [hdr ? "format=yuva420p10le" : "format=yuva420p"] : []),
      ...(tf.mask ? [applyCanvasMask(tf.mask, W, H, { constantAlpha: !opts.singleFrame, tenBit: hdr, singleFrame: opts.singleFrame, nextName: () => `mask${labelN++}` })] : []), ...strength,
    ];
    directPicture = undefined;
    const always = p.pos <= FRAME_SLACK && p.pos + p.vis >= D - FRAME_SLACK, replaced = !share.length && !blend && always;
    /** The stack through `steps`. */
    const through = (steps: readonly string[]) => {
      if (!steps.length) return;
      const out = label("ac");
      lines.push(`${stack}${steps.join(",")}${out}`);
      stack = out;
    };
    /** The stack placed on an empty canvas, as a layer is on what is under it. */
    const settle = async () => {
      const smooth = moving && (!needsPerspectiveStage(place) || await (perspectiveOk ??= canPerspective(opts.ffmpegPath)));
      const stages = smooth ? smoothTransformStages(place, W, H, { tenBit: hdr, fps, startTime: 0, source: { width: W, height: H, hasAlpha: !!opts.seeThrough }, singleFrame: opts.singleFrame, nextName: () => `tf${labelN++}` }) : undefined;
      through(stages ? [...stages.prepare, ...stages.animate, ...(hdr ? [hdrTags] : [])] : transformChain(place, W, H, { opaque: !opts.seeThrough, tenBit: hdr, singleFrame: opts.singleFrame, name: () => `round${labelN++}`, old }));
      const { x, y } = stages ? { x: "0", y: "0" } : overlayPosition(place, "t"), ground = label("ag"), out = label("ac");
      lines.push(`${blank}${ground}`, `${ground}${stack}overlay=x='${x}':y='${y}':eof_action=pass${overlayFormat}${out}`);
      stack = out;
    };
    /** Run `change` on a copy of the stack, and give both. */
    const beside = async (change: () => void | Promise<void>) => {
      const [kept, taken] = [label("ak"), label("at")];
      lines.push(`${stack}split=2${kept}${taken}`);
      stack = taken;
      await change();
      const changed = stack;
      stack = kept;
      return changed;
    };
    if (!framed) return onColors(async () => {
      if (replaced) return through(colors);
      overlay(await beside(() => through([...colors, ...share])), { x: "0", y: "0" }, [], p, blend);
    });
    const change = async () => {
      if (colors.length) await onColors(() => through(colors));
      await settle();
    };
    if (replaced) return change();
    if (!opts.seeThrough || blend) return overlay(await beside(async () => { await change(); through(share); }), { x: "0", y: "0" }, [], p, blend);
    // What the picture left is see-through now, which a layer laid over the old one can't say: the one takes the other's
    // place by so much of each pixel, its colours counted by how much of them shows.
    const parts = [label("aw"), label("ak")], changed = await beside(change), out = label("s"), [weight, before, after] = [label("aw"), label("ab"), label("af")];
    lines.push(`${stack}split=2${parts[0]}${parts[1]}`,
      `${parts[0]}format=yuva420p,lutyuv=a=maxval${share.map(step => "," + step).join("")},alphaextract,mergeplanes=0x00000000:gbrap${weight}`,
      `${parts[1]}format=gbrap,premultiply=inplace=1${before}`, `${changed}format=gbrap,premultiply=inplace=1${after}`,
      `${before}${after}${weight}maskedmerge=enable='${overlayWindow(p).enable}',unpremultiply=inplace=1,${fromRgb("yuva420p").join(",")}${out}`);
    stack = out;
  };

  /** Slices of a ramp that share one part of the recording. */
  const SPLIT = 16;

  /**
   * Join stretched sounds of `samples` each, which overlap the next by `extra` more. Neighbours are joined first, then
   * those pairs, and so on: every join copies all that it is given, and in one long chain the first of a ramp's hundreds
   * of slices went through all of them. The samples are the same either way, since no sample is in two overlaps.
   */
  const joinStretches = (parts: { sound: string; samples: number; extra: number }[]): string => {
    if (parts.length < 2) return parts[0]?.sound ?? "";
    const half = parts.length >> 1, before = parts.slice(0, half), on = label("aro"), pair = label("arc");
    const left = joinStretches(before), right = joinStretches(parts.slice(half));
    const length = parts.reduce((sum, part) => sum + part.samples, parts.at(-1)!.extra);
    // FFmpeg 6.1 and 7.0 end a crossfade once its second input has, however much of the first is still to come, and the
    // last part of a ramp was silent. So the second goes on in silence, and the join is cut to length.
    lines.push(`${right}apad${on}`, `${left}${on}acrossfade=ns=${before.at(-1)!.extra},atrim=end_sample=${length}${pair}`);
    return pair;
  };

  const stretchSlices = (prep: string[], srcDur: number, tailSamples: number, rampSlices: SpeedRampSlice[]) => {
    // atempo needs more than a short ramp slice to find matching waveforms. Let it see the following
    // sound from this clip, then keep exactly the output samples between successive timeline boundaries.
    // Overlap the extra few milliseconds at each join so independently stretched waves meet smoothly.
    const ordered = label("aro");
    const lookahead = Math.ceil(SR * STRETCH_LOOKAHEAD);
    const crossfade = Math.max(1, Math.round(SR * STRETCH_JOIN));
    // A slow final slice may have only a few samples left. Extend the last waveform inside the
    // filter's lookahead without reading past the chosen source edge into the following take.
    const size = Math.max(1, Math.round(srcDur * SR));
    const tail = Math.min(size, lookahead);
    // aloop drops samples or fails when what it repeats starts in a longer frame than that, such as a WAV's or a FLAC's.
    lines.push(`${prep.join(",")},asetnsamples=n=${tail}:p=0,aloop=loop=${Math.ceil(lookahead / tail)}:size=${tail}:start=${size - tail}${ordered}`);
    const slices = rampSlices.map(s => ({
      ...s, samples: Math.round(s.outEnd * SR) - Math.round(s.outStart * SR),
    })).filter(s => s.samples > 0);
    const stretches = slices.map((s, i) => {
      const next = slices[i + 1];
      const extra = next ? Math.min(crossfade, s.samples, next.samples) : tailSamples;
      const samples = s.samples + extra;
      const offset = Math.round(s.srcStart * SR);
      const read = Math.ceil(samples * s.speed + lookahead * Math.max(1, s.speed));
      return { ...s, samples, extra, offset, read, input: label("ars") };
    });
    // Every branch is handed all of what is split, so a long ramp is first cut into stretches of a few slices.
    const groups = Array.from({ length: Math.ceil(stretches.length / SPLIT) }, (_, i) => stretches.slice(i * SPLIT, (i + 1) * SPLIT));
    const split = (from: string, to: string[]) => { lines.push(`${from}asplit=${to.length}${to.join("")}`); };
    if (groups.length > 1) {
      const parts = groups.map(() => label("arg"));
      split(ordered, parts);
      for (const [i, group] of groups.entries()) {
        const from = Math.min(...group.map(s => s.offset)), to = Math.max(...group.map(s => s.offset + s.read));
        for (const s of group) s.offset -= from;
        split(`${parts[i]}atrim=start_sample=${from}:end_sample=${to},`, group.map(s => s.input));
      }
    } else split(ordered, stretches.map(s => s.input));
    return joinStretches(stretches.map(({ samples, extra, offset, read, speed, input }) => {
      const out = label("art");
      const chain = [`atrim=start_sample=${offset}:end_sample=${offset + read}`, "asetpts=PTS-STARTPTS",
        `apad=whole_len=${read}`, ...atempoFactors(speed).map(f => `atempo=${fnum(f)}`),
        `apad=whole_len=${samples}`, `atrim=end_sample=${samples}`, "asetpts=N/SR/TB"];
      lines.push(`${input}${chain.join(",")}${out}`);
      return { sound: out, samples: samples - extra, extra };
    }));
  };

  /** One read of a clip's sound: its input, what to drop before it, the filters for its clock, and its length. */
  interface SoundRead { index: number; skip: number; filters?: string[]; duration: number }

  const audioForMedia = (
    clip: MediaClip,
    reads: SoundRead[],
    p: Placement,
    track: ResolvedAudioTrack,
    explicitTrack: boolean,
    clipEffects: Effect[],
    trim: { skip: number; samples: number } | undefined,
    rampSlices: SpeedRampSlice[] | undefined,
    stretched: ReturnType<typeof stretchedReads> | undefined,
  ) => {
    const speed = clip.speed ?? 1;
    const reversed = Boolean(clip.reverse);
    const ramped = Boolean(rampSlices?.length);
    // An effect that plays the sound late reads that much more of it, and the late start is dropped after it.
    const late = audioEffectDelay(clipEffects);
    // Keep a delayed microphone on the input seek clock. Fill its leading
    // silence before trimming, changing speed or mixing it with other clips.
    const sources = reads.map(({ index, skip, filters, duration }) => {
      let srcPad: string;
      if (track.mode === "mix") {
        const mixed = `amix_${labelN++}`;
        lines.push(audioMixStreamsFilter(index, track.count, {
          sampleRate: SR,
          channelLayout: layout,
          inputFilters: filters,
          outLabel: mixed,
          prefix: `as_${labelN++}_`,
        }));
        srcPad = `[${mixed}]`;
      } else {
        srcPad = track.stream === 0 && !explicitTrack ? `[${index}:a]` : `[${index}:a:${track.stream}]`;
      }
      const clock = track.mode === "single" && filters ? filters[0] + "," + SOURCE_AUDIO_CLOCK : SOURCE_AUDIO_CLOCK;
      return [`${srcPad}${clock}`, `atrim=start=${fnum(skip)}:duration=${fnum(duration)}`, "asetpts=PTS-STARTPTS"];
    });
    const backwards = reversed ? ["areverse", "asetpts=PTS-STARTPTS"] : [];

    const postChain: string[] = [];
    // The late effect is given the clip's sound and that much more to play it out. A clip played backwards or in one
    // steady stretch of a ramp has already read the extra from its source, so only what is missing is silence:
    // padding the whole delay on top of it played the clip that much past its end, over the next one.
    if (late && !stretched && (reversed || ramped)) postChain.push(`apad=whole_dur=${fnum(p.vis + late)}`);
    postChain.push(...effectFilters(clipEffects, "audio", effectCtx));
    if (late) postChain.push(`atrim=start=${fnum(late)}`, "asetpts=PTS-STARTPTS");
    postChain.push(...levelFilters(clip, p.local0));
    const fades = heardFades(clip, p);
    if (fades.in || fades.out) {
      if (p.local0 > 0) postChain.push(`asetpts=PTS+${fnum(p.local0)}/TB`);
      if (fades.in) postChain.push(`afade=t=in:st=0:d=${fnum(clip.audioFadeIn)}`);
      if (fades.out) {
        const lead = fadeOutLead(clip.audioFadeOut, p.clipDur);
        if (lead) postChain.push(`asetpts=PTS+${fnum(lead)}/TB`);
        postChain.push(`afade=t=out:st=${fnum(Math.max(0, p.clipDur - clip.audioFadeOut))}:d=${fnum(clip.audioFadeOut)}`);
      }
      postChain.push("asetpts=PTS-STARTPTS");
    }
    postChain.push(`aformat=sample_rates=${SR}:channel_layouts=${layout}`);
    // Drop the neighboring samples only after the filters, fades and resampling have used them.
    if (trim) postChain.push(`atrim=start_sample=${trim.skip}:end_sample=${trim.skip + trim.samples}`, "asetpts=N/SR/TB");
    if (p.pos > 0) postChain.push(`adelay=${Math.round(p.pos * SR)}S:all=1`);
    const lbl = label("a");

    if (stretched) {
      const joined = joinStretches(stretched.reads.map(({ duration, tail, slices }, i) => ({
        sound: stretchSlices([...sources[i]!, clip.speedKeyframes?.length ? `aresample=${SR}` : `aformat=sample_rates=${SR}`, ...backwards],
          duration, tail, slices),
        samples: Math.round(slices.at(-1)!.outEnd * SR) - Math.round(slices[0]!.outStart * SR), extra: tail,
      })));
      postChain.unshift(`atrim=start_sample=${stretched.skip}:end_sample=${stretched.skip + stretched.samples}`, "asetpts=N/SR/TB");
      lines.push(`${joined}${postChain.join(",")}${lbl}`);
    } else if (rampSlices?.length && usesRampAudio(clip)) {
      const joined = stretchSlices([...sources[0]!, `aresample=${SR}`, ...backwards], reads[0]!.duration, Math.round(late * SR), rampSlices);
      lines.push(`${joined}${postChain.join(",")}${lbl}`);
    } else {
      const effectiveSpeed = ramped && rampSlices?.length === 1 ? rampSlices[0]!.speed : speed;
      const chain: string[] = [...sources[0]!, ...backwards];
      for (const f of atempoFactors(effectiveSpeed)) chain.push(`atempo=${fnum(f)}`);
      chain.push(...postChain);
      lines.push(`${chain.join(",")}${lbl}`);
    }
    audioLabels.push(lbl);
  };

  // An opaque picture that fills the canvas hides every lower layer for as long as it is
  // shown. Those layers still contribute sound, but their pictures need no decode.
  const verifiedProbe = async (asset: MediaAsset) => {
    try { return await probeAsset(asset); }
    catch { opts.signal?.throwIfAborted(); return; }
  };
  // CUDA keeps a clip's frames on the GPU, where a clip stored sideways is not turned, and only in a format it reads:
  // one it failed on goes to the CPU (`cudaDecodes`).
  const assetOnCuda = async (asset: MediaAsset) => {
    const probe = await verifiedProbe(asset);
    return !!probe && storedAsShown(probe) && cudaDecodes(probe);
  };
  /** A format CUDA reads, for frames that come back to memory, where FFmpeg turns them as it would any other. */
  const assetCudaReads = async (asset: MediaAsset) => {
    const probe = await verifiedProbe(asset);
    return !!probe && cudaDecodes(probe);
  };
  // Older imports may predate colour detection.
  const colorOf = async (asset: MediaAsset) => asset.color ?? (await verifiedProbe(asset))?.color;
  let zscale: Promise<boolean> | undefined;
  let perspectiveOk: Promise<boolean> | undefined;
  const toneMapFor = async (hdr: HdrTransfer | undefined, look: SdrLook | undefined) =>
    hdr ? toneMapChain(hdr, await (zscale ??= canZscale(opts.ffmpegPath)), look) : [];
  const coverChecks = new Map<MediaClip, ReturnType<typeof checkCoverEdges>>();
  const covers = opts.audioOnly || opts.only
    ? []
    : await collectCanvasCovers(timeline, range, media, W, H, fps, motionsOf, verifiedProbe, frameAspect,
      opts.verifyCoverEdges && !opts.singleFrame && !opts.pictureSource);
  const covered = (trackIndex: number, p: Placement, clip?: Clip) =>
    covers.some(c => {
      if (c.track <= trackIndex || c.start > p.pos + 1e-6 || c.end < p.pos + p.vis - 1e-6) return false;
      if (!c.check) return true;
      // Both layers must use the same enabled frame window, including the rounding at each cut.
      if (clip?.kind !== "media" || motionsOf(clip.id).length || timeline.tracks[trackIndex]!.effects?.length ||
          !onCanvasClock(clip, media.get(clip.mediaId), fps) ||
          overlayWindow(p).enable !== overlayWindow(c.check.placement).enable) return false;
      const top = c.check.clip;
      if (!coverChecks.has(top)) {
        const file = path.join(tmp, `cover-${coverChecks.size}.txt`);
        coverChecks.set(top, checkCoverEdges(c.check.placement, W, H, file, fps));
      }
      return true;
    });

  // The high-core Mac policy uses software for AVC and hardware for HEVC.
  // Nearby AVC cuts can still share their source read under that policy.
  // Choose the picture once, before grouping original reads. A copy can finish while
  // this graph is being built, so remember misses as well as hits for this graph only.
  const selected = new Map<MediaClip, { file: string; start: number } | undefined>();
  const sharedReads = opts.indexedInputs && opts.pictureOnly && !opts.singleFrame &&
    (!opts.decoder || opts.decoder.endsWith("-hevc")) && W * H <= 1920 * 1080
    ? await adjacentPictureReads(timeline, range, media, fps, covered, verifiedProbe, async (clip, asset, p, effects) => {
      if (motionsOf(clip.id).length || nestedTimeline(asset)) return false;
      if (hdrOutput || !opts.pictureSource) return true;
      // The analyzer only passes normal-speed, matching-rate shots. A delayed
      // video track needs its actual visible window calculated below instead.
      const first = asset.previewClock?.videoStart ?? (await verifiedProbe(asset))?.videoStart;
      if (first !== 0 || clip.sourceIn < 0) return false;
      const needed = proxyHeightForClip(clip, asset, W, H, effects, true);
      if (needed === undefined) return true;
      const win = mediaSourceWindow(clip, p.local0, p.vis);
      const proxy = await previewCopy(opts.pictureSource, asset, win.start, win.start + win.duration, needed, false);
      selected.set(clip, proxy);
      return !proxy;
    }) : undefined;
  // Video and audio tracks, bottom first so later tracks composite on top.
  for (const [trackIndex, track] of timeline.tracks.entries()) {
    if (track.kind === "caption") continue;
    for (const clip of pictureOrder(track.clips)) {
      if (clip.enabled === false || (opts.only && clip.id !== opts.only)) continue;
      // Half a sample places a clip, so the sound of a sliver at the range's edge stays. Its picture needs a frame to be on.
      const picture = clipPlacement(clip, range, 0.5 / SR);
      const heard = !opts.pictureOnly && clip.kind === "media" ? samplePlacement(clip, mixRange, SR, opts.sectionClock) : undefined;
      const p = picture ?? heard;
      if (!p) continue;
      const showVideo = !!picture && !opts.audioOnly && track.kind === "video" && !track.hidden && holdsFrame(p, fps) && !covered(trackIndex, p, clip);

      if (clip.kind === "color") {
        if (showVideo) videoForColor(clip, p, stopsShort(p, fps, endsAtCut(clip, timeline.tracks, fps), true), track.effects);
        continue;
      }
      if (clip.kind === "adjustment") {
        if (showVideo) await adjust(clip, p);
        continue;
      }
      if (clip.kind !== "media") continue;

      let asset = media.get(clip.mediaId);
      if (!asset) {
        warn(`clip ${clip.id}: media ${clip.mediaId} not in project; skipped`);
        continue;
      }
      let file = mediaPath(asset);
      const still = isStillAsset(asset, file);
      const freeze = Boolean(clip.freezeFrame);
      const reversed = Boolean(clip.reverse) && !freeze;
      const ramped = !freeze && Boolean(clip.speedKeyframes?.length);
      const clipEffects = playedEffects(track.effects?.length ? [...clip.effects, ...track.effects] : clip.effects, effectCtx);
      const atCut = (still || freeze) && endsAtCut(clip, timeline.tracks, fps);
      const wantVideo = showVideo && asset.kind !== "audio" && holdsFrame(p, fps, (still || freeze) && !atCut);
      if (wantVideo && clip.sphericalCamera && asset.projection !== "equirectangular") {
        throw new Error("A 360° camera needs equirectangular footage.");
      }
      const speed = clip.speed ?? 1;
      const win = mediaSourceWindow(clip, p.local0, p.vis);
      const audioWindow = heard && heard !== p ? mediaSourceWindow(clip, heard.local0, heard.vis) : win;
      const audioSrcDur = !heard || still || freeze ? 0 : audioWindow.duration;
      const wantAudio = includeAudio && !freeze && !track.muted && clip.volume > 0 && !transitions.layers.has(clip.id) && holdsSample(audioSrcDur, SR) && (await hasAudio(asset, file));
      if (!wantVideo && !wantAudio) continue;
      // A compound clip's file is of the part that is read, so it begins at a later second of the clip, as a preview copy can.
      const inside = nestedTimeline(asset);
      const nest = inside && { project, timeline: inside, opts, build: buildFilterGraph, warn, dir: tmp, signal: opts.signal };
      let drawn: DrawnNest | undefined;
      if (nest && wantVideo) {
        if (hdrOutput) warn(`The compound clip “${asset.name}” is in standard range in this HDR video, as what is set on it is done to its finished picture`);
        drawn = await drawNest(nest, asset, clip, clipEffects, freeze ? { start: clip.sourceIn, end: clip.sourceIn } : win, W, H);
        ({ asset, file } = drawn);
      }

      const srcStart = freeze ? clip.sourceIn : win.start;
      const moving = wantVideo && asset.kind === "video" && !still, steady = hasSteadyRate(asset);
      const unsteady = moving && !steady ? await verifiedProbe(asset) : undefined;
      // Older imports may lack the clock. A 360° view needs the same source frame in a pause as in the whole pan.
      const cameraSource = clip.sphericalCamera && !asset.previewClock && unsteady?.previewClock
        ? { ...asset, previewClock: unsteady.previewClock } : asset;
      const { asset: timed, own: fileRate, end: lastTurn = Infinity } = await counted(cameraSource, unsteady, fps, opts), rate = timed.fps || fps;
      counts.set(asset.id, timed);
      const firstPicture = still || asset.kind === "audio" ? 0 :
        timed.previewClock?.videoStart ?? (await verifiedProbe(asset))?.videoStart ?? 0;
      // One whose last picture stays up for longer ends unlike the rest of it.
      const averaged = fileRate !== undefined;
      let loose = averaged ? win.end > lastTurn + ROUNDED : (isUneven(unsteady) && nearsEnd(asset, win)) || await standsStill(unsteady, win, opts);
      if (loose) uneven.add(clip.id);
      // A timeline frame can land between source frames, including just past the
      // last source frame's timestamp. Seek to the frame displayed at that time.
      const singleTarget = opts.singleFrame && reversed
        ? reverseFrameStart(clip, win.end)
        : srcStart;
      // Backwards, that is the last one before the moment it plays from.
      const seek = opts.singleFrame && asset.fps && !loose && singleTarget >= firstPicture
        ? firstPicture + (reversed ? Math.max(0, pictureFrom(win.end, firstPicture, rate) - 1) : pictureOn(singleTarget, firstPicture, rate)) / rate : singleTarget;
      const color = wantVideo && !still ? await colorOf(asset) : undefined;
      const hdr = color?.hdr;
      // Camera Log converted to ordinary colour before the clip's own effects: the file's curve, or the clip's own
      // `fromLog` (`clipLogConversion`). The effect itself is taken out of the list, so it isn't drawn twice.
      const ownLog = clipEffects.find(e => e.type === "fromLog");
      const logConversion = wantVideo && !still && !hdr ? clipLogConversion(color, clipEffects) : undefined;
      if (wantVideo && ownLog && ownLog.enabled !== false && !logConversion && !still && !hdr) {
        warn(`clip ${clip.id}: fromLog with a curve or gamut Scarlet doesn't know, or on a file that names none, ignored`);
      }
      const pictureEffects = ownLog ? clipEffects.filter(e => e.type !== "fromLog") : clipEffects;
      // An HDR output keeps an HDR clip's own signal, except under a grade or a look (`hasSdrGrade`): those were made on,
      // and approved in, the SDR picture every preview and other export shows, and on HDR values they come out another
      // colour. Such a clip is tone-mapped first, as there, and goes into the HDR output as an SDR clip does.
      const sdrGraded = !!hdrOutput && !!hdr && hasSdrGrade(pictureEffects);
      // What moves the whole picture is no effect that a mask could limit.
      const subject = wantVideo ? wornMask(clip, pictureEffects.filter(e => clip.effects.includes(e) && e.enabled !== false &&
        effectKind(e.type) === "video" && e.type !== "flip" && e.type !== "stabilize")) : undefined;
      const maskAsset = subject && media.get(subject.mediaId);
      if (subject && !maskAsset) warn(`clip ${clip.id}: its mask (media ${subject.mediaId}) is not in project; drawn without it`);
      // A verified, zero-based PCM movie needs no scan of its opening pictures to mix sound.
      // The required seek inspection below handles sample selection even if this optional probe fails.
      const sound = wantAudio && opts.audioOnly && opts.indexedInputs &&
        (asset.originalPlaybackType?.includes("pcm_") ?? /\.(mov|mp4|m4v)$/i.test(file)) ? await verifiedProbe(asset) : undefined;
      const indexedSound = sound?.audioStreams?.length === 1 && moviePcm(sound.formatName, sound.audioCodec) &&
        sound.videoStart === 0 && sound.audioStart === 0;
      const shared = sharedReads?.get(clip);
      const indexedPicture = opts.indexedInputs && !includeAudio;
      let indexedOriginal = !!asset.previewClock && hasIndexedAvc(asset);
      // Use the same decoder arguments for the picture and sound so matching reads share one input.
      let originalDecode: readonly string[] = [];
      // A read that starts `early`, at a key picture, keeps it. The graph ends that read.
      const open = async (input: string, start: number, duration = p.vis * speed, early = false, clock: readonly string[] = []) => addInput([
        ...(indexedSound || (indexedPicture && (input !== file || shared || indexedOriginal)) ? INDEXED_MP4_INPUT : []),
        ...originalDecode, ...(early ? [...OWN_CLOCK, "-noaccurate_seek"] : []),
        ...clock, ...(start > 0 ? ["-ss", fnum(start)] : []), ...(early ? [] : ["-t", fnum(duration)]),
      ], input, await seekInput(input, start, opts));
      const missingStart = firstPicture > PICTURE_EDGE ? firstPicture : 0;
      const pictureDelay = (still || freeze || reversed || ramped) ? 0 : Math.max(0, missingStart - srcStart) / speed;
      if (wantVideo && pictureDelay < p.vis) {
        let visible = pictureDelay > 0 ? { ...p, local0: p.local0 + pictureDelay, pos: p.pos + pictureDelay, vis: p.vis - pictureDelay } : p;
        let visWin = pictureDelay > 0 ? mediaSourceWindow(clip, visible.local0, visible.vis) : win;
        const rampSlices = ramped ? speedRampSlices(clip, visible.local0, visible.vis) : undefined;
        // A section lying completely inside a moving graphic's recorded static hold decodes one frame and repeats it.
        const graphicHold = !opts.singleFrame && !still && !freeze && !reversed && !ramped && !shared &&
          !maskAsset && asset.kind === "graphic" && asset.fps && firstPicture === 0 && visible.vis >= 4 / fps &&
          !pictureEffects.some(e => e.enabled !== false && effectKind(e.type) === "video")
          ? asset.graphic?.holds?.find(h => {
            const step = 1 / asset.fps!;
            const left = h.start <= 1e-6 ? 0 : h.start + step + 1e-6;
            const atEnd = asset.duration !== undefined && h.end >= asset.duration - 0.5 * step;
            const right = atEnd ? h.end + 1e-6 : h.end - step - 1e-6;
            return h.end - h.start >= 4 * step && visWin.start >= left && visWin.end <= right;
          })
          : undefined;
        const heldStatic = Boolean(graphicHold);
        let clock = (opts.singleFrame && !clip.sphericalCamera) || heldStatic || shared || loose ? undefined : sectionPictureClock(clip, timed, visible, fps, track.effects);
        // A steady take whose picture ends a moment before its sound keeps its last one. None after it can be read.
        const end = moving && !loose && nearsEnd(asset, visWin) ? earlyEnd(asset, await verifiedProbe(asset)) : undefined;
        const last = end !== undefined && visWin.end > end ? Math.round((end - firstPicture) * rate) - 1 : undefined;
        if (clock && last !== undefined) clock.start = Math.min(clock.start, last);
        const holdSeek = graphicHold
          ? Math.max(graphicHold.start + (graphicHold.start <= 1e-6 ? 0 : 0.5 / asset.fps!), Math.min(visWin.start, graphicHold.end - 1.5 / asset.fps!))
          : undefined;
        const onScreen = opts.singleFrame || clock || shared || loose ? undefined : shownToEnd(clip, timed, visible, visWin, firstPicture);
        const pastEnd = !clock && !shared && last !== undefined && Math.max(seek, firstPicture) > firstPicture + (last + 1e-4) / rate;
        let pictureSeek = holdSeek ?? (clock ? clock.start / clock.rate : pastEnd ? firstPicture + (last - 0.25) / rate : onScreen ?? Math.max(seek, firstPicture));
        let pictureDuration = freeze || heldStatic ? Math.max(0.5, 4 / (asset.fps || fps))
          : clock ? (clock.end + 1 - clock.start) / clock.rate : onScreen === undefined ? visWin.duration : 1 / rate;
        // The pictures that this read is for: from the first, up to the second. One that averages less than its own rate has
        // them up to a picture from where the count puts them, and is read there.
        const own = fileRate ?? rate;
        const pictures = [pictureSeek, pictureSeek + pictureDuration].map(seconds => pictureFrom(seconds, firstPicture, rate)) as [number, number];
        pictures[1] = Math.max(pictures[1], pictures[0] + 1);
        const justAfter = pictures[0] < (pictureSeek - firstPicture) * rate - 1e-4;
        if (own !== rate && !loose) {
          const [first, next] = pictures.map(n => pictureAt(n, rate, own, firstPicture, 0)) as [number, number];
          pictureSeek = first;
          pictureDuration = next - first;
        }
        let proxy: { file: string; start: number } | undefined;
        if (!clip.sphericalCamera && !hdrOutput && opts.pictureSource && !drawn && !still && !(freeze && opts.singleFrame) && !reversed && !ramped) {
          // Only a preview reads a copy, and draws a blur on it at the copy's size (`pixelScale`).
          const needed = proxyHeightForClip(clip, asset, W, H, track.effects, true);
          // A moving preview may stretch a copy a little; a still is read at the size it's shown.
          if (needed !== undefined) proxy = selected.has(clip) ? selected.get(clip)
            : await previewCopy(opts.pictureSource, asset, pictureSeek, pictureSeek + pictureDuration, needed, !!opts.singleFrame);
          // A chunk that begins after the requested read cannot supply its clock origin.
          if (clock && proxy && proxy.start > pictureSeek + 1e-6) proxy = undefined;
          // A held picture needs the recording's own time origin, not a partial copy's offset.
          if ((freeze || heldStatic) && proxy && proxy.start !== 0) proxy = undefined;
        }
        // A blur's reach and a block's size are in the source's pixels. On the copy they are as much smaller as it is, which
        // its own height tells. Without that, the original is read.
        let pixelScale: number | undefined;
        if (proxy && hasPixelSizedEffect(clipEffects)) {
          const copyHeight = (await probeMedia(proxy.file, { ffprobePath: opts.ffprobePath, signal: opts.signal })
            .catch(() => { opts.signal?.throwIfAborted(); return undefined; }))?.height;
          if (copyHeight && asset.height) pixelScale = copyHeight / asset.height;
          else proxy = undefined;
        }
        // A file that promises a steady rate can stand still all the same. Its copy tells without opening the original.
        if (moving && steady && !drawn && promisesRate(file) && !shared) {
          let probe = proxy && await probeMedia(proxy.file, { ffprobePath: opts.ffprobePath, signal: opts.signal }).catch(() => undefined);
          // One made before still parts were kept in it can stop at the first long one.
          if (proxy && (pictureEnd(probe) ?? Infinity) + proxy.start < Math.min(win.end, (asset.duration ?? Infinity) - PICTURE_EDGE) - 1.5 / asset.fps!) proxy = undefined;
          if (!proxy) probe = await verifiedProbe(asset);
          const from = proxy?.start ?? 0;
          if (probe && await breaksRate(probe, asset.fps!, { start: win.start - from, end: win.end - from }, opts)) {
            loose = true;
            uneven.add(clip.id);
            clock = undefined;
            pictureSeek = Math.max(opts.singleFrame && reversed ? reverseFrameStart(clip, win.end) : srcStart, firstPicture);
            if (!freeze) pictureDuration = visWin.duration;
          }
        }
        // Import records carry the probed video codec in their playback MIME type.
        const codec = /\bcodecs="(avc1|hvc1)[.,"]/i.exec(asset.originalPlaybackType ?? "")?.[1]?.toLowerCase();
        // Matroska's playback MIME type does not name its codec. Let the selected
        // hardware decoder handle supported originals here too, with the same CPU retry.
        // Don't initiate a full duration scan just to choose a decoder for an old import.
        const mkvCodec = !proxy && !codec && opts.decoder && /\.mkv$/i.test(file) &&
          (probes.has(asset.id) || (asset.fingerprintStamp && asset.duration))
          ? (await verifiedProbe(asset))?.videoCodec : undefined;
        const hardwareCodec = codec ?? (mkvCodec === "hevc" ? "hvc1" : mkvCodec === "h264" ? "avc1" : undefined);
        const accelerate = !proxy && opts.decoder && asset.kind === "video" && hardwareCodec &&
          (!opts.decoder.endsWith("-hevc") || hardwareCodec === "hvc1");
        // The last test reads the file: these frames stay on the GPU, where a clip stored sideways is not turned. Colour
        // effects follow on the small picture, as they do where the CPU shrinks a picture to half its size or less.
        const cudaScale = !!accelerate && opts.decoder === "cuda" && !maskAsset && !frameAspect && asset.hasAlpha === false &&
          !!asset.width && !!asset.height && asset.height > H && asset.width * H === asset.height * W &&
          !clip.sphericalCamera && !clip.transform && !clip.mask && !clip.keyframes?.length && !freeze && !heldStatic && !reversed && !ramped &&
          (!clipEffects.length || (onlyColors(clipEffects) && 2 * W * H <= asset.width * asset.height)) &&
          (!clip.blendMode || clip.blendMode === "normal") && !hdr && !logConversion && await assetOnCuda(asset);
        // Any other clip NVDEC reads is decoded there and comes back to memory whole for the CPU's filters, as
        // VideoToolbox's do on a Mac. Each 4 s preview section of a 4K H.264 clip moved on the canvas took 20 s of CPU
        // when the CPU decoded it, and 4.6 s this way; with a blur, 33 s and 17 s (RTX A6000, FFmpeg 9.1, 2026-12-23).
        const cudaFrames = !!accelerate && opts.decoder === "cuda" && !cudaScale && await assetCudaReads(asset);
        const rowThreads = !proxy && !!opts.rowThreads && !still && codec === "hvc1" && (await verifiedProbe(asset))?.rowParallel === true;
        if (indexedPicture && !proxy && isQuickTimeAvc(asset)) {
          indexedOriginal = verifiedQuickTimeIndex(asset, await verifiedProbe(asset));
        }
        // A still needs just one output frame. Limit AVC frame-thread lookahead on high-core
        // Macs so a 4K original doesn't decode extra pictures after the requested frame.
        const shortAvc = !proxy && opts.singleFrame && threadedAvcPreview && !accelerate && indexedOriginal &&
          (asset.width ?? 0) * (asset.height ?? 0) >= 3840 * 2160;
        // Only Scarlet’s transparent title movies and alpha proxies are known ProRes 4444.
        // Imported MOVs can use other codecs, including decoders with no slice threads.
        const proRes = !still && asset.hasAlpha && (proxy || asset.kind === "graphic") && /\.mov$/i.test(proxy?.file ?? file);
        // Graphics and preview copies are Scarlet's own and never change their size.
        const resizes = asset.kind === "video" && !still && !proxy && !cudaScale && !opts.singleFrame;
        originalDecode = proRes ? PRORES_INPUT : cudaScale ? CUDA_FRAMES_INPUT : cudaFrames ? CUDA_INPUT :
          accelerate && isPlatformDecoder(opts.decoder) ? platformDecodeArgs(opts.decoder) :
          accelerate && opts.decoder !== "cuda" ? VIDEOTOOLBOX_INPUT :
          rowThreads ? ["-thread_type", "slice"] : shortAvc ? ["-threads", "8"] :
          asset.hasAlpha && !proxy && !still ? await webmAlphaInput(await verifiedProbe(asset), opts.ffmpegPath, warn) : [];
        if (resizes) originalDecode = [...KEPT_GRAPH_INPUT, ...originalDecode];
        // Older imports lack a saved picture clock. Validate the current file once
        // before allowing header-only seeks for stills. Probe results follow file changes.
        if (opts.singleFrame && indexedPicture && !asset.previewClock && !proxy && hasIndexedAvc(asset)) {
          const source = await verifiedProbe(asset);
          indexedOriginal = hasIndexedClock(source, asset.fps) && source.rotation === 0 && source.pixFmt === "yuv420p" &&
            source.width === asset.width && source.height === asset.height;
        }
        const tf = resolveTransform(clip, warn);
        const smooth = usesCanvasStage(tf) && (!needsPerspectiveStage(tf) || await (perspectiveOk ??= canPerspective(opts.ffmpegPath)));
        // Held pictures are a frame apart, so a clip that starts between two frames is drawn from the first it has. From its
        // start they would all fall between two, where rounding skips and repeats them. A zoom and a ramp round only once.
        const late = loose && !opts.singleFrame && !freeze && !ramped && !smooth ? Math.ceil((visible.pos - FRAME_SLACK) * fps - 1e-6) / fps - visible.pos : 0;
        if (late > 1e-6 && late < visible.vis) {
          visible = { ...visible, local0: visible.local0 + late, pos: visible.pos + late, vis: visible.vis - late };
          visWin = mediaSourceWindow(clip, visible.local0, visible.vis);
        }
        // Every still is read and decoded once and repeated in the graph. The image demuxer's own loop (`-loop 1`)
        // read and decoded the file again for every frame, to the same picture. A GIF, a HEIC or AVIF photo and a movie
        // holding one picture have no such loop anyway.
        const held = still;
        const probeRead = () => proxy ? probeMedia(proxy.file, { ffprobePath: opts.ffprobePath, signal: opts.signal })
          .catch(() => { opts.signal?.throwIfAborted(); return undefined; }) : verifiedProbe(asset);
        const read = still || hdr ? undefined : await probeRead();
        // A file can round the times of its pictures, and a read from the moment of one can then begin with the next. So it is
        // read from a little before the first it needs to a little before the first it doesn't. So is a clip that was cut a
        // hair after a picture, and one that plays at another speed: half a picture can be no whole tick of its file's clock,
        // and what comes half way between two frames then went to the one before.
        const beat = moving && !loose && !heldStatic && (steady || averaged) ? await beatOf(file, read ?? await probeRead(), own, opts) : undefined;
        const onBeat = !!beat && (beat.rounded || own !== rate || justAfter || (speed !== 1 && !clock && !opts.singleFrame && !freeze));
        if (onBeat) {
          const [first, next] = pictures.map(n => pictureAt(n, rate, own, firstPicture)) as [number, number];
          pictureSeek = first;
          pictureDuration = next - first;
        }
        // An AVI's and an MXF's clock ticks once a picture, and so can that of a movie another app made. FFmpeg cuts times to
        // whole ticks: a take between two frames played a picture ahead, and a read could lose its last picture. So such a
        // file is read a tick further than its take, which has its own trim, and put on a clock as fine as an MP4's first.
        const timeBase = still || freeze || opts.singleFrame || onBeat || clock ? undefined : (read ?? await probeRead())?.videoTimeBase;
        const tick = parseRate(timeBase), coarse = tick * fps > COARSE_TICK;
        // FFmpeg reads from the tick nearest to the cut. Where the take's length was counted from there, the picture after it
        // came through, or its last one was lost. Half way between two, it is read from the one before, which is on screen.
        // One that begins after the last picture is read from that, and counts from its cut.
        const into = pictureSeek - firstPicture, inTicks = coarse && !loose && !pastEnd;
        const lag = inTicks ? Math.ceil(into / tick - 0.5 - 1e-4) * tick - into : 0;
        const readDur = opts.singleFrame && (reversed || ramped)
          ? Math.max(0.2, 4 / (asset.fps || fps))
          : pictureDuration;
        if (!proxy && asset.kind === "graphic" && checkedGraphicFile(asset) !== file &&
            !checkedGraphics.has(asset.id) && packedGraphicPath(opts.mediaRoot, asset)) {
          await fs.access(file).catch(async (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") await restoreGraphicFile(opts.mediaRoot, asset, opts.signal);
          });
          checkedGraphics.add(asset.id);
        }
        // A photo saved before Scarlet read `still` is asked for its tiles here. An FFmpeg that can't join them stops with
        // what to do, rather than drawing one of them.
        const inTiles = asset.still ? asset.still.tiled : still && await photoTiles(file, opts.signal) !== undefined;
        const photo = inTiles ? await probeAsset(asset) : undefined;
        const tiles = photo?.tiles;
        // FFmpeg joins a photo's tiles for one clip of an input and gives the next a single tile, so each clip opens its own.
        const input = proxy?.file ?? file, inputSeek = Math.max(0, pictureSeek - (proxy?.start ?? drawn?.start ?? 0));
        const sharedFrom = !shared ? 0 : onBeat ? pictureAt(shared.start, rate, own, firstPicture) : shared.start / fps;
        const early = !still && (loose || (asset.kind === "video" && NO_INDEX.test(input))) ? await onScreenSeek(input, inputSeek, opts) : undefined;
        const from = shared ? sharedFrom : early?.from ?? inputSeek + lag;
        const idx = tiles !== undefined ? addInput([...TILES_INPUT, "-t", fnum(p.vis)], file, undefined, false)
          : held ? addInput(["-t", fnum(p.vis)], file)
          : shared ? await open(file, from, (shared.end - shared.start) / fps)
          : await open(input, from, readDur + (coarse ? tick : 0), !!early);
        const unnamed = unnamedMatrix(read, asset);
        const unpaired = old && asset.kind === "video" && !still && !proxy && !cudaScale ? unpairedLayout((await verifiedProbe(asset))?.pixFmt, !!accelerate) : undefined;
        // What is read says how its pictures are stored: a preview copy isn't always in its recording's colours. One of an HDR
        // recording is in the video's. A Log picture gets there with its curve, and needs only the name of its matrix.
        // A preview copy is small already, and so is what `cudaScale` leaves. A palette has to be read before anything else is done.
        const shrinks = !clip.sphericalCamera && asset.kind === "video" && !still && !freeze && !heldStatic && !proxy && !cudaScale && !maskAsset && read?.pixFmt !== "pal8" && onlyColors(pictureEffects)
          ? shrinksPicture(tf, W, H, asset, smooth, frameAspect) : undefined;
        const colors = hdr ? [] : [
          // FFmpeg 8 takes a palette to BT.601 whatever it is asked for. From RGB it does as it is asked.
          ...((still ? await hasPalette(file, opts) : read?.pixFmt === "pal8") ? ["format=rgba"] : []),
          ...(still ? STILL_COLORS : !logConversion ? recordingColors(read, asset, unpaired, cudaScale ? { width: W, height: H } : shrinks) : unnamed === "bt709" ? ["setparams=colorspace=bt709"] : []),
        ];
        // Then each goes to its place on the beat, and the clock back to a fine one. A read's length counts from its first
        // picture, so one more could come through at its end, which a clip played backwards began with.
        const opening = onBeat && !clock && !opts.singleFrame && !freeze ? [...(shared ? [] : [`trim=end=${fnum(readDur)}`]),
          ...[1, 512].map(ticks => `settb=1/${fnum(ticks * exactRate(rate, fps), 12)}`)] : [];
        let runsOut = false;
        if (last !== undefined && !loose) opening.push(`tpad=stop_mode=clone:stop=${Math.ceil(PICTURE_EDGE * rate) + 2}`);
        if (loose && early) {
          // A held frame or a single picture is the one on screen, whatever comes next. The last picture shows for as
          // long as the file has one, and a clip that outlasts it shows what is under it from there.
          const one = opts.singleFrame || freeze, at = one ? pictureSeek : Math.max(visWin.start, missingStart);
          const ticks = fps / (rampSlices ? Math.min(...rampSlices.map(s => s.speed)) : speed);
          const left = showsUntil(asset, unsteady ?? (!proxy && NO_INDEX.test(file) ? await verifiedProbe(asset) : undefined)) - at;
          runsOut = visWin.duration > left + 1e-6;
          opening.push(...heldFrames(early.lead + at - (proxy?.start ?? 0) - inputSeek, one ? 0.001 : visWin.duration, one ? fps : ticks,
            one ? (left < -1e-6 ? 0 : 1) : runsOut ? Math.max(0, Math.ceil(left * ticks - 1e-6)) : Math.ceil(visWin.duration * ticks - 1e-6) + 1, opensWithin(steady ? asset.fps! : declaredRate(unsteady!))));
        } else if (early) opening.push(...fromMoment(early.lead, readDur));
        // A steady take's first picture is held until the next, which keeps its own time and so stays with the sound. Later
        // sections open on the next picture, up to a whole one early, so only whole ones are waited for.
        const delay = loose || opts.singleFrame || freeze || firstPicture > PICTURE_EDGE ? 0 : Math.max(0, firstPicture - visWin.start);
        const wait = Math.floor((delay + ROUNDED) * rate + 1e-4);
        if (wait > 0) opening.push("setpts=PTS-STARTPTS", `tpad=start_mode=clone:start=${wait}`);
        // The rest of that moment is no part of what it plays: with its length counted from its first picture, it ran on past its cut.
        const rest = Math.max(0, delay - wait / rate);
        const firstLayer = stack === "[base]";
        // Before FFmpeg 7 `blend` is right about a window's end only while the layer has a new picture on every frame (see `overlay`).
        const visibleCanvas = copyCanvas && stack === opaqueStack && !accelerate && !proxy && !still && !hdr && !logConversion &&
          (!old || (asset.fps ?? 0) * clip.speed >= fps) &&
          !smooth && asset.width === W && asset.height === H && !motionsOf(clip.id).length && opaqueOriginal(clip, asset, track.effects)
          ? opaqueCanvasWindow(tf.base, W, H) : undefined;
        let matte: MediaPicture["matte"];
        if (subject && maskAsset) {
          const stored = still ? undefined : read ?? await probeRead();
          const size = proxy ? stored : photo ?? (asset.width && asset.height ? asset : stored);
          const { width = W, height = H } = size ?? {};
          const maskFile = mediaPath(maskAsset), opened = matteRead(subject, maskAsset, still ? 0 : from + (proxy?.start ?? drawn?.start ?? 0));
          // Each clip reads its own, as a stream can be read once.
          const maskIdx = addInput(opened.args, maskFile, opened.start > 0 ? await seekInput(maskFile, opened.start, opts) : undefined, false);
          matte = { worn: subject, width, height, pixFmt: stored?.pixFmt, unpaired, ...matteStream({
            picture: tiles === undefined ? `[${idx}:v]` : `[${idx}:g:${tiles}]`, matte: `[${maskIdx}:v]`, width, height, at: opened.at,
            fps: maskAsset.fps, timeBase: stored?.videoTimeBase, label, lines }) };
          const past = still ? undefined : pastMask(subject, maskAsset, freeze ? { start: clip.sourceIn, end: clip.sourceIn } : visWin, Math.min(rate, maskAsset.fps || rate));
          if (past) warn(`clip ${clip.id}: ${past}`);
        }
        await videoForMedia(clip, idx, visible, {
          copyOpaque: visibleCanvas && opaqueCanvasSource(await verifiedProbe(asset), W, H) ? visibleCanvas : undefined,
          still,
          tiles,
          cudaScale,
          resizes,
          unpaired,
          clock,
          sharedStart: shared ? pictureSeek - sharedFrom : undefined,
          opening: coarse ? [`settb=${timeBase}/512`, ...opening] : opening,
          held,
          heldStatic,
          short: (still || freeze) && stopsShort(p, fps, atCut),
          // A single frame already seeks to the picture shown at its time.
          filled: !opts.singleFrame && (loose || fillsFrames(clip, timed, fps)),
          trimByEnd: !opts.singleFrame && !still && !freeze && !heldStatic && !shared && !clock && !pastEnd && !onBeat &&
            pictureDuration > (asset.fps ? 1.5 / asset.fps : 0.08) && startsBetween(pictureSeek, firstPicture, asset.fps || fps),
          // Cut on the picture after its last, in whole milliseconds, a take can end a hair after that one.
          lag: rest + (inTicks ? lag + hair(0, 1 / tick) * tick : delay > 0 ? hair(0, rate) / rate : 0),
          repeats: opts.singleFrame || heldStatic || runsOut ? 0 : heldPictures(clip, timed, visible, visWin, fps, clock, false, firstPicture),
          // A preview copy of an HDR file is SDR already. One of a Log file is as shot, as the file is.
          sourceHdr: sdrGraded ? undefined : hdr,
          sourceYuv: !hdr && !logConversion && pictureEffects.some(e => e.enabled !== false && e.type === "grade" && (e.params.mask || e.params.qualifier)) &&
            // Out of its full range by then (`recordingColors`), so its layout goes by the other name.
            !asset.hasAlpha && (!!proxy || /^yuv(?!a)\w+$/.exec((await verifiedProbe(asset))?.pixFmt?.replace("yuvj", "yuv") ?? "")?.[0]),
          colors,
          toneMap: [
            ...yuvInputFilters(!proxy && (color?.bitDepth === 12 || (logConversionOf(color) ?? logConversion)?.curve === "logc3")
              ? await verifiedProbe(asset) : undefined, true),
            ...(proxy || (hdrOutput && !sdrGraded) ? [] : await toneMapFor(hdr, color?.sdrLook)), ...(logConversion && (old || colors.length) ? ["scale=iw:ih:in_color_matrix=auto"] : []), ...logConversionFilters(logConversion),
          ],
          stillLook: opts.singleFrame && !hdrOutput && color?.hdr === "hlg" && color?.sdrLook === "iphone" ? stillLookFilters("iphone") : [],
          shrinks: Boolean(shrinks),
          tf,
          smooth,
          source: { width: photo?.width ?? asset.width, height: photo?.height ?? asset.height, hasAlpha: asset.hasAlpha, sar: (smooth || motionsOf(clip.id).length) && !still ? sampleAspectRatio(await verifiedProbe(asset)) : 1 },
          // A single frame has no frames to share a mask with. Audio, disabled, and opaque-preserving video effects keep alpha fixed.
          opaque: !opts.singleFrame && !(maskAsset && cutsOut(clip)) && asset.hasAlpha === false && !hasAlphaVaryingEffect(pictureEffects, false),
          effects: pictureEffects,
          pixelScale,
          sourceWindow: visWin,
          rampSlices,
          matte,
        });
        if (opts.directPicture && opts.pictureOnly && !opts.pictureFilter && !opts.singleFrame && firstLayer && !shared && !proxy && !still && !opening.length && !logConversion && unnamed !== "bt601" && !motionsOf(clip.id).length &&
            directExportPicture(clip, visible, asset, await verifiedProbe(asset), W, H, fps, D, track.effects)) {
          directPicture = { file, start: pictureSeek, frames: Math.round(D * fps) };
        }
      }
      if (wantAudio && heard) {
        // Seeking before a movie's first video keyframe can discard earlier
        // audio packets. Read that prefix from the beginning and trim by PTS.
        const selectedTrack = clip.audioTrack ?? asset.audioTrack;
        const streamCount = asset.audioStreams?.length
          ?? (selectedTrack !== undefined ? (await verifiedProbe(asset))?.audioStreams?.length : undefined);
        // An effect that plays the sound late reads that much more of it (`audioForMedia`), so the input runs on too.
        const late = audioEffectDelay(clipEffects);
        const context = clipSoundContext(heard, clipEffects, SR);
        const audio = withSoundContext(heard, context, SR);
        const sound = context ? mediaSourceWindow(clip, audio.local0, audio.vis) : audioWindow;
        const stretched = opts.audioJoined && isStretchedPart(clip, heard, opts.audioJoined, SR, opts.sectionClock) ? stretchedReads(clip, audio, late, SR) : undefined;
        const audioRampSlices = ramped && !stretched ? speedRampSlices(clip, audio.local0, audio.vis) : undefined;
        const endSpeed = ramped ? speedAt(clip, audio.local0 + audio.vis) : speed;
        const lateSrc = late * endSpeed;
        const sample = sourceSampleOverride(clip, audio, SR, !!opts.sectionClock);
        // Use the same microsecond value for the input seek and the relative trim after any preroll.
        const audioSeek = reversed ? Math.max(0, sound.start - lateSrc) : sample === undefined ? Number(fnum(sound.start)) : sample / SR;
        const audioTrack = resolveAudioTrack(selectedTrack, streamCount);
        const readAudioDur = reversed
          ? sound.end - audioSeek
          : ramped
            ? sound.duration + lateSrc
            : (audio.vis + late) * speed;
        const reads: SoundRead[] = [], wanted = stretched?.reads ?? [{ start: audioSeek, duration: readAudioDur }];
        const mixed = nest && await mixNest(nest, clip, Math.min(...wanted.map(r => r.start)), Math.max(...wanted.map(r => r.start + r.duration)));
        if (mixed) file = mixed.file;
        for (const { start: from, duration } of wanted) {
          const start = mixed ? Number(fnum(from - mixed.start)) : from;
          const input = await planAudioSeek(file, audioTrack, start, firstPicture,
            { sampleRate: SR, ffprobePath: opts.ffprobePath, signal: opts.signal });
          // The graph trims the exact source span after restoring the clock and resampling.
          const index = await open(file, input.start, duration + (start - input.start) + (input.readAhead ?? 0), false, await soundClock(file, input.start, audioTrack, opts));
          // Add stream-specific flags to the shared input so a matching picture still reads it just once.
          for (const stream of input.pcmStreams ?? []) {
            const flag = `-flags2:a:${stream}`;
            if (!inputArgs[index]!.includes(flag)) inputArgs[index]!.unshift(flag, "+skip_manual");
          }
          reads.push({ index, skip: input.skip, filters: input.filters, duration });
        }
        audioForMedia(
          clip,
          reads,
          audio,
          audioTrack,
          selectedTrack !== undefined,
          clipEffects,
          context && { skip: context.before, samples: Math.round(heard.vis * SR) },
          audioRampSlices,
          stretched,
        );
      }
    }
    // Join-level transition overlays on this track (light leaks, film burns, alpha/screen imported packs).
    if (!opts.audioOnly && track.kind === "video" && !track.hidden) {
      const seenJoins = new Set<string>();
      const trackOverlays: TransitionMotion[] = [];
      for (const clip of track.clips) {
        if (clip.enabled === false) continue;
        // Both sides of a join name it, since a section that ends there has only the picture before it.
        for (const m of motionsOf(clip.id)) {
          if (m.type !== "light" && m.type !== "burn" && !(m.type === "pack" && (m.packMode === "alpha" || m.packMode === "screen"))) continue;
          const k = `${m.type}:${fnum(m.start)}:${fnum(m.end)}:${m.packId ?? ""}:${m.packMode ?? ""}`;
          if (seenJoins.has(k)) continue;
          seenJoins.add(k);
          trackOverlays.push(m);
        }
      }
      if (trackOverlays.length) {
        directPicture = undefined;
        const packStreams = new Map<TransitionMotion, { label: string; mode: "alpha" | "screen" }>();
        for (const m of trackOverlays) {
          if (m.type === "pack" && (m.packMode === "alpha" || m.packMode === "screen")) {
            const streamLbl = await preparePackStream(m, m.packMode);
            if (streamLbl) packStreams.set(m, { label: streamLbl, mode: m.packMode });
          }
        }
        await onColors(() => { stack = applyJoinOverlays(stack, trackOverlays, W, H, label, lines, m => packStreams.get(m), !!hdrOutput); });
      }
    }
  }

  // Graphics and captions use SDR white, even over HDR video.
  function captionLayer(input: string) {
    if (!hdrOutput) return input;
    const converted = label("hdrCaption");
    lines.push(`${input}${convertTransfer("sdr", hdrOutput, true).join(",")}${converted}`);
    return converted;
  }

  // Captions, always above video.
  let hasCaptionLayer = false;
  let captionFallback = false;
  if (!opts.audioOnly && hasVisibleCaptions(timeline, range, fps, SR)) {
    const resolved = resolveCaptionRenderer({ captionRenderer: opts.captionRenderer, chromePath: opts.chromePath });
    const chromeCaptions = resolved.renderer === "chrome" && resolved.chromePath
      ? await renderChromeCaptions({
        timeline,
        range,
        settings,
        width: W,
        height: H,
        fps,
        sampleRate: SR,
        tmp,
        fontOpts: opts,
        chromePath: resolved.chromePath,
        singleFrame: !!opts.singleFrame,
        signal: opts.signal,
        warn,
      }).catch((error: unknown) => {
        // A Chrome that is there but won't start, exits or stops answering: unless it was asked for by name, the
        // captions are drawn as they are with no Chrome at all, and the render says so. A stop is not a failure.
        if (!resolved.orDrawtext || opts.signal?.aborted || error instanceof AbortError) throw error;
        logRender(() => `[captions] Chrome could not draw the captions, so FFmpeg's text drew them: ${logReason(error)}`, "caption-fallback");
        warn(`Chrome could not draw the captions (${failureReason(error)}); drew them with FFmpeg's text instead.`);
        captionFallback = true;
        return undefined;
      })
      : undefined;
    if (chromeCaptions) {
      if (chromeCaptions.clipCount > 0) {
        hasCaptionLayer = true;
        // Frosted-glass backdrop blur layers sit directly beneath the caption foreground pills.
        for (const blur of chromeCaptions.blurs) {
          // alphamerge holds its last mask, so decode the PNG once on the same clock as before.
          const maskPre = opts.singleFrame ? [] : ["-framerate", fnum(fps)];
          const maskIdx = addInput(maskPre, blur.maskFile);
          const mainLbl = label("gm");
          const srcLbl = label("gs");
          const blurLbl = label("gb");
          const maskLbl = label("gk");
          const pillLbl = label("gp");
          const outLbl = label("s");
          const during = (span: { start: number; end: number }) => `between(t,${fnum(span.start - FRAME_SLACK)},${fnum(span.end - FRAME_SLACK)})`;
          const enable = during(blur);
          // A caption that comes and goes takes its glass along: a mask for each of its frames, as opaque as it is then.
          // On the glass itself, `colorchannelmixer` would change its colours and `lut` takes half a megabyte a step.
          const first = Math.floor(blur.start * fps), last = Math.ceil((blur.end - FRAME_SLACK) * fps) - 1;
          const fades = blur.fades.length ? [`loop=${last - first}:1,setpts=PTS+${first}`,
            ...blur.fades.map(fade => `colorchannelmixer=aa=${fnum(fade.opacity)}:enable='${during(fade)}'`), ""].join(",") : "";
          lines.push(`${stack}split=2${mainLbl}${srcLbl}`);
          lines.push(`${srcLbl}format=rgba,crop=${blur.box.width}:${blur.box.height}:${blur.box.x}:${blur.box.y},gblur=sigma=${fnum(blur.sigma)}:steps=2:enable='${enable}'${blurLbl}`);
          lines.push(`[${maskIdx}:v]format=rgba,${fades}alphaextract${maskLbl}`);
          lines.push(`${blurLbl}${maskLbl}alphamerge${pillLbl}`);
          lines.push(`${mainLbl}${pillLbl}overlay=x=${blur.box.x}:y=${blur.box.y}:eof_action=pass:enable='${enable}'${overlayFormat}${outLbl}`);
          stack = outLbl;
        }
        // Direct cropped PNG overlays (fast path for normal segments and single frames).
        for (const ov of chromeCaptions.overlays) {
          const idx = addInput([], ov.file);
          const out = label("s");
          lines.push(
            `${stack}${captionLayer(`[${idx}:v]`)}overlay=x=${ov.x}:y=${ov.y}:eof_action=repeat:enable='between(t,${fnum(ov.start - FRAME_SLACK)},${fnum(ov.end - FRAME_SLACK)})'${overlayFormat}${out}`,
          );
          stack = out;
        }
        // Frame-aligned ffconcat tracks (prevents hitting open-file limits on long unsegmented ranges).
        for (const ct of chromeCaptions.concatTracks) {
          const idx = inputs.length;
          inputArgs.push(["-f", "concat", "-safe", "0", "-i", ct.concatFile]);
          inputs.push(ct.concatFile);
          const capLbl = label("cc");
          const out = label("s");
          lines.push(`[${idx}:v]fps=${fnum(fps)},format=rgba${capLbl}`);
          lines.push(`${stack}${captionLayer(capLbl)}overlay=x=${ct.x}:y=${ct.y}:eof_action=pass${overlayFormat}${out}`);
          stack = out;
        }
      }
    } else {
      const drawtexts = await buildCaptionDrawtexts({ timeline, range, settings, width: W, height: H, fps, sampleRate: SR, tmp, fontOpts: opts, warn,
        ...(old && !hdrOutput && { ink: rec601Ink }) });
      if (drawtexts.length) {
        hasCaptionLayer = true;
        // Before any work: a build without drawtext fails the whole render, and FFmpeg's words don't say what to do.
        await requireDrawtext("draw the video’s captions", opts.ffmpegPath);
        const out = label("s");
        if (hdrOutput) {
          const text = label("text");
          lines.push(`color=c=black@0:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(D)},format=rgba,${drawtexts.join(",")}${text}`);
          lines.push(`${stack}${captionLayer(text)}overlay=0:0:eof_action=pass${overlayFormat}${out}`);
        } else lines.push(`${stack}${drawtexts.join(",")}${out}`);
        stack = out;
      }
    }
  }

  const videoLabel = opts.singleFrame && Number.isSafeInteger(opts.singleFrameIndex) ? `[vout${opts.singleFrameIndex}]` : "[vout]";
  if (!opts.audioOnly) {
    // The canvas supplies the final stream's tags. Name them all: without the transfer and the primaries a Chromium player
    // takes a picture of fewer than 720 lines for BT.601, whatever matrix it names.
    const stripAmbient = hdrOutput && await canDeleteAmbientViewing(opts.ffmpegPath)
      ? ",sidedata=mode=delete:type=AMBIENT_VIEWING_ENVIRONMENT" : "";
    const output = hdrOutput ? "format=yuv420p10le," + hdrTags + stripAmbient : inVideoColors(videoFormat);
    lines.push(`${stack}trim=duration=${fnum(D)},setpts=PTS-STARTPTS,${output}${opts.pictureFilter ? "," + opts.pictureFilter : ""}${videoLabel}`);
  }

  // Audio mix, padded/trimmed to the exact duration, with optional master bus effects.
  if (includeAudio) {
    const masterAudioFilters = effectFilters(timeline.audioEffects, "audio", effectCtx);
    const masterLate = audioEffectDelay(timeline.audioEffects);
    if (span && mixRange !== range) {
      const skip = firstSample - span.from;
      const keep = opts.audioSamples ?? lastSample - firstSample;
      const trim = `atrim=start_sample=${skip}:end_sample=${skip + keep},asetpts=N/SR/TB`;
      const length = Math.max(span.to - span.from, skip + keep);
      lines.push(audioMixLine(audioLabels, SR, layout, length / SR, length, masterAudioFilters, masterLate,
        opts.audioFilter ? `${trim},${opts.audioFilter}` : trim));
    } else {
      lines.push(audioMixLine(audioLabels, SR, layout, D, opts.audioSamples, masterAudioFilters, masterLate, opts.audioFilter));
    }
  }

  // For the conversions that FFmpeg adds by itself, and every scaler that names no colours. HDR output names all of its own.
  const graph = (old && !hdrOutput ? "sws_flags=bicubic:in_color_matrix=bt709:out_color_matrix=bt709;\n" : "") + lines.join(";\n") + "\n";
  const scriptPath = path.join(tmp, "graph.txt");
  await fs.writeFile(scriptPath, graph, "utf8");

  const major = await ffmpegMajor(opts.ffmpegPath).catch(() => undefined);
  const flag = (major ?? 7) >= 7 ? "-/filter_complex" : "-filter_complex_script";
  const decoderArgs = inputArgs.flat(), filterArgs = [flag, scriptPath];

  return {
    copiedOpaque: opaqueStack !== "[base]",
    directPicture: hasCaptionLayer || coverChecks.size ? undefined : directPicture,
    coversComplete: coverChecks.size ? async () => {
      for (const check of coverChecks.values()) if (!await check.complete()) return false;
      return true;
    } : undefined,
    args: [...decoderArgs, ...filterArgs, ...(opts.audioOnly ? [] : ["-map", videoLabel]), ...(includeAudio ? ["-map", "[aout]"] : [])],
    inputArgs: decoderArgs, filterArgs,
    inputs,
    pictures,
    warnings,
    graph,
    scriptPath,
    videoLabel,
    audioLabel: "[aout]",
    hasAudio: audioLabels.length > 0,
    width: W,
    height: H,
    fps,
    duration: D,
    range: { start: R0, end: R1 },
    ...(captionFallback ? { captionFallback: true as const } : {}),
    cleanup,
  };
}

/**
 * The line that sums the clips' sound (`labels`) into `[aout]`, applies optional master bus effects once across the
 * combined mix, and pads/trims to `duration`, or to exactly `samples` samples when given. Silence when no clip sounds.
 */
function audioMixLine(
  labels: string[],
  sampleRate: number,
  layout: string,
  duration: number,
  samples: number | undefined,
  masterEffects: string[] = [],
  masterLate = 0,
  after?: string,
): string {
  // Recompute monotonic sample timestamps with NB_CONSUMED_SAMPLES/SR/TB: adelay leading silence can emit AV_NOPTS_VALUE through amix.
  const tail = (samples !== undefined ? `apad,atrim=end_sample=${samples},asetpts=NB_CONSUMED_SAMPLES/SR/TB` : `apad=whole_dur=${fnum(duration)},atrim=duration=${fnum(duration)},asetpts=PTS-STARTPTS`) +
    (after ? `,${after}` : "") + "[aout]";
  if (labels.length === 0) {
    return samples === undefined ? `anullsrc=r=${sampleRate}:cl=${layout}:d=${fnum(duration)}${after ? `,${after}` : ""}[aout]` : `anullsrc=r=${sampleRate}:cl=${layout},${tail}`;
  }
  const bus: string[] = [];
  if (masterEffects.length) {
    // A delayed first input can give amix an invalid first timestamp. Count from
    // the mixed samples before the time-based trim can discard the whole section.
    bus.push("asetpts=N/SR/TB", `apad=whole_dur=${fnum(duration + masterLate)}`, `atrim=duration=${fnum(duration + masterLate)}`);
    bus.push(...masterEffects);
    if (masterLate > 0) bus.push(`atrim=start=${fnum(masterLate)}`, "asetpts=PTS-STARTPTS");
    bus.push(`aformat=sample_rates=${sampleRate}:channel_layouts=${layout}`);
  }
  const suffix = [...bus, tail].join(",");
  if (labels.length === 1) return `${labels[0]}${suffix}`;
  return `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest:dropout_transition=0,${suffix}`;
}

/**
 * The clip's level: its volume, and where its volume keyframes move it, the level they give each moment of the clip.
 * `local0` is where in the clip the placement starts, the clip's own second at the filter's t = 0. The level is worked
 * out every 256 samples, so a dip moves smoothly rather than in steps a frame of audio long.
 */
export function levelFilters(clip: Pick<MediaClip, "volume" | "volumeKeyframes">, local0: number): string[] {
  const keys = [...clip.volumeKeyframes ?? []].sort((a, b) => a.time - b.time);
  if (!keys.length || keys.every(k => k.db === keys[0]!.db)) {
    const gain = clip.volume * Math.pow(10, (keys[0]?.db ?? 0) / 20);
    return gain !== 1 ? [`volume=${fnum(gain)}`] : [];
  }
  const db = keyframeExpr(keys.map(k => ({ time: k.time, value: k.db, ease: k.ease })), local0 ? `(t+${fnum(local0)})` : "t");
  return ["asetnsamples=n=256:p=0", `volume='${clip.volume !== 1 ? `${fnum(clip.volume)}*` : ""}pow(10,(${db})/20)':eval=frame`];
}
