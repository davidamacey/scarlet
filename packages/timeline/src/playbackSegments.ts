import { flattened } from "./compoundPlay.js";
import type { Project } from "./projectSchema.js";
import type { TimeRange } from "./schemaBase.js";
import { durationLimit, MAX_TIMELINE_SECONDS, planSegments, sourceClockAnchors, timelineDuration, TimelinePlanningError } from "./time.js";
import type { Timeline } from "./timelineSchema.js";

/**
 * Shared by the cut player, the playback endpoint and the background preview encoder. Sections of about 4 s start
 * where the main picture's source clock crosses a multiple of 4 s, so approving a cut re-renders only the sections
 * around it: the ones after it cover the same footage as before and keep their cached renders.
 *
 * They are planned on what plays, with the clips of a compound clip in its place, so that the player, which has the
 * saved timeline, and the engine, which has the one it draws, name the same sections.
 */
export function planPlaybackSegments(project: Pick<Project, "settings">, timeline: Timeline): TimeRange[] {
  const plays = flattened(timeline), duration = timelineDuration(plays);
  if (!Number.isFinite(duration) || duration > MAX_TIMELINE_SECONDS) throw new TimelinePlanningError(durationLimit);
  return planSegments(project, plays, 4, duration, sourceClockAnchors(plays, 4));
}
