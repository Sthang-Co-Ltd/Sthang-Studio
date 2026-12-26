# Fine Timing and spoken-word highlights

Fine Timing is available from Sthang Studio `0.85.5`. Automatic word sync and caption-edge suggestions are available from `0.90.0` on Windows and Apple Silicon macOS.

## Choose the timing you need to change

Open **Fine timing** below the source player. Select a caption in the list or use
**Previous** and **Next**. The waveform focuses around that caption even in a
long recording. **Focus caption**, **Full clip**, and zoom controls switch between
orientation and close editing. Click the audio to move the playhead.

On the development branch, zoom keeps the current playhead in view when it is
inside the visible range. With the waveform focused, press Left or Right to seek
by the selected timing step. Home and End seek to the beginning and end of the
recording. The **View within clip** slider shows the whole recording. Drag the
lime window or focus the slider and use the arrow keys to browse a different
time range while keeping playback and caption edges in place.

**Caption edges** edits when the entire caption appears and disappears.
**Word timing** edits the words inside that caption. These are separate levels:
changing one word does not move the entire sentence, and trimming a sentence does
not stretch its internal word timings.

In the development checkout, the word buttons form a single scrolling row.
With a word focused, use Left or Right to select its neighbor and Home or End
to select the first or last word. Tab moves from that row to **Hear word**
when available, then to the Start and End controls. On the waveform itself,
the arrow keys still seek.

Use the minus and plus buttons to adjust an edge by the displayed step.
Expand **Playhead and nudge step** for the 10, 50 and 100 ms choices and the
actions that set a boundary at the playhead. On a short screen, scroll down
for additional actions. Selecting a word in the docked waveform brings its
timing controls back into view.

## Caption edges and neighboring captions

In the development preview, dragging a caption bar’s **Start** or **End** handle
shows the previewed edge time and signed change, for example
`Start 00:12.330 (−120 ms)`. The readout clears when the edit commits or is cancelled.

Drag the caption bar's left/right handle to change Start/End. Drag its middle or
use **Move earlier / Move later** to shift the caption while preserving its
duration. Owned word timings move by the same amount. A drag previews locally and
commits once on release; **Escape**, pointer cancellation, or lost pointer capture
cancels the unfinished gesture.

The **− / +** controls use the selected **10**, **50**, or **100 ms** step. Start
and End also accept seconds (`12.375`), `m:ss.mmm`, or `h:mm:ss.mmm`, with one to
three fractional digits. **Enter** or blur commits valid input; **Escape** restores
the accepted value. Invalid text stays uncommitted and explains the required
range. **Set to playhead** is available only at a legal position for that edge.
Selecting another caption or word clears the previous selection's unfinished
timestamp draft, including when the two selections have identical times.

Neighbor protection is on by default: moves and trims stop before creating or
increasing an overlap with another caption. Existing overlaps can be repaired
gradually without a surprise jump. No later caption is silently pushed along.

Under **Snapping, playback speed and display**:

- **Allow overlaps** permits an intentional independent overlap or crossing.
  The list/save order remains chronological and the overlap is shown.
- **Move adjoining edge too** makes an edge edit a shared transition: Start also
  changes the previous caption's End, or End also changes the next caption's
  Start. The two outer edges and all other captions stay put. A locked neighbor
  blocks the entire operation; Undo restores both captions together.

Caption intervals retain at least 40 ms and stay inside the source. That is a
technical minimum, not a recommendation for comfortable reading. Trimming across
an owned word marks its timing for review instead of compressing the word.

## Correct one word

Choose **Word timing**, then click a word chip or its bar above the caption bar.
The selected word has its own Start, End, **Hear word**, and movement controls.
Drag its edges to trim or its middle to move; other words and the caption's outer
edges stay in place. Word edits stop at neighboring word intervals and use 10 ms
precision, matching the native subtitle timing grid.

For example, when “I love you” is already synchronized but “very” is late in
“I love you very much”, select **very** and move just that word earlier. Replay
the full caption afterward to check the result.

The word bars represent this caption's editable, owned timings. **Show original
word estimates** optionally exposes older transcript reference marks in Caption
edges mode; those marks are not independently editable and do not move when a
caption is edited. The text printed inside the larger caption bar is a label,
not a spatial map of its words.

## Correct wording and sync it to speech

Correct the caption text first. Punctuation/spacing changes can preserve timing
when the same spoken units are provably retained. A spelling or lexical
replacement may retain a tentative interval with a review marker. Inserting,
deleting, splitting, merging, or ambiguously repeating words does not assign
timings by proportional distribution. Unchanged surrounding words are preserved
only where their correspondence is safe.

Merging overlapping captions preserves their full combined time span and the
retained word intervals. Overlapping word intervals still require review; the
merge does not invent a new speech sequence.

**Sync words** listens locally to the existing caption interval and a small
margin and aligns the exact current wording. In v0.90.0, usable timing
applies automatically and participates in Fine Timing Undo and local
autosave/History. Tentative timing can be previewed, then used as a starting
point for edits or closed. Newer text, word, caption-edge, lock, or media
changes invalidate an in-flight result.

