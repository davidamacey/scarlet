/** Clips, tracks, markers and the timeline that holds them. */
import { z } from "zod/v3";
import { COMPOUND_PREFIX, compoundIssue, isCompoundId } from "./compoundClips.js";
import { timelinePlanningIssue } from "./time.js";
import { Id, RenderColor, Seconds } from "./schemaBase.js";
import { AudioTrackSelection } from "./mediaSchema.js";
import { Grade } from "./grade.js";
import { KeyframeEase } from "./easing.js";
import { SphericalCamera } from "./sphericalCamera.js";

// ---------------------------------------------------------------------------
// Clips
// ---------------------------------------------------------------------------

export const LayerShadow = z.object({
  /** Blur sigma in pixels at 1080p (scaled with output height). Default 18. */
  blur: z.number().min(0).max(120).optional(),
  /** Horizontal offset in pixels at 1080p (scaled with output height). Default 0. */
  offsetX: z.number().min(-100).max(100).optional(),
  /** Vertical offset in pixels at 1080p (scaled with output height). Default 10. */
  offsetY: z.number().min(-100).max(100).optional(),
  /** Shadow opacity 0..1. Default 0.45. */
  opacity: z.number().min(0).max(1).optional(),
  /** Shadow colour. Default "#000000". */
  color: RenderColor.optional(),
});
export type LayerShadow = z.infer<typeof LayerShadow>;

export const Transform = z.object({
  /** Offset from center as a fraction of canvas width. */
  x: z.number().default(0),
  /** Offset from center as a fraction of canvas height. */
  y: z.number().default(0),
  /** 1 = source fitted to canvas (contain). */
  scale: z.number().positive().default(1),
  /** Degrees, clockwise. */
  rotation: z.number().default(0),
  /** Crop as fractions of the source dimensions, 0 = none. */
  cropLeft: z.number().min(0).max(1).default(0),
  cropRight: z.number().min(0).max(1).default(0),
  cropTop: z.number().min(0).max(1).default(0),
  cropBottom: z.number().min(0).max(1).default(0),
  /** Radius as a fraction of the cropped layer's shorter side. Omitted or zero keeps square corners. */
  cornerRadius: z.number().min(0).max(0.5).optional(),
  /** Flip the layer horizontally (mirror) or vertically. */
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  /** Border thickness around the layer in pixels at 1080p (scaled with output height). */
  borderWidth: z.number().min(0).max(40).optional(),
  /** Border colour (default "#FFFFFF"). */
  borderColor: RenderColor.optional(),
  /** Soft drop shadow behind the layer (`true` for default shadow, or fine-tuned parameters). */
  shadow: z.union([z.boolean(), LayerShadow]).optional(),
});
export type Transform = z.infer<typeof Transform>;

/** The part of a transform that places a picture and can move, without what is drawn on or around it. */
const PlacedTransform = Transform.omit({ cornerRadius: true, flipX: true, flipY: true, borderWidth: true, borderColor: true, shadow: true });
type PlacedTransform = z.infer<typeof PlacedTransform>;

export const MaskShape = z.enum(["linear", "circle", "rect"]);
export type MaskShape = z.infer<typeof MaskShape>;

/**
 * Canvas-space alpha mask / split-screen reveal on a clip.
 * - `linear`: straight or angled wipe (`angle` degrees clockwise, 0 = left-to-right, 90 = top-to-bottom; `progress` 0..1).
 * - `circle`: circular iris reveal (`centerX`/`centerY` 0..1 of canvas; `radius` 0..2 of half-diagonal, or `progress` fallback).
 * - `rect`: rectangular inset window (`x`/`y` center 0..1, `width`/`height` 0..1, `cornerRadius` 0..0.5 of shorter side).
 * `feather` softens the edge (0..0.5, 0 = crisp 1px anti-aliased edge); `invert` flips visible and hidden sides.
 */
