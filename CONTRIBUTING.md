# Contributing to Sthang Studio

Thank you for helping improve Khmer caption creation and review.

## Before changing code

1. Start from the latest `main`.
2. Create a focused branch for one feature or fix.
3. Read `AGENTS.md` first.
4. For product/UI work, also read `PRODUCT.md`, `DESIGN.md`, and `BRAND.md`.
   Consult `UX-AUDIT.md` for relevant historical findings, not current QA status.
5. Inspect the affected implementation before changing it.

Sthang Studio prioritizes Khmer accuracy, timing accuracy, fast review, safe
non-destructive editing, and reliable CapCut-compatible SRT export. Please avoid
large rewrites when a focused fix will do.

## Local development

Windows is the primary supported development environment.

```text
npm ci --include=dev
npm run test:ci:quick
npm run test:public
npm run check:public
npm run typecheck
npm run build
```

Run `npm run test:ci:quick` after editing to check test registration, brand assets,
browser sharding, caption effects and the media clock. Stage new tests first so
Git can see them. The registration check also runs on a fresh checkout with
`node --test tests/ci-coverage.test.mjs`. Keep running the full checks before review.

Use `npm run test:ci:node` for the full Node validation sequence. CI runs the
same two commands separately so that Windows can install fonts during
`test:ci:core`. Keep tests that require real rendering in `test:regressions`
or a native suite after font setup. The core runner builds the shared library
once and groups adjacent test commands with the same Node flags. Add new files
to the individual npm test scripts. The registration check rejects unsupported
commands and missing test files.

Use a complete Git clone with the relevant branches and tags fetched before
running `check:public`. The guard checks current and historical paths, including
deleted files, and common secret patterns in text. It rejects shallow clones and
does not fetch remote refs itself. `test:public` exercises the guard in disposable
repositories without private media or real credentials.

For the local timing environment on Windows, run:

```text
setup-local-timing-windows.bat
```

Start the development app with:

```text
npm run dev
```

The Python timing worker can be syntax-checked without downloading models:

```text
python -m py_compile local-timing/worker.py
```

### Browser tests

Run `npm run test:browser` with an already installed Playwright browser. The test
launcher selects explicit per-run loopback ports and creates fresh project and
credential-storage directories. Use the launcher rather than invoking Playwright
directly; the test configuration requires its ownership information.

Mock and disk-backed fixtures share the same port and random route namespace.
Browser forwarding adds that namespace before transport and rejects redirects,
including requests held by test route handlers.
The native HTTP download fixture uses an absolute, namespaced URL on the
continuously owned mock API listener, a different origin from the frontend.
That fixed attachment endpoint does not
redirect or proxy, and stays bound through download and test-context cleanup. Its
filename and byte assertions cover Chromium's native HTTP attachment path and
`Content-Disposition` filename; they do not
cover relative `/exports` URL resolution through the frontend. A cross-origin
attachment navigation may enter Playwright routing: only this exact URL may
continue to the live owned listener after its ownership is checked again.
Native downloads may bypass routing, so this fixture is not a generic redirect
guard.
The disk fixture waits for its own child process to report a successful listener
and verifies the launch identity before navigation. The frontend also reports
readiness only after its own loopback bind succeeds. Fixture preferences are seeded
only in its fresh local store, without an HTTP setup update. Startup, ownership or
routing failures stop the test; an existing Studio service is never a substitute
for the test server. Do not stop another app or change its settings to make a test
pass. Retain failure evidence and report any isolation failure before continuing.

The strict harness currently runs on Windows and Linux. It stops on macOS until
the test credential store can be isolated from the system Keychain.
Linux state roots use physical `/tmp` so nested evidence or inherited temp paths
cannot overflow Chromium's Unix socket path. Ownership markers, state/vault
containment and isolated child environments still apply; metadata and outcomes
remain in the requested evidence directory.

### Browser timing and coverage

The hosted matrix assigns whole spec files to 15 independent launchers. Each
uses one Playwright worker. The planner uses measured file times and assigns the
median to new files. Each job checks its report against its assignment and
rejects skipped, empty, retried or unexpected results. Keep the matrix indices
consecutive from 1 when changing capacity.

