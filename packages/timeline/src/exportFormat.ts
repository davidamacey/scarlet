/** The formats a video can be exported in, and the file each one is written as. */
export const EXPORT_FORMATS = ["h264", "h265", "av1", "prores422", "prores422hq", "dnxhr", "wav", "aac", "png", "gif"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** An image sequence is one file too: a tar of its numbered PNGs. */
export const EXPORT_EXTENSIONS: Record<ExportFormat, string> = {
  h264: "mp4", h265: "mp4", av1: "mp4", prores422: "mov", prores422hq: "mov", dnxhr: "mov",
  wav: "wav", aac: "m4a", png: "tar", gif: "gif",
};