export const ClipMask = z.object({
  shape: MaskShape.default("linear"),
  /** Linear/diagonal wipe progress (0 = hidden, 0.5 = 50/50 split, 1 = fully shown). Also accepted as fallback radius for circle. */
  progress: z.number().finite().min(0).max(1).optional(),
  /** Linear/diagonal wipe angle in degrees clockwise (0 = left-to-right, 90 = top-to-bottom, 45 = diagonal). */
  angle: z.number().finite().optional(),
  /** Circle center as fractions of canvas width/height (default 0.5). */
  centerX: z.number().finite().min(-0.5).max(1.5).optional(),
  centerY: z.number().finite().min(-0.5).max(1.5).optional(),
  /** Circle radius as a fraction of the canvas half-diagonal (0 = hidden, 1 = reaches all 4 corners from center). */
  radius: z.number().finite().min(0).max(2).optional(),
  /** Rect center and size as fractions of canvas width/height. */
  x: z.number().finite().min(-0.5).max(1.5).optional(),
  y: z.number().finite().min(-0.5).max(1.5).optional(),
  width: z.number().finite().min(0).max(2).optional(),
  height: z.number().finite().min(0).max(2).optional(),
  /** Rect rounded corner radius as a fraction of the rect's shorter side (0..0.5). */
  cornerRadius: z.number().finite().min(0).max(0.5).optional(),
  /** Soft edge width as a fraction of canvas span (0 = crisp 1px anti-aliased edge). */
  feather: z.number().finite().min(0).max(0.5).default(0),
  /** Flip visible and hidden regions (e.g. punch a circular hole through the top layer). */
  invert: z.boolean().default(false),
});
export type ClipMask = z.infer<typeof ClipMask>;

export const MaskKeyframePatch = ClipMask.omit({ shape: true, invert: true }).partial();
export type MaskKeyframePatch = z.infer<typeof MaskKeyframePatch>;

/**
 * A moving mask that follows a subject through the clip's file, such as one an AI model made: a grey video, white where
 * the subject is, of the picture as it is displayed (after rotation, before the clip's crop). Its times are the file's,
 * so a trim, a slip, a speed or a reverse leaves it on the subject. It belongs to that one file: `updateClip` with
 * another `mediaId` and no `subjectMask` takes it off.
 */
export const SubjectMask = z.object({
  /** The mask video, an item of the project's media. */
  mediaId: Id,
  /** The second of the clip's file that the mask's first frame sits at. Below 0 when the file is a copy of a later part of the one the mask was made from. */
  sourceStart: z.number().finite(),
  /** `cutout` shows the subject alone; `effects` keeps the whole picture and limits the clip's picture effects to the subject. */
  use: z.enum(["cutout", "effects"]).default("cutout"),
  /** Everything but the subject instead. */
  invert: z.boolean().default(false),
  /** Soft edge width as a fraction of the picture's shorter side (0 = as the mask is). */
  feather: z.number().finite().min(0).max(0.1).default(0),
  /** Moves the edge outward, or inward when negative, as a fraction of the picture's shorter side. */
  grow: z.number().finite().min(-0.05).max(0.05).default(0),
});
export type SubjectMask = z.infer<typeof SubjectMask>;

/** A keyframed transform and/or mask: value at `time` (timeline seconds, relative to clip start). */
export const TransformKeyframe = z.object({
  /** A preceding keyframe can land before zero after a trim; keep its easing curve intact. */
  time: z.number().finite(),
  transform: PlacedTransform.partial().default({}),
  /** Optional mask parameters animated at this keyframe (shape and invert come from `clip.mask`). */
  mask: MaskKeyframePatch.optional(),
  /** linear by default; supports presets (linear, easeIn/Out/InOut, hold, expoIn/Out/InOut, cubicIn/Out/InOut) or cubic-bezier [x1, y1, x2, y2]. */
  ease: KeyframeEase.default("linear"),
});
export type TransformKeyframe = z.infer<typeof TransformKeyframe>;

/**
 * A clip's playback speed at `time` (clip-local timeline seconds from clip start) for smooth speed ramps.
 * Before the first keyframe speed holds the first value; after the last it holds the last value.
 */
