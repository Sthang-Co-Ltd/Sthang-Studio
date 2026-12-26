# Sthang Studio

**Accurate Khmer captions, styled and finished or ready for CapCut.**

Sthang Studio is a desktop caption workspace for Cambodian Khmer creators on
Windows and Apple Silicon macOS.
It combines AI-assisted Khmer transcription with local timing, fast review tools,
visual caption styling, correction memory, and export to CapCut-compatible SRT,
captioned MP4, or transparent caption-layer MOV.

The product is designed around one practical workflow:

```text
Upload → generate → review flagged captions → export
                                 ↘ Appearance (optional) ↗
                                           ↳ SRT
                                           ↳ Captioned video
```

Advanced timing, regeneration, history, corrections, and diagnostics stay
available without crowding the main editing flow.

## Highlights

- Khmer-first transcription and text handling.
- Local caption timing with a Khmer forced aligner and local Whisper fallback.
- Sequential Review with context on first listen and tight replay while editing.
- Caption approval, text/timing locks, correction memory, and project history.
- Native caption appearance styling with layout-locked preview matching final video export.
- Non-destructive Current/Proposed regeneration review.
- Precision waveform timing for difficult captions.
- Portable UTF-8 SRT, locally rendered MP4 with baked-in captions, and transparent caption-layer MOV for video editors.
- Local projects, history, caches, proposals, and exports.
- OS-protected in-app Gemini key storage on Windows and macOS Keychain storage on Apple Silicon Macs.
- The default-private **Khmer Caption Contributor** program and
  separate optional product analytics; both require explicit consent before the
  corresponding Sthang cloud data flow is enabled.

## Version 0.92 candidate

Check [Studio releases](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases)
for the latest published recovery ZIP for your computer. Once published,
[the 0.92.0 release](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases/tag/v0.92.0)
will list the installers for this version and their SHA-256 files.

The candidate refines the editor in English and Khmer (preview). **Review**
counts captions awaiting attention. **Export** distinguishes required fixes
from suggestions for the selected output. **Compare looks** shows the current
and candidate styles on one paused frame. **Fine timing** keeps the selected
word and timestamps together as you move between words.

Before a manual Windows upgrade, save your work and stop Studio in its
launcher window. Closing the browser tab leaves the local service running.
If setup stops unexpectedly, wait for the installer to close before running
the same extracted installer again. Keep recovery folders private.

## Version 0.91

**v0.91.0** is available as a Public Beta for **Windows 10/11 x64** and
**Apple Silicon macOS 12.3+**. Choose English or Khmer (preview) for the
interface, move between stages from the header stage rail, and use the clearer
Review and Compare controls. Rename projects or restore them from **Recently deleted**
within seven days. In **Export → Captions file**, create a transparent
caption-layer MOV for your video editor. One-click Word highlighting checks
captions locally, caption preview streams frames as they render, and large
projects open, scroll, and respond to edits more quickly.

The [0.91.0 public Beta release](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases/tag/v0.91.0)
provides both recovery installers. Choose **Check for updates**, **Download & verify**,
then **Install & restart** for either signed in-app offer. Older manual-only Mac
installations can use the current recovery ZIP to obtain the Finder launcher and
updater. See [verified release evidence](docs/V0.91-RELEASE.md).

## Version 0.90

**v0.90.0** introduced automatic local word sync for highlights, Fine Timing
suggestions for short caption edges, optional Accuracy context before generation,
and editing and export refinements. See the [0.90 release record](docs/V0.90-RELEASE.md).

The [0.90.0 public Beta release](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases/tag/v0.90.0)
provides recovery installers for **Windows 10/11 x64** and **Apple Silicon macOS 12.3+**.
Both installers remain available for recovery.

## Version 0.89

**v0.89** (package version `0.89.0`) is available as a Public Beta with per-project
model choice, draggable and resizable desktop panels, focused timing and
Appearance controls, and clearer regeneration comparison decisions. The
[0.89 release record](docs/V0.89-RELEASE.md) binds the tested source, native
acceptance, recovery installers and independently verified signed offers.

The [0.89.0 public Beta release](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases/tag/v0.89.0)
provides recovery installers for **Windows 10/11 x64** and **Apple Silicon macOS 12.3+**.
Both installers remain available for recovery.

## Version 0.88

**v0.88** (package version `0.88.0`) is available as a Public Beta with unfinished-edit recovery,
revision-checked saves, project search and storage notices, caption-preserving
media replacement, bulk correction preview, export checks and history, and native
preview recovery. The [0.88 release record](docs/V0.88-RELEASE.md) tracks the
verified artifacts, native checks, signed offers and website/documentation handoff.

The [0.88.0 public Beta release](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases/tag/v0.88.0)
provides recovery installers for **Windows 10/11 x64** and **Apple Silicon macOS 12.3+**.
Its immutable recovery installers remain available.

## Version 0.86

**v0.86** (package version `0.86.0`) introduced Khmer word-highlight
preparation, responsive native caption preview, playback recovery, reviewed local
runtimes, and Gemini 3.8 primary with a distinct 3.6 fallback. The reviewed
[0.86.0 public Beta release](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases/tag/v0.86.0)
remains available for recovery. Existing Macs with the `0.85.6` or newer signed-update bootstrap
can use the in-app update workflow.

## Large-preview editor

The 0.89 editor keeps the video large when switching tools. Wide desktop
windows show the preview, full caption-list pane and one optional tool inspector
side by side. **Arrange panels** offers preview left/middle/right presets and
custom ordering by drag, arrow keys, or Left/Right buttons.
You can also drag a panel's header grip/title directly, or focus it and use
Left/Right or Home/End, without opening the arrangement menu. During a header
drag the panel follows your pointer and the other panels slide aside to preview
its place; release to keep it or press Escape to restore the previous order. Fine timing places
its waveform below the adjacent caption/tool panels, or below captions only
when the preview is centered. Drag the dividers or focus them and use arrow keys
to resize neighboring panels; Studio remembers the sizes and full order in this
browser. **Reset layout** restores both, and **Close
tool** returns to video and captions. Smaller windows retain all controls through
an adapted preview-first scrolling layout while retaining the desktop preference.
Reordering requires browser support for matching visual and keyboard reading
order; other browsers keep the default order and working resizing.

Appearance shows Looks, font, color, size and position first. Expand **Motion**,
**Word highlighting**, **More appearance** or **Saved presets** for additional
controls. This layout does not change caption data, source media or export
semantics. These controls are included in v0.89.0. See the
[editor layout contract and release handoff](docs/EDITOR-LAYOUT.md).

