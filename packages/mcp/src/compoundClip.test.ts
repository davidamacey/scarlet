import { applyOps, emptyTimeline, makeMediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { expect, it } from "vitest";
import { captionSourceClips, summarizeTimeline } from "./analysis.js";
import { speechOnTimeline } from "./proposed-steps.js";
import { timelineWords } from "./timeline-perception.js";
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

it("hears what is said inside a compound clip, for the transcript, captions and a dip under speech", async () => {
  const words = new Map([["cam", [{ start: 1, end: 1.5, text: "hello" }]]]);
  expect(captionSourceClips(nested, id => id === "cam").map(c => [c.mediaId, c.timelineIn, c.sourceIn])).toEqual([["cam", 0, 0]]);
  expect(timelineWords(nested, words).map(w => [w.text, w.start])).toEqual([["hello", 1]]);
  const project = { media: [{ id: "cam", kind: "video", hasAudio: true }] } as unknown as Project;
  const speech = speechOnTimeline(async () => ({ project }), async id => words.get(id) ?? null);
  expect(await speech(nested, new Set())).toEqual([{ start: 1, end: 1.5 }]);
});