export const SpeedKeyframe = z.object({
  time: z.number().finite(),
  speed: z.number().min(0.1).max(32),
  ease: z.enum(["linear", "easeIn", "easeOut", "easeInOut", "hold"]).default("linear"),
});
export type SpeedKeyframe = z.infer<typeof SpeedKeyframe>;

/** How a video or colour layer blends onto the layers below it. */
export const BlendMode = z.enum(["normal", "screen", "multiply", "overlay", "add"]);
export type BlendMode = z.infer<typeof BlendMode>;

/**
 * A clip's level at `time` (seconds from the clip's start, as a transform keyframe's): `db` on top of its `volume`.
 * Before the first the level is the first's, after the last the last's; between two it moves in dB as the earlier's
 * ease says.
 */
export const VolumeKeyframe = z.object({
  time: z.number().finite(),
  db: z.number().min(-96).max(24),
  ease: TransformKeyframe.shape.ease,
});
export type VolumeKeyframe = z.infer<typeof VolumeKeyframe>;

/**
 * A clip's opacity at `time` (seconds from the clip's start, as a transform keyframe's), multiplying its `opacity`.
 * Before the first it is the first's, after the last the last's; between two it moves as the earlier's ease says.
 */
export const OpacityKeyframe = z.object({
  time: z.number().finite(),
  opacity: z.number().min(0).max(1),
  ease: TransformKeyframe.shape.ease,
});
export type OpacityKeyframe = z.infer<typeof OpacityKeyframe>;

/**
 * The effect settings that can move over a clip, by effect type: those FFmpeg works out again for every frame (`eq`'s
 * and `vignette`'s expressions). A blur's, a sharpening's or an exposure's filter takes one number for the whole clip,
 * so keys on them would be ignored: the schema refuses them.
 */
export const KEYABLE_EFFECT_PARAMS: Readonly<Record<string, readonly string[]>> = {
  brightness: ["value"],
  contrast: ["value"],
  saturation: ["value"],
  color: ["brightness", "contrast", "saturation", "gamma"],
  vignette: ["amount"],
};

/** An effect setting's value at `time` (seconds from the clip's start), as an opacity keyframe's: it holds the first's and the last's. */
export const EffectKeyframe = z.object({
  time: z.number().finite(),
  value: z.number().finite(),
  ease: TransformKeyframe.shape.ease,
});
export type EffectKeyframe = z.infer<typeof EffectKeyframe>;

export const Effect = z.object({
  type: z.string(), // e.g. "blur", "lut", "eq", "compressor", "denoise"
  params: z.record(z.unknown()).default({}),
  enabled: z.boolean().default(true),
  /** Settings moving over a clip, by setting name (`KEYABLE_EFFECT_PARAMS`); each replaces that setting's value. */
  keyframes: z.record(z.array(EffectKeyframe).min(1)).optional(),
}).superRefine((effect, ctx) => {
  for (const param of Object.keys(effect.keyframes ?? {})) {
    const keyable = KEYABLE_EFFECT_PARAMS[effect.type];
    if (keyable?.includes(param)) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["keyframes", param],
      message: keyable ? `${effect.type} keyframes can move ${keyable.join(", ")}, not ${param}`
        : `${effect.type} settings can't move over a clip; keyframes work on ${Object.keys(KEYABLE_EFFECT_PARAMS).join(", ")}`,
    });
  }
  if (effect.type !== "grade") return;
  const checked = Grade.safeParse(effect.params);
  if (!checked.success) for (const issue of checked.error.issues) {
    ctx.addIssue({ ...issue, path: ["params", ...issue.path] });
  }
});
export type Effect = z.infer<typeof Effect>;

/** A track's or the mix's effect: it runs on many clips, each on its own clock, so it holds one value. */
export const SharedEffect = Effect.refine(effect => !effect.keyframes, {
  message: "keyframes are for a clip's own effects: a track's or the mix's effects hold one value", path: ["keyframes"],
});

