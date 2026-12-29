/**
 * A clip's subject mask (`MediaClip.subjectMask`): a grey movie of the recording's own picture, white where the subject is.
 *
 * It belongs to the recording's pictures and not to moments of the edit. So each picture that is read gets the mask of its own
 * second first, on a second branch, and that branch then goes through the same steps in time as the picture: a trim, another
 * speed, a held frame and playing backwards leave the two together without a rule for each. They meet again after the picture's
 * colours and effects, before it is cropped, moved and scaled.
 */
import { cutsOut, type Effect, type MediaAsset, type MediaClip, type SourceWindow } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import { flippedBy } from "./effects.js";
import { signed } from "./graphTransform.js";
import { OWN_CLOCK } from "./pictureSeek.js";
import { fromRgb } from "./videoColors.js";

export type SubjectMask = NonNullable<MediaClip["subjectMask"]>;

/** The mask a clip is drawn with. One that limits effects does nothing on a clip that has none of its own. */
export const wornMask = (clip: MediaClip, ownEffects: readonly Effect[]): SubjectMask | undefined =>
  cutsOut(clip) || ownEffects.length ? clip.subjectMask : undefined;

/** A mask's picture shows from this much before its own moment: two files can round the same one differently, by a millisecond each. */
const LEAD = 0.003;
/** Seconds before any picture, where what has to be there from the start is put. */
const LONG_BEFORE = 86_400;
/** The shorter side of the largest picture a mask's edge is moved or softened in: at 4K the blur alone took as long as the rest of the clip, and a soft edge needs no more. */
const SHAPED = 1080;

/** What a mask's file is opened with, and where its second 0 is then on the clock of the recording's input, whose own second 0 is `readFrom`. */
export function matteRead(mask: SubjectMask, asset: MediaAsset, readFrom: number): { args: string[]; start: number; at: number } {
  const wanted = readFrom - mask.sourceStart - 0.1, last = (asset.duration ?? 0) - Math.max(0.1, 2 / (asset.fps || 25));
  const start = asset.kind === "image" ? 0 : Math.max(0, Math.min(wanted, last));
  // From the key picture before it, with the times the file has. The input isn't cut: past its end the last picture is held.
  return { args: [...OWN_CLOCK, "-noaccurate_seek", ...(start > 0 ? ["-ss", fnum(start)] : [])], start, at: start + mask.sourceStart - readFrom };
}

/** What a clip plays of its recording that its mask doesn't cover, in words. Two files' last pictures can be one apart. */
export function pastMask(mask: SubjectMask, asset: MediaAsset, plays: Pick<SourceWindow, "start" | "end">, fps: number): string | undefined {
  if (asset.kind === "image" || !asset.duration) return;
  const end = mask.sourceStart + asset.duration, slack = 1.5 / fps;
  if (plays.start >= mask.sourceStart - slack && plays.end <= end + slack) return;
  const seconds = (n: number) => fnum(n, 2);
  return `it plays ${seconds(plays.start)} to ${seconds(plays.end)} s of its recording and its mask covers ${seconds(mask.sourceStart)} to ${seconds(end)} s; the mask's nearest picture is held for the rest`;
}

interface MatteStream {
  /** The recording's pictures and the mask's file, as the graph names them. */
  picture: string;
  matte: string;
  /** The size of the pictures that are read. */
  width: number;
  height: number;
  /** See `matteRead`. */
  at: number;
  fps?: number;
  /** The clock of the recording's file, so that both branches count in the same ticks. */
  timeBase?: string;
  label: (prefix: string) => string;
  /** The graph's lines, which these are added to. */
  lines: string[];
}

/** Split a recording's pictures in two: itself, and the mask of each of its pictures, at that picture's own time. */
export function matteStream({ picture, matte, width, height, at, fps, timeBase, label, lines }: MatteStream): { picture: string; mask: string } {
  const [shown, timed, times, grey, mask] = ["mp", "mt", "mc", "mg", "mk"].map(label) as [string, string, string, string, string];
  const early = Math.min(LEAD, 0.25 / (fps || 25));
  lines.push(
    `${picture}split=2${shown}${timed}`,
    // Only the times of this one count.
    `${timed}scale=w=${width}:h=${height}:flags=neighbor,format=yuva420p${times}`,
    // Held at both ends. A mask that ended first would end the picture, and a picture before its first would have none.
    `${matte}scale=w=${width}:h=${height}:flags=bilinear:out_range=pc,format=gray,tpad=stop_mode=clone:stop=-1,settb=AVTB,` +
      `setpts='if(eq(N,0),-${LONG_BEFORE}/TB,PTS${signed(at - early, "/TB")})'${grey}`,
    `${times}${grey}alphamerge=shortest=1${timeBase ? `,settb=${timeBase}` : ""},alphaextract,format=gray${mask}`,
  );
  return { picture: shown, mask };
}

