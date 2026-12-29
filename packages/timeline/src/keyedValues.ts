import type { AdjustmentClip, ColorClip, Effect, MediaClip } from "./timelineSchema.js";
import { eased, type KeyframeEase } from "./easing.js";
import { firstIndexBy } from "./intervals.js";
import { cutsOut } from "./subjectMask.js";
import { lineTimes } from "./volume.js";

/**
 * A clip's opacity `time` seconds from its start: its `opacity`, times its keyframes' there. Before the first keyframe
 * it is the first's, after the last the last's, and between two it moves as the earlier one's ease says.
 */
export function opacityAt(clip: Pick<MediaClip | ColorClip | AdjustmentClip, "opacity" | "opacityKeyframes">, time: number): number {
  const keys = clip.opacityKeyframes;
  if (!keys?.length) return clip.opacity;
  return clip.opacity * keyedAt(keys.map(key => ({ ...key, value: key.opacity })), time);
}

/** The value keys give at `time`: the first's before them, the last's after, and between two as the earlier's ease says. */
function keyedAt(keys: readonly { time: number; value: number; ease: KeyframeEase }[], time: number): number {
  const sorted = [...keys].sort((a, b) => a.time - b.time);
  if (time <= sorted[0]!.time) return sorted[0]!.value;
  const i = firstIndexBy(sorted, key => key.time > time);
  if (i === sorted.length) return sorted.at(-1)!.value;
  const a = sorted[i - 1]!, b = sorted[i]!;
  return a.value + (b.value - a.value) * eased(a.ease, (time - a.time) / (b.time - a.time));
}

/** An effect setting's value `time` seconds from its clip's start, when keyframes move it; undefined when none do. */
export function effectValueAt(effect: Pick<Effect, "keyframes">, param: string, time: number): number | undefined {
  const keys = effect.keyframes?.[param];
  return keys?.length ? keyedAt(keys, time) : undefined;
}

/** Whether keyframes move any setting of an enabled effect. */
export const hasEffectKeys = (effects: readonly Effect[] | undefined) =>
  !!effects?.some(effect => effect.enabled !== false && Object.values(effect.keyframes ?? {}).some(keys => keys.length));

/** Effects whose keyframes are timed from a start that moved `moved` seconds later (earlier when negative). */
export function effectsFromStart(effects: readonly Effect[], moved: number): Effect[] {
  return effects.map(effect => !effect.keyframes ? effect : {
    ...effect,
    keyframes: Object.fromEntries(Object.entries(effect.keyframes).map(([param, keys]) => [param, keys.map(key => ({ ...key, time: key.time - moved }))])),
  });
}

/** Keyframes each at the time `to` gives it. Where two then meet, the later one stays. */
export function movedKeys<K extends { time: number }>(keys: readonly K[], to: (time: number) => number): K[] {
  const moved = [...keys].sort((a, b) => a.time - b.time).map(key => ({ ...key, time: to(key.time) }));
  return moved.filter((key, i) => !(moved[i + 1] && moved[i + 1]!.time - key.time < 1e-9));
}

/** A clip that is less than fully opaque somewhere, by its opacity, its keyframes or the subject cut out of it. */
export const seeThrough = (clip: Pick<MediaClip | ColorClip, "opacity" | "opacityKeyframes"> & Partial<Pick<MediaClip, "subjectMask">>) =>
  clip.opacity < 1 || cutsOut(clip) || !!clip.opacityKeyframes?.some(key => key.opacity < 1);

/**
 * A picture's opacity from its start to `length` seconds as straight lines between points, for an app that draws a
 * moving opacity only that way (`lineTimes`): its opacity, its keyframes and its fades, each point what Scarlet shows
 * there. Empty when no keyframes move it, where the app's own fades say it all.
 */
export function opacityLines(clip: Pick<MediaClip | ColorClip, "opacity" | "opacityKeyframes"> & Partial<Pick<MediaClip, "videoFadeIn" | "videoFadeOut">>,
  length: number, gap: number): { time: number; opacity: number }[] {
  const keys = [...clip.opacityKeyframes ?? []].sort((a, b) => a.time - b.time);
  if (!keys.length || length <= 0) return [];
  const fadeIn = Math.min(length, clip.videoFadeIn ?? 0), fadeOut = Math.min(length, clip.videoFadeOut ?? 0);
  const times = new Set([...lineTimes(keys, 0, length, gap), ...fadeIn ? [fadeIn] : [], ...fadeOut ? [length - fadeOut] : []]);
  const faded = (t: number) => (fadeIn ? Math.min(1, t / fadeIn) : 1) * (fadeOut ? Math.min(1, (length - t) / fadeOut) : 1);
  return [...times].sort((a, b) => a - b).map(time => ({ time, opacity: opacityAt(clip, time) * faded(time) }));
}
