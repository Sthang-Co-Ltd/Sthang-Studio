# Privacy and data flow

Sthang Studio is designed as a local-first desktop-style workspace served from
your own computer. Caption wording currently uses Google's Gemini service;
caption timing and project editing are handled locally.

The `v0.85.x` Public Beta line includes two separate privacy-controlled Sthang
cloud paths: Khmer Caption Contributor and optional product analytics. Both are
**off by default** and require separate explicit opt-in. Their production services
are provisioned, but neither choice is required for caption generation, review,
editing, saving, or export. Version `0.85.6` does not change these data flows or
consent boundaries. The **v0.86 Mac runtime contract** changes where a missing
local FFmpeg prerequisite is downloaded from; it does not create an additional
media-processing, analytics, or account service. Contributor and analytics
consent boundaries remain unchanged. Availability still requires release approval.

This document describes the behavior of the application itself. It is not a
substitute for the privacy terms of third-party services you choose to use.

## Interface fonts

Studio bundles Khmer OS Battambang, Plus Jakarta Sans and Noto Sans Khmer with the app and loads
them from the local Studio server. Loading the interface sends no font requests
to Google or any other external host. The interface fonts are separate from the
caption font catalog. Caption preview and export use the project's selected
font.

## What stays on your computer

The application runs its frontend and local API on loopback (`127.0.0.1`).
Projects, source media, timing data, caches, and exports persist locally on your
computer unless you explicitly export/share them or explicitly opt into the
Khmer Caption Contributor program described below:

- imported source media and normalized working audio;
- on-demand browser-compatible playback copies, generated locally with FFmpeg from the original upload;
- reusable selected-range PCM WAVs created from that normalized audio;
- caption projects and edits;
- per-caption word intervals, exact wording snapshots, and highlight preferences;
- correction memory and profile data;
- project history, proposals, processing-job metadata, and resumable job checkpoints;
- project-scoped KFA acoustic-emission caches and deterministic local timing-result caches;
- browser-memory waveform/spectrum data and derived min/max waveform peaks while Studio remains open;
- SRT exports and captioned MP4 video exports;
- transient native caption preview frames and render scratch files in `exports/.working`;
- local timing/alignment using KFA, with faster-whisper as a local fallback;
- native caption preview and burned-in video rendering using local FFmpeg and libass.

Performance caches are derived from media already owned by the local project. They
are bounded and are kept under the project's existing cache/runtime locations so
normal project/media invalidation can remove them. Browser waveform caches are
memory-only and disappear when the browser page/process is closed.

The source editor also remembers two numeric pane-size proportions and the order
of three fixed panel identifiers (Preview, Captions, Tool) in this browser's local
storage (`sthang:editor-layout:v2`, with previous `v1` numeric preferences read for
compatibility). This optional layout
preference contains no captions, media, project identifiers or credentials and
is not uploaded. **Reset layout** restores the default proportions and order. Clearing
Studio's site data removes the stored preference. Editing still works if browser
storage is unavailable.

Browser-compatible playback copies stay in the project-scoped local media-preview
cache. Preparation is cancellable, creates no cloud transfer, and does not replace
the source used for caption generation or video export. Media replacement or permanent project removal
invalidates the copy; bounded cache eviction can also remove and later rebuild it.
Current source refreshes the exact open compatible copy's local cache lease with
a HEAD request every 30 seconds; it expires after two minutes without a refresh. This uses only the
existing local preview API and makes no cloud request. Closed/sleeping tabs do
not reserve storage indefinitely. Rebuilds publish a new local file while an
open player keeps its previous copy. In-flight file responses retain their exact
copy until the response closes. Media replacement and permanent removal end
those responses before removing the project cache. Permanent removal also waits
for preview preparation and metadata reads, and blocks new preview access until
cleanup finishes. If Studio cannot finish closing the preview, the project stays
in Recently deleted and can still be restored within its deadline. Previously
completed playback copies and the original remain on disk. Cancellation may
remove unfinished preparation files. If cleanup fails after permanent removal
starts, Studio keeps the project record for retry and disables Restore.

Runtime data lives under the installation's local directories and is excluded
from Git by `.gitignore`.

### Unfinished edits in browser storage (source-only)

