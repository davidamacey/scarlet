import { describe, expect, it } from "vitest";
import {
  createProject, emptyTimeline, framesTimecode, makeMediaClip, makeTrack, timecodeFrames, toEdl, type HandoffSource, type MediaClip,
} from "./index.js";

const source = (over: Partial<HandoffSource> = {}): HandoffSource => ({
  url: "file:///Users/me/Edit/Media/cam.mov", fileName: "cam.mov", hasVideo: true, hasAudio: true, rate: { num: 30, den: 1 },
  width: 1920, height: 1080, duration: 600, timecode: { frames: 108_000, rate: { num: 30, den: 1 }, dropFrame: false }, ...over,
});
const sources = new Map([["cam", source()], ["mic", source({ fileName: "mic.wav", hasVideo: false, rate: undefined, timecode: undefined })]]);

function project(fps = 30) {
  const made = createProject("Interview", { fps });
  made.media.push({ id: "cam", kind: "video", name: "cam.mov", path: "cam.mov", duration: 600, fps, hasAudio: true });
  made.media.push({ id: "mic", kind: "audio", name: "mic.wav", path: "mic.wav", duration: 600 });
  return made;
}

/** An edit with these clips on V1 and these on A1. */
function edit(pictures: MediaClip[], sounds: MediaClip[] = []) {
  const timeline = emptyTimeline("p");
  timeline.tracks[0]!.clips = pictures;
  timeline.tracks[1]!.clips = sounds;
  return timeline;
}

/** The list's lines after its title and first `FCM`. */
const body = (text: string) => text.trimEnd().split("\n").slice(2);

describe("framesTimecode", () => {
  it("names every frame as timecodeFrames reads it, dropping frame numbers where the rate does", () => {
    expect(framesTimecode(1800, { num: 30000, den: 1001 }, true)).toBe("00:01:00;02");
    expect(framesTimecode(17982, { num: 30000, den: 1001 }, true)).toBe("00:10:00;00");
    expect(framesTimecode(1800, { num: 30000, den: 1001 }, false)).toBe("00:01:00:00");
    expect(framesTimecode(90_000, { num: 25, den: 1 }, true)).toBe("01:00:00:00");
    for (const rate of [{ num: 30000, den: 1001 }, { num: 60000, den: 1001 }]) {
      for (let frame = 0; frame < 220_000; frame += 7) expect(timecodeFrames(framesTimecode(frame, rate, true), rate)).toBe(frame);
    }
  });
});

