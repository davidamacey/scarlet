import { applyOps, emptyTimeline, makeMediaClip, type Timeline } from "@scarlet/timeline";
import { expect, it } from "vitest";
import { summarizeTimeline } from "./analysis.js";
import { OPS_DOC } from "./timeline-validation.js";

const track = (id: string, clips: Timeline["tracks"][number]["clips"]) => ({ id, kind: "video" as const, name: id, muted: false, hidden: false, clips });
const nested = applyOps({ ...emptyTimeline("p"), tracks: [track("v1", [makeMediaClip("cam", 0, 5, 0, { id: "a" })]), track("v2", [makeMediaClip("logo", 0, 2, 1, { id: "logo" })])] },
  [{ op: "makeCompound", clipIds: ["a", "logo"], name: "Opening", compoundId: "compound_a", clipId: "group" }]);

it("tells the assistant what a compound clip is called and what is inside it", () => {
  const lines = summarizeTimeline(nested, 30).split("\n");
  expect(lines.find(l => l.includes("group"))).toMatch(/<- compound_a compound clip "Opening"/);
  const inside = lines.findIndex(l => l.startsWith('Compound clip compound_a "Opening"'));
  expect(inside).toBeGreaterThan(0);
  expect(lines[inside]).toContain("2 tracks");
  expect(lines.slice(inside).join("\n")).toMatch(/  a 0:.*<- cam[\s\S]*  logo 0:.*<- logo/);
});

it("documents each operation on compound clips", () => {
  for (const op of ["makeCompound", "breakCompound", "editCompound"]) expect(OPS_DOC).toContain(`- ${op}: {"op":"${op}"`);
});