/**
 * How the picture moves from the clip before to this one, centred on the join between them. A dip passes through a
 * colour; light/burn and overlay packs can play across the join even without spare handles; the others play the
 * incoming picture over the outgoing one using footage either side of the join, so with little footage to spare they
 * run shorter (the render reports it). Sound is untouched: the join's audio stays as it was.
 */
export const TransitionType = z.enum([
  "dissolve", "dip", "push", "slide", "whip",
  "zoom", "blur", "light", "burn", "wipe", "spin", "pack",
]);
export type TransitionType = z.infer<typeof TransitionType>;
export const TransitionDirection = z.enum(["left", "right", "up", "down", "in", "out"]);
export type TransitionDirection = z.infer<typeof TransitionDirection>;
export const TransitionPackMode = z.enum(["alpha", "luma", "screen"]);
export type TransitionPackMode = z.infer<typeof TransitionPackMode>;
export const Transition = z.object({
  type: TransitionType,
  /** Seconds, centred on the join. */
  duration: z.number().positive().max(10),
  /** push, slide, whip, wipe, spin, zoom: the way the picture travels ("left" brings the next picture in from the right; zoom uses "in" or "out"). */
  direction: TransitionDirection.default("left"),
  /** dip: the colour it passes through (default black). */
  color: RenderColor.optional(),
  /** pack: imported custom transition video pack id, display name and compositing mode. */
  packId: z.string().max(128).optional(),
  packName: z.string().max(120).optional(),
  packMode: TransitionPackMode.optional(),
  /** Earlier builds named the saved template a transition came from. Kept so those timelines still open. */
  template: z.string().max(64).optional(),
});
export type Transition = z.infer<typeof Transition>;

const ClipBase = z.object({
  id: Id,
  /** Timeline position (seconds). */
  timelineIn: Seconds,
  /** A split can put a later-starting piece underneath an earlier-starting picture on the same track. */
  pictureLayer: z.number().int().optional(),
  /** Free-form label shown in the UI. */
  label: z.string().optional(),
  /**
   * The saved shot that laid this clip and which of its layers it is, so laying one there again takes its place.
   * `recording`: the video's own footage, framed as the shot has it, until something frames it another way.
   */
  shot: z.object({ id: Id, layer: z.number().int().nonnegative(), fixed: z.literal(true).optional(), recording: z.literal(true).optional() }).optional(),
  /** Soft-disable without removing. */
  enabled: z.boolean().default(true),
  /**
   * Clips with the same link are one shot on several tracks, such as a picture and the sound recorded with it: a move,
   * trim, slip, slide, split or removal of one does the same to the others (`links.ts`). updateClip changes one only.
   */
  link: Id.optional(),
});

export const MediaClip = ClipBase.extend({
  kind: z.literal("media"),
  mediaId: Id,
  /** Source in/out (seconds in the source file). For images, out-in = display duration. */
  sourceIn: Seconds,
  sourceOut: Seconds,
  /** Playback speed. 1 = normal. Duration on timeline = (sourceOut-sourceIn)/speed. */
  speed: z.number().positive().default(1),
  /** Optional smooth speed ramp keyframes (clip-local timeline seconds -> speed multiplier). */
  speedKeyframes: z.array(SpeedKeyframe).optional(),
  /** Play the clip's source window backward (both video and audio). */
  reverse: z.boolean().optional(),
  /** Hold the single frame at `sourceIn` for the clip's full duration (silent). */
  freezeFrame: z.boolean().optional(),
  transform: Transform.optional(),
  mask: ClipMask.optional(),
  subjectMask: SubjectMask.optional(),
  keyframes: z.array(TransformKeyframe).optional(),
  sphericalCamera: (SphericalCamera as Named<ClipCamera>).optional(),
  opacity: z.number().min(0).max(1).default(1),
  /** The opacity moving over the clip, such as a picture fading halfway in. */
  opacityKeyframes: z.array(OpacityKeyframe).optional(),
  /** Compositing blend mode against lower video layers. Omitted or "normal" uses standard alpha overlay. */
  blendMode: BlendMode.optional(),
  /** Linear gain multiplier for the clip's audio. 0 = mute. */
  volume: z.number().min(0).default(1),
  /** The level moving over the clip, such as music dipping under speech. */
  volumeKeyframes: z.array(VolumeKeyframe).optional(),
  /** Audio fade durations in seconds. */
  audioFadeIn: Seconds.default(0),
  audioFadeOut: Seconds.default(0),
  /** Optional per-clip audio stream override (`0..N-1` or `"all"`). Absent inherits the asset's `audioTrack` (default `0`). */
  audioTrack: AudioTrackSelection.optional(),
  /** Video fade durations in seconds (fade from/to black or transparent). */
  videoFadeIn: Seconds.default(0),
  videoFadeOut: Seconds.default(0),
  effects: z.array(Effect).default([]),
  /** The transition into this clip from the one before it on its track. Absent: a straight cut. */
  transitionIn: Transition.optional(),
  /**
   * A split edit at this sound's ends: `leads`, the seconds it starts before the picture it belongs to cuts in (a J
   * cut); `trails`, the seconds it carries on after that picture has cut away (an L cut). Set on the sound a split
   * moved, which plays on an audio track apart from its silent picture (`splitJoinOps`). It only says what the edit
   * did: the clip's own times are what play. Absent: its sound cuts with its picture.
   */
  splitEdit: z.object({ leads: Seconds.optional(), trails: Seconds.optional() }).optional(),
});
export type MediaClip = z.infer<typeof MediaClip>;

