/**
 * Exports in other formats. A movie in another codec, frame rate or bitrate is encoded from a near-lossless copy of the
 * edit, drawn by the same sections as any export, so every format shows the same pictures and plays the same mix.
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { timelineDuration, type ExportFormat, type Project, type Timeline } from "@scarlet/timeline";
import { bestEncoder, hardwareEncoderFailure } from "./encoder.js";
import { FFMPEG_BASE_ARGS, MissingFilterError, failureReason, ffmpegEncoders, rateArg, resolveFfmpeg, runCapture, runFfmpeg } from "./exec.js";
import type { HdrTransfer } from "./hdr.js";
import { transferTag } from "./hdrConversion.js";
import { probeMedia } from "./probe.js";
import { renderProgramAudio } from "./programAudio.js";
import { outputSize } from "./render.js";
import { renderFullCached, type CachedRenderOptions, type CachedRenderResult } from "./segments.js";
import { publishRenderFile, withStagedFile, withTempDir } from "./segmentUtils.js";

export interface ExportOutput {
  format?: ExportFormat;
  /** Frames a second of the exported picture. Default: the video's own, and at most 15 for a GIF. */
  fps?: number;
  /** An average bitrate for H.264, H.265 or AV1, in place of a constant quality. */
  videoBitrateKbps?: number;
  /** The constant quality for H.264, H.265 or AV1: lower is better. */
  crf?: number;
}

/** Whether an export asks for something the joined H.264 (or HDR) sections don't already give. */
export function needsExportConversion({ format = "h264", fps, videoBitrateKbps, crf }: ExportOutput): boolean {
  return format !== "h264" || fps !== undefined || videoBitrateKbps !== undefined || crf !== undefined;
}

const KEEPS_HDR: readonly ExportFormat[] = ["h265", "av1", "prores422", "prores422hq", "dnxhr"];

interface VideoSettings {
  videoBitrateKbps?: number;
  crf?: number;
  /** A preview-quality export is the small file. */
  compressed: boolean;
  /** The picture is 10-bit HDR. */
  hdr?: boolean;
}

/** FFmpeg's settings for one encoder, the codec and pixel format included. */
export function exportVideoArgs(encoder: string, format: ExportFormat, s: VideoSettings): string[] {
  const kbps = s.videoBitrateKbps;
  const quality = (high: number, small: number) => String(s.crf ?? (s.compressed ? small : high));
  const capped = () => ["-b:v", `${kbps}k`, "-maxrate", `${Math.round(kbps! * 1.5)}k`, "-bufsize", `${kbps! * 2}k`];
  const crf = (high: number, small: number) => kbps ? capped() : ["-crf", quality(high, small)];
  const nvenc = (high: number, small: number) => ["-preset", "p6", "-tune", "hq", "-rc", "vbr",
    ...(kbps ? capped() : ["-cq", quality(high, small), "-b:v", "0"])];
  const deep = (software: string) => s.hdr ? software : "yuv420p";
  const pick = (args: string[], pixelFormat: string) => ["-c:v", encoder, ...args, "-pix_fmt", pixelFormat];
  switch (encoder) {
    case "libx264": return pick(["-preset", "medium", ...crf(18, 23)], "yuv420p");
    case "h264_nvenc": return pick(nvenc(19, 28), "yuv420p");
    case "libx265": return pick(["-preset", "medium", ...crf(20, 28), "-tag:v", "hvc1", "-x265-params", "log-level=error"], deep("yuv420p10le"));
    case "hevc_nvenc": return pick([...nvenc(21, 29), "-tag:v", "hvc1"], deep("p010le"));
    // SVT-AV1 takes a peak rate only beside a constant quality.
    case "libsvtav1": return pick(["-preset", "8", ...(kbps ? ["-b:v", `${kbps}k`] : ["-crf", quality(28, 38)])], deep("yuv420p10le"));
    case "libaom-av1": return pick(["-cpu-used", "6", "-row-mt", "1", ...(kbps ? ["-b:v", `${kbps}k`] : ["-crf", quality(28, 38), "-b:v", "0"])], deep("yuv420p10le"));
    case "av1_nvenc": return pick(nvenc(28, 36), deep("p010le"));
    case "prores_ks": return pick(["-profile:v", format === "prores422hq" ? "3" : "2", "-vendor", "apl0"], "yuv422p10le");
    case "dnxhd": return pick(["-profile:v", s.hdr ? "dnxhr_hqx" : "dnxhr_hq"], s.hdr ? "yuv422p10le" : "yuv422p");
    default: throw new Error(`No export settings for ${encoder}.`);
  }
}

