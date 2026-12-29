import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { COLOR_READ } from "@scarlet/render";
import { AdjustmentClip, createProject, makeMediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { validateBackupAssets } from "./backupAssets.js";
import { checkFramingReads } from "./changes/framingReads.js";
import { layerDifferences, readLayers } from "./playedLayers.js";
import { computeRenderContentKey } from "./renderKeys.js";
import { reportedPictures } from "./repairReach.js";
import { storeVersion } from "./timeline.js";

let app: ScarletApp, dir: string, project: Project;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-adjustment-"));
  app = createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: { SCARLET_CHROME: "" }, render: scarletRenderAdapter });
  const { projects } = app.ctx.repos;
  project = projects.insert(createProject("Graded"));
  projects.putMedia(project.id, { id: "cam", kind: "video", name: "cam", path: "cam.mp4", duration: 10, hasAudio: false, color: { read: COLOR_READ } }, "ready");
  write("cam.mp4", "footage");
});
afterEach(async () => { await app.ctx.close(); rmSync(dir, { recursive: true, force: true }); });

function write(name: string, bytes: string) {
  const file = join(app.ctx.paths.media(project.id), name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}
const color = (saturation: number) => [{ type: "color", params: { saturation }, enabled: true }];
const grade = (more: object = {}) => AdjustmentClip.parse({ id: "grade", kind: "adjustment", timelineIn: 1, timelineOut: 4, effects: color(0), ...more });
const timeline = (...clips: AdjustmentClip[]): Timeline => ({ version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
  tracks: [{ id: "v1", kind: "video", name: "Video", muted: false, hidden: false, clips: [makeMediaClip("cam", 0, 5, 0, { id: "clip" })] },
    ...(clips.length ? [{ id: "v2", kind: "video" as const, name: "Look", muted: false, hidden: false, clips }] : [])] });
const cube = (white: number) => ["LUT_3D_SIZE 2", ...[0, 1].flatMap(b => [0, 1].flatMap(g => [0, 1].map(r => [r, g, b].map(v => v * white).join(" "))))].join("\n") + "\n";
const lut = [{ type: "lut", params: { file: "look.cube" }, enabled: true }];

it("draws again when the LUT of an adjustment clip has a new file", () => {
  const { ctx } = app;
  write("look.cube", cube(1));
  const { version } = storeVersion(ctx, project.id, timeline(grade({ effects: lut })), { parent: null });
  const saved = ctx.repos.projects.get(project.id)!;
  const key = () => computeRenderContentKey(ctx, new Map(), saved, { projectId: project.id, version, kind: "export", quality: "delivery", range: null });
  const before = key();
  expect(before).toBeTruthy();
  write("look.cube", cube(0.25));
  expect(key()).not.toBe(before);
});

it("plays another picture under a changed adjustment clip, only where it is", () => {
  const found = (a: Timeline, b: Timeline) => [...layerDifferences(readLayers(a), readLayers(b), { start: 0, end: 5 }, 0, 30)]
    .map(({ start, end, gone, added }) => [start, end, gone.length, added.length]);
  expect(found(timeline(), timeline(grade()))).toEqual([[1, 4, 0, 1]]);
  expect(found(timeline(grade()), timeline(grade({ effects: color(0.5) })))).toEqual([[1, 4, 1, 1]]);
  expect(found(timeline(grade()), timeline(grade({ opacity: 0.5 })))).toEqual([[1, 4, 1, 1]]);
  for (const more of [{ transform: { scale: 2 } }, { mask: { shape: "circle", radius: 0.3 } }, { blendMode: "screen" }]) expect(found(timeline(grade()), timeline(grade(more)))).toEqual([[1, 4, 1, 1]]);
  const zoom = [{ time: 1, transform: { scale: 1 } }, { time: 2, transform: { scale: 2 } }];
  expect(found(timeline(grade()), timeline(grade({ keyframes: zoom })))).toEqual([[2, 3, 1, 1], [3, 4, 1, 1]]);
  const fading = grade({ opacityKeyframes: [{ time: 0, opacity: 0 }, { time: 1, opacity: 1 }] });
  expect(found(timeline(grade()), timeline(fading))).toEqual([[1, 2, 1, 1]]);
  expect(found(timeline(grade()), timeline(grade({ timelineOut: 2 }), grade({ id: "rest", timelineIn: 2 })))).toEqual([]);
});

it("is no picture a repair of a moment may change over its whole length", () => {
  const reading = readLayers(timeline(grade({ timelineIn: 1, timelineOut: 2 })));
  expect(reportedPictures(reading, { moments: [{ start: 1.2, end: 1.4 }], closed: [] }, new Map(), 30)).toEqual([]);
});

it("leaves the framing planned under it standing", () => {
  const { ctx } = app;
  const first = storeVersion(ctx, project.id, timeline(), { parent: null });
  const second = storeVersion(ctx, project.id, timeline(grade()), { parent: first.version });
  expect(() => checkFramingReads(ctx, { id: project.id, head: second.version }, second, [{ version: first.version, times: [2] }])).not.toThrow();
  const closer = storeVersion(ctx, project.id, timeline(grade({ transform: { scale: 2 } })), { parent: second.version });
  expect(() => checkFramingReads(ctx, { id: project.id, head: closer.version }, closer, [{ version: first.version, times: [2] }])).toThrow();
});

it("has its LUT file in a backup", () => {
  const edit = timeline(grade({ effects: lut }));
  expect(() => validateBackupAssets(edit, new Map())).toThrow(/color look/);
  expect(() => validateBackupAssets(edit, new Map([["media/look.cube", 9]]))).not.toThrow();
});