export const CaptionStyle = z.object({
  fontFamily: z.string().default("Inter"),
  /** Weight variant matched when locating a font file (e.g. Bold, SemiBold, Medium, Black). */
  fontWeight: z.enum(["normal", "medium", "semibold", "bold", "black"]).optional(),
  fontSize: z.number().positive().default(0.05), // fraction of canvas height
  color: RenderColor.default("#FFFFFF"),
  backgroundColor: RenderColor.optional(), // e.g. "#000000AA"
  /** Corner rounding of the caption pill in ems (fraction of fontSize). 0 keeps square corners; omitted uses a soft pill radius. */
  borderRadius: z.number().min(0).max(1).optional(),
  /** Frosted-glass blur radius (px at 1080p, scaled with output height) applied to the video behind the caption pill. */
  backdropBlur: z.number().min(0).max(40).optional(),
  outlineColor: RenderColor.optional(),
  outlineWidth: z.number().min(0).default(0),
  /** Soft drop shadow behind caption text (auto-enabled when no background pill or outline is set). */
  shadow: z.boolean().optional(),
  /** Vertical position as fraction of canvas height from the top. */
  y: z.number().min(0).max(1).default(0.85),
  align: z.enum(["left", "center", "right"]).default("center"),
  maxWidth: z.number().min(0).max(1).default(0.9),
  uppercase: z.boolean().default(false),
  /** Highlight the currently spoken word (needs word timings). */
  highlightColor: RenderColor.optional(),
  /** How `highlightColor` emphasizes the active spoken word ("color", "pill", or "pop"). */
  highlightStyle: z.enum(["color", "pill", "pop"]).optional(),
  /** Cue entrance/exit animation ("none", "fade", or "pop" with smooth cubic-bezier easing). */
  animation: z.enum(["none", "fade", "pop"]).optional(),
});
export type CaptionStyle = z.infer<typeof CaptionStyle>;

export const CaptionWord = z.object({
  text: z.string(),
  /** Timeline seconds. */
  start: Seconds,
  end: Seconds,
});
export type CaptionWord = z.infer<typeof CaptionWord>;

export const CaptionClip = ClipBase.extend({
  kind: z.literal("caption"),
  timelineOut: Seconds,
  text: z.string(),
  /** Optional per-word timings for karaoke-style highlighting. */
  words: z.array(CaptionWord).optional(),
  style: CaptionStyle.partial().optional(),
});
export type CaptionClip = z.infer<typeof CaptionClip>;

