import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COLOR_READ, resolveFfmpeg, runCapture } from "@scarlet/render";
import { applyOps, createProject, makeMediaClip, openedVersion, timelineDuration, type Project, type Timeline, type TimelineOp } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";
import { scarletRenderAdapter } from "./render/scarletRender.js";
import { validateBackupAssets } from "./services/backupAssets.js";
import { readLayers } from "./services/playedLayers.js";
import { computeRenderContentKey, resolveRenderVersion, windowRenderVersion } from "./services/renderKeys.js";
import { resolveTimeline, storeVersion } from "./services/timeline.js";

let app: ScarletApp, dir: string, project: Project;
const ID = "compound_a";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-compound-"));
  app = createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: { SCARLET_CHROME: "" }, render: scarletRenderAdapter, log: () => {} });
  const { projects } = app.ctx.repos;
  project = projects.insert(createProject("Nested", { width: 320, height: 180, fps: 30, aspect: "custom" }));
  for (const id of ["cam", "logo"]) {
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
const track = (id: string, clips: Timeline["tracks"][number]["clips"]) => ({ id, kind: "video" as const, name: id, muted: false, hidden: false, clips });
const flat = (): Timeline => ({ version: "draft", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
  tracks: [track("v1", [makeMediaClip("cam", 0, 5, 0, { id: "a" }), makeMediaClip("cam", 5, 8, 5, { id: "b" })]), track("v2", [makeMediaClip("logo", 0, 2, 1, { id: "logo" })])] });
const make: TimelineOp = { op: "makeCompound", clipIds: ["a", "logo"], compoundId: ID, clipId: "group", name: "Opening" };
const nested = (patch: Record<string, unknown> = {}) => applyOps(flat(), [make, ...(Object.keys(patch).length ? [{ op: "updateClip", clipId: "group", patch } as TimelineOp] : [])]);
const store = (timeline: Timeline) => storeVersion(app.ctx, project.id, timeline, { parent: null }).version;
const saved = () => app.ctx.repos.projects.get(project.id)!;
const call = (path: string, body?: unknown) => app.app.request(`/api/projects/${project.id}${path}`, {
  headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" }, ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }) });
const propose = (ops: unknown[]) => call("/changes", { ops, description: "Edit", autoApprove: true, author: { type: "human", name: "Editor" } });

describe("what a render of a compound clip reads", () => {
  it.each([["with nothing set on it", {}], ["that is drawn first", { opacity: 0.5 }]])("one %s: the files inside it, and only those of its part of the video", (_what, patch) => {
    const version = store(nested(patch)), entry = resolveRenderVersion(app.ctx, new Map(), saved(), version);
    expect([...entry.sourceIds].sort()).toEqual(["cam", "logo"]);
    expect([...windowRenderVersion(entry, { start: 1, end: 2 }, saved().settings).sourceIds].sort()).toEqual(["cam", "logo"]);
    expect([...windowRenderVersion(entry, { start: 6, end: 7 }, saved().settings).sourceIds]).toEqual(["cam"]);
    expect(entry.duration).toBe(8);
  });

  it("is drawn again when a file inside it is another", () => {
    const version = store(nested({ opacity: 0.5 }));
    const key = (range: { start: number; end: number } | null) => computeRenderContentKey(app.ctx, new Map(), saved(),
      { projectId: project.id, version, kind: range ? "segment" : "export", quality: range ? "preview" : "delivery", range });
    const [film, over, after] = [key(null), key({ start: 1, end: 2 }), key({ start: 6, end: 7 })];
    expect(film).toBeTruthy();
    expect(key(null)).toBe(film);
    write("logo", "another logo");
    expect(key(null)).not.toBe(film);
    expect(key({ start: 1, end: 2 })).not.toBe(over);
    expect(key({ start: 6, end: 7 })).toBe(after);
  });
});

describe("a compound clip opened as a timeline of its own", () => {
  it("is read by its version, and not without one", () => {
    const version = store(nested()), opened = resolveTimeline(app.ctx, saved(), openedVersion(version, ID));
    expect(opened).toMatchObject({ version: `${version}~${ID}`, name: "Opening" });
    expect(timelineDuration(opened)).toBe(5);
    expect(resolveTimeline(app.ctx, saved(), openedVersion(version, ID))).toBe(opened);
    expect(() => resolveTimeline(app.ctx, saved(), openedVersion(version, "compound_gone"))).toThrow();
  });

  it("is drawn a frame at a time", { timeout: 30_000 }, async () => {
    const card = { ...flat(), tracks: [track("v1", [{ id: "a", kind: "color", enabled: true, color: "#c02020", timelineIn: 0, timelineOut: 2, opacity: 1 } as never])] };
    const version = store(applyOps(card, [{ ...make, clipIds: ["a"] } as TimelineOp, { op: "updateClip", clipId: "group", patch: { opacity: 0.5 } }]));
    const red = async (path: string) => {
      const response = await call(path);
      expect(response.status, await response.clone().text().then(t => t.slice(0, 200))).toBe(200);
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", "pipe:0", "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"], { stdin: Buffer.from(await response.arrayBuffer()) });
      return stdout[0]!;
    };
    expect(Math.abs(await red(`/versions/${openedVersion(version, ID)}/frame?frame=3`) - 0xc0)).toBeLessThan(8);
    expect(Math.abs(await red(`/versions/${version}/frame?frame=3`) - 0x60)).toBeLessThan(8);
    expect((await call(`/versions/${version}~compound_gone/frame?frame=3`)).status).toBe(404);
  });

  it("can't be edited or restored as if it were the video", async () => {
    const version = store(nested()), opened = openedVersion(version, ID);
    app.ctx.repos.projects.update(project.id, { head: version });
    const response = await call("/changes", { fromVersion: opened, ops: [{ op: "removeClip", clipId: "a" }], description: "Edit", autoApprove: true, author: { type: "human", name: "Editor" } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { message: expect.stringMatching(/compound clip/) } });
    expect(saved().head).toBe(version);
  });
});

describe("a change to a compound clip", () => {
  beforeEach(() => { app.ctx.repos.projects.update(project.id, { head: store(flat()) }); });

  it("is made, edited inside and taken apart", async () => {
    for (const ops of [[make], [{ op: "editCompound", compoundId: ID, ops: [{ op: "updateClip", clipId: "logo", patch: { opacity: 0.5 } }] }], [{ op: "breakCompound", clipId: "group" }]]) {
      const response = await propose(ops);
      expect(response.status, await response.clone().text()).toBeLessThan(300);
    }
    const timeline = resolveTimeline(app.ctx, saved(), "head");
    expect(timeline.compounds).toBeUndefined();
    expect(timeline.tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.opacity === 0.5)).toHaveLength(1);
  });

  it("is refused where something in it is outside what can play", async () => {
    await propose([make]);
    const inside = (op: unknown) => propose([{ op: "editCompound", compoundId: ID, ops: [op] }]);
    for (const [op, said] of [
      [{ op: "updateClip", clipId: "a", patch: { sourceOut: 30 } }, "source_out_of_range"],
      [{ op: "updateClip", clipId: "a", patch: { mediaId: "gone" } }, "unknown_media"],
      [{ op: "updateClip", clipId: "a", patch: { effects: [{ type: "sparkle", params: {}, enabled: true }] } }, "unknown_effect"],
      [{ op: "updateClip", clipId: "a", patch: { effects: [{ type: "lut", params: { file: "gone.cube" }, enabled: true }] } }, "invalid_lut"],
    ] as const) {
      const response = await inside(op);
      expect(response.status, said).toBe(400);
      expect(JSON.stringify(await response.json())).toContain(said);
    }
    // Shown past its end, it shows nothing there.
    expect((await propose([{ op: "updateClip", clipId: "group", patch: { sourceOut: 5.5 } }])).status).toBeLessThan(300);
  });
});

it("keeps what is inside a compound clip in a backup", () => {
  const timeline = nested();
  const inner = timeline.compounds![0]!.tracks[0]!.clips[0]!;
  Object.assign(inner, { effects: [{ type: "lut", params: { file: "luts/look.cube" }, enabled: true }] });
  expect(() => validateBackupAssets(timeline, new Map())).toThrow(/LUT/);
  expect(() => validateBackupAssets(timeline, new Map([["media/luts/look.cube", 1]]))).not.toThrow();
});

it("plays the clips inside to what reads its layers", () => {
  const what = (timeline: Timeline) => readLayers(timeline).layers(1.5).map(layer => layer.what);
  expect(what(nested())).toEqual(what(flat()));
  const changed = applyOps(nested({ opacity: 0.5 }), [{ op: "editCompound", compoundId: ID, ops: [{ op: "removeClip", clipId: "logo" }] }]);
  expect(what(changed)).not.toEqual(what(nested({ opacity: 0.5 })));
});