Current development source keeps a recovery copy of unfinished caption wording,
caption edges and locks, raw Accuracy description/vocabulary, and caption Appearance in this browser
profile's local storage. Each copy includes project/media identity, a capture time,
and comparison evidence for the fields it restores. Caption/Accuracy copies can
contain saved text and word-timing metadata. Field-specific version 3 records and
their compact version 4 fallback include only
the comparison for each included field: Accuracy-only copies omit caption text
and timing evidence, and caption-only copies omit Accuracy text. Mixed copies
include the comparisons needed for every included field. Existing version 1/2
copies remain readable with their original conservative checks. An appearance-only
copy contains its normalized style settings and saved-look comparison, with no caption/Accuracy
payload or text comparison evidence. It contains no source audio/video or API key. Recovery does
not add a hosted service or upload; guarded recovery saves do not create correction
memory, Contributor candidates, or approval-analytics events.

The compact format retains the same exact comparison and editable values, using
tuples and references to unchanged rows to fit more large drafts within the same
storage budget. It remains unencrypted local JSON and adds no data category or
transfer. Large text or word-timing payloads can still exceed the byte limits.

Copies belong to the Studio browser origin (scheme, host and port), so another
browser/profile/address may not see them. Storage is not encrypted by Studio.
Limits are 1 MiB per copy, 3 MiB in total, ten copies overall and five per project,
counting UTF-16 storage bytes including keys. Concurrent tabs can briefly race the
aggregate admission limits. Valid copies expire after seven days and are removed
when recovery is next inspected or written. A successful save clears that page's
acknowledged copy; explicit discard removes the selected copy. Newer copies from
other tabs are retained. Invalid or unsupported records are ignored, not imported.
Browser-held drafts follow these rules independently of Recently deleted and
permanent project removal.
When several copies exist, the Recovery draft selector previews them without
discarding another copy. Only the selected exact copy is restored, downloaded or
discarded. Returning to earlier caption wording while a save is pending, or after
a submitted save's response is unconfirmed, can still require a comparison copy:
the earlier text alone is not proof that it remains saved.

Browser storage restrictions, quota, private browsing, eviction or clearing site
data can prevent or remove recovery. Studio keeps the active editor usable and
warns when it cannot keep a copy, with **Download edits** available before a save
has failed. Clear Studio's site data to remove all browser
copies, including drafts for projects no longer available. **Download draft** or
**Download edits** explicitly creates a local JSON file containing private caption
and context text and any included appearance settings for manual comparison; normal browser download retention applies.
These files are not automatically shared or imported as trusted caption data.
Recovery is offered after reopening the project; it is not automatically applied.
Explicit Restore of compatible Appearance uses its normal guarded local save.
An already saved appearance is identified without another write, and a different
saved look requires manual comparison. The same retention and storage limits apply.
See [recovery behavior and limits](docs/UNFINISHED-EDIT-RECOVERY.md). This describes
development source, not verified availability in a released package.

### Local upload recovery (source-only)

Current development source identifies each Home upload attempt with an opaque
local project ID. The saved project also retains the selected file's name, size,
media type and modification time to reject mismatched retries. Before submitting,
Studio also keeps a browser-origin reminder containing that opaque ID, the file
details and a capture time. File names may reveal private information. Reminders
contain no media bytes, custom project title, captions, Accuracy context or API key,
and are not added to cloud requests. They are not encrypted by Studio.

The reminder budget is five entries, 4 KiB per entry and 20 KiB in total, counting
UTF-16 key/value bytes. Valid entries expire after seven days and are removed when
next inspected. Concurrent tabs can briefly race aggregate admission limits. Opening
the confirmed result or explicitly forgetting its reminder removes only the exact
stored entry; forgetting does not delete the server's saved project or media.

After reopening the same browser profile/address, Check and Open are deliberate.
Studio never automatically reuploads. The File itself exists only in page memory;
if the saved result cannot be confirmed, retry requires choosing the original file
with matching details and explicitly submitting the same attempt. Storage denial,
quota, private browsing, eviction or cleared site data can prevent recovery. Studio
warns when a reminder cannot be kept and retains the live File while the page stays
open. Clear Studio's site data to remove all reminders. These are development-source
behaviors, not additional verified public-release claims.

### Local media-replacement recovery (source-only)

