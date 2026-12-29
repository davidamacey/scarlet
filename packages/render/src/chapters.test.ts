import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Marker } from "@scarlet/timeline";
import { addChapters, chapterList } from "./chapters.js";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";

let dir: string;
beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-chapters-")); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

const marker = (time: number, text: string, kind: Marker["kind"] = "chapter"): Marker => ({ id: `mk${time}`, time, text, kind, resolved: false });
const markers = [marker(6, "Third"), marker(0.5, "Intro"), marker(3, "Second; with = marks"), marker(1, "A note", "note")];

it("starts the first chapter with the file and runs each to the next", () => {
  expect(chapterList({ markers }, { start: 0, end: 8 })).toEqual([
    { start: 0, end: 3, title: "Intro" }, { start: 3, end: 6, title: "Second; with = marks" }, { start: 6, end: 8, title: "Third" },
  ]);
});

it("names the opening of a range by the chapter it starts inside", () => {
  expect(chapterList({ markers }, { start: 4, end: 7 })).toEqual([
    { start: 0, end: 2, title: "Second; with = marks" }, { start: 2, end: 3, title: "Third" },
  ]);
  expect(chapterList({ markers: [marker(1, "A note", "note")] }, { start: 0, end: 8 })).toEqual([]);
});

it("writes the chapters into the movie and keeps its HEVC tag", async () => {
  const file = path.join(dir, "movie.mp4");
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=8",
    "-f", "lavfi", "-i", "sine=duration=8", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error", "-tag:v", "hvc1", "-c:a", "aac", file]);
  await addChapters(file, chapterList({ markers }, { start: 0, end: 8 }));
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_chapters", "-show_entries", "stream=codec_tag_string", "-of", "json", file]);
  const probed = JSON.parse(stdout.toString()) as { chapters: { start_time: string; end_time: string; tags: { title: string } }[]; streams: { codec_tag_string: string }[] };
  expect(probed.chapters.map(c => [Number(c.start_time), Number(c.end_time), c.tags.title])).toEqual([
    [0, 3, "Intro"], [3, 6, "Second; with = marks"], [6, 8, "Third"],
  ]);
  expect(probed.streams[0]!.codec_tag_string).toBe("hvc1");
  expect(await fs.readdir(dir)).toEqual(["movie.mp4"]);
}, 60_000);
