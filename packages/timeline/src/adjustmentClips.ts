import { movedKeys } from "./keyedValues.js";
import { shiftClip, trimHead, trimTail } from "./ops.js";
import type { TimeRange } from "./schemaBase.js";
import type { AdjustmentClip, Clip, Transform } from "./timelineSchema.js";

/** Two edges this near are one (as in `ops.ts`). */
const MEET = 1e-9;

export const isAdjustment = (clip: Clip): clip is AdjustmentClip => clip.kind === "adjustment";

const PLACED = ["x", "y", "rotation", "cropLeft", "cropRight", "cropTop", "cropBottom", "cornerRadius", "flipX", "flipY", "borderWidth", "shadow"] as const;
/** Whether a transform draws a picture any other way than as it lies. */
export const placed = (t: Transform | undefined) => !!t && (t.scale !== 1 || PLACED.some(key => t[key]));

/** Whether it places what is under it anew, at least for a while. */
export const movesUnder = (clip: AdjustmentClip) => placed(clip.transform) || !!clip.keyframes?.some(key => Object.keys(key.transform).length);

/** Whether it changes what is under it. Its mask only says where, and its opacity how much. */
export const changesUnder = (clip: AdjustmentClip) => clip.opacity > 0 && (clip.effects.some(effect => effect.enabled !== false) ||
  movesUnder(clip) || (clip.blendMode ?? "normal") !== "normal");

/** Its keyframes, each at the time `to` gives it. */
export function keysAt(clip: AdjustmentClip, to: (time: number) => number): Pick<AdjustmentClip, "effects"> & Partial<AdjustmentClip> {
  return {
    ...(clip.keyframes?.length && { keyframes: movedKeys(clip.keyframes, to) }),
    ...(clip.opacityKeyframes?.length && { opacityKeyframes: movedKeys(clip.opacityKeyframes, to) }),
    effects: clip.effects.map(effect => !effect.keyframes ? effect : {
      ...effect,
      keyframes: Object.fromEntries(Object.entries(effect.keyframes).map(([param, keys]) => [param, movedKeys(keys, to)])),
    }),
  };
}

/**
 * What a removal that closes up leaves of an adjustment clip. It covers what is under it rather than playing anything,
 * so one that runs across the removal stays one clip, as much shorter; cut in two there, a look over a whole video would
 * be a clip for every cut in it. A keyframe that came out goes to the join, the last of them where several do.
 */
export function closeUnder(clip: AdjustmentClip, { start, end }: TimeRange): AdjustmentClip | undefined {
  const out = end - start, stop = clip.timelineOut;
  if (stop <= start + MEET) return clip;
  if (clip.timelineIn >= end - MEET) return shiftClip(clip, -out);
  const from = clip.timelineIn < start - MEET, on = stop > end + MEET;
  if (!from) return on ? shiftClip(trimHead(clip, end), -out) : undefined;
  if (!on) return trimTail(clip, start);
  const join = start - clip.timelineIn;
  return { ...clip, timelineOut: stop - out, ...keysAt(clip, t => t <= join ? t : Math.max(join, t - out)) };
}

/** The same clip across a gap opened inside it: it covers the gap, and what is put there, too. */
export const openUnder = (clip: AdjustmentClip, at: number, duration: number): AdjustmentClip =>
  ({ ...clip, timelineOut: clip.timelineOut + duration, ...keysAt(clip, t => t < at - clip.timelineIn - MEET ? t : t + duration) });

/** One clip again from two pieces of it: the moves of each on its own part. */
export function rejoined(left: AdjustmentClip, right: AdjustmentClip): AdjustmentClip {
  const length = left.timelineOut - left.timelineIn, later = right.timelineIn - left.timelineIn;
  const both = <K extends { time: number }>(a: K[] | undefined, b: K[] | undefined): K[] =>
    [...(a ?? []).filter(key => key.time <= length + MEET), ...(b ?? []).filter(key => key.time > MEET).map(key => ({ ...key, time: key.time + later }))];
  const opacityKeyframes = both(left.opacityKeyframes, right.opacityKeyframes), keyframes = both(left.keyframes, right.keyframes);
  return {
    ...left, timelineOut: right.timelineOut,
    ...(opacityKeyframes.length && { opacityKeyframes }),
    ...(keyframes.length && { keyframes }),
    effects: left.effects.map((effect, i) => {
      const other = right.effects[i]?.type === effect.type ? right.effects[i]!.keyframes : undefined;
      const keyframes = Object.fromEntries(Object.entries(effect.keyframes ?? {}).map(([param, keys]) => [param, both(keys, other?.[param])] as const).filter(([, keys]) => keys.length));
      return effect.keyframes && Object.keys(keyframes).length ? { ...effect, keyframes } : effect;
    }),
  };
}