To refresh `config/browser-shard-weights.json`, download every shard's
`browser-results.json` from a successful run. Pass the report paths together to
`node scripts/plan-browser-shards.mjs --update-weights`. Several complete runs
on the same test set give a per-file median. Review the resulting diff and run
`npm run test:browser-shards` before committing it.

For a multi-file selection that includes `tests/browser/media-preview-native.spec.mts`,
the launcher starts generating the three-minute synthetic input after the
isolation checks. Only the finished input is copied into the test project.
The compatible video is still created from an empty preview cache on every run.
Running that spec alone generates the input during setup.

## Pull requests

A good PR:

- explains the user problem and the smallest coherent solution;
- preserves unrelated working behavior;
- includes relevant documentation updates;
- states exactly what was tested and what was not;
- includes screenshots for meaningful visual changes;
- does not include generated caches, local projects, media, API keys, or other
  private data.

The Native captions and browser behavior workflow skips its test jobs only when
every changed path in the PR is a root-level Markdown file, `LICENSE`, a file
under `docs/`, or a file under `release-notes/`. A rename checks both the old
and new paths. Pushes, empty or unavailable PR diffs, a failed classifier job,
and PRs that touch any other path, including workflow files, run the full suite.

Run `npm run test:public`, `npm run check:public`, `npm run typecheck`, and
`npm run build` before requesting review. Brand verification is included in the
normal build/typecheck flow.

Include the public-impact assessment described in `AGENTS.md`. Maintainers
handle any authorized private HQ/website coordination; contributors do not need
access to those repositories.

## UI and copy

### Desktop visual reviews

Lead with an uncropped landscape capture of the affected workflow and a verdict
at that size, even when everything fits. Say whether the primary action is
visible, the text is readable, and anything clips, overlaps or requires scrolling.
Use the workflow's desktop reference. Returning Home uses **1920 × 1080**.
For workflows without a specified size, the [Playwright default](playwright.config.ts)
is **1440 × 1000**. Studio runs in a resizable browser window.

For spacing or resize findings, also check the smallest desktop layout the
workflow supports. Returning Home's [layout test](tests/browser/project-library.spec.mts)
checks the two-column boundary at 801 px wide. The [Khmer editor layout suite](tests/browser/khmer-phase-b-layout.spec.mts)
checks narrow and short desktop windows separately at 1200 × 800 and 1280 × 720.

Label each capture with its viewport in CSS pixels, workflow state, and how it
was captured (for example, Playwright Chromium with fixture projects, or a live
Windows browser). Disclose any desktop size or state you could not verify.
Place mobile evidence after desktop findings unless the request targets mobile.

Routine UI copy should describe what an action does rather than naming internal
providers, models, aligners, runtimes, or fallback architecture. Keep the main
upload → generate → review → export path easy to understand.

Do not modify or recreate the approved Sthang Studio logos. See `BRAND.md`,
`AGENTS.md`, and `TRADEMARKS.md`.

## Khmer-specific changes

For Khmer text processing, avoid English-centric assumptions about spaces and
word boundaries. Explain test media/phrases in a way that lets maintainers
reproduce the issue without requiring private user content.

## Security and privacy

Never commit secrets. Do not attach private source media, project data, history,
or API keys to issues or pull requests. Security vulnerabilities should be
reported according to `SECURITY.md` rather than opened publicly.

The scanner is a limited guard, not a complete security review. It does not
inspect commit email metadata, arbitrary binary contents, GitHub discussions,
Actions logs, or downloaded release assets.

### Commit email privacy

Git author and committer email addresses become public with the commits. If you
want to keep your personal address private, copy your own GitHub no-reply address
from GitHub's email settings and configure it for this clone:

```text
git config --local user.email "YOUR_GITHUB_NOREPLY_ADDRESS"
```

Verify the effective author and committer identity before committing; environment
variables and other tools can override this setting. The local setting does not
follow a fresh clone or change GitHub's web-commit email settings. It also does
not remove addresses or local paths already present in published history.
History rewriting requires a separate maintainer decision.

## Licensing contributions

By submitting a contribution, you agree that your contribution may be licensed
under the repository's MIT software license. This does not grant rights to use
Sthang trademarks or brand assets outside the terms in `TRADEMARKS.md`.