The reviewed-caption preserving replacement workflow compares the old and new
audio locally with FFmpeg/ffprobe. It does not upload either source or request AI
transcription. Temporary comparison audio is removed after the check. Keeping
reviewed times with different audio requires explicit acceptance tied to the file
and saved project version. The short-lived confirmation is checked locally; the
project stores an acceptance time, prior revision and unverified-alignment flag.
This does not certify alignment or send audio, captions or confirmation data to
a hosted service. Pending confirmation expires and cannot survive a server restart.
Successful replacement retains local recovery snapshots containing the prior
source media,
caption/transcript state, appearance, and history so the creator can explicitly
restore that version. Recovery data remains in ignored project runtime storage;
removing a recovery removes that snapshot and its retained source. When directory
durability cannot be confirmed (including Windows), separate retired History
entries may remain until permanent project removal. Removing one backup removes
that snapshot and its retained source. Permanent project removal also removes the
project's other recovery snapshots and History. These snapshots consume local
disk space.
Accepted edits arriving after media submission can also appear in an editor-session
Copy recovery notice, including exact raw Accuracy description/vocabulary and
caption data bound to the previous source. Copying is explicit; this notice is not
a persisted recovery snapshot and is lost when dismissed or the editor reloads.

### Local word timing and highlighting

In v0.91.0, an explicit Apply can reuse the local acoustic analysis
of the full normalized audio from caption generation or compute it on this
computer. Studio checks each eligible caption against that audio and nearby
saved wording. The project stores a small opt-in to follow later saved caption
edits with the same local processing. Cancel, turning highlighting off, and
Undo stop that follow behavior. The audio, wording, timing evidence and saved
follow choice stay in Studio’s local project state. Apply and follow make no
cloud transfer.

In v0.90.0, turning on **Word highlighting** checks unresolved captions
and syncs words when needed. **Sync remaining** and Fine Timing’s **Sync words**
can also start this work. Studio processes bounded clips from the existing
project audio and current caption wording on this computer. Ready word timings
are saved with the captions and local History. Audio and wording used for this
timing step stay on this computer.

For short captions, word sync may check adjoining captions and their audio on
this computer to distinguish nearby speech. An explicit **Sync words** request
can also use that check to suggest a caption-edge repair. The audio, wording,
and proposed repair stay local.

Spoken-word highlighting uses those intervals in local native preview and
captioned-video rendering. Preview requests travel only over the existing
loopback API. Browser paint caches and local active export snapshots may contain
the per-word track. The generated MP4 contains the visual effect; SRT contains
plain caption text and cue start/end times, without the per-word track.

Per-word tracks and highlight preferences are not added to Gemini, Contributor,
or analytics requests by this feature. Contributor's existing timing evidence
means cue/clip boundaries and the existing source timing/model/version fields;
it does not include these new per-caption word tracks. The existing explicit
consent rules and cloud payload projections remain unchanged.

### Original appearance effects

Look decoration, Glow, Fade, Rise and Soft Pop settings persist with local project
appearance and any creator-saved presets. Replay prepares bounded native image frames over
the existing loopback API; it does not contact CapCut, a template service, Gemini,
Contributor or analytics. No third-party effect library or new asset download is
introduced. Preview frames and scratch use the existing bounded local lifecycle.

Caption-data v2 (Glow/Fade) or v3 (Rise/Soft Pop) can include the chosen effects as
an explicit appearance reference when you download the file. Default-effect files remain compatible with the v1
schema. Styled ASS and rendered MP4 can contain the effects; normal text subtitle
formats do not. This does not change existing consent rules or remote payloads.

### Video export presets and last-used settings

Studio stores the last accepted captioned-video render settings and any named
video output presets in the installation-local creator profile (`data/profile.json`).
These records contain encoding choices, not footage, captions or cloud credentials.
They are included when the creator deliberately exports a profile and can be
restored through profile import. Saving or applying them does not send new data
to Gemini, Contributor, analytics or another external service.

### Per-project Export choices in browser storage (source-only)

Development source optionally remembers one current Export session per project,
bound to its source filename and size, in this browser origin's local storage.
The record contains the project ID, source filename/size, capture time, output
type, normalized video settings, preset identifiers, handoff destination/format
and disclosure state. A source filename can reveal private information. It
contains no caption or Accuracy text, media bytes, appearance, preview images or
credentials, and is not sent to a provider or analytics service.

The budget is 20 valid records, at most 4 KiB of serialized UTF-8 value per record,
with seven-day expiry from the last write. Valid expired records are removed on
read or a later write; a successful write may remove the oldest valid records to
stay within that metadata budget. Invalid records are ignored. Concurrent tabs
can race this limit. Studio adds no encryption. Clearing its browser site data
removes these choices; the installation-local profile presets and Last used are
separate. Storage denial, eviction or cleared data can prevent recall, while the
active page retains its current choices.

Recalling this metadata does not start a render, download, import or cloud request.
Matching media and current capabilities are still checked, and output operations
remain deliberate. These source changes do not establish release availability.

