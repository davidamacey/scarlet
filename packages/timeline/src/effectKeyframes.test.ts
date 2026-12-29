import { describe, expect, it } from "vitest";
import {
  Clip, KEYABLE_EFFECT_PARAMS, Timeline as TimelineSchema, Track, applyOp, changedSpots, effectValueAt, emptyTimeline, findClip,
  makeMediaClip, type MediaClip, type Timeline,
} from "./index.js";

/** A picture (cam 0–10 at 0) that brightens over its first 2 s and loses its colour from 4 s to 6 s. */
function keyed(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, {
    id: "a",
    effects: [
      { type: "brightness", params: { value: 0 }, enabled: true, keyframes: { value: [{ time: 0, value: 0, ease: "linear" }, { time: 2, value: 0.4, ease: "linear" }] } },
      { type: "color", params: {}, enabled: true, keyframes: { saturation: [{ time: 4, value: 1, ease: "linear" }, { time: 6, value: 0, ease: "linear" }] } },
    ],
  })];
  return tl;
}
const keys = (tl: Timeline, id: string, effect = 0) => {
  const fx = (findClip(tl, id) as MediaClip).effects[effect]!;
  return Object.fromEntries(Object.entries(fx.keyframes ?? {}).map(([param, list]) => [param, list.map(k => [k.time, k.value])]));
};

describe("effect keyframes", () => {
  it("are kept on a clip's effect, and give the setting at each moment", () => {
    const tl = keyed();
    expect(keys(tl, "a")).toEqual({ value: [[0, 0], [2, 0.4]] });
    const [brightness, color] = (findClip(tl, "a") as MediaClip).effects;
    expect([effectValueAt(brightness!, "value", -1), effectValueAt(brightness!, "value", 1), effectValueAt(brightness!, "value", 9)])
      .toEqual([0, 0.2, 0.4]);
    expect(effectValueAt(color!, "saturation", 5)).toBe(0.5);
    expect(effectValueAt(color!, "contrast", 5)).toBeUndefined();
  });

  it("are refused on a setting FFmpeg can't change while it plays, and on a track's or the mix's effects", () => {
    const blur = Clip.safeParse(makeMediaClip("cam", 0, 10, 0, {
      effects: [{ type: "blur", params: { sigma: 4 }, enabled: true, keyframes: { sigma: [{ time: 0, value: 1, ease: "linear" }] } }],
    }));
    expect(blur.success).toBe(false);
    expect(JSON.stringify(blur.error?.issues)).toContain("blur");
    const wrongName = Clip.safeParse(makeMediaClip("cam", 0, 10, 0, {
      effects: [{ type: "brightness", params: {}, enabled: true, keyframes: { amount: [{ time: 0, value: 1, ease: "linear" }] } }],
    }));
    expect(wrongName.success).toBe(false);
    expect(JSON.stringify(wrongName.error?.issues)).toContain("value");
    const effect = { type: "brightness", params: {}, enabled: true, keyframes: { value: [{ time: 0, value: 0.1, ease: "linear" as const }] } };
    expect(Track.safeParse({ id: "v1", kind: "video", name: "V", effects: [effect] }).success).toBe(false);
    expect(TimelineSchema.safeParse({ ...emptyTimeline("p"), audioEffects: [effect] }).success).toBe(false);
    expect(Object.keys(KEYABLE_EFFECT_PARAMS)).toContain("vignette");
  });

  it("stay on the moment they were on when a clip is split or its start is trimmed", () => {
    const split = applyOp(keyed(), { op: "splitClip", clipId: "a", at: 1, newClipId: "a2" });
    expect(keys(split, "a2")).toEqual({ value: [[-1, 0], [1, 0.4]] });
    expect(keys(split, "a2", 1)).toEqual({ saturation: [[3, 1], [5, 0]] });
    const trimmed = applyOp(keyed(), { op: "rippleTrim", clipId: "a", edge: "head", delta: 1 });
    expect(keys(trimmed, "a")).toEqual({ value: [[-1, 0], [1, 0.4]] });
  });

  it("a split leaves no changed stretch, and a changed key is one", () => {
    const split = applyOp(keyed(), { op: "splitClip", clipId: "a", at: 3, newClipId: "a2" });
    expect(changedSpots(keyed(), split)).toEqual([]);
    const moved = applyOp(keyed(), { op: "updateClip", clipId: "a", patch: { effects: [
      { type: "brightness", params: { value: 0 }, enabled: true, keyframes: { value: [{ time: 0, value: 0, ease: "linear" }, { time: 3, value: 0.4, ease: "linear" }] } },
    ] } });
    expect(changedSpots(keyed(), moved).map(s => [s.after.start, s.after.end])).toEqual([[0, 10]]);
  });
});