For a short caption with measured words outside its edges, **Sync words** can
check the adjoining captions and suggest a new cut. **Play suggestion** auditions
the proposed edges and highlights against the video. **Apply timing repair**
saves the changed edges and word timings together and clears Review approval
on affected captions. Fine Timing **Undo** restores both. If you close the
preview, you can still edit the caption edges manually.

For manual correction, adjust a tentative word and/or choose **Confirm this
word** after listening. An untimed word has editable local Start/End fields and
an explicit **Apply word timing** action; the offered available gap is not a
claimed alignment. **Set words manually** starts an untimed track when no usable
one exists. A phrase the speaker never said may not align meaningfully; correct
the wording or leave it plain rather than treating generated timestamps as fact.

If neighboring words or the caption edges leave less than 10 ms, the word editor
explains that there is no room and disables the impossible edit. Select a
neighboring word to make space, adjust the caption edges, or use **Sync words**
to try a fresh alignment. Words marked **Needs review** expose that status to
screen readers as well as visually. During a tentative preview, words remain
selectable for inspection and listening. Choose **Use tentative timing** or
**Close preview** to resume editing.

Sync is bounded to one active local word-sync operation and captions no longer
than 60 seconds/2,000 Unicode code points. Active caption processing must finish
first. Canceling the client discards its pending result; already-started local
alignment can finish cleanup before another sync is available.

Khmer word segmentation does not always match a reader's preferred lexical
division. A unit that cannot safely be separated without cutting a grapheme is
kept together. Timing a displayed word/unit does not promise syllable-level
highlighting. Text composition uses a stable edit basis so temporary unfinished
Khmer input does not progressively erase valid surrounding anchors.

The Khmer repetition sign `ៗ` stays with the preceding Khmer word in timing and
caption wrapping. Word sync can use a measured interval for that whole written
unit while retaining the original spelling.

In version 0.86, directly aligned KFA word intervals remain
acoustic anchors even when Khmer display segmentation disagrees. A single
displayed word can use the entire measured KFA interval; splitting one measured
word into several displayed words still creates tentative positions that need
review. In v0.90.0, word sync can ask the local aligner to measure those
displayed words separately. It uses the new intervals when they fit the original
measured span and the surrounding words. When both passes measure a pause
inside one displayed word, Studio can highlight the measured parts separately
and show the base color during the pause. Raw KFA path scores are not read as
ASR confidence for automatic word highlight readiness. If KFA cannot align the wording and faster-whisper supplies
word timestamps instead, captions can still use those times, but their spoken
word highlights remain plain until **Sync words** succeeds or you manually
confirm them. Saved manual corrections are retained as they were.

## Enable spoken-word highlighting

Open **Appearance → Spoken word highlight**, turn it **On**, and choose a color.
The full caption stays visible. Only the currently timed word changes color;
pauses and the interval after the last word use the normal text color. There is
no cumulative fill, bouncing word, or syllable animation in this implementation.

In v0.90.0, Appearance shows how many captions have usable word timing and links
to the first one needing attention. Every spoken span in a caption must be ready
for that caption to highlight. Missing, stale, overlapping, out-of-range,
estimated, or review-needed timings leave the entire caption plain. Correcting
the text therefore cannot silently highlight the wrong old word.

<a id="one-click-apply-unreleased-source"></a>

### One-click Apply in v0.91.0

In Appearance, turning **Word highlighting** on starts Apply. If an existing
project already has highlighting on, choose **Apply to all captions**. Loading
a preset can change the appearance. Apply gives the project permission to check
timing after later caption saves.

Studio reuses local audio preparation and checks eligible captions. Ordinary
Apply saves supported timing in one guarded write after pending edits save.
If more than 5,000 captions need checking or prepared timings exceed the
candidate store’s byte budget, Apply can save in several guarded chunks. Both
paths preserve caption wording, outer timing, Review approvals, and manual word anchors. Supported
individual words light separately, measured groups light together, and words
without usable timing keep their normal color. A group has one measured interval
and needs separate confirmed times for word-by-word SRT or VTT. Standard SRT
keeps the caption text and cue times.

Appearance counts individual, grouped, partial, and plain captions. Choose
**Review remaining** to open the most urgent issue in **Word timing**. Use
**Next timing issue** to move to the next affected caption. **Sync remaining**
retries unlocked captions. If any still need attention and you stay in Appearance,
Studio pauses at the first remaining issue and opens its **Caption edges**.
**Sync words** checks one caption through the same local flow while
the project follows edits. The unarmed Fine Timing workflow still offers the
separately confirmed caption-edge repair described above.

After Apply, Studio waits briefly after a saved wording or cue change, then
checks the affected captions and their neighbors. An armed project can resume
outstanding work when reopened. **Cancel** keeps the selected look and saved
timing. Turning the look off also turns off paint. Both stop automatic sync
until the next Apply.