In the development checkout, **Compare looks** pauses on one video frame. The
main player shows **Preview only** with the selected caption at its actual
layout size. Choose **Current** or **Candidate**, or hold **Hold to switch**
with the pointer, Space or Enter for a quick comparison. The smaller sample
illustrates the decoration. Motion and spoken-word highlighting stay off for
both stills. **Apply candidate** changes the project’s decoration. **Close
comparison** or Escape discards the candidate. Either way, ordinary playback
resumes if it was playing when you opened the comparison. Beside each
appearance color, open its hex value to reuse another project color.

The development checkout also groups **Word timing** controls around the
selected word. Use Left and Right on a word to move between words, then Tab to
reach the controls. Expand **Playhead and nudge step** to set a boundary at
the playhead or change the step. See [Fine timing](docs/FINE-TIMING.md).

In this development checkout, arrow through font-search results to preview a
caption and press Enter or select a font to apply it. Accurate preview
availability depends on the browser and available font face.

In this development checkout, the returning Home screen on short phones folds secondary tools and uses the compact brand, mobile Review brings **Replay** and **Skip** into reach where space permits, Compare makes the proposal decision primary, Export explains known layout issue codes in the chosen language, and completed Activity jobs keep their status and actions without a full progress bar.

## Find and reopen projects

Version 0.88 keeps six recent projects on Home and adds **All projects**
for the complete saved collection. Search by project name, including Khmer, and
sort by **Last edited**, **Newest created**, or **Name A–Z**. Results are shown in
pages of 24; search covers the whole collection, including older projects.
In the development checkout, larger libraries also have numbered page jumps on
wide screens. On phones, use **Previous page** and **Next page**.
Each **Recent projects** row on Home pairs the caption status with the local
last-edited date and time so same-named projects are easier to tell apart.

Choose **Continue editing** to reopen saved captions or **Open project** for a
project that has not been generated. **Back to projects** keeps the search and sort order during this Studio session.
On this development branch it also returns to the project you opened, following
it to its new page if the collection order has changed. Reopening uses the current
saved project and the existing unfinished-draft recovery flow; it does not restart
generation or resume playback automatically. Listing and searching use local
project summaries.

## Repair export issues by caption

In the development checkout, **Review** counts flagged captions awaiting
approval. **Export** checks the selected output across the whole draft.
For example, two caption checks and three word timing checks give a highlighted
MP4 five suggestions. Plain SRT uses caption timing and shows just the two
caption checks. Required fixes appear separately as blockers.

Version 0.88 adds **Check before export** with each affected caption's
text, time, reason and suggested correction. **Go to caption** opens the relevant
editing workspace; **Back to export** returns to the current output, resolution
and caption-file choices. Those choices stay in this editor visit and reset when
the project or source changes.

Review suggestions remain optional. Missing word timing blocks a word-per-caption
download, while a captioned video can keep that caption in its normal color.
Plain SRT stays available when a video-only font or layout issue needs attention.
**Check layout** explicitly checks the current draft with the local native
renderer, including overlapping captions. Changes to captions, appearance,
resolution or fonts invalidate the result; the final render still checks its own
saved snapshot. A cancelled or incomplete check never reports that the layout fits.
See [export checks and repair](docs/EXPORT-CAPTION-REPAIR.md).

## Unfinished-edit recovery

Version 0.88 protects unfinished caption and Accuracy edits when
closing or reloading Studio. Leaving a project waits for pending saves and saves
both kinds of edits; a failed save keeps the editor open with **Retry save** and
**Download edits**. Text still being composed is kept without forcing a save.

Ordinary caption and Accuracy saves also check their saved revision. If another
editor changes the saved fields before your save completes, Studio keeps your
draft and stops further saves from that editor. Use **Download edits**, then
**Reload saved project** to compare with the current saved work. Conflicts are
resolved by comparison; Studio does not automatically merge simultaneous edits.

A bounded recovery copy stays in this browser profile. Reopen the project to
preview it and choose **Restore draft**, **Download draft**, or **Discard draft**.
Restore checks the current saved captions, context, and exact media again.
Changed saved data requires downloading and comparing the draft; recovery never
approves changed captions or imports trusted word timing from browser storage.
See [unfinished-edit recovery](docs/UNFINISHED-EDIT-RECOVERY.md) for retention,
storage limits, and the fields included.

Current development source also offers **Download edits** directly when a browser
recovery copy cannot be kept, even before a save fails. Keep the tab open until
the changes save or download the current draft for manual recovery. This source
behavior does not establish availability in an additional public release.

## Saved project storage notices

Version 0.88 warns when saved project files, the project order, or older
project data cannot be read completely. Healthy projects remain available. Open
**Settings → System check → Saved projects** for counts and **Recheck saved
projects**. Rechecking reads storage without repairing files or reloading restored
projects into the running session.

Back up the Studio state folder and download available unfinished edits. Stop
Studio before restoring known-good copies, then restart; keep the original files.
See [saved project recovery](docs/PROJECT-STORAGE-RECOVERY.md) for limits.

## Playback and update hardening

Version 0.86 can prepare a local H.264/AAC playback copy when
HEVC/H.265 video is unsupported by the browser, or through **Prepare playback**
when the picture is missing. Preparation shows progress and can be cancelled.
The original upload, caption times and export source remain unchanged; the copy
is for playback only. Copies are limited to 720p, two-hour inputs, 15 minutes of
preparation and 512 MiB per copy, with one encoder and a bounded 2 GiB local cache.
An evicted copy can be rebuilt; replacing or deleting media removes its copy.

Source-only hardening adds bounded preparation requests, **Check progress** after
repeated status failures, and **Retry playback** when a first video frame does not
appear or playback stops advancing. When the browser can report presented video
frames, an original that displays a picture takes precedence over negative HEVC
capability hints; a blank original gets five visible seconds before automatic
preparation. Actual decoder failures still start recovery immediately.
Retry restarts the player immediately and
checks the selected compatible copy; a confirmed missing copy can be rebuilt
while keeping the editing session. Open copies receive a short renewable local
cache lease and remain readable during a rebuild; space limits still apply.
If playback readers cannot finish closing, deletion keeps the saved project and
original media available so you can retry after playback closes.
These changes have not been released.
See [preview reliability evidence and limitations](docs/PREVIEW-RELIABILITY-20261115.md).
The [deletion ordering follow-up](docs/PREVIEW-DELETION-ORDERING-20261118.md)
records the reader-drain regression and the limits of this preservation guarantee.

