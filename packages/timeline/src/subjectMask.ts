import type { MediaClip } from "./timelineSchema.js";

type Masked = Partial<Pick<MediaClip, "subjectMask">>;

/** Whether a clip shows only its subject, or all but it, so that what is under it shows. One that limits effects leaves the picture whole. */
export const cutsOut = (clip: Masked) => !!clip.subjectMask && clip.subjectMask.use !== "effects";

/** The media items a clip's picture is drawn from: its recording, and the mask it wears. Whatever changes, moves or removes one of them changes the clip. */
export const pictureMedia = (clip: Pick<MediaClip, "mediaId"> & Masked): string[] =>
  clip.subjectMask ? [clip.mediaId, clip.subjectMask.mediaId] : [clip.mediaId];