/** The master's Rec. 709 video-range picture as full-range RGB, for PNG and GIF. */
const RGB = "scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24";

/** A GIF's two passes: one finds its 256 colours, one draws with them. Together they would hold every picture in memory. */
export function gifArgs(master: string, palette: string, output: string, fps: number): [string[], string[]] {
  const picture = `fps=${rateArg(fps)},${RGB}`;
  return [
    ["-y", "-i", master, "-map", "0:v:0", "-vf", `${picture},palettegen=stats_mode=diff`, "-frames:v", "1", "-update", "1", palette],
    ["-y", "-i", master, "-i", palette, "-filter_complex", `[0:v]${picture}[v];[v][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
      "-an", "-loop", "0", output],
  ];
}

interface Encoding {
  /** Encoders to try in turn: a graphics chip first when it can make this picture, software last. */
  encoders: string[];
  format: ExportFormat;
}

async function movieEncoders(format: ExportFormat, size: { width: number; height: number }, settings: VideoSettings,
  opts: CachedRenderOptions): Promise<Encoding> {
  if (format === "prores422" || format === "prores422hq") return { format, encoders: ["prores_ks"] };
  if (format === "dnxhr") {
    if (size.width < 256 || size.height < 120) throw new MissingFilterError("dnxhd", "DNxHR needs a picture of at least 256 by 120. Choose a larger size.");
    return { format, encoders: ["dnxhd"] };
  }
  const available = await ffmpegEncoders(opts.ffmpegPath);
  const software = format === "h264" ? ["libx264"] : format === "h265" ? ["libx265"] : ["libsvtav1", "libaom-av1"];
  const chosen = software.find(name => available.has(name));
  if (!chosen) throw new MissingFilterError(software[0]!, `This FFmpeg has no ${format} encoder. Choose another format.`);
  const nvenc = format === "h264" ? "h264_nvenc" : format === "h265" ? "hevc_nvenc" : "av1_nvenc";
  if ((opts.hwaccel !== "auto" && opts.hwaccel !== "nvenc" && opts.hwaccel !== undefined) || !available.has(nvenc)) return { format, encoders: [chosen] };
  try {
    // A listed encoder can have no device, or refuse this size or codec.
    await runCapture(resolveFfmpeg(opts.ffmpegPath), [...FFMPEG_BASE_ARGS, "-f", "lavfi", "-i", `color=s=${size.width}x${size.height}`,
      "-frames:v", "1", ...exportVideoArgs(nvenc, format, settings), "-f", "null", "-"], { signal: opts.signal });
    return { format, encoders: [nvenc, chosen] };
  } catch {
    opts.signal?.throwIfAborted();
    return { format, encoders: [chosen] };
  }
}

/** A tar holds any number of pictures of any size, and every system opens one. */
async function archive(folder: string, output: string, signal?: AbortSignal) {
  // Relative names: GNU tar reads a Windows drive letter as another computer's name.
  const cwd = path.dirname(path.resolve(output));
  await promisify(execFile)("tar", ["-cf", path.basename(output), "-C", path.relative(cwd, folder), "."], { cwd, signal, windowsHide: true });
}

/**
 * Render the whole edit, or `exportRange` of it, to `output` in the asked format. An H.264 export with nothing else
 * asked is `renderFullCached`'s own.
 */
export async function renderExport(project: Project, timeline: Timeline, cacheDir: string, output: string,
  opts: CachedRenderOptions & ExportOutput): Promise<CachedRenderResult> {
  if (!needsExportConversion(opts)) return renderFullCached(project, timeline, cacheDir, output, opts);
  const format = opts.format ?? "h264";
  const warnings: string[] = [];
  const warn = (message: string) => { if (!warnings.includes(message)) warnings.push(message); };
  const range = opts.exportRange ?? { start: 0, end: timelineDuration(timeline) };
  const done = (duration: number, encoder: string): CachedRenderResult => {
    opts.onProgress?.(1);
    return { output, duration, segments: [], rendered: 1, reused: 0, encoder, warnings };
  };
  await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
  // Beside the output: the copy a long video is made from doesn't fit a temporary folder held in memory.
  return withTempDir(opts.tempDir ?? path.dirname(path.resolve(output)), "export-", async temp => {
    const publish = (file: string) => publishRenderFile(file, output, "output", opts.signal);
    const mix = (quality: "preview" | "delivery", wavDirectory?: string) => renderProgramAudio(project, timeline, cacheDir,
      { ...opts, quality, concurrency: undefined, onProgress: undefined, onMixWarning: warn, wavDirectory });
    if (format === "wav") {
      await publish(await mix("delivery", temp));
      return done(range.end - range.start, "pcm_s24le");
    }
    if (format === "aac") {
      // A compressed export keeps its smaller AAC.
      const sound = await mix(opts.quality ?? "delivery");
      // The mix stays in the cache for the next export.
      await withStagedFile(output, "export.m4a", async staged => { await fs.copyFile(sound, staged); await publish(staged); });
      return done(range.end - range.start, "aac");
    }

    const keepsHdr = !!opts.best && KEEPS_HDR.includes(format);
    const master = path.join(temp, "master.mp4");
    const drawn = await renderFullCached(project, timeline, cacheDir, master, {
      ...opts, quality: "delivery", videoEncoder: keepsHdr ? undefined : bestEncoder(),
      onProgress: fraction => opts.onProgress?.(fraction * 0.7),
    });
    drawn.warnings.forEach(warn);
    const probe = await probeMedia(master, { signal: opts.signal, ffprobePath: opts.ffprobePath });
    const hdr: HdrTransfer | undefined = probe.color?.hdr;
    const size = outputSize(project.settings, "delivery", opts.height, opts.exportHeight);
    const fps = opts.fps ?? (format === "gif" ? Math.min(15, project.settings.fps) : project.settings.fps);
    const run = (args: string[]) => runFfmpeg(args, {
      ffmpegPath: opts.ffmpegPath, signal: opts.signal,
      onProgress: seconds => opts.onProgress?.(0.7 + 0.3 * Math.min(1, seconds / drawn.duration)),
    });

    if (format === "gif") {
      await withStagedFile(output, "export.gif", async staged => {
        for (const args of gifArgs(master, path.join(temp, "palette.png"), staged, fps)) await run(args);
        await publish(staged);
      });
      return done(drawn.duration, "gif");
    }
    if (format === "png") {
      const frames = path.join(temp, "frames");
      await fs.mkdir(frames);
      await run(["-y", "-i", master, "-map", "0:v:0", "-vf", `fps=${rateArg(fps)},${RGB}`, "-f", "image2", path.join(frames, "frame_%06d.png")]);
      await withStagedFile(output, "export.tar", async staged => { await archive(frames, staged, opts.signal); await publish(staged); });
      return done(drawn.duration, "png");
    }

    const settings: VideoSettings = { videoBitrateKbps: opts.videoBitrateKbps, crf: opts.crf, compressed: opts.quality !== "delivery", hdr: !!hdr };
    const { encoders } = await movieEncoders(format, size, settings, opts);
    const mov = format.startsWith("prores") || format === "dnxhr";
    // An editing format takes the mix before it was compressed.
    const wav = mov ? await mix("delivery", temp) : undefined;
    const tags = hdr ? ["-color_primaries", "bt2020", "-color_trc", transferTag(hdr), "-colorspace", "bt2020nc", "-color_range", "tv"] : [];
    let used = "";
    await withStagedFile(output, mov ? "export.mov" : "export.mp4", async staged => {
      for (const [attempt, encoder] of encoders.entries()) {
        try {
          await run(["-y", "-i", master, ...(wav ? ["-i", wav] : []), "-map", "0:v:0", "-map", wav ? "1:a:0" : "0:a?", "-map_chapters", "-1",
            ...exportVideoArgs(encoder, format, settings), ...tags, "-vf", `fps=${rateArg(fps)}`, "-c:a", "copy", "-movflags", "+faststart", staged]);
          used = encoder;
          break;
        } catch (error) {
          opts.signal?.throwIfAborted();
          if (attempt === encoders.length - 1 || !hardwareEncoderFailure(error, encoder)) throw error;
          warn(`${encoder} could not encode this export (${failureReason(error)}); encoded it in software.`);
        }
      }
      await publish(staged);
    });
    return done(drawn.duration, used);
  });
}
