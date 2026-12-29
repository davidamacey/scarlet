import { expandProposedSteps, hasProposedSteps, speechOnTimeline, stepEdits, type ExpandedSteps } from "@scarlet/mcp/proposed-steps";
import { flattenWords, type ProposeChangeInput, type ProposeChangeRequest } from "@scarlet/shared";
import { emptyTimeline, type TranscriptWord } from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { badRequest, conflict, HttpError } from "../../errors.js";
import { errorMessage } from "../../util.js";
import { resolveBranchProject } from "../branches.js";
import { resolveTimeline } from "../timeline.js";
import { linkedTranscript } from "../transcriptReader.js";

/** A proposal with its steps written out as the ops a change stores, and what those steps placed. */
export interface ProposalSteps {
  body: ProposeChangeRequest;
  steps?: Pick<ExpandedSteps, "placed" | "dips" | "cutEdits" | "joins">;
}

/**
 * A proposal sent to the engine with its steps (`ProposedOp`) written out as the MCP server writes out an agent's, by
 * the same code, so the editor's own buttons can send what the agent sends. Steps read the base version and the
 * recordings' words, so this runs before the change is saved; the ops are pinned to the version they were written on,
 * and a save that has moved on since takes them as any edit made on an earlier version.
 */
export async function writeOutSteps(ctx: Ctx, projectId: string, input: ProposeChangeInput, taskId?: string): Promise<ProposalSteps> {
  const { ops, ...rest } = input;
  if (!ops || !hasProposedSteps(ops)) return { body: input as ProposeChangeRequest };
  if (input.timeline) throw badRequest("invalid_ops", "Provide only one of `ops` or `timeline`.");
  const task = taskId ? ctx.repos.tasks.get(taskId) : undefined;
  const project = resolveBranchProject(ctx, projectId, task?.context.branch ?? input.branch);
  const version = input.fromVersion ?? project.head;
  const before = version ? resolveTimeline(ctx, project, version) : null;
  const getProject = async () => ({ project });
  const transcriptIds = new Map(project.media.map(m => [m.id, m.transcriptId]));
  // Words in transcript_get order, as the agent read their indices. Times still being placed on the audio aren't final.
  const words = async (mediaId: string, through?: number): Promise<TranscriptWord[] | null> => {
    const transcript = linkedTranscript(ctx, projectId, mediaId, transcriptIds.get(mediaId));
    if (!transcript?.segments.length) return null;
    const settled = transcript.aligning?.through;
    if (through !== undefined && settled !== undefined && settled <= through) {
      throw conflict("transcript_aligning", `Scarlet is still placing the words of ${mediaId} on the audio: their times are final up to ${settled.toFixed(0)} s. Send the edit again in a moment.`);
    }
    return flattenWords(transcript);
  };
  try {
    const expanded = await expandProposedSteps(ops, before, emptyTimeline(projectId), {
      getProject, words: { words }, speechOn: speechOnTimeline(getProject, id => words(id)),
    });
    const { ops: written, placed, dips, cutEdits, joins } = expanded;
    const listed = input.timelineEdits?.length ? undefined : stepEdits(expanded, ops.length, input.reason);
    return {
      body: { ...rest, ops: written, ...(before && { fromVersion: before.version }), ...(listed && { timelineEdits: listed }) },
      steps: { placed, dips, cutEdits, joins },
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw badRequest("invalid_ops", errorMessage(error));
  }
}
