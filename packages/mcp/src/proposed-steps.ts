import {
  carriesAudio,
  clock,
  expandCutEdits,
  expandSplitJoins,
  type CutEditPlaced,
  type Project,
  type ProposedOp,
  type SplitJoinPlaced,
  type Timeline,
  type TimelineOp,
  tracksPlayed,
  type TranscriptWord,
} from "@scarlet/timeline";
import { round3 } from "./analysis.js";
import { expandDips, type DipReport, type SpeechOn } from "./music-dips.js";
import { splitJoinLabel } from "./split-join.js";
import { timelineWords } from "./timeline-perception.js";
import { atWordsReport, placeOnWords, type PlacedOnWord, type WordSources } from "./word-placement.js";

/** What a proposal's steps read beyond the timeline: the project, and its recordings' words. */
export interface StepSources {
  getProject(): Promise<{ project: Project }>;
  /** Each recording's words in transcript_get order, for a clip placed on a word. */
  words: WordSources;
  /** Where someone speaks on a timeline, for a duckUnderSpeech step. */
  speechOn: SpeechOn;
  /** Runs once words are placed and dips written, before cuts put back or moved and split joins are written out. */
  onFrames?(ops: ProposedOp[]): Promise<ProposedOp[]>;
}

/** A proposal's steps written out as the stored ops, and what each kind of step placed. */
export interface ExpandedSteps {
  ops: TimelineOp[];
  placed: PlacedOnWord[];
  dips: DipReport[];
  cutEdits: CutEditPlaced[];
  joins: SplitJoinPlaced[];
  /** The steps once words are placed and dips written, and then once `onFrames` ran: where an edit's ranges were named. */
  dipped: ProposedOp[];
  onFrames: ProposedOp[];
}

const isCutEdit = (op: ProposedOp) => op.op === "restoreCut" || op.op === "adjustCut";

/** Whether any of these is a step only a proposal takes, so the ops need writing out before they can be stored. */
export function hasProposedSteps(ops: readonly ProposedOp[]): boolean {
  return ops.some(op => isCutEdit(op) || op.op === "splitJoin" || op.op === "duckUnderSpeech" || ("atWord" in op && !!op.atWord));
}

/**
 * Where someone speaks on a timeline: the words of every recording that carries sound but the ones named, as the edit
 * plays them. `read` gives a recording's words, or null where it has none.
 */
export function speechOnTimeline(getProject: StepSources["getProject"], read: (mediaId: string) => Promise<TranscriptWord[] | null>): SpeechOn {
  return async (on, except) => {
    const { project } = await getProject();
    const transcripts = new Map<string, TranscriptWord[]>();
    for (const id of new Set(tracksPlayed(on).flatMap(t => t.clips.flatMap(c => c.kind === "media" && !except.has(c.mediaId) ? [c.mediaId] : [])))) {
      if (!project.media.some(m => m.id === id && carriesAudio(m))) continue;
      const words = await read(id);
      if (words?.length) transcripts.set(id, words);
    }
    return timelineWords(on, transcripts).filter(w => w.end > w.start).map(w => ({ start: w.start, end: w.end }));
  };
}

/**
 * A proposal's steps written out as the ops a change stores, on `before`: clips placed on a word go to its time
 * (`placeOnWords`), each duckUnderSpeech becomes the clip's volume keyframes (`expandDips`), each cut put back or moved
 * becomes the synced clip ops (`expandCutEdits`) and each splitJoin the ops that move its sound (`expandSplitJoins`).
 * Every way into the engine runs this one, so an op the agent may send is one the editor's own buttons may send too.
 */
export async function expandProposedSteps(steps: ProposedOp[], before: Timeline | null, empty: Timeline, sources: StepSources): Promise<ExpandedSteps> {
  let ops = steps, placed: PlacedOnWord[] = [];
  if (steps.some(op => "atWord" in op && op.atWord)) {
    const { project } = await sources.getProject();
    ({ ops, placed } = await placeOnWords(ops, before ?? empty, { fps: project.settings.fps, media: project.media, sources: sources.words }));
  }
  const { ops: dipped, dips } = await expandDips(ops, before ?? empty, sources.speechOn, sources.getProject);
  const onFrames = sources.onFrames ? await sources.onFrames(dipped) : dipped;
  let out: ProposedOp[] = onFrames, cutEdits: CutEditPlaced[] = [], joins: SplitJoinPlaced[] = [];
  if (out.some(isCutEdit)) {
    if (!before) throw new Error("restoreCut and adjustCut need a timeline with the cut on it.");
    const { project } = await sources.getProject();
    ({ ops: out, edits: cutEdits } = expandCutEdits(before, project.media, project.settings.fps, out));
  }
  // A splitJoin step becomes the clip ops that move the sound, worked out where it falls among the others.
  if (out.some(op => op.op === "splitJoin")) {
    if (!before) throw new Error("A splitJoin needs a timeline with the join on it.");
    const { project } = await sources.getProject();
    ({ ops: out, joins } = expandSplitJoins(before, project.media, project.settings.fps, out, steps.flatMap((o, i) => o.op === "splitJoin" ? [i] : [])));
  }
  return { ops: out as TimelineOp[], placed, dips, cutEdits, joins, dipped, onFrames };
}

/**
 * The rows a change lists for its steps when it names none: one for each cut put back or moved, or each split join,
 * when every step given was one. Undefined otherwise.
 */
export function stepEdits(expanded: Pick<ExpandedSteps, "cutEdits" | "joins">, given: number, reason?: string) {
  if (expanded.cutEdits.length && expanded.cutEdits.length === given) return expanded.cutEdits.map(e => ({
    label: e.restored ? `Restored cut at ${clock(e.at)}` : `Adjusted cut at ${clock(e.at)}`,
    range: { start: round3(e.range.start), end: round3(e.range.end) },
    reason,
  }));
  if (expanded.joins.length && expanded.joins.length === given) return expanded.joins.map(j => ({
    label: splitJoinLabel(j),
    range: { start: Math.min(j.at, j.at + j.shift), end: Math.max(j.at, j.at + j.shift) },
    reason,
  }));
  return undefined;
}

/** A cut put back or moved, as the one who sent it reads it. */
export const cutEditReport = (e: CutEditPlaced) =>
  ({ op: e.op, at: round3(e.at), shift: round3(e.shift), ...(e.restored && { restored: true }), range: { start: round3(e.range.start), end: round3(e.range.end) } });

/** What the steps placed, for whoever sent them, on the edit as saved: each kind only where some step of it ran. */
export function stepsReport(expanded: Pick<ExpandedSteps, "placed" | "dips" | "cutEdits" | "joins">, final: Timeline) {
  const { placed, dips, cutEdits, joins } = expanded;
  return {
    ...(placed.length && { atWords: atWordsReport(placed, final) }),
    ...(dips.length && { musicDips: dips }),
    ...(cutEdits.length && { cutEdits: cutEdits.map(cutEditReport) }),
    ...(joins.length && { splitJoins: joins }),
  };
}
