import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ScarletClient } from "@scarlet/shared";
import { createProject, type Change } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";

async function history() {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-pages-"));
  const { app, ctx } = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  onTestFinished(async () => { await ctx.close(); await rm(dir, { recursive: true, force: true }); });
  const project = ctx.repos.projects.insert(createProject("Long history"));
  const save = (id: string, createdAt: string, state: Change["state"] = "approved", projectId = project.id) => ctx.repos.changes.put({
    id, projectId, fromVersion: "ver_a", toVersion: "ver_b", description: id, author: { type: "agent", name: "Scarlet" }, noteIds: [], timelineEdits: [], ranges: [],
    state, renders: [], createdAt, updatedAt: createdAt } as unknown as Change);
  // A pass saves several edits in one moment, so a page can end between two of the same time.
  for (let i = 0; i < 9; i++) save(`chg_${i}`, `2026-12-0${1 + Math.floor(i / 4)}T10:00:00.000Z`, i % 3 ? "approved" : "rejected");
  save("chg_other", "2026-12-02T10:00:00.000Z", "approved", ctx.repos.projects.insert(createProject("Other")).id);
  const client = new ScarletClient({ baseUrl: "https://pages.local", token: accessToken(ctx), fetch: async (url, init) => app.request(url, init) });
  return { ctx, project, save, client };
}

it("reads a project's edits a page at a time, newest first, each once, while more are saved", async () => {
  const { project, save, client } = await history();
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await client.changes(project.id, undefined, { limit: 3, cursor });
    pages.push(page.changes.map(change => change.id));
    cursor = page.nextCursor;
    if (pages.length === 1) save("chg_new", "2026-12-09T10:00:00.000Z");
  } while (cursor);
  expect(pages).toEqual([["chg_8", "chg_7", "chg_6"], ["chg_5", "chg_4", "chg_3"], ["chg_2", "chg_1", "chg_0"]]);
  // One state's, and what a caller that asks for no page has always had.
  const rejected = await client.changes(project.id, "rejected", { limit: 2 });
  expect([rejected.changes.map(change => change.id), !!rejected.nextCursor]).toEqual([["chg_6", "chg_3"], true]);
  expect((await client.changes(project.id, "rejected", { cursor: rejected.nextCursor })).changes.map(change => change.id)).toEqual(["chg_0"]);
  const all = await client.changes(project.id);
  expect([all.changes.length, Object.keys(all)]).toEqual([10, ["changes"]]);
});

it("refuses a page of no edits or too many, and a place it never gave", async () => {
  const { project, client } = await history();
  for (const page of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { cursor: "chg_3" }, { cursor: Buffer.from('["2026"]').toString("base64url") }])
    await expect(client.changes(project.id, undefined, page), JSON.stringify(page)).rejects.toMatchObject({ status: 400 });
});

it("finds a page without reading or sorting the rest of the history", async () => {
  const { ctx, project, client } = await history();
  const { nextCursor } = await client.changes(project.id, undefined, { limit: 2 });
  const prepare = vi.spyOn(ctx.db, "prepare");
  await client.changes(project.id, undefined, { limit: 2, cursor: nextCursor });
  await client.changes(project.id, "rejected", { limit: 2 });
  const queries = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter(sql => /FROM changes\b.*LIMIT/s.test(sql));
  prepare.mockRestore();
  const plan = (sql: string) => (ctx.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...Array(sql.split("?").length - 1).fill("x")) as { detail: string }[]).map(row => row.detail);
  expect(queries.map(plan)).toEqual([
    [expect.stringMatching(/^SEARCH changes USING INDEX changes_pages \(project_id=\? AND \(?created_at.*<\(?\?/)],
    ["SEARCH changes USING INDEX changes_pages (project_id=? AND created_at>?)"],
  ]);
  // Only pages use it, so every other read of a project's edits keeps the plan it had.
  expect(plan("SELECT json FROM changes WHERE project_id = ? ORDER BY created_at DESC").join()).not.toContain("changes_pages");
});
