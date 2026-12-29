import type { ColorClip, MediaClip } from "./timelineSchema.js";
import { eased } from "./easing.js";
import { firstIndexBy } from "./intervals.js";

/**
 * A clip's opacity `time` seconds from its start: its `opacity`, times its keyframes' there. Before the first keyframe
 * it is the first's, after the last the last's, and between two it moves as the earlier one's ease says.
 */
export function opacityAt(clip: Pick<MediaClip | ColorClip, "opacity" | "opacityKeyframes">, time: number): number {
  const keys = clip.opacityKeyframes;
  if (!keys?.length) return clip.opacity;
  const sorted = [...keys].sort((a, b) => a.time - b.time);
  if (time <= sorted[0]!.time) return clip.opacity * sorted[0]!.opacity;
  const i = firstIndexBy(sorted, key => key.time > time);
  if (i === sorted.length) return clip.opacity * sorted.at(-1)!.opacity;
  const a = sorted[i - 1]!, b = sorted[i]!;
  return clip.opacity * (a.opacity + (b.opacity - a.opacity) * eased(a.ease, (time - a.time) / (b.time - a.time)));
}

/** A clip that is less than fully opaque somewhere, by its opacity or its keyframes. */
export const seeThrough = (clip: Pick<MediaClip | ColorClip, "opacity" | "opacityKeyframes">) =>
  clip.opacity < 1 || !!clip.opacityKeyframes?.some(key => key.opacity < 1);