For a single-write Apply, one click on **Undo** restores the exact tracks
changed by Apply if those tracks still match. It also stops automatic sync.
For a multi-chunk Apply, or if intervening edits prevent Undo, use the
**Before applying word highlights** checkpoints in History.
Automatic timing updates record their own History checkpoint.

### Automatic preparation in v0.90.0

After reviewing the caption wording, turn on **Word highlighting** in
Appearance. Captions with usable timing can highlight immediately. Studio waits
for pending caption edits to save, checks unresolved captions locally, and saves
ready word timings in one guarded write with a History checkpoint. This preserves
Review approvals, caption text and outer boundaries, and manual word timing anchors.

Small overlaps or spill in an existing measured track can be repaired with a
trim of at most 50 ms and a quarter of the word’s duration. Other unresolved
captions get an exact-word local alignment attempt. For the first and last word
of a freshly aligned caption, Studio uses the measured portion inside the
caption. If nearby speech interferes with a short caption, Studio can retry
with a clip bounded by the adjoining captions. It can carry separately
measured words into that retry when the first pass grouped them together.
The timings must agree with the neighboring-context check. Studio may trim
up to 25 ms of measured spill at each caption edge.
Timing that is still uncertain and locked captions stay available
through **Review remaining**.
Use **Next timing issue** to move between exceptions, or **Sync remaining** in
Appearance to retry after an edit.

**Cancel** or turning the effect off during preparation stops future requests
and discards the pending results. An alignment already running can finish
cleanup. **Undo timing changes** reverses the last successful batch while its
caption revisions still match. History preserves earlier checkpoints.

Published builds starting with version 0.86 used **Prepare word highlights**
followed by **Use ready timings** for the project-wide pass.

Native preview and captioned MP4 consume the same word intervals, whole-text
layout, and color states. **SRT has no word-highlight or per-word timing metadata**;
the destination editor controls SRT styling. Export lists any captions that will
remain plain. Per-word tracks and highlight settings remain local and are not
added to Contributor or analytics payloads.

In version 0.86, Studio requests the currently spoken word's
native picture first, then quietly prepares a few subsequent paint states. When
the browser supports video-frame callbacks, the highlight preview follows
decoded video frames instead of depending solely on less frequent editor time
updates. On a fast transition, the old word picture may briefly show a pending
state; it is never labeled exact for the next word. Audio/video playback, timing
and saved caption text stay unchanged. A native FFmpeg/libass renderer still
supplies all caption pixels and the rendered MP4 remains the export authority.

## Listen, undo, and recover

**Replay caption** includes a 120 ms margin on each side. **Hear start / Hear end**
plays 500 ms around a caption edge; **Hear word** uses 120 ms around that word.
**Loop** repeats the chosen audition. Editing, selecting another caption, seeking
through Studio, changing workspace/project/media, or stopping ends that audition.
Speed is under the secondary options. Check the result at normal speed even
when a slower pass helps locate a boundary.

The source player remains visible while timing controls scroll on desktop and
narrow layouts. Timing locks block caption/word edits and sync but preserve
playback. Numeric edits can still work if the waveform preview fails and source
duration is available. Rebuild waveform retries the audio preview independently.

**Undo / Redo** retains up to 50 Fine Timing transactions while the workspace is
open, including word edits, applied sync candidates, and shared edges. It cannot
overwrite intervening text/lock/approval edits. Closing the workspace clears this
local stack; autosave and History remain persistent recovery paths. Text fields
keep their own text undo behavior.

**R** replays the caption. **Alt+Left/Right** moves the selected caption in Caption
edges mode or the selected word in Word timing mode. **Ctrl/Cmd+Z** and
**Ctrl/Cmd+Shift+Z** undo/redo timing outside text fields. These actions do not
enable Review auto-advance or move unrelated captions.

## Validation and public handoff

Relevant checks are `test:fine-timing`, `test:word-timing`, `test:video-export`,
`test:caption-renderer`, `test:browser`, `test:playback-grouping`, `test:performance`,
`typecheck`, and `build`. Automated fixtures use synthetic inputs and no paid AI.
Native tests exercise real Khmer shaping, highlight-state geometry, persistent
preview, and MP4 output. Local sync accuracy still depends on the speech and the
installed timing runtime; a successful fixture is not a universal accuracy claim.

Public impact: released in `0.85.5`. The original proposal
`studio-word-timing-highlights-20260919` extended the earlier Fine Timing work.
See [the public handoff](WORD-HIGHLIGHT-HANDOFF.md) for its affected evidence and
downstream approval history. The `0.85.5` release manifest and release notes now
carry the shipped feature identity while protected services and identity remain
unchanged.
The subsequent [Fine Timing refinement handoff](FINE-TIMING-REFINEMENT-HANDOFF.md)
records selection-state, accessibility, and no-room recovery corrections.

Proposed intake `studio-automatic-word-highlights-20261108` updates the public
workflow and the local processing trigger once a release is verified. The
affected evidence is the README, this guide, and the local word timing section
of PRIVACY.md. Carry the workflow into the HQ documentation impact and
Distribution’s `/studio/` help during their approved synchronization.
