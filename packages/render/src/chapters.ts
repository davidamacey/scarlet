/** The timeline's `chapter` markers as the chapters of an exported MP4, MOV or M4A. */
import fs from "node:fs/promises";
import path from "node:path";
import type { Timeline, TimeRange } from "@scarlet/timeline";
import { fnum, runFfmpeg } from "./exec.js";
import { publishRenderFile, withStagedFile } from "./segmentUtils.js";

export interface Chapter {
  /** Seconds from the start of the exported file. */
  start: number;
  end: number;
  title: string;
}

/**
 * The chapters an export of `range` holds. Each runs to the next one, and the first starts the file: an MP4's chapter
 * list has no gap before it, so one that began later would be read as starting at zero anyway.
 */
export function chapterList(timeline: Pick<Timeline, "markers">, range: TimeRange): Chapter[] {
  const inside = timeline.markers
    .filter(marker => marker.kind === "chapter" && marker.time < range.end)
    .sort((a, b) => a.time - b.time);
  // The chapter the range starts inside names its opening.
  const open = inside.findLastIndex(marker => marker.time <= range.start);
  const markers = inside.slice(Math.max(0, open));
  const starts = markers.map((marker, i) => i === 0 ? 0 : marker.time - range.start);
  return markers.map((marker, i) => ({ start: starts[i]!, end: starts[i + 1] ?? range.end - range.start, title: marker.text || `Chapter ${i + 1}` }))
    .filter(chapter => chapter.end > chapter.start);
}

const escape = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/[\\=;#]/g, "\\$&");

/** Copy `file`'s streams into itself with these chapters. */
export async function addChapters(file: string, chapters: Chapter[], opts: { ffmpegPath?: string; signal?: AbortSignal } = {}): Promise<void> {
  if (!chapters.length) return;
  const list = [";FFMETADATA1", ...chapters.flatMap(c =>
    ["[CHAPTER]", "TIMEBASE=1/1000", `START=${fnum(c.start * 1000, 0)}`, `END=${fnum(c.end * 1000, 0)}`, `title=${escape(c.title)}`])];
  await withStagedFile(file, "chapters.txt", async metadata => {
    await fs.writeFile(metadata, list.join("\n") + "\n");
    await withStagedFile(file, "chapters" + path.extname(file), async staged => {
      await runFfmpeg(["-y", "-i", file, "-f", "ffmetadata", "-i", metadata, "-map", "0", "-map_metadata", "0", "-map_chapters", "1",
        "-c", "copy", "-movflags", "+faststart", staged], opts);
      await publishRenderFile(staged, file, "output", opts.signal);
    });
  });
}