/** Solid colour (backgrounds, white cards behind graphics). */
export const ColorClip = ClipBase.extend({
  kind: z.literal("color"),
  timelineOut: Seconds,
  color: RenderColor.default("#000000"),
  transform: Transform.optional(),
  mask: ClipMask.optional(),
  opacity: z.number().min(0).max(1).default(1),
  /** The opacity moving over the clip, as on a media clip. */
  opacityKeyframes: z.array(OpacityKeyframe).optional(),
  /** Compositing blend mode against lower video layers. Omitted or "normal" uses standard alpha overlay. */
  blendMode: BlendMode.optional(),
});
export type ColorClip = z.infer<typeof ColorClip>;

/**
 * The picture effects an adjustment clip can carry. Left out are those that read a recording rather than a picture
 * (`fromLog`, `stabilize`), the one that makes a picture see-through (`chromaKey`), and sound.
 */
export const ADJUSTMENT_EFFECTS = [
  "color", "grade", "lut", "whiteBalance", "shadowsHighlights", "exposure", "colorBalance", "brightness", "contrast", "saturation",
  "blur", "spotBlur", "pixelate", "sharpen", "videoDenoise", "vignette", "grain", "flip",
] as const;

/**
 * Types an adjustment clip shares with a recording, and a recording's 360° camera, as interfaces: a declaration names
 * those and writes any other type out. Written out again in every schema that holds a clip, they made the types of a change longer than the compiler
 * can write (TS7056 in `@scarlet/shared`).
 */
export interface PlacedUnder extends PlacedTransform {}
export interface MaskUnder extends ClipMask {}
export interface KeyUnder extends TransformKeyframe {}
export interface ClipCamera extends SphericalCamera {}
type Named<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

/**
 * Effects with no picture of their own: for its length they are drawn on everything under the clip, taken together as one
 * picture: the tracks below, and what lies under it on its own track. Clips on the tracks above it and captions are left as they are. Its
 * `opacity` is how much of the changed picture shows over the unchanged one. A track's effects are for the pictures on
 * the track, so they don't reach it.
 *
 * In the order they are done, as on a recording: the effects; `transform`, which places that one picture anew, with the
 * video's background where it no longer reaches; `mask`, outside which the pictures stay unchanged; `opacity`; and
 * `blendMode`, which mixes the changed picture with the unchanged one. `keyframes` move the transform and the mask.
 */
export const AdjustmentClip = ClipBase.extend({
  kind: z.literal("adjustment"),
  timelineOut: Seconds,
  effects: z.array(Effect).default([]).superRefine((effects, ctx) => effects.forEach((effect, i) => {
    if (!(ADJUSTMENT_EFFECTS as readonly string[]).includes(effect.type)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "type"],
        message: `an adjustment clip can't carry ${effect.type}: it takes ${ADJUSTMENT_EFFECTS.join(", ")}` });
    }
    // A grade's mask moves by the seconds of a recording, and this clip plays none.
    if (effect.type === "grade" && ((effect.params.mask as { keyframes?: unknown[] } | undefined)?.keyframes?.length ?? 0) > 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "params", "mask", "keyframes"],
        message: "a grade's mask can't move on an adjustment clip: give it one keyframe" });
    }
  })),
  transform: (PlacedTransform.strict() as Named<PlacedUnder>).optional(),
  mask: (ClipMask as Named<MaskUnder>).optional(),
  keyframes: (z.array(TransformKeyframe) as Named<KeyUnder[]>).optional(),
  opacity: z.number().min(0).max(1).default(1),
  /** The opacity moving over the clip, as on a media clip. */
  opacityKeyframes: z.array(OpacityKeyframe).optional(),
  blendMode: BlendMode.optional(),
});
export type AdjustmentClip = z.infer<typeof AdjustmentClip>;

export const Clip = z.discriminatedUnion("kind", [MediaClip, CaptionClip, ColorClip, AdjustmentClip]);
export type Clip = z.infer<typeof Clip>;

// ---------------------------------------------------------------------------
// Tracks, markers, timeline
// ---------------------------------------------------------------------------

export const TrackKind = z.enum(["video", "audio", "caption"]);

