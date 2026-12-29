import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { COLOR_READ } from "@scarlet/render";
import { createProject, makeMediaClip, type MediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { readLayers } from "./playedLayers.js";
import { computeRenderContentKey, resolveRenderVersion, windowRenderVersion } from "./renderKeys.js";
import { storeVersion } from "./timeline.js";

let app: ScarletApp, dir: string, project: Project;
const subjectMask = { mediaId: "mask", sourceStart: 0, use: "cutout" as const, invert: false, feather: 0, grow: 0 };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-subject-mask-"));
  app = createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: { SCARLET_CHROME: "" }, render: scarletRenderAdapter });
  const { projects } = app.ctx.repos;
  project = projects.insert(createProject("Masked"));
  for (const id of ["cam", "mask"]) {
    projects.putMedia(project.id, { id, kind: "video", name: id, path: `${id}.mp4`, duration: 10, hasAudio: false, color: { read: COLOR_READ } }, "ready");
    write(id, "first");
  }
});
afterEach(async () => { await app.ctx.close(); rmSync(dir, { recursive: true, force: true }); });

function write(id: string, bytes: string) {
  const file = join(app.ctx.paths.media(project.id), `${id}.mp4`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}
const timeline = (more: Partial<MediaClip>): Timeline => ({ version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
  tracks: [{ id: "v1", kind: "video", name: "Video", muted: false, hidden: false, clips: [makeMediaClip("cam", 0, 5, 0, { id: "clip", ...more })] }] });

it("draws again what a mask's new file changes", () => {
  const { ctx } = app;
  const { version } = storeVersion(ctx, project.id, timeline({ subjectMask }), { parent: null });
  const saved = ctx.repos.projects.get(project.id)!;
  const entry = resolveRenderVersion(ctx, new Map(), saved, version);
  expect([...entry.sourceIds]).toEqual(["cam", "mask"]);
  expect([...windowRenderVersion(entry, { start: 1, end: 2 }, saved.settings).sourceIds]).toEqual(["cam", "mask"]);
  const key = () => computeRenderContentKey(ctx, new Map(), saved, { projectId: project.id, version, kind: "export", quality: "delivery", range: null });
  const before = key();
  expect(before).toBeTruthy();
  expect(key()).toBe(before);
  write("mask", "another mask");
  expect(key()).not.toBe(before);
});

it("plays another picture with a mask on, and the same one when the masked clip is only trimmed", () => {
  const what = (more: Partial<MediaClip>) => readLayers(timeline(more)).layers(2).map(layer => layer.what);
  expect(what({ subjectMask })).not.toEqual(what({}));
  expect(what({ subjectMask: { ...subjectMask, feather: 0.05 } })).not.toEqual(what({ subjectMask }));
  expect(what({ subjectMask, sourceIn: 1, timelineIn: 1 })).toEqual(what({ subjectMask }));
});
