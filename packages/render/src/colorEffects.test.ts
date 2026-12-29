import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProject, makeMediaClip, type Timeline } from "@scarlet/timeline";
import { effectFilters, lutFileStamps, renderRange, resolveFfmpeg, resolveLutFile, runCapture } from "./index.js";
import { hasAlphaVaryingEffect, hasPixelSizedEffect } from "./effects.js";

let dir: string;
let mediaRoot: string;
let styleGuidesRoot: string;

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-color-effects-")));
  mediaRoot = path.join(dir, "media");
  styleGuidesRoot = path.join(dir, "style-guides");
  await fs.mkdir(mediaRoot, { recursive: true });
  await fs.mkdir(path.join(styleGuidesRoot, "sg_brand", "assets", "sga_lut"), { recursive: true });
});

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function sampleGray(colorHex: string, filters: string[]): Promise<[number, number, number]> {
  const chain = filters.length ? `,${filters.join(",")}` : "";
  const { stdout } = await runCapture(resolveFfmpeg(), [
    "-v", "error", "-f", "lavfi", "-i", `color=${colorHex}:s=8x8:d=0.1${chain}`,
    "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
  ]);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

describe("video color grading effects", () => {
  it("keeps legacy color effect output identical when only eq parameters are supplied", () => {
    const filters = effectFilters(
      [{ type: "color", enabled: true, params: { brightness: 0.05, contrast: 1.1, saturation: 1.2, gamma: 0.95 } }],
      "video",
      { mediaRoot, warn: () => {} },
    );
    expect(filters).toEqual(["eq=brightness=0.05:contrast=1.1:saturation=1.2:gamma=0.95"]);
  });

  it("applies exposure, warmth/tint white balance, and shadows/highlights curves through FFmpeg", async () => {
    const baseMid = await sampleGray("0x808080", []);
    const baseDark = await sampleGray("0x404040", []);
    const baseBright = await sampleGray("0xc0c0c0", []);

    // Exposure +0.5 EV brightens neutral mid-gray
    const brighter = await sampleGray(
      "0x808080",
      effectFilters([{ type: "exposure", enabled: true, params: { exposure: 0.5 } }], "video", { mediaRoot, warn: () => {} }),
    );
    expect(brighter[0]).toBeGreaterThan(baseMid[0] + 25);

    // Warmth > 0 shifts red above blue; warmth < 0 shifts blue above red
    const warmer = await sampleGray(
      "0x808080",
      effectFilters([{ type: "whiteBalance", enabled: true, params: { warmth: 0.6 } }], "video", { mediaRoot, warn: () => {} }),
    );
    expect(warmer[0]).toBeGreaterThan(warmer[2] + 10);

    const cooler = await sampleGray(
      "0x808080",
      effectFilters([{ type: "whiteBalance", enabled: true, params: { warmth: -0.6 } }], "video", { mediaRoot, warn: () => {} }),
    );
    expect(cooler[2]).toBeGreaterThan(cooler[0] + 10);

    // Tint > 0 reduces green relative to red/blue (magenta shift)
    const magenta = await sampleGray(
      "0x808080",
      effectFilters([{ type: "whiteBalance", enabled: true, params: { tint: 0.7 } }], "video", { mediaRoot, warn: () => {} }),
    );
    expect(magenta[0]).toBeGreaterThan(magenta[1] + 8);
    expect(magenta[2]).toBeGreaterThan(magenta[1] + 8);

    // Shadows lift raises dark gray while leaving mid-gray near neutral; highlights recovery pulls bright gray down
    const toneFilters = effectFilters(
      [{ type: "shadowsHighlights", enabled: true, params: { shadows: 0.8, highlights: -0.8 } }],
      "video",
      { mediaRoot, warn: () => {} },
    );
    const liftedDark = await sampleGray("0x404040", toneFilters);
    const pulledBright = await sampleGray("0xc0c0c0", toneFilters);
    expect(liftedDark[0]).toBeGreaterThan(baseDark[0] + 12);
    expect(pulledBright[0]).toBeLessThan(baseBright[0] - 12);

    // Extended unified `color` effect composes exposure + shadows/highlights + eq + whiteBalance reliably
    const combined = effectFilters(
      [{
        type: "color",
        enabled: true,
        params: { exposure: 0.2, contrast: 1.08, saturation: 1.1, warmth: 0.4, tint: -0.1, shadows: 0.3, highlights: -0.2 },
      }],
      "video",
      { mediaRoot, warn: () => {} },
    );
    expect(combined).toHaveLength(4);
    const graded = await sampleGray("0x808080", combined);
    expect(graded[0]).toBeGreaterThan(graded[2] + 5);
  });

  it("supports kelvin white balance and three-way colorBalance", async () => {
    const warmK = await sampleGray(
      "0x808080",
      effectFilters([{ type: "whiteBalance", enabled: true, params: { kelvin: 4500 } }], "video", { mediaRoot, warn: () => {} }),
    );
    expect(warmK[0]).toBeGreaterThan(warmK[2] + 10);

    const cbMid = await sampleGray(
      "0x505050",
      effectFilters([{ type: "colorBalance", enabled: true, params: { midtones: [0.3, -0.1, -0.2] } }], "video", { mediaRoot, warn: () => {} }),
    );
    expect(cbMid[0]).toBeGreaterThan(cbMid[2] + 10);

    const cbHigh = await sampleGray(
      "0xa0a0a0",
      effectFilters([{ type: "colorBalance", enabled: true, params: { highlights: [0.25, 0, -0.25] } }], "video", { mediaRoot, warn: () => {} }),
    );
    expect(cbHigh[0]).toBeGreaterThan(cbHigh[2] + 10);
  });
});

describe("style guide LUT resolution and containment", () => {
  it("resolves .cube/.3dl LUTs from style guide roots, fingerprints them, and blocks traversal or non-LUT files", async () => {
    const lutDir = path.join(styleGuidesRoot, "sg_brand", "assets", "sga_lut");
    const cubeFile = path.join(lutDir, "studio-warm.cube");
    const txtFile = path.join(lutDir, "notes.txt");
    const outsideCube = path.join(dir, "outside.cube");
    const identityCube = "LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n";
    await fs.writeFile(cubeFile, identityCube);
    await fs.writeFile(txtFile, "not a lut");
    await fs.writeFile(outsideCube, identityCube);

    // Portable relative path under styleGuidesRoot AND absolute path inside styleGuidesRoot both work
    const rel = "sg_brand/assets/sga_lut/studio-warm.cube";
    expect(resolveLutFile(rel, mediaRoot, [styleGuidesRoot])).toBe(await fs.realpath(cubeFile));
    expect(resolveLutFile(cubeFile, mediaRoot, [styleGuidesRoot])).toBe(await fs.realpath(cubeFile));

    // Renders through FFmpeg lut3d cleanly
    const filters = effectFilters(
      [{ type: "lut", enabled: true, params: { file: rel } }],
      "video",
      { mediaRoot, lutRoots: [styleGuidesRoot], warn: () => {} },
    );
    const px = await sampleGray("0xff0000", filters);
    expect(px[0]).toBeGreaterThan(240);
    expect(px[1]).toBeLessThan(10);

    // Blocks traversal, outside absolute paths, non-LUT extensions, and escaping symlinks
    expect(resolveLutFile("../outside.cube", mediaRoot, [styleGuidesRoot])).toBeUndefined();
    expect(resolveLutFile(outsideCube, mediaRoot, [styleGuidesRoot])).toBeUndefined();
    expect(resolveLutFile("sg_brand/assets/sga_lut/notes.txt", mediaRoot, [styleGuidesRoot])).toBeUndefined();
    const escapeLink = path.join(lutDir, "escape.cube");
    // Windows doesn't let every account make a link.
    const linked = await fs.symlink(outsideCube, escapeLink).then(() => true, err => { if (process.platform !== "win32") throw err; return false; });
    if (linked) expect(resolveLutFile("sg_brand/assets/sga_lut/escape.cube", mediaRoot, [styleGuidesRoot])).toBeUndefined();
    expect(() =>
      effectFilters([{ type: "lut", enabled: true, params: { file: "../outside.cube" } }], "video", { mediaRoot, lutRoots: [styleGuidesRoot], warn: () => {} }),
    ).toThrow(/project media/);

    // lutFileStamps includes style guide LUT stamps for segment cache invalidation
    const project = createProject("LUT stamp");
    const timeline: Timeline = {
      version: "v1",
      parent: null,
      projectId: project.id,
      name: "Main",
      background: "#000000",
      markers: [],
      tracks: [{
        id: "v1",
        kind: "video",
        name: "V1",
        muted: false,
        hidden: false,
        clips: [makeMediaClip("m1", 0, 2, 0, { effects: [{ type: "lut", enabled: true, params: { file: rel } }] })],
      }],
    };
    const stamps = lutFileStamps(timeline, mediaRoot, [styleGuidesRoot]);
    expect(stamps).toHaveLength(1);
    expect(stamps[0]![1]).not.toBeNull();
  });

  it("plays a clip without a LUT that was deleted, and still refuses one outside the folders", async () => {
    const warn = vi.fn();
    const filters = (file: string) => effectFilters([{ type: "lut", enabled: true, params: { file } }, { type: "saturation", enabled: true, params: { value: 1.2 } }],
      "video", { mediaRoot, lutRoots: [styleGuidesRoot, path.join(dir, "no-luts-yet")], warn });
    // A LUT of the library or a style, a whole style, and the project's own.
    for (const file of ["lut_gone.cube", "sg_brand/assets/sga_lut/gone.cube", "sg_gone/assets/sga_lut/gone.cube", "luts/Gone-0123456789.cube", path.join(styleGuidesRoot, "gone.3dl")]) {
      warn.mockClear();
      expect(filters(file)).toEqual(["eq=saturation=1.2"]);
      expect(warn).toHaveBeenCalledTimes(1);
    }
    warn.mockClear();
    const outside = path.join(dir, "elsewhere");
    await fs.mkdir(outside, { recursive: true });
    for (const file of ["../gone.cube", path.join(outside, "gone.cube")]) expect(() => filters(file)).toThrow(/project media/);
    if (process.platform !== "win32") {
      // A link that leaves the folder, with nothing at its end or on the way to a missing file.
      await fs.symlink(path.join(outside, "gone.cube"), path.join(mediaRoot, "dangling.cube"));
      await fs.symlink(outside, path.join(mediaRoot, "away"));
      for (const file of ["dangling.cube", "away/gone.cube"]) expect(() => filters(file)).toThrow(/project media/);
    }
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("chroma key", () => {
  const key = (params: Record<string, unknown> = {}) => ({ type: "chromaKey", enabled: true, params });
  const built = (effects: Parameters<typeof effectFilters>[0]) => {
    const warnings: string[] = [];
    const filters = effectFilters(effects, "video", { mediaRoot, warn: message => { warnings.push(message); } });
    return { filters: filters.join(","), warnings };
  };

  it("keys the screen colour where a BT.709 picture holds it, and takes its spill off", () => {
    // #00B140 is U 96, V 55 in BT.709.
    expect(built([key()]).filters).toContain("chromakey=color=0x006037:similarity=0.12:blend=0.06:yuv=1,alphaextract");
    expect(built([key()]).filters).toContain("despill=type=green:green=-1,");
    expect(built([key({ color: "#0047BB", similarity: 0.2, blend: 0, spill: 0.5 })]).filters)
      .toMatch(/chromakey=color=0x00BA5C:similarity=0\.2:blend=0:yuv=1.*despill=type=blue:green=0:blue=-0\.5,/);
    expect(built([key({ spill: 0 })]).filters).not.toContain("despill");
    // A screen that is neither green nor blue has no spill FFmpeg knows how to take off.
    expect(built([key({ color: "#FF00FF" })]).filters).not.toContain("despill");
    expect(built([key({ similarity: 7, blend: -1 })]).filters).toContain("similarity=1:blend=0:");
  });

  it("warns about a colour it can't read, and about a second key on one clip", () => {
    expect(built([key({ color: "0x00ff00,negate" })])).toEqual({ filters: "", warnings: ['chromaKey effect with a colour it can\'t read ("0x00ff00,negate") ignored: give #RRGGBB'] });
    const twice = built([key(), key({ color: "#0047BB" })]);
    expect(twice.warnings).toEqual(["a second chromaKey on one clip ignored"]);
    expect(twice.filters).not.toContain("0x00BA5C");
  });

  it("says its see-through changes over time, so no frame's alpha stands in for another's", () => {
    expect(hasAlphaVaryingEffect([key()], false)).toBe(true);
    expect(hasAlphaVaryingEffect([{ ...key(), enabled: false }], false)).toBe(false);
  });

  it("shows the track below through the screen, after a grade, a flip and rounded corners", async () => {
    // A green screen with a red box that moves from the left of the middle to the right.
    const green = path.join(mediaRoot, "screen.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y",
      "-f", "lavfi", "-i", "color=0x00B140:s=128x72:r=10:d=1", "-f", "lavfi", "-i", "color=0xC83232:s=24x24:r=10:d=1",
      "-filter_complex", "[0:v]format=rgb24[s];[s][1:v]overlay=x='20+60*gte(t,0.5)':y=24:format=rgb,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
      "-c:v", "libx264", "-qp", "0", green]);
    const project = createProject("Key", { width: 128, height: 72, fps: 10, aspect: "custom" });
    project.media.push({ id: "screen", kind: "video", name: "screen.mp4", path: "screen.mp4", duration: 1, fps: 10, width: 128, height: 72, hasAudio: false, hasAlpha: false });
    const timeline: Timeline = {
      version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [
        { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [{ id: "bg", kind: "color", timelineIn: 0, timelineOut: 1, color: "#2020C0", opacity: 1, enabled: true }] },
        { id: "v2", kind: "video", name: "V2", muted: false, hidden: false, clips: [makeMediaClip("screen", 0, 1, 0, {
          id: "fg", transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, cornerRadius: 0.1 },
          // `eq` knows no alpha: the key has to come through it.
          effects: [key(), { type: "brightness", enabled: true, params: { value: 0.05 } }, { type: "flip", enabled: true, params: {} }],
        })] },
      ],
    };
    const output = path.join(dir, "keyed.mp4");
    const result = await renderRange(project, timeline, { start: 0, end: 1 }, output, { mediaRoot, height: 72 });
    expect(result.warnings).toEqual([]);
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", "0.8", "-i", output, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    const at = (x: number, y: number) => [...stdout.subarray((y * 128 + x) * 3, (y * 128 + x) * 3 + 3)];
    const blue = ([r, g, b]: number[]) => r! < 60 && g! < 60 && b! > 160;
    const red = ([r, g, b]: number[]) => r! > 170 && g! < 100 && b! < 100;
    // The box is at the right in the source by now, so at the left once flipped.
    expect(at(36, 36)).toSatisfy(red);
    expect(at(96, 36)).toSatisfy(blue);
    expect(at(64, 8)).toSatisfy(blue);
  });
});

describe("stabilisation", () => {
  const stabilize = (params: Record<string, unknown> = {}) => ({ type: "stabilize", enabled: true, params });
  const built = (effects: Parameters<typeof effectFilters>[0], still = false) =>
    effectFilters(effects, "video", { mediaRoot, still, warn: message => { throw new Error(message); } });

  it("searches as far as asked, in the steps deshake takes", () => {
    expect(built([stabilize()])).toEqual(["deshake=rx=16:ry=16"]);
    expect(built([stabilize({ radius: 40 })])).toEqual(["deshake=rx=48:ry=48"]);
    expect(built([stabilize({ radius: 500 })])).toEqual(["deshake=rx=64:ry=64"]);
    expect(built([stabilize({ radius: 0 })])).toEqual(["deshake=rx=16:ry=16"]);
    // A photo holds still.
    expect(built([stabilize()], true)).toEqual([]);
    // Its reach is in the source's pixels, so it isn't drawn from a smaller copy.
    expect(hasPixelSizedEffect([stabilize()])).toBe(true);
  });

  it("steadies the footage before the clip's other effects, and before a key splits it", () => {
    const vignette = { type: "vignette", enabled: true, params: {} };
    expect(built([vignette, stabilize()])[0]).toBe("deshake=rx=16:ry=16");
    const keyed = built([vignette, { type: "chromaKey", enabled: true, params: {} }, stabilize()]);
    expect(keyed[0]).toBe("deshake=rx=16:ry=16");
    expect(keyed[1]).toMatch(/^split\[/);
  });

  it("holds a shaking picture steadier through FFmpeg", async () => {
    // A fixed pattern behind a window that jumps about by a few pixels.
    const [width, height, frames] = [320, 180, 20];
    const change = async (filters: string[]) => {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error",
        "-f", "lavfi", "-i", `nullsrc=s=352x212:r=10:d=2,format=yuv420p,geq=lum='128+60*sin(X/7+sin(Y/11)*3)+50*sin(Y/5+X/23)':cb=128:cr=128`,
        "-vf", [`crop=${width}:${height}:x='16+if(mod(n,2),5,-5)':y='16+if(mod(n,3),3,-4)'`, ...filters, "format=gray"].join(","),
        "-f", "rawvideo", "-"]);
      // Mean change from frame to frame, away from the edges it fills in.
      let sum = 0, count = 0;
      for (let f = 6; f < frames; f++) for (let y = 24; y < height - 24; y++) for (let x = 24; x < width - 24; x++) {
        const at = y * width + x;
        sum += Math.abs(stdout[f * width * height + at]! - stdout[(f - 1) * width * height + at]!);
        count++;
      }
      return sum / count;
    };
    expect(await change(built([stabilize()]))).toBeLessThan(await change([]) * 0.75);
  });
});