## Editable caption handoff

The editable-file workflow creates local SRT, WebVTT, TTML, styled ASS, projected
caption-data JSON or a ZIP handoff kit only after a download request. Files contain
the caption wording/timing appropriate to the selected format. Caption data can
also contain per-word intervals, review/lock metadata and appearance reference.
It excludes source-media identity/paths, project titles and identifiers, account
credentials, context, transcripts, correction memory and History. ZIP entries are
fixed caption/guide filenames; source media and fonts are never bundled.

Studio does not upload handoff files to editing software or cloud accounts.
Opening a third-party import-help link visits that publisher's website. Choosing
CapCut Web or CapCut project cloud sync is a separate creator action subject to
CapCut's service and privacy terms; it is not an automatic Studio transfer.

Restoring a selected Studio caption-data file uses the local loopback API, previews
before replacement, and creates local History. It restores caption data only,
leaving the source and current appearance unchanged, and does not run the ordinary
correction-memory or Contributor candidate-capture paths. This feature introduces
no analytics event or new automatic category of cloud transfer.

## Local preparation before Generate

After new or replacement media is saved, Studio may begin local-only preparation
shortly afterward: normalizing the audio and warming the local timing runtime.
This is intended to reduce the delay after you later choose Generate or Improve.
This prewarming does **not** upload audio to Gemini or to Sthang's contribution
service. A cloud transcription request still begins only after you explicitly
request caption generation/regeneration. A contribution upload can occur only
after explicit Contributor opt-in plus a later eligible human correction and
approval.

## What is sent to Gemini

When you generate or regenerate AI caption wording, Sthang Studio sends the
normalized WAV audio needed for that operation, plus relevant topic context,
protected vocabulary, accuracy hints, and accepted or proposed wording, directly
to Google using your Gemini API key. The request includes only the details that
are relevant to the requested transcription pass.

When more than one AI listen uses the same immutable audio range, Studio may reuse
the same Gemini Files API upload instead of uploading duplicate copies of that
range. This reduces repeated transfer but does not change the category of data sent
to Google. Model/context/guidance settings are still resolved for each requested
listen, and a new user-requested Alternative/Deep Verify pass remains a new model
request rather than a cached old answer.

If an interrupted processing job is resumed, Studio may reuse a completed Gemini
candidate saved locally for that **same job ID** when its audio, context, guidance,
model settings, API-key fingerprint, vocabulary mode, and thinking configuration
still match. Fresh jobs do not inherit those AI candidate checkpoints.

Sthang Studio requests `store: false` for Gemini transcription interactions.
This opts out of the Interactions API's default state storage, but it does not
control files uploaded through the separate Gemini Files API.

