import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, makeMediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { exportVideoArgs, needsExportConversion, renderExport, type ExportOutput } from "./exportFormats.js";

let dir: string;
let project: Project;
let timeline: Timeline;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-export-formats-"));
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-c:v", "libx264", "-preset", "ultrafast",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path.join(dir, "source.mp4")]);
  project = createProject("Exports", { width: 320, height: 180, fps: 30, aspect: "custom" });
  project.media.push({ id: "m1", kind: "video", name: "source.mp4", path: "source.mp4", duration: 2, fps: 30, width: 320, height: 180, hasAudio: true });
  timeline = { version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
    tracks: [{ id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [makeMediaClip("m1", 0, 1, 0)] }] };
}, 60_000);

afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

async function exported(name: string, output: ExportOutput) {
  const file = path.join(dir, "out", name);
  await renderExport(project, timeline, path.join(dir, "cache"), file, { ...output, mediaRoot: dir, quality: "delivery", hwaccel: "none" });
  return file;
}

async function streams(file: string) {
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-count_packets", "-show_entries",
    "stream=codec_name,profile,pix_fmt,r_frame_rate,codec_tag_string,nb_read_packets:format=duration", "-of", "json", file]);
  const probed = JSON.parse(stdout.toString()) as { streams: Record<string, string>[]; format: { duration: string } };
  return { video: probed.streams.find(s => s.pix_fmt)!, audio: probed.streams.find(s => !s.pix_fmt)!, duration: Number(probed.format.duration) };
}

it.each([
  ["h265.mp4", "h265", { codec_name: "hevc", pix_fmt: "yuv420p", codec_tag_string: "hvc1" }, "aac"],
  ["av1.mp4", "av1", { codec_name: "av1", pix_fmt: "yuv420p" }, "aac"],
  ["prores.mov", "prores422", { codec_name: "prores", profile: "Standard", pix_fmt: "yuv422p10le" }, "pcm_s24le"],
  ["proreshq.mov", "prores422hq", { codec_name: "prores", profile: "HQ", pix_fmt: "yuv422p10le" }, "pcm_s24le"],
  ["dnxhr.mov", "dnxhr", { codec_name: "dnxhd", profile: "DNXHR HQ", pix_fmt: "yuv422p" }, "pcm_s24le"],
] as const)("exports %s", async (name, format, picture, sound) => {
  const { video, audio, duration } = await streams(await exported(name, { format }));
  expect(video).toMatchObject({ ...picture, r_frame_rate: "30/1", nb_read_packets: "30" });
  expect(audio.codec_name).toBe(sound);
  expect(duration).toBeCloseTo(1, 1);
}, 120_000);

it("exports H.264 at another frame rate and bitrate", async () => {
  const { video } = await streams(await exported("slow.mp4", { fps: 24000 / 1001, videoBitrateKbps: 500 }));
  expect(video).toMatchObject({ codec_name: "h264", r_frame_rate: "24000/1001", nb_read_packets: "24" });
}, 120_000);

it.each([
  ["sound.wav", "wav", "pcm_s24le"],
  ["sound.m4a", "aac", "aac"],
] as const)("exports sound alone as %s", async (name, format, codec) => {
  const { video, audio, duration } = await streams(await exported(name, { format }));
  expect(video).toBeUndefined();
  expect(audio.codec_name).toBe(codec);
  expect(duration).toBeCloseTo(1, 1);
}, 60_000);

it("exports a GIF at 15 frames a second", async () => {
  const { video } = await streams(await exported("clip.gif", { format: "gif" }));
  expect(video).toMatchObject({ codec_name: "gif", nb_read_packets: "15" });
}, 120_000);

it("exports numbered PNG pictures in one tar, leaving nothing else behind", async () => {
  const file = await exported("frames.tar", { format: "png", fps: 10 });
  const names = execFileSync("tar", ["-tf", file]).toString().split("\n").filter(name => name.endsWith(".png")).sort();
  expect(names).toEqual(Array.from({ length: 10 }, (_, i) => `./frame_${String(i + 1).padStart(6, "0")}.png`));
  expect((await fs.readdir(path.join(dir, "out"))).filter(name => name.startsWith("export-"))).toEqual([]);
}, 120_000);

it("leaves a plain H.264 export to the section renderer", () => {
  expect(needsExportConversion({})).toBe(false);
  expect(needsExportConversion({ format: "h264" })).toBe(false);
  expect(needsExportConversion({ crf: 20 })).toBe(true);
});

it("asks each graphics-chip encoder for a constant quality or a capped average", () => {
  expect(exportVideoArgs("hevc_nvenc", "h265", { compressed: false })).toEqual(["-c:v", "hevc_nvenc", "-preset", "p6", "-tune", "hq", "-rc", "vbr",
    "-cq", "21", "-b:v", "0", "-tag:v", "hvc1", "-pix_fmt", "yuv420p"]);
  expect(exportVideoArgs("av1_nvenc", "av1", { compressed: false, videoBitrateKbps: 4000, hdr: true })).toEqual(["-c:v", "av1_nvenc", "-preset", "p6",
    "-tune", "hq", "-rc", "vbr", "-b:v", "4000k", "-maxrate", "6000k", "-bufsize", "8000k", "-pix_fmt", "p010le"]);
});
