# OpenCutRoom changes on top of Scarlet v0.1.1666

This branch, `opencutroom/v0.1.1666`, is Scarlet's upstream tag `v0.1.1666` plus one commit for each change that
[OpenCutRoom](https://github.com/davidamacey/OpenCutRoom) makes to Scarlet, followed by the commit that adds this file.
OpenCutRoom is a self-hosted video editor that uses Scarlet's engine. It applies these changes as patches
(`engine/patches/0001`-`0026` in its repository) to the pinned tag when it builds.

Scarlet is MIT licensed, copyright Forward Future. These changes are offered under the same MIT licence; see
[`LICENSE`](LICENSE).

## The changes

Commits are in the order below, which is the order the patches apply in.

- **Kind**: *bug fix* and *feature* are meant to be general; *OpenCutRoom* is specific to it.
- **Upstream**: checked against `v0.1.1683` (44 commits past the tag). None of these changes was already there.
  *applies* means the patch applies to that `main` on its own with a three-way apply; *conflicts* means it does not.
- **Needs**: the earlier changes a patch depends on textually, measured by re-applying it to the tag without them.
  A change that needs none can still depend on another by behaviour.

| # | Change | Why | Main files | Tests | Kind | Upstream | Needs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Export formats (H.265, AV1, ProRes, DNxHR, sound only, PNG sequence, GIF), MP4 chapters, full-size PNG still, exact NTSC rates | Export was H.264 or HDR HEVC only, dropped chapters and wrote 29.97 as a custom rate | `render/exportFormats.ts`, `render/chapters.ts`, `server/routes/renders.ts` | `exportFormats`, `chapters`, `render`, `renders`, `storage` | feature; NTSC rate is a bug fix | conflicts | none |
| 2 | CMX 3600 EDL, reverse and ramps in FCPXML/Premiere/OTIO, OTIO import, variable-rate fix | Other editors got reversed and ramped clips wrong, and phone footage at the wrong rate | `timeline/edl.ts`, `timeline/otioImport.ts`, `server/routes/timeline.ts` | `edl`, `otioImport`, `speedRamp`, `handoff`, `timeline.routes` | feature; variable rate is a bug fix | conflicts | none |
| 3 | Chroma key and stabilization effects | Saved `chromaKey` and `stabilize` effects were silently ignored | `render/effects.ts` | `colorEffects` | feature | applies | none |
| 4 | HTTP proposals take every op; refuse bad source ranges, gain, fades and unknown effects; compiled engine seeds its own skills | Broken edits saved with a 201 and failed silently later | `server/routes/changes.ts`, `server/services/changes/clipLimits.ts`, `mcp/proposed-steps.ts` | `changes`, `cli` | bug fix | conflicts | none |
| 5 | Roll, slip, slide, ripple trim, insert, overwrite; linked clips; track lock, solo, level, pan; opacity keyframes | Standard editing operations were missing | `timeline/trimOps.ts`, `timeline/links.ts`, `timeline/trackMix.ts`, `render/graph.ts` | `trimOps`, `links`, `trackMix`, `opacityKeyframes`, `levels`, `keyframedMotion`, `liveEditUpdate` | feature | conflicts | none |
| 6 | Test uses an effect name no real change will add | The old name is implemented by change 3 | `server/routes/changes.test.ts` | `changes` | test fix | conflicts | 4 |
| 7 | Title timeline files after the mix exported | A 9:16 mix exported as "Main" | `server/routes/timeline.ts`, `timeline/otio.ts`, `timeline/fcpxml.ts` | `timeline.routes`, `handoff`, `edl`, `client` | bug fix | conflicts | 2 |
| 8 | Effect keyframes; opacity keyframes in hand-off files; app and assistant send the mix name | Effects held one value; keys did not leave the app | `timeline/timelineSchema.ts`, `render/effects.ts`, `timeline/handoff.ts`, `mcp/admin-tools.ts` | `effectKeyframes`, `keyframedMotion`, `nativePlan`, `premiereMotion`, `handoff`, `exportJobs`, `server` | feature; mix name is a bug fix | conflicts | 2, 3, 5 |
| 9 | Spread NVIDIA decodes and encodes across GPUs | Every FFmpeg run used the first card | `render/cudaDevices.ts`, `render/exec.ts` | `cudaDevices`, `chipWatch` | feature (performance) | applies | none |
| 10 | NVDEC for more preview clips; colour-graded clips shrunk on the GPU | One effect sent the decode to the CPU | `render/graph.ts`, `render/mediaInput.ts` | `render` | feature (performance) | conflicts | none |
| 11 | 404 for work stopped by deleting its project | It answered 500 and logged an engine error | `server/routes/util.ts`, `server/context.ts` | `media`, `renders` | bug fix | applies | none |
| 12 | Skip the source search when an edit moves no clip | Saves on long timelines spent their time there | `timeline/rebase.ts`, `timeline/changedSpots.ts` | `rebase` | feature (performance) | conflicts | 5 |
| 13 | Preview blur drawn on the preview copy at its size | Blurred clips did not play smoothly | `render/effects.ts`, `render/graph.ts` | `previewEffects`, `graphTransform`, `engineUpgrade` | feature (performance) | conflicts | 2, 3, 5, 8 |
| 14 | Paged edit history; closed paths for a request's shell; per-model context; library facts; speaker turns; host helper tools; narrow contact sheets | What a program built on the engine needs from it, and lower cost | `server/routes/changes.ts`, `server/routes/media.ts`, `agent/config.ts`, `render/inspection.ts` | `changePages`, `providers`, `inspection`, `recordingSpeakers`, `taskLifecycle`, `analysis`, `capabilities` | feature; the host hooks exist for programs like OpenCutRoom | conflicts | 4 |
| 15 | Render the mix named by `?branch=` | It drew the mix open in the editor | `server/routes/renders.ts` | `branchAspectRender` | bug fix | applies | none |
| 16 | Allow FFmpeg's rounding in the remux test; correct a context note | The test failed with FFmpeg 9.1 | `server/routes/renders.test.ts`, `agent/config.ts` | `renders` | test fix; the note belongs to 14 | conflicts | 4, 14 |
| 17 | `subjectMask` on a clip | Data model for cutting out a subject or limiting effects to it | `timeline/timelineSchema.ts`, `timeline/ops.ts` | `subjectMask` | feature | conflicts | none |
| 18 | Software preview copies where the operator asks | Without a GPU encoder there were none | `render/proxy.ts`, `server/services/sourcePreviews.ts` | `proxy`, `exec`, `sourcePreviews`, `cli` | feature | conflicts | 4 |
| 19 | Draw subject masks in preview and export | Change 17 draws nothing by itself | `render/matte.ts`, `render/graph.ts`, `timeline/subjectMask.ts` | `matte`, `subjectMask`, `multicam`, `renders`, `scarletRender` | feature | conflicts | 1, 2, 3, 5, 8, 10, 13, 17 |
| 20 | Adjustment clips | A look could only be set per clip or track | `timeline/adjustmentClips.ts`, `render/graph.ts` | `adjustment`, `adjustmentClip`, `editKind` | feature | conflicts | 1-5, 8, 10, 12, 13, 17, 19 |
| 21 | Compound clips | No way to group clips into one | `timeline/compoundClips.ts`, `render/compound.ts` | `compound`, `compoundClip`, `handoff`, `editKind` | feature | conflicts | 1-5, 7, 8, 10, 12, 13, 17, 19, 20 |
| 22 | Plan playback of compound clips on what plays | The preview stopped with an error | `timeline/playbackSegments.ts` | `compound` | bug fix to change 21 | conflicts | 1-5, 7, 8, 10, 12, 13, 17, 19-21 |
| 23 | Adjustment clips move, crop, mask and blend | Extends change 20 | `timeline/adjustmentClips.ts`, `render/graph.ts`, `render/nativeMotion.ts` | `adjustment`, `adjustmentClip`, `editKind` | feature | conflicts | 1-5, 7, 8, 10, 12, 13, 17, 19-21 |
| 24 | Name OpenCutRoom in the hand-off folder's Read me | Its users export from OpenCutRoom | `timeline/handoff.ts` | `handoff` | OpenCutRoom | conflicts | 2, 3, 5, 8 |
| 25 | Hear speech inside compound clips; offer the spoken-cues guide | Speech in a compound clip was missed | `mcp/analysis.ts`, `skills/dialogue-pass/SKILL.md` | `compoundClip` | bug fix to change 21; the guide is OpenCutRoom | conflicts | 1-5, 7, 8, 10, 12, 13, 17, 19-21 |
| 26 | The edit tool says an adjustment clip is not a copy of the footage on an upper track | A model could copy the footage instead of adding one | `mcp/timeline-validation.ts` | none (wording only) | bug fix to change 20 | conflicts | 23 and what it needs |

Paths are under `apps/` or `packages/` (`render` is `packages/render/src`, `server` is `apps/server/src`, and so on).

## Fix branches for upstream

General bug fixes that stand alone are prepared as branches from upstream `main` (`v0.1.1683`), one pull request each,
so they can be reviewed without this branch. All build, type-check and lint results below are on Linux with Node 22 and
FFmpeg 9.1. "Not finished" and "not run" mean just that: run them before opening the pull request.

| Branch | Fix | Type check and lint | Tests |
| --- | --- | --- | --- |
| `upstream/ntsc-frame-rate` | from change 1 | passed | render: finished; only the 20 `soundParts` failures that `main` has too |
| `upstream/variable-rate-handoff` | from change 2 | passed | timeline: passed; server: not finished |
| `upstream/compiled-skills-seed` | from change 4 | passed | server: not finished |
| `upstream/soundtrack-parts-ffmpeg9` | not in the list above; found while testing | passed | `soundParts.test.ts`: 26 passed; full render suite not finished |
| `upstream/http-propose-ops` | from change 4 | not run | not run |
| `upstream/refuse-bad-clip-values` | from changes 4 and 6 | not run | not run |
| `upstream/mix-name-in-exports` | from changes 7 and 8 | not run | not run |
| `upstream/deleted-project-404` | change 11 | not run | not run |
| `upstream/render-named-mix` | change 15 | not run | not run |
| `upstream/remux-test-rounding` | from change 16 | not run | not run |

Failing on an unchanged upstream `main` here: 20 tests in `packages/render/src/soundParts.test.ts` (fixed by
`upstream/soundtrack-parts-ffmpeg9`) and 3 in `apps/server`: the remux rounding test (fixed by
`upstream/remux-test-rounding`), the beat-reading test in `perception.test.ts`, which times out and leaves its FFmpeg
running, and a caption-font cache test in `renderKeys.test.ts`. Timeline, shared, MCP and web tests passed.

Features are larger and stack on each other, so they are better discussed with the maintainers first. A change to what
the model reads (tool descriptions, skills, the prompt) has its own evaluation rules in `AGENTS.md`.