/** +24 dB as a linear gain, the most a volume keyframe raises a clip too. */
export const TRACK_GAIN_MAX = 10 ** (24 / 20);
export type TrackKind = z.infer<typeof TrackKind>;

export const Track = z.object({
  id: Id,
  kind: TrackKind,
  name: z.string(),
  muted: z.boolean().default(false),
  hidden: z.boolean().default(false),
  /** No edit changes the track's clips or effects, or removes it, until it is unlocked. Its mix can still change. */
  locked: z.boolean().optional(),
  /** While any track is soloed, only soloed tracks are heard. */
  solo: z.boolean().optional(),
  /** Linear gain on the track's sound, after its clips' levels and effects (1 = unchanged, 0 = silent; at most +24 dB). */
  volume: z.number().min(0).max(TRACK_GAIN_MAX).optional(),
  /** Stereo balance of the track's sound: -1 left, 0 centre, 1 right. */
  pan: z.number().min(-1).max(1).optional(),
  /** Clip-level style defaults for caption tracks. */
  captionStyle: CaptionStyle.partial().optional(),
  /** Track-level effects applied to every clip on this track (e.g. shared color look, EQ, compressor, de-esser). */
  effects: z.array(SharedEffect).optional(),
  clips: z.array(Clip).default([]),
});
export type Track = z.infer<typeof Track>;

export const Marker = z.object({
  id: Id,
  time: Seconds,
  /** Optional range marker. */
  end: Seconds.optional(),
  kind: z.enum(["note", "chapter", "todo", "agent"]).default("note"),
  text: z.string(),
  author: z.string().optional(),
  color: z.string().optional(),
  /** Link to a review note. */
  noteId: Id.optional(),
  resolved: z.boolean().default(false),
});
export type Marker = z.infer<typeof Marker>;

/** A small timeline that compound clips play (`compoundClips.ts`): pictures and sound, with no captions. */
export const Compound = z.object({
  id: Id.refine(isCompoundId, `a compound clip's id starts with ${COMPOUND_PREFIX}`),
  name: z.string(),
  tracks: z.array(Track),
  markers: z.array(Marker).default([]),
});
export type Compound = z.infer<typeof Compound>;

export const Timeline = z.object({
  /** Content-addressed version id (assigned by the store; "draft" while unsaved). */
  version: Id,
  parent: Id.nullable().default(null),
  projectId: Id,
  name: z.string().default("Main"),
  tracks: z.array(Track).default([]),
  markers: z.array(Marker).default([]),
  /** Default caption style for the whole timeline. */
  captionStyle: CaptionStyle.partial().optional(),
  /** Background colour under all video tracks. */
  background: RenderColor.default("#000000"),
  /** Master audio bus effects applied once to the final mixed soundtrack (e.g. limiter, loudnorm, compressor, eq). */
  audioEffects: z.array(SharedEffect).optional(),
  /** What the timeline's compound clips play. */
  compounds: z.array(Compound).optional(),
  createdAt: z.string().datetime().optional(),
});
export type Timeline = z.infer<typeof Timeline>;

export function duplicateClipId(tracks: Track[]): string | undefined {
  const seen = new Set<string>();
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (seen.has(clip.id)) return clip.id;
      seen.add(clip.id);
    }
  }
}

/** Validate new writes while keeping historical versions readable. */
export const WritableTimeline = Timeline.superRefine((timeline, ctx) => {
  const compounds = timeline.compounds ?? [];
  const issue = [timeline, ...compounds.map(c => ({ ...timeline, tracks: c.tracks }))].map(timelinePlanningIssue).find(Boolean);
  if (issue) ctx.addIssue({ code: "custom", path: ["tracks"], message: issue });
  const compound = compoundIssue(timeline);
  if (compound) ctx.addIssue({ code: "custom", path: ["compounds"], message: compound });
  const duplicate = [timeline.tracks, ...compounds.map(c => c.tracks)].map(duplicateClipId).find(id => id !== undefined);
  if (duplicate !== undefined) {
    ctx.addIssue({ code: "custom", path: ["tracks"], message: `duplicate clip id: ${duplicate}` });
  }
});