/** Grow or shrink the subject, soften its edge and turn it inside out. `flips`: the effects that the picture has had by then, which can mirror it. */
export function matteShape(mask: SubjectMask, { width, height }: { width: number; height: number }, flips: readonly Effect[], name: () => string): string[] {
  const short = Math.min(width, height), grow = (mask.grow ?? 0) * short;
  const small = (Math.abs(grow) >= 0.5 || mask.feather) && short > SHAPED ? SHAPED / short : 1;
  const radius = Math.round(Math.abs(grow) * small), steps: string[] = [];
  if (small < 1) steps.push(`scale=w=${Math.round(width * small)}:h=${Math.round(height * small)}:flags=area`);
  if (radius) {
    // A round brush. Its one picture is on a clock of whole seconds, which leaves the mask's as it is.
    const [brush, grey, size] = [`${name()}b`, `${name()}g`, 2 * radius + 1];
    steps.push([
      `null[${grey}]`,
      `color=c=black:s=${size}x${size}:r=1:d=1,format=gray,geq=lum='255*lte(hypot(X-${radius},Y-${radius}),${radius}+0.25)',settb=1/1,setpts=-${LONG_BEFORE}[${brush}]`,
      `[${grey}][${brush}]morpho=mode=${grow > 0 ? "dilate" : "erode"}:structure=first`,
    ].join(";"));
  }
  // From clear to solid takes four times the sigma.
  if (mask.feather) steps.push(`gblur=sigma=${fnum(mask.feather * short * small / 4)}:steps=2`);
  if (small < 1) steps.push(`scale=w=${width}:h=${height}:flags=bilinear`);
  if (mask.invert) steps.push("negate");
  const [across, down] = flippedBy(flips);
  return [...steps, ...(across ? ["hflip"] : []), ...(down ? ["vflip"] : [])];
}

interface Layer {
  /** The mask, in grey and full range, picture for picture. */
  mask: string;
  width: number;
  height: number;
  /** How the recording stores its pictures. */
  pixFmt?: string;
  /** See `unpairedLayout`. */
  unpaired?: string;
  /** An HDR layer of an HDR export. */
  hdr: boolean;
  /** Its picture can be see-through before this. */
  alpha: boolean;
  name: () => string;
}

/** A layout that both halves are brought to: the recording's own colour detail, on video's matrix unless the video is HDR. */
function layout({ pixFmt = "", unpaired, hdr, width, height }: Layer, alpha: boolean): string {
  const half = /420|^nv(?:12|21)$|^p01/.test(pixFmt), deep = hdr || /1[0246](?:le|be)?$|^p\d1/.test(pixFmt);
  const format = `yuv${alpha ? "a" : ""}${half ? "420" : "444"}p${deep ? "10le" : ""}`;
  // A recording can change its size on the way. The mask doesn't.
  return [...(unpaired ? [`format=${unpaired}`] : []), `scale=w=${width}:h=${height}:flags=bicubic`, ...(hdr ? [`format=${format}`] : fromRgb(format))].join(",");
}

/** Leave of a picture what its mask shows. What was see-through already stays so. */
export function cutOut(layer: Layer): string {
  const { mask, hdr, alpha, name } = layer, [picture, own, grey, both] = ["c", "a", "g", "m"].map(part => `[${name()}${part}]`);
  if (hdr) {
    // alphamerge knows eight bits, so the planes are joined instead (`repeatCoverageAlpha`).
    const planes = ["y", "u", "v"].map(plane => `[${name()}${plane}]`).join("");
    const ten = `${mask}format=gray16le,format=gray10le`;
    return alpha ? [`${layout(layer, true)},extractplanes=y+u+v+a${planes}${own}`, `${ten}${grey}`, `${own}${grey}blend=all_mode=multiply${both}`, `${planes}${both}mergeplanes=0x00102030:yuva420p10le`].join(";")
      : [`${layout(layer, false)},extractplanes=y+u+v${planes}`, `${ten}${both}`, `${planes}${both}mergeplanes=0x00102030:yuva420p10le`].join(";");
  }
  if (!alpha) return `${layout(layer, false)}${picture};${picture}${mask}alphamerge`;
  return [`${layout(layer, true)},split=2${picture}${own}`, `${own}alphaextract,format=gray${grey}`,
    `${grey}${mask}blend=all_mode=multiply${both}`, `${picture}${both}alphamerge`].join(";");
}

/** Draw `effects` where the mask is white. The rest keeps the picture as it was, to the bit. */
export function limited(effects: string[], flips: readonly Effect[], layer: Layer): string {
  const { mask, alpha, name } = layer, same = layout(layer, alpha), [kept, drawn, was, is, weight] = ["k", "d", "w", "i", "e"].map(part => `[${name()}${part}]`);
  const [across, down] = flippedBy(flips), format = /format=(yuva?4\d\dp(?:10le)?)/.exec(same)![1]!;
  return [
    `split=2${kept}${drawn}`,
    `${kept}${[...(across ? ["hflip"] : []), ...(down ? ["vflip"] : []), same].join(",")}${was}`,
    `${drawn}${[...effects, same].join(",")}${is}`,
    // The same weight for the colours as for the brightness, and named as the picture's are: a conversion would let some of the effects through.
    `${mask}mergeplanes=map0p=0:map1p=0:map2p=0${alpha ? ":map3p=0" : ""}:format=yuv${alpha ? "a" : ""}444p,setparams=range=tv:colorspace=${layer.hdr ? "bt2020nc" : "bt709"},scale=iw:ih:flags=bilinear,format=${format}${weight}`,
    `${was}${is}${weight}maskedmerge=planes=15`,
  ].join(";");
}