The update preparation closes update/job-start races, requires working Khmer
timing for updater preparation, and checks bounded API and frontend build/launch
identity before accepting activation. The manual installer delivers stable-broker
changes; an OTA preserves the already installed stable broker. Every public offer
still requires verification of its exact package and native upgrade/rollback
behavior. See [verification and public impact](docs/PREVIEW-UPDATE-SAFETY.md).

## Word-highlight preparation

### One-click word highlighting in v0.91.0

Turn on **Word highlighting** in Appearance to check captions using the
project’s local audio. On an older project with highlighting already on, use
**Apply to all captions**. After pending caption edits save, ordinary Apply saves
supported timing in one guarded write. If more than 5,000 captions need checking
or the prepared timings exceed the candidate store’s byte budget, Studio can
save in several guarded chunks. Use History to recover those changes.

Words with their own timing light individually. A measured group lights together.
Unsupported words keep the normal color. Word-by-word exports require a usable
interval for each individual word. **Review remaining** opens captions that need
a listen. While Apply is active for the project, Studio checks affected captions
after saved text or cue edits. **Cancel** and turning highlighting off stop future
sync. For a single-write Apply, **Undo** restores the prior tracks in one click
while the saved tracks still match. See
the [Fine Timing guide](docs/FINE-TIMING.md#one-click-apply-in-v0910).

In v0.90.0, turning on **Word highlighting** in Appearance syncs the
unresolved captions locally and applies usable timing automatically. Finish
reviewing caption wording first. Word timing edits preserve Review approvals.
**Review remaining** opens the exceptions in Fine Timing, and **Undo timing
changes** restores the previous word timings. See the [Fine Timing
guide](docs/FINE-TIMING.md#enable-spoken-word-highlighting) for details. For short
captions whose words extend past the cue, **Sync words** can suggest an edge
repair to audition and apply in Fine Timing.

Version 0.86 adds **Appearance → Prepare word highlights**. It checks
unresolved captions with the existing local Khmer aligner, skips ready tracks,
reports which captions still need review, and offers one explicit, guarded batch
application with History-backed undo. Cancel stops future alignment requests;
uncertain or locked captions remain plain until reviewed. It uses no new hosted
provider or AI listening request. See [Fine Timing](docs/FINE-TIMING.md) for
behavior and limitations.

Khmer alignment keeps original KFA acoustic word anchors intact when
Khmer word segmentation differs, stops treating raw forced-alignment path scores
as ordinary speech-recognition confidence, and marks local fallback ASR word
timestamps for review rather than silently enabling highlights. The local
alignment algorithms, cloud/privacy boundary and existing user-owned word edits
are preserved. See [Khmer alignment Phase 2](docs/WORD-HIGHLIGHT-KHMER-ALIGNMENT-PHASE2.md).

The spoken-word native preview follows the current playback position more closely:
decoded video-frame boundaries update its paint clock, the currently spoken word
gets a native render before future lookahead, and warm native workers avoid
redundant scratch/ASS writes without changing export pixels. See
[native word-preview Phase 3 evidence](docs/WORD-HIGHLIGHT-PREVIEW-PHASE3.md).

## Version 0.85.5

Version `0.85.5` ships the Fine Timing, word-timing, caption-handoff, appearance,
transcription-quality, startup-stability, and accessibility work accepted after
`0.85.4`, while preserving the existing local-first project/state boundary.

**Appearance** now offers six original Studio Looks, optional native Glow, and
caption-level Fade, Rise, and Soft Pop. Look, Motion and Word emphasis are separate, with
appearance Undo/Redo, Reset look and explicit Replay effect. Starter Looks keep
your chosen font, size and placement. Replay also works for static Looks, shows
the selected caption, and offers Cancel preparation / Stop replay. Font recovery
and delayed preset saves preserve newer editing choices. See [Caption effects](docs/CAPTION-EFFECTS.md)
for controls, preview limits, and versioned caption-data compatibility.

**Export → Captions file** now guides creators through editable handoff to CapCut
Desktop/mobile and other editors. SRT remains the default; advanced choices add
WebVTT, plain TTML, ready word-by-word SRT/VTT, styled ASS for compatible tools,
Studio caption-data backup/restore, and a ZIP kit with import guidance. These are
different preservation levels, not a universal editable-highlight guarantee.
See [Continue editing elsewhere](docs/CAPTION-HANDOFF.md), including CapCut
mobile's documented Desktop/Web plus manual project-sync requirement.

In the development checkout, **Correction Inbox** highlights changed text between
**Before** and **After**. **Export → Captions file → Restore Studio caption data**
lets you browse the beginning, middle, and end of a backup before replacing captions.

On this development checkout, **Replace media** displays the current and replacement footage before you choose what to keep, and **Caption grouping** adds a paired **Current** and **Proposed** passage preview before you apply grouping.

In the development checkout, roomy **Review** controls show inline R (**Replay**), S (**Skip**), and A (**Approve & next**) shortcut hints, and **Fine timing → Words** adds a read-only diagram comparing current and proposed caption edges before applying a timing repair.

In this development checkout, unfinished-draft **Preview draft** adds a read-only **Saved** vs. **Draft** caption comparison with added and removed cues, **Export history** uses a responsive layout, and Home **Recent projects** trials a local still thumbnail shown only when available (`?recentThumbnails=1`).

The Fine Timing workspace now focuses on one caption at a time, keeps
playback visible, and provides precise start/end entry, bounded nudges, whole-cue
movement, edge auditions, optional looping, and timing undo/redo. Neighbor
protection prevents accidental overlaps; an explicit shared-edge option adjusts
the transition between two captions without shifting later speech.
On the development branch, the focused waveform also supports keyboard seeking.
The [Fine Timing guide](docs/FINE-TIMING.md#choose-the-timing-you-need-to-change)
lists the playback and pan controls.

**Word timing** lets creators adjust one word inside a caption. **Sync words**
aligns the current corrected wording locally and offers a candidate to review
before applying. Changed or ambiguous words remain reviewable rather than
receiving invented timings. **Appearance → Spoken word highlight** optionally
colors the current spoken word while keeping the entire caption visible. Captions
with unresolved word timing stay plain. The effect is included in native preview
and captioned MP4; SRT remains plain caption text and cue timing. See the
[Fine Timing guide](docs/FINE-TIMING.md) for controls, shortcuts, and limits.
These features are included in the `0.85.5` release packages.

Deep Verify also starts its first local timing pass while the second independent
listen is still running. This removes an avoidable ordering dependency; it does
not change either listen or imply a measured end-to-end speedup on real media.

## Distribution status

For **Windows 10/11 x64** and **Apple Silicon macOS 12.3+**, choose the
latest published recovery ZIP for your platform and its SHA-256 file on
[Studio releases](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases).
For signed in-app offers, open **Updates** on Home and choose **Check again**.
On December 4, 2026, both recovery installers and signed channels were
verified for [0.91.0](docs/V0.91-RELEASE.md).
GitHub's **Code → Download ZIP** is the source tree for developers and is
intentionally not the end-user installer.

The Windows release package keeps the first-run folder simple: **Install Sthang
Studio.bat**, **Read Me.txt**, and one **Sthang Studio Files** folder. Setup copies
the application into `%LOCALAPPDATA%\Sthang Studio\app`, so the downloaded setup
folder can be deleted after installation while projects and local app state stay
in the stable installed location.

The Apple Silicon macOS package uses the same simple three-item handoff:
**Install Sthang Studio.command**, **Read Me.txt**, and one **Sthang Studio Files**
folder. Double-clicking the installer places Studio at
`~/Library/Application Support/Sthang Studio/app`, prepares the reviewed local
dependencies, creates a Finder-launchable `~/Applications/Sthang Studio.app` with
the approved Studio icon, and keeps `~/Applications/Sthang Studio.command` as a
Terminal recovery launcher. Compatible local runtimes are reused; missing reviewed prerequisites can
be downloaded into Studio's private `tools` folder with exact SHA-256 verification.
The curated package also carries the reviewed production server, shared package and
web build, and installs only the server/shared runtime npm closure with lifecycle
scripts disabled. Ordinary setup and launch therefore do not execute Vite,
esbuild, tsx, TypeScript or npm postinstall tooling.
The installed curated package also contains the stable Apple Silicon signed-update
bootstrap. It can check a separate `macos-arm64` update channel once per Studio
session and, after explicit **Download & verify** and **Install & restart** choices,
stage a verified immutable version and roll back if the exact new API/UI does not
become healthy. Source checkouts do not enter this updater path. Having the bootstrap
code does not mean a macOS OTA is publicly available: a Mac offer exists only after
its separately governed signed immutable release and signed `latest.json` pointer
have been deliberately verified and promoted.

The downloaded setup folder can then be deleted. This Beta is still installed by a
command-based, non-notarized installer. The Finder `.app` is a locally generated
launcher wrapper rather than a signed/notarized native app distribution. If
Gatekeeper blocks the downloaded installer command on first open, Control-click it
and choose **Open**; the `.command` launcher remains the recovery path.

## Version 0.85.4

Version `0.85.4` is the emergency Windows signed-OTA recovery for the broken
`0.85.2` public offer. The immutable `0.85.2` release remains historical evidence:
unchanged `0.8.0` clients fail safely while preparing it because the runtime payload
intentionally excludes repository-only tests while the old broker still required
`tests/tsconfig.json`. Version `0.85.3` was production-signed as immutable evidence
but deliberately never promoted after the same unchanged-v0.8 broker path remained
unable to prepare it.

`0.85.4` supports that unchanged v0.8 broker through a narrowly bounded legacy
preparation bridge that applies only inside its verified `updates/work/.../source`
runtime context with the exact broker markers and repository tests absent. Current
OTA preparation and curated/manual Windows setup explicitly request runtime-only
TypeScript validation. Runtime validation still checks shared, server, and web
code before the production build, while normal source `npm run typecheck` still
includes `tests/tsconfig.json`.

Signed staging, verification, fail-closed preparation, transactional activation,
health checks, rollback, and stable user-state preservation remain in force.
Windows installs can be offered `0.85.4` only after its exact release evidence is
verified and the signed production `latest.json` pointer is deliberately promoted.
Studio still requires **Download & verify** and then **Install & restart**; it never
silently downloads or installs an update. Curated GitHub recovery packages remain
the recovery path for Windows and Apple Silicon macOS 12.3+. macOS remains a
manual-download path and does not implement the Windows updater. Product and
privacy behavior otherwise remains the accepted 0.85.x behavior.

## Version 0.85.0

Version `0.85.0` brings the accepted work since `0.8.0` into one public release:
project caption appearance editing against the real video, local captioned-MP4
export, native Khmer-safe preview/export layout, compatible local Khmer font
discovery plus **Add font…**, smoother live appearance controls, broader local
performance reuse, playback/grouping fixes, and the first curated Apple Silicon
macOS download. Windows and macOS share the same caption workflow and local-first
data boundary.

The release also carries forward performance-oriented pipeline work such as
reusable normalized/range audio, warm local timing, transcript-independent KFA
acoustic evidence caching, exact timing-result caching, resumable same-job AI
checkpoints, browser-memory waveform reuse, and per-project/history persistence
that avoids rewriting unrelated projects.

It also includes two new privacy-controlled features:

- **Khmer Caption Contributor** — private by default. After explicit opt-in,
  eligible corrections made after joining can queue a bounded short WAV plus the
  generated/corrected wording and timing evidence for a separately governed
  Sthang corpus service. Submitted samples are not called verified until corpus
  QA promotes them.
- **Optional product analytics** — separate explicit consent. Studio sends only
  a fixed allow-list of coarse workflow events/properties to the Sthang-owned
  `analytics.sthang.app` relay. The relay validates that narrow schema again and
  forwards accepted events to Sthang's configured PostHog EU processor. Studio
  contains no browser analytics SDK, replay, or autocapture, and its normal app
  configuration contains no processor endpoint or project ingestion key.

Both Sthang cloud paths remain default-off and fail open for caption work if a
service is unavailable. Their production endpoints are provisioned; no caption
or analytics data is sent through them until the corresponding explicit opt-in.

### Signed updates — Windows public OTA and Apple Silicon bootstrap

The Windows build contains a Studio-native signed updater designed around
the existing `%LOCALAPPDATA%\Sthang Studio\app` installation. It checks at most
once per browser session plus a manual **Check for updates** action, never polls
continuously, and requires separate explicit confirmation before download and
before installation.

The public update origin is `updates.sthang.app`. Release metadata and
immutable version packages are verified with a Studio-only Ed25519 public trust
root, staged before activation, prepared with version-local Node and Python
dependencies, and health-checked after an atomic version switch. Failed or
interrupted activation rolls back to the previous healthy version. Projects,
media, captions, history, correction memory, jobs, exports, compatible caches,
the `.env` fallback, and Windows-protected Gemini key storage remain in the
stable state root.

The production private signing key remains outside the repository behind the
separately deployed signing service. Version 0.8.0 established the updater-capable
bootstrap. Version 0.85.2 became the first promoted public signed Windows offer,
but its runtime preparation fails safely before activation as described above.
Version 0.85.3 was signed as immutable evidence but deliberately never promoted.
Version 0.85.4 is the promoted recovery baseline that superseded the broken
0.85.2 offer. Version 0.85.5 becomes visible to installed Windows clients only
after its exact signed release is verified and `latest.json` is deliberately
promoted.
The curated GitHub Release remains the manual download and recovery path. See
[`docs/OTA-UPDATES.md`](docs/OTA-UPDATES.md) for the protocol, confirmation flow,
and rollback guarantees.

Installed curated Apple Silicon builds use the same explicit two-step user decision
and Studio-only Ed25519 trust model through a distinct
`https://updates.sthang.app/studio/macos-arm64/` namespace. The stable manual
installation remains at `~/Library/Application Support/Sthang Studio/app`; signed
Mac versions prepare under `versions/<version>` with runtime-only Node dependencies
and local timing resources, and an atomic pointer chooses the active version only
after preparation succeeds. A failed health check restores the previous pointer.
The baseline app and Finder launcher remain the manual recovery/bootstrap layer.
No Mac OTA should be described as live merely because this source or bootstrap is
present; the platform-specific signed latest pointer is separate release evidence.

### Khmer Caption Contributor contract

The Contributor program has exactly two caption-data states: **Private** and an
explicit **Khmer Caption Contributor** opt-in. Importing a Studio profile never
copies consent to another installation. Corrections made before joining are not
harvested later.

Eligible examples must trace back to generated wording, contain a material human
text correction after consent, and become approved. Formatting-only changes and
manually-authored starting captions are excluded. The client extracts only a
short mono WAV around that caption and does not send the full video, project
name, filename, local path, topic/context text, unrelated captions, correction
memory, SRT contents, Gemini key, or product-analytics id.

The Sthang intake is a Cloudflare Worker backed by **private R2 + D1**. The
service uses idempotent sample ids, a pseudonymous contributor credential stored
server-side only as a hash, offline retry, separate submitted/verified states,
contributor-wide withdrawal, rejection cleanup, and a 180-day limit for samples
that remain submitted but unverified. The production endpoint is
`contribute.sthang.app`; participation remains explicit opt-in.

See [`docs/KHMER-CAPTION-CONTRIBUTOR.md`](docs/KHMER-CAPTION-CONTRIBUTOR.md) and
[`PRIVACY.md`](PRIVACY.md) for the complete contract, including future model
training and withdrawal limitations.

## Caption appearance and captioned video export

Sthang Studio provides two distinct export workflows:

- **SRT export** — standard portable subtitle text and timing designed for editors like CapCut. SRT carries caption wording and timecodes; visual styling is controlled inside the destination editing application.
- **Captioned video export** — local MP4 render baking the saved project caption appearance directly into the picture. The source media is never overwritten.
- **Reusable output settings (source-only)** — the last accepted video render's resolution, frame rate, quality and advanced encoding settings are remembered locally, and up to 20 named video export presets can be reused across projects. Existing released builds are governed by the verified manifest and release evidence.

### Native preview and export contract

- **Settled native layout parity**: Studio's native caption preview is powered directly by local FFmpeg and libass (`shaping=complex`), generating transparent RGBA PNG frames rather than approximating text layout through browser CSS. Settled native preview and export share the same caption layout and rasterization contract before video encoding; lossy encoding and display scaling may soften pixel edges without changing the intended typography, line layout, alignment, position, or effects. Temporary interactive feedback is described separately below.
- **Motion playback (source-only)**: Settled and paused captions use exact native images. During playback, the browser can composite Fade, Rise, and Soft Pop from the settled native image for a single caption. Native rendering fades fill, outline and shadow separately, so outlined or shadowed text can look noticeably brighter in exact frames than in whole-image compositing during the 80–400 ms transitions. Pausing mid-transition refines to exact pixels and prepares the rest of that transition; if playback outruns the exact frames, the preview blends into the composited image instead of stepping backwards. Overlaps use exact native images and overflow checks still include the authored motion. Export rendering is unchanged.
- **Local rendering operations**: Studio does not upload rendered video frames or the resulting captioned MP4 as part of that rendering process. Caption generation/regeneration has a separate data flow involving normalized audio and related context, as described in the Gemini and Contributor sections.
- **Interactive appearance**: Size and Position can respond immediately by transforming the last matching native caption image while the newest native layout renders. The temporary result is labeled as refining and may differ in wrapping or effects; only the decoded native replacement is the exact layout reference. Other controls retain native pixels without browser re-typesetting. Requests prioritize the visible caption/overlap and coalesce intermediate edits instead of queuing them. Bounded local FFmpeg processes remain warm between requests, with the existing one-shot native renderer as fallback. See [`docs/SMOOTH-CAPTION-PREVIEW.md`](docs/SMOOTH-CAPTION-PREVIEW.md) for the architecture and local validation.
- **Runtime prerequisites**: Captioned-video export and native preview require an FFmpeg build with the native ASS/libass capabilities Studio checks locally (including complex shaping). Studio also detects whether the runtime exposes the alpha-mode metadata used by its preferred preview compositing path and selects the compatible rendering path automatically. If required complex shaping is unavailable, video export is safely blocked with actionable guidance rather than outputting distorted Khmer script. Validated against the exact local builds recorded in the release evidence.
- **Word-safe reflow**: Native layout measures the chosen font and caption width, keeping English words and Khmer linguistic words intact instead of forcing breaks by character count. Manual newlines remain in place. Studio checks native caption paint, including motion and decoration, before preview, video export, and styled ASS handoff. If it extends outside the video, a warning blocks that output: reduce Size, increase Max width, or adjust position. Max width is a wrapping budget, not a clipping boundary. Studio does not automatically shrink words. If native bounds cannot be safely verified within the local resource limits, output is blocked with an explicit warning.
- **Typography and fonts**: Khmer text requires complex shaping. Studio discovers compatible Khmer families already installed on Windows, macOS, or Linux by checking the local font files for Khmer coverage and shaping support. Appearance also provides **Add font…** for creator-selected `.ttf`/`.otf` files; those copies stay in Studio's local state, are not installed into the operating system, and can be removed from **Manage added fonts** without touching system fonts. Studio does not bundle or redistribute a font catalog for this feature. Large local libraries expose clickable matches immediately while the creator types. If the selected family has no Bold face, Studio switches only Weight to Regular, explains the fallback, and leaves the remaining appearance settings unchanged.
- **Temporary working files and cleanup**: Preview and render scratch files in `exports/.working` are temporary, and Studio attempts to remove them when the operation completes, fails, or is invalidated. Persistent preview workers may finish one in-flight frame within a 1-second drain deadline after a browser disconnect and remain warm (retaining only the last requested ASS state) until their 15-second idle timeout, eviction, failure, or project/media/font invalidation. Abnormal process termination or filesystem errors can leave temporary local working files until later cleanup or manual removal.

## Contributor development setup

The following setup is for contributors building from source. It is development
guidance, not the end-user download or release path.

### Install from source on Windows

1. Clone or otherwise check out this repository into a stable folder. Do not run
   it directly from a temporary ZIP-preview location.
2. Double-click `INSTALL-NEW-PC.bat`.
3. The installer checks/installs the reviewed Node 24 runtime, app-private Python
   3.12, FFmpeg, and the Microsoft Visual C++ runtime needed by local timing.
   Python is downloaded from an exact checksum-pinned upstream archive rather
   than relying on an old system Python. Other prerequisites retain their
   per-user installation/reuse paths; Python does not require a user-installed
   interpreter or alter the user's Python PATH.
4. Launch **Sthang Studio** from the desktop shortcut or run `run-windows.bat`.
   After the local services are healthy, Studio opens in the registered default
   Windows browser. Chrome is not required; Microsoft Edge-only Windows
   environments are supported. If a browser cannot be opened automatically, the
   launcher prints the local Studio address so it can be opened manually.
5. Open **Settings → AI connection** and add your own Gemini API key.
6. Upload media, generate captions, review the uncertain parts, and export SRT.

The first local timing setup can download a Khmer alignment model (roughly a few
hundred MB). The local Whisper fallback downloads its selected model only if it
is needed.

### Install from source on Apple Silicon macOS

The source path targets the same **macOS 12.3 Monterey or newer** native Apple
Silicon (`arm64`) boundary as the curated Beta package. Intel Mac support is not
provided. Source checkouts deliberately remain outside the installed signed-update
broker; use the normal Git/source workflow for source development.

1. Clone or check out this repository into a stable folder.
2. Run `bash ./INSTALL-MACOS.sh`. Existing compatible native Node.js, Python 3.12,
   and FFmpeg/ffprobe runtimes may be reused only after the current runtime checks.
   The reviewed Node security floors are 22.23.3 and 24.21.0, subject to the macOS
   version gate; Python must be 3.12.15 or newer within 3.12. When one is missing, setup downloads
   the exact reviewed Apple Silicon runtime, verifies its SHA-256 digest, and keeps
   it under `~/Library/Application Support/Sthang Studio/tools`. Setup does not
   install Homebrew, invoke `sudo`, edit shell startup files, or replace system
   runtimes. See the [macOS compatibility guide](docs/MACOS-COMPATIBILITY.md) for
   the pinned runtime and manual-recovery details.
3. Start Studio with `bash ./run-macos.sh`. After both local services are
   healthy, Studio opens in the registered default macOS browser. Use Safari 17+
   or a maintained browser version compatible with your OS, not Monterey's
   original Safari 15.
4. Open **Settings → AI connection** and add your Gemini API key. macOS builds
   store it in the macOS Keychain; the browser receives only a masked value.
5. Upload media, generate captions, review, and export as on Windows.

macOS runtime state, Studio-managed prerequisite tools and immutable timing
environments are kept under `~/Library/Application Support/Sthang Studio`.
The checkout's `.venv` selects a validated environment with a link; preparing a
replacement preserves the old environment for rollback. Source npm dependencies
stay inside the checkout. Run
`bash ./INSTALL-MACOS.sh` again to repair local source dependencies after changing
the checkout.

Version 0.86 advances the reviewed dependencies and requires compatible Mac
FFmpeg and ffprobe 8.1.3 or newer. The managed fallback uses a checksum-pinned
Sthang build with its complete corresponding source and third-party licenses
published together. Its exact dependency inventory and native acceptance
requirements are documented in
[Reviewed dependency and runtime maintenance](docs/DEPENDENCY-RUNTIME-MAINTENANCE.md).

Monterey and Ventura use a dedicated native-dependency compatibility profile so Whisper
cannot upgrade its ONNX/PyAV runtime to a newer-macOS-only build. macOS 14+ and
Windows retain their separate dependency paths. No chip-name allow-list blocks
later Apple Silicon generations, but each Mac must run a macOS version supported
by that hardware; this does not make new Macs capable of booting Monterey.

### Windows public-release requirements

- Windows 10/11 x64.
- WinGet recommended but not required for the one-click installer.
- Internet access for initial dependency/model setup and Gemini transcription.
- A Gemini Developer API key for AI caption wording.
- Enough local disk space for local timing resources and your media.

Linux contributors may run the source with compatible Node/Python/FFmpeg setups.
Curated public packages target Windows x64 and Apple Silicon macOS. Installed
Windows updaters and the Apple Silicon `0.85.6` bootstrap can check their separate
public update channels. Users on the older manual-only Mac line install the
latest published [Apple Silicon recovery package](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases) once to obtain the Finder launcher and updater.
Every offered platform version requires its own accepted signed release, native
upgrade/rollback evidence, and deliberately promoted platform pointer. The manual
installer also refreshes the stable broker; an OTA payload preserves that broker.

## Local and cloud data flow

Sthang Studio is local-first, but it is **not fully offline** when generating AI
caption wording.

Version 0.85.0 includes the cache, prewarm, resumable-job, Contributor, and
optional analytics behavior described below.

**Local on your computer by default:**

- the Sthang Studio frontend and API (`127.0.0.1`);
- imported media, project state, history, correction memory, caches, proposals,
  jobs, and SRT exports;
- normalized audio and bounded reusable selected-range PCM audio;
- caption timing/alignment;
- a persistent local KFA timing worker while Studio is open, with cached transcript-independent acoustic evidence;
- deterministic exact-transcript timing caches and the faster-whisper timing fallback;
- resumable same-job processing checkpoints;
- decoded Fine Timing waveform/spectrum data in browser memory while the page remains open;
- default-off analytics preferences/identity state and the default-off Contributor
  queue/withdrawal credential.

Studio may begin **local-only** normalization and timing-runtime preparation shortly
after new or replacement media is saved. It does not speculatively upload that
media to Gemini or Sthang before the corresponding user action/consent.

**Sent to Gemini when you generate/regenerate AI wording:**

- the normalized WAV audio needed for the transcription operation;
- relevant topic context, protected vocabulary, accuracy hints, and accepted or
  proposed wording when those are part of the requested pass.

Version 0.86 recommends Gemini 3.8 Flash followed by Gemini 3.6
Flash using the same Gemini API key and the same full Accuracy/topic prompt.
Google's October 8, 2026 update routes `gemini-3.7-flash` to `gemini-3.8-flash`, so
the previous 3.8/3.7 pair no longer provides a distinct fallback. Version 0.86
migrate that legacy default pair and avoid retrying a model through its alias.
Users retaining `0.85.6` can select 3.8 primary and 3.6 fallback manually in
**Settings → AI connection**.
See [Gemini availability and recovery](docs/GEMINI-AVAILABILITY.md).

**Version 0.89 — project AI options:** expand **AI options** in Generate
captions to choose **Automatic**, **Gemini 3.8 Flash**, or **Gemini 3.6 Flash**.
The choice saves for that project and leaves global Settings unchanged. Automatic
uses the configured primary/fallback rules; an explicit choice uses only that
model for new caption generation and regeneration. For an already generated
project, find the same options in **Accuracy** above **Preview full regeneration**.
An accepted job retains its model pair through **Activity → Resume**; choose a
model and start a new generation to use a different pair. See
[project model choice](docs/GENERATION-MODEL-CHOICE.md).

**Development source — Gemini Helium:** Gemini Helium (`gemini-helium`) replaces
Gemini 4 Hydrogen in AI options and AI connection settings. Projects and global
settings that selected Hydrogen use Helium for new jobs. Resume keeps the model
originally assigned to each job. Automatic still defaults to 3.8 Flash with
3.6 Flash as fallback. Studio requests low thinking for supported caption models
and ignores legacy `GEMINI_TRANSCRIPTION_THINKING_LEVEL` overrides. Helium has
not yet been published in a reviewed Studio release.

HTTP 503 indicates temporary service unavailability; an unused daily quota does
not rule it out. HTTP 429 indicates rate limiting. For 429 responses, Studio skips
repeated Retry-After loops on the same model and advances to the configured
fallback. If both context-aware models are unavailable, the job stops safely and
remains resumable instead of automatically degrading to a transcription-only model.

Gemini 3.5 Transcribe remains available only as an experimental/manual compatibility
path. Automatic rescue is disabled by default and requires an explicit development
opt-in. When that experimental path is used, it can preserve protected vocabulary and
a small bounded set of exact names, model identifiers, versions, acronyms, and quoted
terms extracted from Accuracy context as soft recognition hints. The full semantic
topic description is not available to Transcribe and derived hints never authorize
canonical replacement. Khmer-first final transcripts are validated before checkpoint,
cache, local alignment, or project persistence: English-only output and unexpected
Thai/Lao script are rejected, while normal Khmer + Latin/English code-switching and
explicitly protected Thai/Lao terms remain allowed. Studio never transliterates
wrong-script output into Khmer. Regeneration, Alternative, and Deep Verify keep their
context-aware evidence contract and never silently degrade to Transcribe. Leaving the
optional fallback model blank disables automatic model failover.

Repeated listens over the same immutable audio range may reuse one short-lived
Gemini Files API upload instead of uploading duplicate copies. A fresh
Alternative/Deep Verify request is still a fresh model listen; only resuming the
same persisted job may reuse a completed AI candidate when its full signature
still matches.

Sthang Studio requests `store: false` for Gemini transcription interactions,
which opts out of the Interactions API's default state storage. The normalized
WAV is uploaded separately through the Gemini Files API. Studio does not
explicitly delete that remote file after processing. Google currently documents
that Files API uploads are stored for up to 48 hours and that Files API storage
is independent of interaction storage controls. See Google's
[Files API guide](https://ai.google.dev/gemini-api/docs/files),
[zero-data-retention guidance](https://ai.google.dev/gemini-api/docs/zdr), and
[`PRIVACY.md`](PRIVACY.md) for the full data-flow summary.

**Only after separate explicit opt-ins:**

- Khmer Caption Contributor may send the bounded correction sample described
  above to Sthang's private corpus service;
- optional product analytics may send coarse allow-listed workflow events to
  `analytics.sthang.app`, where the Sthang relay validates them before forwarding
  accepted events to the disclosed EU analytics processor.

Those two identities and data flows are intentionally separate.

## API-key handling

On Windows, the recommended **Settings → AI connection** flow stores the Gemini
key using Windows user-protected storage under `%LOCALAPPDATA%\Sthang Studio`.
On Apple Silicon macOS installs and source builds, the same flow stores the key in the macOS
Keychain and keeps settings metadata under `~/Library/Application Support/Sthang Studio`.
The browser receives only a masked key. An `apps/server/.env` key remains
supported as an advanced fallback and is excluded from Git.

Current builds may keep the already-decrypted key/model settings in
process memory briefly to avoid reopening the operating-system credential store
for every AI pass.
Save/Forget actions invalidate that memory immediately; the plaintext key is
never written to an unencrypted cache.

Never commit or publish a real API key.

## Performance architecture

Version 0.85.0 optimizes repeated caption work around a simple rule:
**reuse deterministic prerequisites, never reuse a fresh AI opinion as though it
were new.**

Examples of safe reuse include normalized/range audio, KFA acoustic emissions,
exact transcript+timing results, decoded waveform data, and completed stages of
the same resumable job. New Alternative/Deep Verify jobs still ask Gemini again.
Gemini upload and transcription requests are bounded so a stalled external call
cannot wedge the local processing queue indefinitely. The local timing daemon is
an optimization only; Studio retains its one-shot Python worker/CLI recovery path
for setup, diagnostics, and daemon-transport failure.

Projects and history are stored in atomic per-project files so an autosave no
longer rewrites every project or dozens of full history snapshots. Existing
legacy project/history JSON is preserved while the new representation is
migrated.

### Replacing footage after review (source-only)

In **Tools → Replace media**, choose **Keep reviewed captions** for a visual-only
revision. Studio checks the complete audio and timeline locally before changing
the active source. If otherwise valid audio differs, including volume edits,
added music or sound effects, you can explicitly accept keeping the existing
caption and word times. Alignment with the edited audio is then your
responsibility; Studio keeps an alignment-unverified reminder after reopening.
Overall duration changes, captions beyond the new end, unsafe timestamps and
unreadable or undecodable files remain blocked. Canceling or leaving the warning
unaccepted keeps the original project. Studio never silently starts over or
generates captions.

Successful preservation keeps caption wording, segment/word timings, approvals,
locks, transcript state, and saved appearance. Old-transcript regrouping and
automatic timing cleanup stay blocked after an accepted audio change; manual
timing edits and explicit word-sync/regeneration previews remain available.
Check caption placement again if
the new footage has a different crop or frame shape. **Start over** is a separate,
explicit choice that clears the active captions. Neither choice requests AI work.

A local replacement recovery contains the previous source and project state.
Use the replacement recovery controls to restore it; restoration replaces the
active editing state and requires confirmation. These backups take local disk
space and remain private to the installation. See
[`MEDIA-REPLACEMENT.md`](docs/MEDIA-REPLACEMENT.md)
for the workflow, recovery limits, and source/release boundary. This documentation does not establish availability
in the current public download.

## Development

Measure the production caption list with
`npm run benchmark:caption-list -- data/working/caption-list-new-run`.
See [caption-list benchmark](docs/CAPTION-LIST-BENCHMARK.md) for prerequisites,
raw samples, measured limits, and the distinction from playback/customer metrics.

Measure process-cold server project loading with
`npm run benchmark:project-loading -- data/working/project-loading-new-run`.
See [project-loading decision](docs/PROJECT-LOADING-BENCHMARK.md) for synthetic
workloads, retained results, isolation, limits and the decision to defer lazy loading.

Read [`AGENTS.md`](AGENTS.md) before changing the application. Product and UX
behavior are also documented in [`PRODUCT.md`](PRODUCT.md),
[`DESIGN.md`](DESIGN.md), and [`UX-AUDIT.md`](UX-AUDIT.md).

Typical setup:

```text
npm ci --include=dev
npm run test:public
npm run test:contribution
npm run check:public
npm run test:updater
npm run typecheck
npm run build
npm run dev
```

The explicit `--include=dev` flag keeps the locked build and typecheck toolchain
available even when the local npm configuration would otherwise omit it.

The public-readiness guard requires a complete clone with relevant refs fetched;
it does not fetch them itself. It checks current and historical forbidden paths
and common secret patterns in text. The regression tests use disposable Git
repositories. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for scope limits and commit
email privacy.

For the full Windows local-timing environment:

```text
setup-local-timing-windows.bat
```

The Python worker can be syntax-checked without downloading models:

```text
python -m py_compile local-timing/worker.py
```

### Build the curated Windows release ZIP

On a clean Windows checkout, run:

```text
npm run package:windows
```

The packager reruns public-readiness, typecheck, and production build checks,
requires a clean tracked working tree, packages only the runtime/public-install
payload, and writes the ZIP plus SHA-256 file to ignored `release-artifacts/`.
The resulting archive is the candidate GitHub Release asset; the repository
source ZIP is not.

The release packager requires the packaged README and privacy guidance to match
the current release version and public data-flow truth. Do not weaken that guard
to package a stale or mismatched release.

### Build the curated Apple Silicon macOS release ZIP

On a clean checkout, run:

```text
npm run package:macos
```

The macOS packager reruns the macOS compatibility regressions, public-readiness,
typecheck, and production build checks; requires a clean tracked working tree;
and writes `Sthang-Studio-macOS-Apple-Silicon-v<version>.zip` plus its SHA-256
file under ignored `release-artifacts/`. The archive preserves executable bits
for its `.command`/shell entrypoints and keeps the extracted top level to the
installer, read-me, and one payload folder.

On Windows, `npm run package:ota` creates an **unsigned, local-only** OTA
candidate and protocol metadata under ignored `release-artifacts/`. It does not
sign, upload, publish, deploy, or advance `latest.json`. See
[`docs/OTA-UPDATES.md`](docs/OTA-UPDATES.md) before using the separate release
verification tooling.

Pull requests are expected to pass the repository CI on both Windows and Linux.
The build/typecheck flow also verifies the owner-approved Studio brand assets
byte-for-byte.

## Repository workflow

`main` is the latest accepted Sthang Studio baseline. Development uses focused,
short-lived branches and pull requests. Please avoid committing directly to
`main` for normal feature work.

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for contribution expectations and
[`SECURITY.md`](SECURITY.md) for vulnerability reporting.

## Documentation

- [`PRODUCT.md`](PRODUCT.md) — product purpose and priorities
- [`DESIGN.md`](DESIGN.md) — interface and interaction rules
- [`BRAND.md`](BRAND.md) — approved Sthang Studio identity system
- [`CHANGELOG.md`](CHANGELOG.md) — version history
- [`UX-AUDIT.md`](UX-AUDIT.md): historical UX findings and validation targets
- [`PRIVACY.md`](PRIVACY.md) — local/cloud data flow and key handling
- [`docs/KHMER-CAPTION-CONTRIBUTOR.md`](docs/KHMER-CAPTION-CONTRIBUTOR.md) — v0.8 contributor/corpus privacy and quality contract
- [`infra/contribution-worker/README.md`](infra/contribution-worker/README.md) — Sthang corpus-service provisioning and synthetic validation
- [`infra/analytics-worker/README.md`](infra/analytics-worker/README.md) — Sthang analytics-relay boundary and provisioning
- [`docs/OTA-UPDATES.md`](docs/OTA-UPDATES.md) — signed-update protocol, rollback model, and production gates
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) — dependency/model notices
- [`TRADEMARKS.md`](TRADEMARKS.md) — Sthang name and brand-asset terms

## License and brand

The software is licensed under the [MIT License](LICENSE), except where a file
or third-party component states otherwise.

The **Sthang**, **Sthang Studio**, wordmarks, approved Studio marks, icons, and
other Sthang identity assets are not granted for unrestricted trademark use by
the MIT software license. See [`TRADEMARKS.md`](TRADEMARKS.md).

Third-party libraries, downloaded models, hosted APIs, and external tools such as
FFmpeg remain subject to their own terms. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## Product relationship

Sthang Studio is a Sthang product. Captions is its current Khmer-first
workspace. CapCut is a third-party product; Google/Gemini and PostHog are
third-party services. Their names are used only to describe compatibility or
configured integrations and do not imply sponsorship or endorsement.

---

**Sthang Studio** is developed by Sthang. Product information: https://sthang.app/

## Export freshness in source development

In this development checkout, Activity includes a **Needs attention** filter to
show only failed and interrupted tasks.

Export history compares the latest prepared file of each format with the open
project, including unsaved edits. Activity compares individual new captioned-video
renders with their saved content fingerprints. Earlier exports without receipts
remain unknown. Comparisons that include styling stay unknown until the current
project's saved appearance is reconciled. See [export freshness](docs/EXPORT-FRESHNESS.md). This is source
development and does not establish availability in a published download.