Studio uploads the normalized WAV through the Gemini Files API and does not
explicitly delete that remote file after processing. Google currently documents
that Files API uploads are stored under provider control for up to 48 hours and
that Files API storage is independent of interaction zero-data-retention
controls. As a result, `store: false` does not make Studio's current Gemini flow
a zero-data-footprint workflow. See Google's
[Files API guide](https://ai.google.dev/gemini-api/docs/files) and
[zero-data-retention guidance](https://ai.google.dev/gemini-api/docs/zdr).
Google's Gemini Developer API terms, quotas, and privacy policies also apply.

Sthang Studio does not use Gemini for final local timing alignment. Timing and
project editing remain on-device after the transcript is returned.

## Local video rendering and caption preview

Caption preview, captioned-video rendering, and transparent caption-layer rendering are local operations:

- **Local rendering data boundary**: Rendered video frames, captioned MP4s, and transparent caption-layer MOVs stay on the device during rendering. Caption generation and regeneration have a separate cloud data flow involving normalized audio and relevant context sent to Gemini upon explicit user action, as described in the Gemini section above. Optional Contributor mode also has its separately consented data flow.
- **Local FFmpeg execution**: Transparent preview frames and burned-in video rendering are generated on-device by a local FFmpeg installation exposing libass with complex shaping (`shaping=complex`).
- **Temporary working files and cleanup**: Preview requests generate transient PNG frames and ASS subtitle files in a local working directory (`exports/.working/preview-*`). These scratch files are temporary and Studio attempts to remove them when the operation completes, fails, or is cancelled. Abnormal process termination or filesystem errors can leave temporary local working files until later cleanup or manual removal. Video renders output to `exports/` with temporary working files removed on a best-effort basis upon completion or cancellation.
- **SRT styling boundary**: SRT exports contain only UTF-8 caption text and timing coordinates. Caption appearance styling (colors, fonts, outlines, backgrounds) is purely local project metadata for the on-device renderer and is never embedded in or leaked through SRT files.

### Local creator-added fonts

Current builds can discover compatible Khmer fonts already installed on
the computer and let the creator choose **Add font…** for local `.ttf` or `.otf`
files. A font explicitly added this way is copied into Studio's local runtime
state under `data/fonts/` so preview and captioned-video export can use the exact
selected face. Studio does not upload these font files to Gemini, Contributor,
analytics, or another hosted service as part of font discovery/import/rendering,
and it does not install them into the operating system. Removing an added font
deletes Studio's local copy only; installed system/user fonts are left unchanged.
Studio does not ship a bundled font catalog for this feature.

### Native preview font staging

The responsive native preview may also retain up to two local FFmpeg preview
processes and their last ASS documents in `exports/.working/preview-session-*`.
These documents contain the requested caption state and styling, not source media.
PNG output is streamed through local pipes and returned to the browser, not saved
as session PNG files. Workers expire after 15 seconds idle, are evicted as needed,
and are stopped immediately on project/media invalidation, font-library changes,
or failure. On a client HTTP disconnect, a healthy worker may drain at most one
already-seeded frame for up to 1 second (1000 ms) so it can stay warm for the
next request until its 15-second idle expiry; if that 1-second drain deadline
expires or framing fails, the worker is terminated and its scratch is removed.
Cleanup waits for native process closure before removing scratch and
releasing font leases. Abnormal termination/filesystem errors can leave scratch
for startup cleanup. No preview content or font files are uploaded, added to
analytics or contributed by this rendering optimization. The local server may
also keep up to 512 validated, compressed preview PNG frames in process memory
(capped at 64 MiB across projects, project-scoped and cleared on project/media
invalidation, font-library changes, or server exit) to avoid re-rendering
recently viewed frames. Browser preview images remain memory-only and
project/look-scoped.

The performance work described in `docs/PERFORMANCE-VALIDATION.md` may reuse
copies of already-installed regular/bold font files between local
preview requests. This font-only staging is bounded to four sets and 16 MiB under
`exports/.working/preview-fonts-*`. It contains no caption text, ASS documents,
PNG frames, source audio or video, and is not served to the browser or uploaded.
Active previews keep their font files until native rendering finishes; idle sets
can be evicted, and server startup attempts to remove stale working directories.
Filesystem errors or abnormal termination can leave scratch files for later cleanup.
Per-render caption/frame scratch retains the separate cleanup behavior above.

## Khmer Caption Contributor

Khmer Caption Contributor is **off by default**. It is separate from product
analytics and from Gemini transcription. Importing a Studio profile never carries
Contributor consent onto another installation.

Studio may offer the program after a successful export. Joining is an explicit
choice. Corrections made before joining are not collected retroactively, and
declining does not disable any caption feature or local correction memory.

There is one existing-user migration exception to that post-export timing. When
an installation has durable evidence of pre-v0.8 Studio use and its Contributor
choice is still unset, Studio may show one dismissible startup explanation when
that installation first receives the new Contributor option. The notice exists
because the creator used Studio before this data choice existed. Closing it or
choosing to review the Privacy settings does **not** grant consent: contribution
and analytics remain off/unset until separately chosen. Studio records only a
small installation-local “notice handled” marker so the startup explanation does
not repeat on every launch. If Contributor remains unset, the ordinary post-export
invitation may still appear in a later session. Fresh v0.8 installations do not
receive this migration popup and keep the normal post-export onboarding path.

An eligible sample is created only when a caption can be traced back to generated
wording, receives a material human text correction after consent, and is later
approved. Formatting-only changes and corrections whose starting caption was
manually authored are excluded. Each eligible contribution is limited to:

- a random Contributor id that is not the product-analytics installation id;
- a deterministic sample id used for idempotency/deduplication;
- generated caption wording and final corrected wording;
- caption timing and generated timing/model/Studio-version evidence;
- a mono WAV containing the caption plus about 180 ms of surrounding audio on
  each side, bounded to 16 seconds and 1.2 MB;
- the audio SHA-256.

The client protocol does **not** contribute the full video, project title, source
filename, local filesystem path, unrelated captions, topic/context text,
correction-memory database, SRT content, Gemini API key, or product-analytics
identifier. The Sthang intake Worker also rejects those private fields if they
appear in the payload.

Eligible samples are first queued locally. Network failure never makes caption
editing, Review, saving, generation, or export fail. Studio retries queued work
after new eligible corrections and once at startup; it does not continuously
poll the contribution service.

The production contribution service is Sthang-controlled infrastructure at
`contribute.sthang.app`, using a private Cloudflare R2 bucket for WAV clips and
D1 for correction metadata. A high-entropy local withdrawal token authenticates
the pseudonymous Contributor identity; only a SHA-256 of that token is stored by
the service. The production service passed a synthetic upload → submitted →
verified → contributor-wide withdrawal validation before the v0.8.0 release.
That service validation does not enable contribution unless the creator opts in.

New uploads are `submitted`, not automatically `verified`. Only a separate
corpus-quality decision may promote a sample to `verified`; Studio's verified
counter follows that status. Rejected samples have their private R2 audio removed.
Submitted samples that remain unverified expire after 180 days under the Worker
retention job. Verified source samples may be retained until the Contributor
withdraws or the program is retired.

Turning contribution off stops new candidate creation and removes unsent local
contribution candidates. **Request deletion** additionally asks Sthang to delete
contribution data already sent under that Contributor identity. The service
removes that Contributor's private R2 audio and blanks contributed caption text;
if the service is unavailable, Studio keeps a pending-withdrawal state for retry.
No Sthang account is required for that deletion request.

Contribution data is intended to evaluate, develop, and improve Khmer caption
technology, including preparing verified datasets for future model training. If
a verified sample has already influenced a trained model, deleting the stored
source sample cannot literally rewind an already-trained model; withdrawal
excludes the source sample from retained corpus data and future training/retraining.
This limitation must remain disclosed before production model training begins.

Only enable Contributor mode for media you have the right or permission to share
for this improvement purpose, including where another person's voice is present.
See `docs/KHMER-CAPTION-CONTRIBUTOR.md` for the complete program contract.

## Optional product analytics

Product analytics is a **separate, default-off choice**. Studio does not load a
third-party browser analytics SDK, session replay, or autocapture. When the user
explicitly enables analytics, Studio's local Node server creates a random
analytics installation id and sends only its small allow-listed event payload to
the Sthang-controlled relay at `analytics.sthang.app`.

The relay validates the same fixed event/property vocabulary again before
forwarding an accepted event to Sthang's configured PostHog EU project. The
processor-specific project ingestion key and endpoint are held by the relay,
not shipped in Studio's normal app configuration. The relay requests
`$process_person_profile: false` and `$geoip_disable: true` for forwarded events.
The relay is designed not to intentionally persist Studio event payloads. The
production relay passed a synthetic relay → downstream-ingestion validation
before the v0.8.0 release. Analytics still remains off until explicitly enabled.

Allow-listed events measure coarse workflow milestones such as Studio startup,
project creation, caption generation start/completion/failure, caption approval,
and SRT export. Properties are restricted to Studio/platform version and coarse
buckets such as caption count, duration, processing time, and approval count.

Analytics does **not** send caption/transcript text, audio/video, filenames,
project names, local paths, topic/vocabulary/context text, correction memory,
SRT contents, Gemini keys, Contributor ids, contribution audio, email addresses,
or names. Studio does not deliberately include the creator's IP address as an
event property. However, Cloudflare and PostHog can receive ordinary
infrastructure/HTTPS metadata associated with requests or Worker subrequests;
the relay must not be described as an IP-anonymization guarantee. PostHog's
service terms/privacy policy apply to analytics data processed by PostHog.

Analytics outages are fail-open. Turning analytics off stops new analytics
events and removes the local random analytics identity so a later opt-in starts
with a fresh id. The analytics identity is intentionally separate from Contributor
identity, and the contribution service does not receive it.

## API keys

On Windows, the preferred in-app setup stores the Gemini API key using Windows
user-protected storage (DPAPI) under `%LOCALAPPDATA%\Sthang Studio`. On Apple
Silicon macOS installs and source builds, the same in-app flow stores the key in the macOS Keychain and
keeps settings metadata under `~/Library/Application Support/Sthang Studio`.
The browser receives only a masked representation. An `apps/server/.env`
`GEMINI_API_KEY` remains supported as an advanced fallback and is ignored by Git.

On Windows, recovery from interrupted or failed manual setup can leave a local
backup of `apps/server/.env` under `%LOCALAPPDATA%\Sthang Studio`. If you put a
key in that file, the backup can contain the same plaintext key. Keep recovery
folders private and never attach them to a support request.

To avoid repeatedly reopening the operating-system credential store for every AI
pass, Studio may keep the already-resolved key and model settings in server
process memory for a short period. The plaintext key is not written to an
unencrypted cache or returned to the browser; in-app Save/Forget actions
invalidate that memory cache immediately.

Never commit, paste into issues, or publish a real API key. If a key is exposed,
revoke/rotate it with the provider immediately.

## Managed prerequisite downloads

On Apple Silicon macOS, initial setup first reuses compatible Node.js, Python and
FFmpeg runtimes already present on the Mac. If a prerequisite is missing, setup
downloads its exact checksum-pinned archive into the private Studio tools folder
(`~/Library/Application Support/Sthang Studio/tools`, or the configured local
state root). **Node.js and CPython** remain upstream-hosted downloads. The
published `v0.85.6` Mac FFmpeg fallback used an upstream vendor under an exception
restricted to its exact accepted archive.

For **v0.86**, a missing compatible FFmpeg/ffprobe pair (both native arm64,
version 8.1.3 or newer, with required shaping/encoder capabilities) uses the
separately hosted, checksum-pinned Sthang FFmpeg 8.1.3 tools ZIP from the published
Studio GitHub Release tag `runtime-ffmpeg-8.1.3-macos-arm64-r1`. The reviewed
[FFmpeg support release](https://github.com/Sthang-Co-Ltd/Sthang-Studio/releases/tag/runtime-ffmpeg-8.1.3-macos-arm64-r1)
provides the tools, complete corresponding-source ZIP, third-party license
notices, verified SHA-256 checksums and build receipt. The separate archives are named
`Sthang-Studio-FFmpeg-8.1.3-macOS-arm64-tools.zip` and
`Sthang-Studio-FFmpeg-8.1.3-macOS-arm64-corresponding-source.zip`; the installer
downloads the **tools only**, not their sources. Studio does not compile FFmpeg
from source on the user's Mac, install Homebrew or run `sudo` for this fallback.
Compatible user-provided FFmpeg/ffprobe installations may instead be reused.

These prerequisite requests expose ordinary HTTPS transport metadata such as the
source IP address and request headers to the relevant upstream host or, when
the managed FFmpeg fallback is downloaded, GitHub and its download delivery network.
They do **not** upload projects, captions, source media, local renders or exports,
the Gemini API key, Contributor data, or the analytics identity. Sthang Studio
does not send model inputs to GitHub or start a new telemetry, account-enrollment
or cloud-media processing channel through the FFmpeg replacement. Studio does
not install Homebrew or modify system-wide runtimes for this path.

The v0.86 runtime policy applies minimum security-patch checks before reuse and
adds checksum-pinned app-private CPython provisioning on Windows. The Windows
Python archive is downloaded directly from
Astral's upstream `python-build-standalone` release and kept inside Studio's local
tools folder. Windows also provisions the reviewed private Node.js archive from
nodejs.org when needed, with an exact checksum. These private runtime selections
use process-local paths rather than changing the user's Node/Python PATH, and do
not save download credentials. Python packages are installed from exact version/artifact-hash inventories
for each supported platform. These download requests expose ordinary HTTPS
metadata to their upstream hosts, not project/media content.

The runtime policy explicitly disables ONNX Runtime and Hugging Face telemetry
before initialization. The server sets opt-out environment variables before
starting either persistent or one-shot Python workers; setup/checking paths also
apply the controls. These are independent of the optional Sthang Contributor and
product-analytics choices. Native network verification remains a release gate;
the audit did not establish that older Studio builds transmitted telemetry or
media. See [the maintenance release boundary](docs/DEPENDENCY-RUNTIME-MAINTENANCE.md).

## Downloaded local models

The first local timing setup may download KFA model assets into the user's local
cache. The faster-whisper fallback downloads its selected model when needed.
Those model files are not committed to this repository and remain subject to
their upstream distribution and license terms.

The local timing worker may remain running while Studio is open so the KFA ONNX
session does not need to be loaded for every caption range. faster-whisper remains
lazy and is loaded only when the KFA fallback is actually needed.

## Local project/history storage migration

Current Studio builds may migrate the former monolithic project/history JSON
layout into per-project atomic files to reduce repeated disk I/O. Existing project
data is preserved during migration. Preserved pre-migration backups have their
own lifetime and may still contain project data after permanent removal.

## Update checks (Windows and installed Apple Silicon bootstrap)

The public `0.8.0` Windows bootstrap introduced the Studio public verification key
for the signed updater. The `0.85.2` release became the first deliberately
promoted public signed Windows offer at `updates.sthang.app`, but updater-capable
`0.8.0` clients fail safely while preparing it because that runtime payload lacks
repository-only tests while the old preparation path still required
`tests/tsconfig.json`. The failure happens before active-version activation, so the
previous installed version remains usable. `0.85.3` was production-signed as
immutable evidence but deliberately never promoted after unchanged-v0.8 preparation
still failed. `0.85.4` is the promoted recovery baseline that superseded the
broken offer. `0.85.5` is the previous public Windows offer; `0.85.6` becomes the
current Windows offer only when its own signed release is verified and
`latest.json` is deliberately promoted.
The curated GitHub Release remains the manual download and recovery path. The
public Apple Silicon `0.85.6` package contains a separate `macos-arm64` updater
bootstrap; the older `0.85.5` Mac package does not. Source
checkouts remain outside that installed broker. Bootstrap code does not mean a
Mac OTA is publicly offered until the matching signed platform release and latest
pointer have been deliberately verified and promoted.

A released installed build containing this provisioned public key may make one
update-metadata request per browser session/startup and additional requests only
when you choose **Check for updates**. The request uses the public update URL and
ordinary HTTPS metadata such as the source IP address and request headers. Studio
may disclose the installed version and update channel needed to compare an offer,
but it does not send projects, captions, media, exports, correction memory,
history, the Gemini API key, a license, an enrollment record, D1/device
credentials, or a Sthang analytics identifier to check for an update. The
installed version is compared locally; the public package URL reveals the chosen
public version only after you confirm a download.

Studio downloads a signed update package only after explicit confirmation and
installs it only after a second explicit confirmation. A failed or unavailable
update-service request is non-destructive and does not affect caption work on the
installed version. See `docs/OTA-UPDATES.md` for the protocol and remaining OTA
gates.

## Deleting local data

Because projects and caches are local files, removing an installation does not
necessarily remove data stored elsewhere on the same computer (for example the
OS-protected Gemini key, random analytics identity, or Contributor withdrawal
credential under the Studio state root). Use the application's available
delete/forget/privacy actions and remove local runtime folders deliberately when
you no longer need them.

Moving a project to **Recently deleted** keeps it and its files on this computer.
You can restore it for seven days. Its existing local `/media` URL can still
serve Studio's copy of the source during that time. After the deadline, Studio
permanently removes the project the next time its cleanup runs. It checks at
startup and every six hours while running. **Delete now** starts removal
immediately. If local storage prevents cleanup, Studio keeps the project record
and retries unfinished removal.

Permanent removal covers the project record, Studio's copy of the source media,
caches and playback previews, History and recovery snapshots, proposals, jobs,
unsent Contributor clips, and the project's Correction inbox entries. Studio
keeps a source file if it is shared with another saved project or its ownership
cannot be verified. Exports saved to the exports folder, browser-held drafts,
preserved migration backups, and saved key terms keep their own lifetimes.

Moving a project to Recently deleted discards its unsent Contributor clips.
Already-submitted contributions follow the existing withdrawal process. Use
**Privacy → Request deletion** for contributor-wide remote corpus deletion.

For security reporting, see `SECURITY.md`.

## Local export receipts (source-only)

Source development also keeps bounded local export receipts: one SHA-256 content
fingerprint, format, schema version and preparation timestamp per output format,
under that project's existing local history directory. Receipts contain no copy
of caption text, media, filenames or credentials. New completed video jobs retain
their own content fingerprint in the existing local job history. Permanent project
removal clears the receipt file through the existing History cleanup. These
records are not sent to a provider or analytics service. They compare project
content; they cannot verify where a browser saved a download or identify edits
made to an exported file outside Studio.

Separately, before publishing a verified captioned MP4, development source stores
a publication receipt in that job's existing local history. It includes the job
and project IDs, source filename/size, exact output filename/local download URL,
output dimensions/codecs/duration/size and creation time, a SHA-256 of the output
bytes and the rendered-content fingerprint. Unlike the per-format comparison
receipt above, it includes file identity. The receipt itself contains no caption
or Accuracy text, source-media bytes, video bytes or credentials. Job metadata
already holds the render snapshot while work is resumable; completion removes its
caption snapshot under the existing job lifecycle.

After a restart, Studio streams only that exact locally stored output to verify
size and SHA-256 in the background. This adds no scan for guessed filenames, new
render or external transfer. Matching bytes can recover the same completed job;
a missing file offers explicit Resume, while unreadable or changed output remains
uncertain and requires checking the export folder. These records remain local
within the bounded job history and do not establish availability in a new release.
