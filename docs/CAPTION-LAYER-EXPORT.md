# Transparent caption layer export

**Status** — Phase 3 source implementation. Public availability depends on the
verified release in [Studio’s product manifest](../.sthang/product-manifest.json).

## Workflow

1. Save the captions and their appearance in a video project. Open **Export →
   Captions file** and choose **Create caption layer**.
2. When the export is ready, download the MOV directly from the card or from
   Activity. An export uses the captions, timings, and appearance reviewed when
   it was queued.
3. Place the source video on the base track in your editor and the MOV on the
   track above it. Align both clips at the same timeline start. Keep the source
   video and its audio on the base track.

The MOV carries the rendered caption pixels, including Khmer shaping, styling,
outlines, and translucent boxes. Caption gaps are transparent. If you need
editable caption text and timings, export a caption file such as SRT.

## File contract

- QuickTime MOV with depth-32 RGBA PNG video samples and straight alpha.
- Constant frame rate at a standard rate selected from the source timing. The
  overlay uses the source display dimensions and spans its video timeline.
- The overlay contains caption pixels and transparency. The editor composites
  it with the source, which can remain HDR. The source's HDR metadata does not
  block caption-layer export because Studio leaves the source picture in place.
- Rendering and publication are local. Activity can recover a completed file
  after a restart when its recorded filename, size, and SHA-256 match.

## Gate 0 editor checks

These results cover the Gate 0 depth-32 PNG-MOV fixtures at 1080p and 4K. Repeat
the import and export checks on the packaged release candidate.

| Editor | Gate 0 finding |
| --- | --- |
| CapCut Desktop 9.9.0.4252 | Passed all seven checks. The caption layer had clean transparent gaps and Khmer outlines. 4K/30 import and playback and H.264 export passed. The sampled translucent box matched the burned-in reference. |
| Premiere Pro 23.6.0 | Passed six of seven reference checks with one sequence-setting difference. Premiere detected straight alpha automatically. Transparency, Khmer shaping, 4K/30 playback, and H.264 export passed. A translucent box appeared lighter with linear compositing enabled. |

In Premiere, if a translucent caption box looks lighter than the Studio
reference, turn off *Composite in Linear Color* in **Sequence Settings** when
matching gamma-space blending is more important than retaining linear
compositing for the sequence.

## Release gates

Verify the packaged build's MOV encoding, alpha interpretation, timeline
alignment, and editor interoperability before publishing compatibility claims.
Measure render performance on representative media before making speed claims.
Prepare the README workflow and a new product-manifest proposal for the release
candidate. Public availability and compatibility claims require verified release
artifacts, approved HQ intake, and Distribution synchronization for the
`/studio/` website and guide. The
[privacy boundary](../PRIVACY.md#local-video-rendering-and-caption-preview) covers
the local overlay output.
