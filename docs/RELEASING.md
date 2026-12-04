# Release Sthang Studio

The release operator runs this sequence from a complete Windows checkout using
the reviewed Node and Python versions, Git, GitHub CLI, PowerShell, and the
locked dependencies from `npm ci`. The GitHub CLI session must be able to view
draft assets and Actions logs. Outward steps also need the corresponding
GitHub and R2 permissions. The production signer accepts control comments from
its registered GitHub operator.

Use one operator for staging through promotion. Nobody may push to `main`
from the start of `build` until both platform pointers have been promoted and
verified. The acting commands require `main` to remain on the release commit.

## Prepare and merge

1. Write `release-notes/vX.Y.Z.txt` as plain ASCII text with at most 40 lines, 240
   characters per line, and 4000 characters total. Add an exact
   `## X.Y.Z` section to `CHANGELOG.md`. Review the README release section
   and include the candidate tag link required by the Windows packager. Keep
   published download and availability claims tied to verified evidence.
2. Commit the tracked notes, changelog, and README changes on the preparation
   branch. Run `npm run release:prepare -- X.Y.Z` from that branch with a clean
   tracked tree. It updates the root and workspace
   versions, their lockfile entries and exact internal dependency pins, and
   the product manifest's source version. It builds from the bumped source
   and regenerates macOS build evidence last. Review all prepared files and
   run the checks in the [public release checklist](PUBLIC-RELEASE-CHECKLIST.md).
   If preparation fails or is interrupted, run `git checkout -- .` from the
   repository root to restore the tracked files from the index.
3. Open the prep PR with the notes, CHANGELOG, README changes and generated
   evidence. After the authorized merge, use its exact commit from
   `origin/main` for the release. Check it out cleanly and install dependencies
   with `npm ci`. Keep the same external work directory for each step. The
   default is `%LOCALAPPDATA%\Sthang Studio Release Work`.

## Build, qualify and publish

Substitute the prepared version in these commands. Each outward step requires
`--yes` and its applicable operator approval.

```powershell
npm run release -- build --version X.Y.Z
npm run release -- draft --version X.Y.Z --yes
npm run release -- accept --version X.Y.Z --yes
npm run release -- stage --version X.Y.Z --yes
npm run release -- sign --version X.Y.Z --yes
npm run release -- publish --version X.Y.Z --yes
npm run release -- promote --version X.Y.Z --yes
npm run release -- status --version X.Y.Z
```

Add `--work-dir <directory>` to each invocation to use a different external
location. Retain the version directory and its build and staging records
through publication.

| Step | Evidence and operator action |
| --- | --- |
| `build` | Runs the current Windows, Windows OTA, and macOS packagers in a clean detached checkout of the accepted commit. Records the four ZIPs, four sidecars, and two unsigned manifests. |
| `draft` | Creates the prerelease draft at the exact commit and verifies its ten assets. The draft is the input for both native acceptance workflows. |
| `accept` | Dispatches the Windows and Apple Silicon workflows with the candidate commit and their exact recovery and OTA digests. Each workflow records those inputs in a dedicated first step before checkout. The tool binds a dispatched run to its attempt and checks the attempt's conclusion and pre-checkout input log. Later gates require success of the latest attempt of the newest matching run, completed before the command starts and before publication if already published. |
| `stage` | Calls the reviewed staging scripts with the exact packages, expected SHA-256 values, and unsigned manifests. Verifies private R2 readback against acceptance and records it. |
| `sign` | Finds or creates the single release issue. Immediately before each signing comment, reads that platform's private R2 ZIP with pinned Wrangler and verifies its size and digest. Verifies the published immutable signed manifest, attestation, OTA ZIP, and signer status. |
| `publish` | Removes the six OTA-only draft assets, rechecks the recovery asset IDs, names, sizes, and digests, and publishes the verified release ID with prerelease status. Downloads and verifies both public recovery ZIPs and their SHA-256 sidecars. |
| `promote` | Verifies the exact published notes and both signed packages against native acceptance before either control comment. Verifies the public latest pointer for each platform against the selected commit's trust root and the exact signed manifest and promotion status. |
| `status` | Reads the requested tag's commit, or falls back to the build record and then `origin/main` before a tag exists. After publication it can recover the build identities from the public recovery ZIPs, their sidecars, and verified signed OTA packages. Releases that predate the input-provenance step show acceptance as unverifiable. The command exits successfully for complete, verified superseded, or explicitly unverifiable gates. Missing, failed, or mismatched gates produce a nonzero exit. Notes differences are informational. Acting steps require verified acceptance. |

Re-run a completed step to verify its evidence. If draft asset upload stops
partway through, inspect the exact draft and reconcile its assets under release
approval before retrying. A publish retry can resume removal of OTA-only assets
after it rechecks the signed offers, acceptance, and the remaining draft assets.
If a signer command times out, the command may still be processing. Re-run
the step to check it. Investigate a signer failure in the release issue before
authorizing another action.

### Signing readback window

The signer resolves `main` when it handles the comment and reads the ZIP at
that commit's staging key. One operator should control staging between the
tool's readback and the signer's read. If `main` moves or either signed
manifest's package size or hash differs from the accepted build, the post-sign
checks stop promotion. Abandon that version and prepare a new one. A future
expected-hash signer command could close the readback window and would require
separate approval.

For the signed update contract and incident recovery, see
[OTA updates](OTA-UPDATES.md).

## Hand off to HQ and Distribution

1. After both latest pointers and the recovery release verify, prepare Studio's
   release and publication evidence under a new change ID. Record the immutable
   tag and commit, recovery assets and hashes, both signed feeds, the native
   acceptance runs, and any separately reviewed Studio metadata revision.
2. Follow the HQ README's Phase 3 intake workflow. For a release that needs
   publication reconciliation, prepare one
   `governance/reconciliations/studio-vX.Y.Z.json` decision and obtain approval
   of its exact SHA-256. Append the matching
   `studioPublicationReconciliations` entry to `governance/intake-policy.json`.
   Run HQ's local check, plan intake, obtain approval for the exact intake
   digest and classes, and apply it.
3. Follow the Distribution README's Phase 2 synchronization workflow. Run
   `hq:plan` with the approved HQ checkout and a new external plan file.
   Review and approve its exact digest and required classes, then run
   `hq:apply` with that plan and digest. Update the approved website and docs
   copy and add the version's `governance/studio-release-copy.json` entry.
   Qualify the site builds, obtain deployment approval, deploy, and verify
   both production `/studio/` routes and recovery links.