describe("toEdl", () => {
  it("lists the picture cuts in the footage's timecode, with their sound, and a separate sound track beside them", () => {
    const text = toEdl(project(), edit(
      [makeMediaClip("cam", 10, 12, 0), makeMediaClip("cam", 30, 31, 3, { volume: 0 })],
      [makeMediaClip("mic", 5, 9, 0)]), sources);
    expect(text.split("\n").slice(0, 2)).toEqual(["TITLE: Interview - Main", "FCM: NON-DROP FRAME"]);
    expect(body(text)).toEqual([
      "001  AX       B     C        01:00:10:00 01:00:12:00 00:00:00:00 00:00:02:00",
      "* FROM CLIP NAME: cam.mov",
      "002  AX       A2    C        00:00:05:00 00:00:09:00 00:00:00:00 00:00:04:00",
      "* FROM CLIP NAME: mic.wav",
      "003  AX       V     C        01:00:30:00 01:00:31:00 00:00:03:00 00:00:04:00",
      "* FROM CLIP NAME: cam.mov",
    ]);
  });

  it("is titled with the mix it is exported for, where one is named", () => {
    const timeline = edit([makeMediaClip("cam", 10, 12, 0)]);
    expect(toEdl(project(), timeline, sources, new Map(), { mixName: "9:16" }).split("\n")[0]).toBe("TITLE: Interview - 9:16");
    expect(timeline.name).toBe("Main");
  });

  it("writes speed, reverse, a hold and a ramp as M2 lines, each over the footage it uses", () => {
    const text = toEdl(project(), edit([
      makeMediaClip("cam", 10, 14, 0, { speed: 2, volume: 0 }),
      makeMediaClip("cam", 20, 22, 2, { reverse: true, volume: 0 }),
      makeMediaClip("cam", 30, 31, 4, { freezeFrame: true }),
      makeMediaClip("cam", 40, 42, 5, { volume: 0, speedKeyframes: [{ time: 0, speed: 0.5, ease: "linear" }] }),
    ]), sources);
    expect(body(text)).toEqual([
      "001  AX       V     C        01:00:10:00 01:00:14:00 00:00:00:00 00:00:02:00",
      "M2   AX       060.0                01:00:10:00",
      "* FROM CLIP NAME: cam.mov",
      "002  AX       V     C        01:00:20:00 01:00:22:00 00:00:02:00 00:00:04:00",
      "M2   AX       -030.0                01:00:20:00",
      "* FROM CLIP NAME: cam.mov",
      "003  AX       V     C        01:00:30:00 01:00:30:01 00:00:04:00 00:00:05:00",
      "M2   AX       000.0                01:00:30:00",
      "* FROM CLIP NAME: cam.mov FF",
      "* * FREEZE FRAME",
      "004  AX       V     C        01:00:40:00 01:00:42:00 00:00:05:00 00:00:09:00",
      "M2   AX       015.0                01:00:40:00",
      "* FROM CLIP NAME: cam.mov",
      "* SPEED RAMP WRITTEN AT ITS AVERAGE SPEED",
    ]);
  });

  it("writes a dissolve as two lines under one number, centred on the join where the footage allows", () => {
    const transitionIn = { type: "dissolve" as const, duration: 0.5, direction: "left" as const };
    const text = toEdl(project(), edit([
      makeMediaClip("cam", 10, 12, 0), makeMediaClip("cam", 30, 32, 2, { transitionIn }),
      // Nothing comes before the first frame of this one, so it dissolves in from the join.
      makeMediaClip("cam", 0, 2, 4, { transitionIn: { ...transitionIn, type: "wipe" } }),
    ]), sources);
    expect(body(text)).toEqual([
      "001  AX       B     C        01:00:10:00 01:00:11:23 00:00:00:00 00:00:01:23",
      "* FROM CLIP NAME: cam.mov",
      "002  AX       B     C        01:00:11:23 01:00:11:23 00:00:01:23 00:00:01:23",
      "002  AX       B     D 015    01:00:29:23 01:00:32:00 00:00:01:23 00:00:04:00",
      "* FROM CLIP NAME: cam.mov",
      "* TO CLIP NAME: cam.mov",
      "003  AX       B     C        01:00:32:00 01:00:32:00 00:00:04:00 00:00:04:00",
      "003  AX       B     W001 015 01:00:00:00 01:00:02:00 00:00:04:00 00:00:06:00",
      "* FROM CLIP NAME: cam.mov",
      "* TO CLIP NAME: cam.mov",
    ]);
  });

  it("counts a 29.97 edit drop-frame, and says where a source counts otherwise", () => {
    const ntsc = { num: 30000, den: 1001 };
    const tl = edit([makeMediaClip("cam", 0, 90, 0, { volume: 0 }), makeMediaClip("other", 0, 1, 90, { volume: 0 })]);
    const made = project(30000 / 1001);
    made.media.push({ id: "other", kind: "video", name: "b.mov", path: "b.mov", duration: 60, fps: 30000 / 1001 });
    const text = toEdl(made, tl, new Map([
      ["cam", source({ rate: ntsc, timecode: { frames: 107_892, rate: ntsc, dropFrame: true } })],
      ["other", source({ fileName: "b.mov", rate: ntsc, timecode: { frames: 0, rate: ntsc, dropFrame: false } })],
    ]));
    expect(text.trimEnd().split("\n").slice(1)).toEqual([
      "FCM: DROP FRAME",
      "001  AX       V     C        01:00:00;00 01:01:29;29 00:00:00;00 00:01:29;29",
      "* FROM CLIP NAME: cam.mov",
      "FCM: NON-DROP FRAME",
      "002  AX       V     C        00:00:00:00 00:00:01:00 00:01:29;29 00:01:30;29",
      "* FROM CLIP NAME: b.mov",
    ]);
  });

  it("names what an EDL has no room for, keeps black as its own reel, and keeps a name on one line", () => {
    const tl = edit([makeMediaClip("cam", 0, 1, 0)], [makeMediaClip("mic", 0, 1, 0)]);
    tl.tracks[0]!.clips.push({ id: "black", kind: "color", color: "#000000", timelineIn: 1, timelineOut: 2, enabled: true, opacity: 1 });
    tl.tracks.push({ ...makeTrack("video", "Titles"), clips: [makeMediaClip("cam", 5, 6, 0)] });
    tl.tracks.push({ ...makeTrack("audio", "Music"), clips: [makeMediaClip("mic", 0, 1, 0)] });
    const made = { ...project(), name: "Two\nlines" };
    const lines = toEdl(made, tl, sources).split("\n");
    expect(lines[0]).toBe("TITLE: Two lines - Main");
    expect(lines).toContain("* NOT IN THIS EDL: video above the main track, on Titles");
    expect(lines).toContain("* NOT IN THIS EDL: sound on Music");
    expect(lines.find(line => line.includes(" BL "))).toMatch(/^\d{3} {2}BL {7}V {5}C {8}00:00:00:00 00:00:01:00 00:00:01:00 00:00:02:00$/);
  });
});
