#!/usr/bin/env python3
"""Manual native Mac release checks; never issues, signs or promotes an OTA offer.

The candidate may be a precisely selected *draft* GitHub release whose commit is
still on a reviewed release branch. Signing and public main acceptance are separate
operations. All actual installer/runtime work runs on native Apple Silicon in an
isolated temporary state root; the runner's HOME is never reassigned.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import pathlib
import platform
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time
import unicodedata
import zipfile


REPOSITORY = "Sthang-Co-Ltd/Sthang-Studio"
BASELINE_VERSION = "0.85.6"
BASELINE_SHA256 = "0b06658ec93da45c652be07da0300e860df8f1bc26ea3807a4a4bf1bb3c0f0bd"
# Advance these together from the verified publication record.
CURRENT_VERSION = "0.91.0"
CURRENT_COMMIT = "b226bf914dd840f53d97e91932cf279095877535"
CURRENT_SHA256 = "6fc381404332064b9f9481c01b14fb41eec0b4816acd4ccbd08aa1f2267a323c"
SCENARIOS = ("clean", "current-manual", "current-ota", "historical-ota")
MAC_SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
HEX40 = re.compile(r"[0-9a-f]{40}\Z")
HEX64 = re.compile(r"[0-9a-f]{64}\Z")
REF = re.compile(r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\Z")
MAX_ARCHIVE_BYTES = 16 * 1024 * 1024
MAX_EXPANDED_BYTES = 100 * 1024 * 1024
PROJECT_ROOT = pathlib.Path(__file__).resolve().parents[2]
NATIVE_HELPER = PROJECT_ROOT / "scripts/ci/macos-ota-acceptance.mjs"
PAYLOAD_PATHS = (
    "apps", "packages", "local-timing", "scripts", "config",
    "docs/MACOS-COMPATIBILITY.md", "docs/OTA-UPDATES.md", ".sthang",
    ".env.example", "package.json", "package-lock.json", "INSTALL-MACOS.sh",
    "setup-local-timing-macos.sh", "run-macos.sh", "README.md", "LICENSE",
    "PRIVACY.md", "SECURITY.md", "SUPPORT.md", "THIRD_PARTY_NOTICES.md",
    "TRADEMARKS.md",
)
DERIVED_ROOTS = ("apps/server/dist/", "apps/web/dist/", "packages/shared/dist/")
FORBIDDEN_PARTS = frozenset((
    "data", "uploads", "exports", "tools", "node_modules", ".venv",
    ".timing-envs", "versions", "updates", "release-artifacts",
))


class AcceptanceFailure(Exception):
    """A fail-closed acceptance check with a safe, bounded diagnostic."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise AcceptanceFailure(message)


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def file_digest(path: pathlib.Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as reader:
        for part in iter(lambda: reader.read(1024 * 1024), b""):
            hasher.update(part)
    return hasher.hexdigest()


def git(*args: str, binary: bool = False):
    process = subprocess.run(
        ["git", *args], cwd=PROJECT_ROOT, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, check=False, timeout=75,
    )
    require(process.returncode == 0, "Could not verify the selected Git source.")
    return process.stdout if binary else process.stdout.decode("utf-8").strip()


def command_json(args: list[str]) -> list[dict]:
    process = subprocess.run(
        args, cwd=PROJECT_ROOT, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, check=False, timeout=60,
    )
    require(process.returncode == 0, "Could not retrieve the selected GitHub release metadata.")
    try:
        value = json.loads(process.stdout)
    except (ValueError, UnicodeError) as error:
        raise AcceptanceFailure("GitHub release metadata was not valid JSON.") from error
    require(isinstance(value, list) and len(value) <= 100
            and all(isinstance(item, dict) for item in value),
            "GitHub's first 100 releases have an unexpected response shape.")
    return value


def release_metadata(releases: list[dict], tag: str) -> dict:
    # GET /releases/tags/{tag} can return 404 for an existing draft.
    # The authenticated bounded list includes drafts with contents:write.
    matches = [item for item in releases if item.get("tag_name") == tag]
    require(len(matches) == 1,
            "Exact release tag is missing or duplicated in the first 100 releases.")
    release = matches[0]
    require(type(release.get("draft")) is bool, "Release draft status is missing.")
    return release


def resolve_release_source(release: dict, expected_commit: str) -> str:
    """A draft can have no tag ref yet; bind its selected target branch instead."""
    branch = str(release.get("target_commitish", ""))
    require(bool(HEX40.fullmatch(expected_commit)), "Candidate commit must be a full lowercase SHA.")
    if HEX40.fullmatch(branch):
        require(branch == expected_commit, "Draft release targets a different commit.")
    else:
        require(bool(REF.fullmatch(branch)) and ".." not in branch.split("/"),
                "Draft release target is not a safe, explicit branch.")
        remote = git("ls-remote", "--heads", "origin", f"refs/heads/{branch}")
        matched = re.fullmatch(r"([0-9a-f]{40})\trefs/heads/[^\s]+", remote)
        require(matched is not None and matched.group(1) == expected_commit,
                "Selected draft release branch does not resolve to candidate commit.")
    # A published tag, if one exists, must also point to the reviewed commit.
    tagged = subprocess.run(
        ["git", "ls-remote", "--tags", "--refs", "origin", f"refs/tags/{release['tag_name']}"],
        cwd=PROJECT_ROOT, capture_output=True, check=False, timeout=75,
    )
    require(tagged.returncode == 0, "Could not check the selected release tag.")
    tag_ref = tagged.stdout.decode("ascii").strip()
    if tag_ref:
        require(bool(re.fullmatch(r"[0-9a-f]{40}\trefs/tags/[^\s]+", tag_ref)),
                "The selected release tag ref is invalid.")
        tag_commit = (
            git("rev-parse", f"refs/tags/{release['tag_name']}^{{commit}}")
            if git_ref_exists(f"refs/tags/{release['tag_name']}") else ""
        )
        if not tag_commit:
            tag_commit = git("ls-remote", "--tags", "origin", f"refs/tags/{release['tag_name']}^{{}}")
            tag_commit = tag_commit.split("\t")[0] if tag_commit else tag_ref.split("\t")[0]
        require(tag_commit == expected_commit, "Published candidate tag points to a different commit.")
    # A reviewed release branch need not yet have merged into accepted main.
    present = subprocess.run(["git", "cat-file", "-e", f"{expected_commit}^{{commit}}"],
                             cwd=PROJECT_ROOT, capture_output=True, check=False)
    if present.returncode != 0:
        git("fetch", "--no-tags", "origin", expected_commit)
    require(git("rev-parse", expected_commit) == expected_commit,
            "Exact candidate source commit is unavailable.")
    return git("rev-parse", f"{expected_commit}^{{tree}}")


def git_ref_exists(ref: str) -> bool:
    return subprocess.run(
        ["git", "show-ref", "--verify", "--quiet", ref],
        cwd=PROJECT_ROOT, capture_output=True, check=False,
    ).returncode == 0


def asset_metadata(release: dict, name: str, expected_sha: str | None = None) -> None:
    found = [asset for asset in release.get("assets", []) if asset.get("name") == name]
    require(len(found) == 1, "The selected release lacks a unique required asset.")
    require(found[0].get("state") == "uploaded", "A selected release asset is not uploaded.")
    size = found[0].get("size")
    require(isinstance(size, int) and 0 < size <= MAX_ARCHIVE_BYTES,
            "A selected release asset exceeds the acceptance size bound.")
    if expected_sha:
        require(found[0].get("digest") == "sha256:" + expected_sha,
                "GitHub's asset digest does not match the reviewed SHA-256.")


def fetch_asset(tag: str, name: str, destination: pathlib.Path) -> pathlib.Path:
    destination.mkdir(parents=True, exist_ok=True)
    response = subprocess.run(
        ["gh", "release", "download", tag, "--repo", REPOSITORY,
         "--pattern", name, "--dir", str(destination)],
        cwd=PROJECT_ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        check=False, timeout=180,
    )
    require(response.returncode == 0, "Could not download an exact selected release asset.")
    file = destination / name
    require(file.is_file() and 0 < file.stat().st_size <= MAX_ARCHIVE_BYTES,
            "Downloaded release asset was missing or oversized.")
    return file


def checksum_asset(path: pathlib.Path, target_name: str, expected_sha: str) -> None:
    try:
        text = path.read_text("ascii").strip()
    except (UnicodeError, OSError) as error:
        raise AcceptanceFailure("Release checksum asset is unreadable.") from error
    require(text == f"{expected_sha}  {target_name}",
            "Release checksum asset did not match the reviewed package.")


def archive_path(raw: str) -> str:
    require(raw and len(raw) <= 512 and "\x00" not in raw and "\\" not in raw
            and not raw.startswith("/"), "Release archive contains an unsafe path.")
    parts = raw.rstrip("/").split("/")
    require(all(part and part not in (".", "..") and ":" not in part
                and not part.endswith((" ", ".")) for part in parts),
            "Release archive contains an unsafe path segment.")
    folded = [part.casefold() for part in parts]
    require(not any(part in FORBIDDEN_PARTS or part == ".env"
                    or part.startswith((".venv.rollback-", ".venv.pending-"))
                    for part in folded), "Release archive contains protected runtime state.")
    return "/".join(parts)


def zip_entries(path_or_bytes: pathlib.Path | bytes) -> dict[str, tuple[bytes, int]]:
    source = io.BytesIO(path_or_bytes) if isinstance(path_or_bytes, bytes) else path_or_bytes
    entries: dict[str, tuple[bytes, int]] = {}
    seen: set[str] = set()
    total = 0
    try:
        with zipfile.ZipFile(source) as archive:
            require(0 < len(archive.infolist()) <= 20_000, "Archive entry count is invalid.")
            for info in archive.infolist():
                name = archive_path(info.filename)
                collision = unicodedata.normalize("NFC", name).casefold()
                require(collision not in seen, "Release archive contains duplicate/colliding paths.")
                seen.add(collision)
                require(not (info.flag_bits & 1), "Release archive contains an encrypted file.")
                mode = info.external_attr >> 16
                kind = stat.S_IFMT(mode)
                require(kind in (0, stat.S_IFREG, stat.S_IFDIR),
                        "Release archive contains a link or a special file.")
                if info.is_dir():
                    continue
                total += info.file_size
                require(total <= MAX_EXPANDED_BYTES, "Release archive expands beyond the accepted limit.")
                content = archive.read(info)  # CRC/deflate verified before extraction.
                require(len(content) == info.file_size, "Release archive contains a short file.")
                entries[name] = (content, mode)
    except (zipfile.BadZipFile, RuntimeError, OSError, EOFError) as error:
        raise AcceptanceFailure("Release archive could not be read safely.") from error
    require(bool(entries), "Release archive has no regular files.")
    return entries


def extract_verified(entries: dict[str, tuple[bytes, int]], root: pathlib.Path) -> None:
    require(not root.exists(), "Verified extraction target already exists.")
    root.mkdir(parents=True)
    for name, (content, mode) in entries.items():
        file = root.joinpath(*name.split("/"))
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.open("xb") as stream:
            stream.write(content)
        file.chmod(0o755 if mode & 0o111 else 0o644)


def payload_entries(recovery: dict[str, tuple[bytes, int]], version: str) -> dict[str, tuple[bytes, int]]:
    prefix = f"Sthang Studio {version}/"
    inner = prefix + "Sthang Studio Files/"
    require(all(name.startswith(prefix) for name in recovery),
            "Recovery ZIP has files outside its expected version directory.")
    roots = {name[len(prefix):].split("/")[0] for name in recovery}
    require(roots == {"Install Sthang Studio.command", "Read Me.txt", "Sthang Studio Files"},
            "Recovery ZIP does not have the reviewed three-item handoff.")
    installer = recovery.get(prefix + "Install Sthang Studio.command")
    require(installer is not None and installer[1] & 0o111 == 0o111,
            "Recovery ZIP installer is absent or not executable.")
    readme = recovery.get(prefix + "Read Me.txt")
    require(readme is not None and f"Version {version}" in readme[0].decode("utf-8-sig"),
            "Recovery ZIP version handoff is invalid.")
    return {name[len(inner):]: value for name, value in recovery.items() if name.startswith(inner)}


def validate_source_evidence(
    version: str, commit: str, tree: str, candidate: dict[str, tuple[bytes, int]],
    recovery_payload: dict[str, tuple[bytes, int]], unsigned: dict,
) -> None:
    source_archive = git("archive", "--format=zip", commit, "--", *PAYLOAD_PATHS, binary=True)
    source = zip_entries(source_archive)
    require(unsigned.get("schemaVersion") == 2 and unsigned.get("product") == "sthang-studio"
            and unsigned.get("platform") == "macos-arm64" and unsigned.get("version") == version,
            "Unsigned manifest has incorrect Mac release identity.")
    identity = unsigned.get("source", {})
    require(identity.get("commit") == commit and identity.get("tree") == tree,
            "Unsigned OTA source commit/tree differs from reviewed source.")
    require(unsigned.get("compatibility", {}).get("arch") == "arm64"
            and unsigned.get("compatibility", {}).get("minMacos") == "12.3"
            and unsigned.get("setup", {}).get("strategy") == "macos-curated-runtime",
            "Unsigned OTA compatibility/setup does not match the reviewed Mac contract.")
    require(candidate.keys() == recovery_payload.keys(),
            "Mac recovery and OTA package file sets differ.")
    for name, (content, _) in candidate.items():
        require(recovery_payload[name][0] == content,
                "Mac recovery and OTA payload bytes differ.")
    for name, (source_bytes, _) in source.items():
        expected = source_bytes.replace(b"\r\n", b"\n") if name.endswith((".sh", ".command")) else source_bytes
        require(name in candidate and candidate[name][0] == expected,
                "Candidate payload source differs from exact selected Git commit.")
    generated = {".sthang/macos-curated-runtime", ".sthang/macos-derived-runtime.json"}
    evidence_bytes = candidate.get(".sthang/macos-release-build.json", (b"", 0))[0]
    derived_bytes = candidate.get(".sthang/macos-derived-runtime.json", (b"", 0))[0]
    lock_bytes = candidate.get("package-lock.json", (b"", 0))[0]
    require(candidate.get(".sthang/macos-curated-runtime", (b"", 0))[0].strip() == b"production-runtime-v1",
            "The curated runtime marker is invalid.")
    try:
        evidence = json.loads(evidence_bytes)
        derived = json.loads(derived_bytes)
    except (ValueError, UnicodeError) as error:
        raise AcceptanceFailure("Candidate derived build evidence is invalid.") from error
    lock_hash = digest(lock_bytes)
    require(evidence.get("schemaVersion") == 1 and evidence.get("packageLockSha256") == lock_hash
            and derived.get("schemaVersion") == 2 and derived.get("packageLockSha256") == lock_hash,
            "Candidate build evidence does not bind the locked npm dependency graph.")
    require(derived.get("sourceCommit") == commit and derived.get("sourceTree") == tree
            and derived.get("buildEvidenceSha256") == digest(evidence_bytes),
            "Candidate derived-runtime provenance does not match its source.")
    require(identity.get("buildEvidenceSha256") == digest(evidence_bytes)
            and identity.get("derivedRuntimeManifestSha256") == digest(derived_bytes)
            and unsigned.get("setup", {}).get("packageLockSha256") == lock_hash,
            "Unsigned manifest provenance does not match source-owned evidence.")
    files = evidence.get("files")
    require(isinstance(files, list) and bool(files) and files == derived.get("files"),
            "Derived runtime differs from committed source-owned build evidence.")
    generated.update(record.get("path", "") for record in files if isinstance(record, dict))
    require(candidate.keys() == source.keys() | generated,
            "Candidate archive has unexpected or missing source/derived files.")
    for record in files:
        require(isinstance(record, dict) and set(record) == {"path", "size", "sha256"},
                "Malformed source-owned derived file record.")
        name = record["path"]
        require(isinstance(name, str) and name.startswith(DERIVED_ROOTS) and name in candidate
                and record["size"] == len(candidate[name][0])
                and record["sha256"] == digest(candidate[name][0]),
                "Derived production build bytes differ from committed source evidence.")
    for record in unsigned.get("setup", {}).get("pythonFiles", []):
        require(isinstance(record, dict) and re.fullmatch(r"local-timing/requirements(?:-[a-z0-9-]+)?\.txt", str(record.get("path", ""))),
                "Unsigned Python dependency input path is invalid.")
        name = record["path"]
        require(name in candidate and record.get("sha256") == digest(candidate[name][0]),
                "Unsigned Python dependency input does not match package.")
    require(candidate["package.json"][0] and json.loads(candidate["package.json"][0]).get("version") == version,
            "Candidate package version differs from reviewed release.")


def sanitized_failure_tail(log: pathlib.Path, work: pathlib.Path,
                           env: dict[str, str]) -> str:
    """Expose actionable native errors without printing raw logs or credentials."""
    raw = log.read_bytes()[-8192:].decode("utf-8", errors="replace")
    replacements = [
        (str(pathlib.Path.home()), "[runner-home]"),
        (env.get("STHANG_STUDIO_STATE_ROOT", ""), "[isolated-state]"),
        (str(work), "[runner-temp]"),
    ]
    safe: list[str] = []
    for item in raw.splitlines()[-30:]:
        # An entire credential-bearing diagnostic must be hidden, not merely
        # partially masked; runtime scripts must not expose env values.
        if re.search(
            r"(?i)(?:authorization|bearer|password|secret|api[_ -]?key|"
            r"(?:access|github|gh)[-_ ]?token|\btoken\s*[:=]|"
            r"gh[pousr]_[A-Za-z0-9]|github_pat_|AIza[0-9A-Za-z])",
            item,
        ):
            safe.append("[credential-bearing diagnostic redacted]")
            continue
        line = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", item)
        line = re.sub(r"(?i)\b(?:https?|ftp)://[^\s'\"<>]+", "[external-url]", line)
        for path, placeholder in replacements:
            if path:
                line = line.replace(path, placeholder)
        safe.append(line[:240])
    return "\n".join(safe)[-4096:]


def run_logged(label: str, command: list[str], work: pathlib.Path, *,
               env: dict[str, str], cwd: pathlib.Path | None = None,
               timeout: int = 900, must_fail: bool = False,
               press_return: bool = False) -> None:
    log = work / f"command-{label}.log"
    with log.open("wb") as stream:
        try:
            result = subprocess.run(
                command, cwd=cwd or PROJECT_ROOT, env=env,
                stdin=None if press_return else subprocess.DEVNULL,
                input=b"\n" if press_return else None,
                stdout=stream, stderr=subprocess.STDOUT, check=False, timeout=timeout,
            )
        except subprocess.TimeoutExpired as error:
            raise AcceptanceFailure(f"{label} exceeded its bounded runtime.") from error
    okay = result.returncode != 0 if must_fail else result.returncode == 0
    if not okay:
        print(
            f"Sanitized {label} diagnostic (last 30 lines, bounded):\n"
            f"{sanitized_failure_tail(log, work, env)}",
            file=sys.stderr,
        )
    require(okay, f"{label} returned an unexpected exit status ({result.returncode}); "
                  "raw process output remains in isolated runner storage only.")


def application_environment(harness: dict[str, str]) -> dict[str, str]:
    """Keep harness binaries out of the clean installer and every clean launch."""
    child = dict(harness)
    if child["STUDIO_MACOS_SCENARIO"] == "clean":
        child["PATH"] = MAC_SYSTEM_PATH
    return child


def install_recovery(extraction: pathlib.Path, version: str, work: pathlib.Path,
                     env: dict[str, str]) -> None:
    installer = extraction / f"Sthang Studio {version}" / "Install Sthang Studio.command"
    require(installer.is_file() and os.access(installer, os.X_OK),
            "The downloaded Mac installer is not executable.")
    run_logged("installer-" + version, [str(installer)], work, env=application_environment(env), cwd=installer.parent,
               timeout=1200, press_return=True)
    # The extraction is disposable. Make it unavailable before any startup.
    require(extraction.resolve(strict=True).parent == work and not extraction.is_symlink(),
            "Unexpected extraction path.")
    extraction.rename(work / ("discarded-" + version))
    require(not extraction.exists(), "The original Mac download path is still present.")
    for relative in ("Sthang Studio.command", "Sthang Studio.app/Contents/MacOS/Sthang Studio"):
        launcher = pathlib.Path.home() / "Applications" / relative
        require(launcher.is_file() and not launcher.is_symlink() and os.access(launcher, os.X_OK),
                "A generated Mac launcher is missing or not executable.")


def state_sentinels(state: pathlib.Path) -> dict[pathlib.Path, bytes]:
    records = {
        state / "data/ci-mac-project.json": b'{"project":"ci-placeholder"}\n',
        state / "uploads/ci-media-placeholder.txt": b"ci synthetic media placeholder\n",
        state / "exports/ci-export-placeholder.txt": b"ci synthetic export placeholder\n",
        state / "history/ci-history-placeholder.txt": b"ci synthetic history placeholder\n",
        state / "apps-data/ci-settings-placeholder.txt": b"ci synthetic settings placeholder\n",
        # The current API exposes this harmless non-default setting in health.
        # Verify both the byte preservation and that the installed app reads it.
        state / "app/apps/server/.env": b"STHANG_CI_PLACEHOLDER=preserve-this-ci-only-value\nGEMINI_MAX_RETRIES=4\n",
    }
    for file, contents in records.items():
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(contents)
    return records


def confirm_state(records: dict[pathlib.Path, bytes]) -> None:
    require(all(file.is_file() and file.read_bytes() == content for file, content in records.items()),
            "Mac manual upgrade lost or modified protected synthetic state.")


def installed_version(app: pathlib.Path) -> str:
    try:
        return str(json.loads((app / "package.json").read_text("utf-8"))["version"])
    except (OSError, KeyError, ValueError) as error:
        raise AcceptanceFailure("Installed Mac application version is missing.") from error


def require_python_root(env: dict[str, str], actual: pathlib.Path, existing: pathlib.Path) -> None:
    # The product also checks absolute framework and MacPorts locations.
    # A runner with compatible Python there cannot prove private provisioning.
    if env["STUDIO_MACOS_SCENARIO"] == "clean":
        private = pathlib.Path(env["STHANG_STUDIO_STATE_ROOT"]) / "tools/macos-arm64/python-3.12.15-20261003"
        require(env["PATH"] == MAC_SYSTEM_PATH and actual == private and actual != existing,
                "Clean setup did not provision its own Python. Check for an existing native framework or MacPorts Python.")
    else:
        require(actual == existing, "Upgrade setup did not reuse the reviewed Python already on PATH.")


def installed_python_version(app: pathlib.Path, version: str, env: dict[str, str]) -> str:
    process = subprocess.run(
        [str(app / ".venv/bin/python"), "-I", "-B", "-c",
         'import os,platform,sys; print(".".join(map(str,sys.version_info[:3]))+" "+platform.machine()); '
         'print(os.path.realpath(sys.base_prefix))'],
        cwd=app, env=env, capture_output=True, check=False, timeout=15,
    )
    require(process.returncode == 0, "Installed native timing Python did not execute.")
    lines = process.stdout.decode("utf-8").splitlines()
    require(len(lines) == 2, "Native timing Python did not identify its base installation.")
    result, prefix = lines
    require_python_root(env, pathlib.Path(prefix), pathlib.Path(sys.base_prefix).resolve(strict=True))
    match = re.fullmatch(r"3\.12\.(\d+) arm64", result)
    # The genuine v0.85.6 release pins 3.12.14, while the candidate
    # raises the supported floor to 3.12.15. The runner's
    # modern bootstrap can also supply 3.12.15 to the old installer.
    minimum_patch = 14 if version == BASELINE_VERSION else 15
    require(match is not None and int(match.group(1)) >= minimum_patch,
            f"Installed {version} timing environment is not native Python 3.12.{minimum_patch}+.")
    return result.split()[0]


def installed_ffmpeg_version(app: pathlib.Path, env: dict[str, str]) -> str:
    script = r'''
set -euo pipefail
ROOT="$1"
source "$ROOT/scripts/macos-common.sh"
studio_macos_host
studio_macos_select_ffmpeg
printf '%s\n' "$STUDIO_FFMPEG_PATH"
version_output="$("$STUDIO_FFMPEG_PATH" -version)"
printf '%s\n' "$version_output" | /usr/bin/sed -n '1p'
'''
    process = subprocess.run(
        ["/bin/bash", "-c", script, "macos-acceptance", str(app)],
        cwd=app, env=env, capture_output=True, check=False, timeout=30,
    )
    require(process.returncode == 0, "Could not identify tested native FFmpeg build.")
    lines = process.stdout.decode("utf-8", errors="replace").splitlines()
    require(len(lines) == 2, "Native FFmpeg selection did not report one executable and version.")
    declared = re.search(
        r'^STUDIO_MANAGED_FFMPEG_VERSION="([A-Za-z0-9.+_-]{1,60})"$',
        (app / "scripts/macos-managed-runtime.sh").read_text("utf-8"), re.MULTILINE,
    )
    require(declared is not None, "Selected Mac runtime has no reviewed managed FFmpeg pin.")
    expected = (pathlib.Path(env["STHANG_STUDIO_STATE_ROOT"]) / "tools" / "macos-arm64"
                / f"ffmpeg-{declared.group(1)}" / "bin" / "ffmpeg")
    require(pathlib.Path(lines[0]).resolve() == expected.resolve(),
            "Native test used host FFmpeg instead of the selected release's managed FFmpeg pin.")
    match = re.match(r"ffmpeg version ([A-Za-z0-9.+_-]{1,60})(?:\s|$)", lines[1])
    require(match is not None, "Native FFmpeg build did not identify its version.")
    return match.group(1)


def native_checks(app: pathlib.Path, version: str, work: pathlib.Path,
                  harness: dict[str, str], mode: str) -> str:
    env = application_environment(harness)
    require(installed_version(app) == version, "Native installed package version is incorrect.")
    require((app / ".venv/bin/python").is_file(), "Native timing environment was not installed.")
    for excluded in ("esbuild", "vite", "tsx", "typescript", "react", "lucide-react"):
        require(not (app / "node_modules" / excluded).exists(),
                "Curated Mac installation unexpectedly contains development/web packages.")
    run_logged("timing-" + version,
               [str(app / ".venv/bin/python"), "-B", str(app / "scripts/check-macos-timing.py"), "--ready"],
               work, env=env, cwd=app, timeout=180)
    ass = work / "macos-native-caption.ass"
    ass.write_text(
        "[Script Info]\nScriptType: v4.00+\nPlayResX: 320\nPlayResY: 180\n"
        "[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, "
        "OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, "
        "ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, "
        "MarginR, MarginV, Encoding\n"
        "Style: Default,Arial,22,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,"
        "0,0,0,0,100,100,0,0,1,1,0,2,12,12,12,1\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, "
        "MarginV, Effect, Text\n"
        "Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ភាសាខ្មែរ English\n",
        encoding="utf-8",
    )
    ffmpeg_probe = r'''
set -euo pipefail
ROOT="$1"
WORK="$2"
source "$ROOT/scripts/macos-common.sh"
studio_macos_host
studio_macos_select_node
studio_macos_select_ffmpeg
studio_macos_ffmpeg_ok "$STUDIO_FFMPEG_PATH" "$STUDIO_FFPROBE_PATH"
cd "$WORK"
"$STUDIO_FFMPEG_PATH" -hide_banner -loglevel error -f lavfi -i color=c=black:s=320x180:r=1 -vf ass=macos-native-caption.ass -frames:v 1 -pix_fmt yuv420p -c:v libx264 -y macos-native-caption.mp4
"$STUDIO_FFPROBE_PATH" -v error -select_streams v:0 -show_entries stream=codec_name -of default=noprint_wrappers=1:nokey=1 macos-native-caption.mp4 | grep -x h264
'''
    run_logged("ffmpeg-" + version, ["/bin/bash", "-c", ffmpeg_probe, "macos-acceptance",
                                     str(app), str(work)], work, env=env, cwd=app, timeout=120)
    curated_probe = r'''
set -euo pipefail
ROOT="$1"
source "$ROOT/scripts/macos-common.sh"
studio_macos_host
studio_macos_select_node
if [[ "$STUDIO_MACOS_SCENARIO" == "clean" ]]; then
  [[ "$(node -p 'process.versions.node + " " + process.arch')" == "22.23.3 arm64" ]]
else
  [[ "$(node -p 'process.versions.node + " " + process.arch')" == "24.21.0 arm64" ]]
fi
exec node "$ROOT/scripts/smoke-macos-curated-runtime.mjs" "$ROOT"
'''
    run_logged("curated-" + version,
               ["/bin/bash", "-c", curated_probe, "macos-acceptance", str(app)],
               work, env=env, cwd=app, timeout=90)
    python_version = run_broker_probe(app, version, work, harness, mode)
    return f"Python {python_version}, FFmpeg {installed_ffmpeg_version(app, env)}"


def wait_for_free_port(seconds: int = 10) -> None:
    deadline = time.monotonic() + seconds
    while True:
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind(("127.0.0.1", 8787))
                probe.listen()
                return
            except OSError:
                require(time.monotonic() < deadline, "Studio port is already occupied.")
        time.sleep(0.2)


def run_broker_probe(app: pathlib.Path, version: str, work: pathlib.Path,
                     harness: dict[str, str], mode: str) -> str:
    log = work / f"broker-{version}-{mode}.log"
    require((app / "scripts/launch-studio-macos.sh").is_file(),
            "Installed stable Mac broker is missing.")
    # Use the same command as the generated Finder wrapper. It must locate
    # state, settings and Python without development worktree overrides.
    launcher = pathlib.Path.home() / "Applications/Sthang Studio.command"
    local = application_environment(harness)
    python_version = installed_python_version(app, version, local)
    local.pop("STHANG_STUDIO_STATE_ROOT")
    wait_for_free_port()
    with log.open("wb") as output:
        child = subprocess.Popen(
            [str(launcher)], cwd=launcher.parent, env=local, stdin=subprocess.DEVNULL,
            stdout=output, stderr=subprocess.STDOUT, start_new_session=True,
        )
        try:
            # Share the exact installed API/web, listener ownership and state
            # checks with the detached processes launched by the OTA broker.
            run_logged(f"health-{version}-{mode}",
                       ["node", str(NATIVE_HELPER), "--installed", version, mode, str(child.pid)],
                       work, env=harness, timeout=600)
            require(child.poll() is None, "Installed Mac broker exited before health.")
        finally:
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait(timeout=8)
            wait_for_free_port()
    return python_version


def summary(results: list[str], commit: str, recovery_sha: str, ota_sha: str) -> None:
    report = [
        "## Native Apple Silicon prepublication evidence",
        f"- Scenario: {os.environ['STUDIO_MACOS_SCENARIO']}",
        f"- Source candidate: `{commit}`",
        f"- Recovery ZIP SHA-256: `{recovery_sha}`",
        f"- OTA ZIP SHA-256: `{ota_sha}`",
        f"- Runtime host: macOS {platform.mac_ver()[0]} arm64 on a GitHub-hosted macOS 15 runner; "
        "other supported macOS versions untested.",
        *[f"- {item}" for item in results],
        "- **Production signature and public pointer verification: separate release gate.** "
        "Only the OTA scenarios use a signed fixture, with an ephemeral CI key and native candidate bytes. "
        "This run never uses a production signing key or promotes `macos-arm64/latest.json`.",
        "- FFmpeg source provenance remains independently gated; native codec execution "
        "does not grant a provenance exception for this release.",
    ]
    path = os.environ.get("GITHUB_STEP_SUMMARY", "")
    if path:
        with open(path, "a", encoding="utf-8") as stream:
            stream.write("\n".join(report) + "\n")
    else:
        print("\n".join(report))


def main() -> None:
    if sys.argv[1:] == ["--self-test"]:
        # The exact tag must resolve uniquely in an authenticated draft-capable
        # listing; a nearby published tag cannot stand in for a missing draft.
        sample = [
            {"tag_name": "v0.85.6", "draft": False, "assets": []},
            {"tag_name": "v1.2.3", "draft": True, "assets": []},
        ]
        assert release_metadata(sample, "v1.2.3") is sample[1]
        assert release_metadata(sample, "v0.85.6") is sample[0]
        for records, tag in (
            (sample, "v0.89"),
            (sample + [sample[1].copy()], "v1.2.3"),
            ([{"tag_name": "v1.2.3", "assets": []}], "v1.2.3"),
        ):
            try:
                release_metadata(records, tag)
            except AcceptanceFailure:
                pass
            else:
                raise AssertionError("Missing, duplicate or malformed draft release was accepted.")
        fixture = io.BytesIO()
        with zipfile.ZipFile(fixture, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("valid/test.txt", "ok")
        assert zip_entries(fixture.getvalue())["valid/test.txt"][0] == b"ok"
        for path in ("../escape", "foo\\bar", "data/secret", ".env", "some/path/../back", "foo//bar"):
            try:
                archive_path(path)
            except AcceptanceFailure:
                pass
            else:
                raise AssertionError(f"unsafe path accepted: {path}")
        collision = io.BytesIO()
        with zipfile.ZipFile(collision, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("Foo/a.txt", "first")
            archive.writestr("foo/A.txt", "second")
        try:
            zip_entries(collision.getvalue())
        except AcceptanceFailure:
            pass
        else:
            raise AssertionError("case-colliding archive was accepted")
        link = io.BytesIO()
        with zipfile.ZipFile(link, "w", zipfile.ZIP_DEFLATED) as archive:
            info = zipfile.ZipInfo("escape-link")
            info.create_system = 3
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(info, "elsewhere")
        try:
            zip_entries(link.getvalue())
        except AcceptanceFailure:
            pass
        else:
            raise AssertionError("symlink archive was accepted")
        assert HEX40.fullmatch(CURRENT_COMMIT) and HEX64.fullmatch(CURRENT_SHA256)
        assert HEX64.fullmatch(BASELINE_SHA256)
        tools = "/runner/node/bin:/runner/python/bin:" + MAC_SYSTEM_PATH
        existing = pathlib.Path("/runner/python")
        private = pathlib.Path("/runner/state with spaces/tools/macos-arm64/python-3.12.15-20261003")
        for scenario in SCENARIOS:
            harness = {"PATH": tools, "STUDIO_MACOS_SCENARIO": scenario,
                       "STHANG_STUDIO_STATE_ROOT": "/runner/state with spaces"}
            child = application_environment(harness)
            clean = scenario == "clean"
            assert child["PATH"] == ("/usr/bin:/bin:/usr/sbin:/sbin" if clean else tools)
            assert child is not harness and harness["PATH"] == tools
            require_python_root(child, private if clean else existing, existing)
            try:
                require_python_root(child, existing if clean else private, existing)
            except AcceptanceFailure:
                pass
            else:
                raise AssertionError("Wrong native Python source accepted.")
        command = "Sthang Studio 1.2.3/Install Sthang Studio.command"
        recovery = {
            command: (b"#!/usr/bin/env bash\n", 0o100755),
            "Sthang Studio 1.2.3/Read Me.txt": (b"Version 1.2.3\n", 0o100644),
            "Sthang Studio 1.2.3/Sthang Studio Files/package.json": (b"{}", 0o100644),
        }
        assert payload_entries(recovery, "1.2.3") == {"package.json": (b"{}", 0o100644)}
        for unsafe_mode in (0o100644, 0o100645):
            recovery[command] = (b"", unsafe_mode)
            try:
                payload_entries(recovery, "1.2.3")
            except AcceptanceFailure:
                pass
            else:
                raise AssertionError("Recovery extraction accepted missing installer execute bits.")
        assert digest(b"test") == hashlib.sha256(b"test").hexdigest()
        print("macOS acceptance synthetic archive and runtime-isolation checks passed.")
        return
    require(not sys.argv[1:], "Unexpected macOS acceptance helper arguments.")
    scenario = os.environ.get("STUDIO_MACOS_SCENARIO")
    require(scenario in SCENARIOS, "Select a single native Mac scenario.")
    require(os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("STUDIO_MACOS_RUNNER_ENVIRONMENT") == "github-hosted"
            and os.environ.get("RUNNER_ENVIRONMENT", "github-hosted") == "github-hosted"
            and os.environ.get("RUNNER_OS") == "macOS" and os.environ.get("RUNNER_ARCH") == "ARM64",
            "Mac acceptance requires a disposable GitHub-hosted arm64 runner.")
    require(platform.system() == "Darwin" and platform.machine() == "arm64"
            and platform.mac_ver()[0].startswith("15."),
            "Native Apple Silicon macOS (arm64) runner is required.")
    require(sys.version_info[:3] >= (3, 12, 15) and sys.version_info[:2] == (3, 12),
            "Native reviewed Python 3.12.15+ is required.")
    require(os.environ.get("GITHUB_REPOSITORY", "").casefold() == REPOSITORY.casefold(),
            "Workflow must run in the Sthang Studio GitHub repository.")
    require(os.environ.get("GH_TOKEN"), "Authenticated GitHub workflow token is required for draft release assets.")
    node = subprocess.run(
        ["node", "-p", 'process.versions.node + " " + process.arch'],
        cwd=PROJECT_ROOT, capture_output=True, check=False, timeout=15,
    )
    require(node.returncode == 0 and node.stdout.decode("ascii").strip() == "24.21.0 arm64",
            "The workflow must run reviewed Node 24.21.0 arm64.")
    tag = os.environ.get("STUDIO_CANDIDATE_TAG", "")
    commit = os.environ.get("STUDIO_CANDIDATE_COMMIT", "").lower()
    recovery_sha = os.environ.get("STUDIO_RECOVERY_SHA256", "").lower()
    ota_sha = os.environ.get("STUDIO_OTA_SHA256", "").lower()
    require(bool(HEX40.fullmatch(commit))
            and bool(HEX64.fullmatch(recovery_sha)) and bool(HEX64.fullmatch(ota_sha)),
            "Provide a full commit and two reviewed SHA-256 values.")
    require(git("rev-parse", "HEAD") == commit, "Checkout differs from the exact selected source.")
    candidate_version = json.loads(git("show", f"{commit}:package.json")).get("version")
    require(isinstance(candidate_version, str)
            and re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", candidate_version),
            "Candidate commit has an invalid package version.")
    require(tag == "v" + candidate_version, "Candidate tag does not match the candidate commit's package version.")
    require(tuple(map(int, candidate_version.split("."))) > tuple(map(int, CURRENT_VERSION.split("."))),
            "The Mac release must be newer than the published upgrade baseline.")
    require(os.environ.get("HOME") and os.environ.get("RUNNER_TEMP"),
            "Runner HOME and RUNNER_TEMP must be available.")
    temp = pathlib.Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    state = pathlib.Path(os.environ["STHANG_STUDIO_STATE_ROOT"]).resolve()
    require(state == temp / "sthang-studio-macos-native/state with spaces"
            and not os.path.lexists(state.parent),
            "Studio acceptance requires fresh state under RUNNER_TEMP.")
    work = temp / "sthang-studio-macos-acceptance"
    require(not os.path.lexists(work), "Mac acceptance work directory must be fresh.")
    work.mkdir()
    for path in ("Applications/Sthang Studio.app", "Applications/Sthang Studio.command",
                 "Library/Application Support/Sthang Studio", "Library/Caches/kfa"):
        require(not os.path.lexists(pathlib.Path.home() / path),
                "The native runner already contains Studio state, a launcher or a model cache.")
    # No GitHub token, provider variables, PATH overrides, setup hooks or
    # development .env / timing overrides enter the installed application.
    environment = {key: os.environ[key] for key in (
        "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "CI", "GITHUB_ACTIONS",
        "GITHUB_REPOSITORY", "RUNNER_TEMP", "RUNNER_ARCH", "RUNNER_OS",
        "STUDIO_MACOS_SCENARIO", "STUDIO_CANDIDATE_COMMIT", "STUDIO_OTA_SHA256",
    ) if key in os.environ}
    environment["RUNNER_ENVIRONMENT"] = os.environ["STUDIO_MACOS_RUNNER_ENVIRONMENT"]
    environment["STHANG_STUDIO_STATE_ROOT"] = str(state)
    # Check item existence only. A locked/unavailable Keychain must fail,
    # even if the application could report a fallback empty setting.
    keychain = subprocess.run(
        ["/usr/bin/security", "find-generic-password", "-a", "gemini-api-key",
         "-s", "com.sthang.studio.gemini"], env=environment, timeout=15,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
    )
    require(keychain.returncode == 44, "The disposable Mac Keychain slot is not confirmed empty.")
    # The verifier always uses reviewed Node and Python. Upgrade jobs exercise
    # reuse of compatible PATH runtimes. The clean application's PATH is
    # restricted separately for installation, smoke checks and both launches.
    node_path = shutil.which("node")
    require(node_path is not None, "Reviewed Node executable cannot be located.")
    environment["PATH"] = ":".join((
        str(pathlib.Path(node_path).absolute().parent),
        str(pathlib.Path(sys.executable).absolute().parent),
        MAC_SYSTEM_PATH,
    ))
    environment["TMPDIR"] = str(work)
    environment["PIP_CACHE_DIR"] = str(work / "pip-cache")
    environment["XDG_CACHE_HOME"] = str(work / "xdg-cache")
    environment["HF_HOME"] = str(work / "huggingface-cache")
    environment["KCS_NONINTERACTIVE"] = "1"
    environment["KCS_OPEN_BROWSER"] = "false"
    environment["ORT_DISABLE_TELEMETRY"] = "1"
    environment["HF_HUB_DISABLE_TELEMETRY"] = "1"
    environment["DO_NOT_TRACK"] = "1"
    results: list[str] = []
    print("Checking selected draft/release asset provenance...", flush=True)
    try:
        releases = command_json([
            "gh", "api", "--method", "GET", f"repos/{REPOSITORY}/releases?per_page=100",
        ])
        release = release_metadata(releases, tag)
        tree = resolve_release_source(release, commit)
        historical = scenario == "historical-ota"
        baseline = BASELINE_VERSION if historical else CURRENT_VERSION
        basename = f"Sthang-Studio-macOS-Apple-Silicon-v{baseline}.zip"
        recovery_name = f"Sthang-Studio-macOS-Apple-Silicon-v{candidate_version}.zip"
        ota_name = f"Sthang-Studio-OTA-macOS-Apple-Silicon-v{candidate_version}.zip"
        manifest_name = f"Sthang-Studio-OTA-macOS-Apple-Silicon-v{candidate_version}.release-unsigned.json"
        required = [
            (release, tag, recovery_name, recovery_sha),
            (release, tag, ota_name, ota_sha),
        ]
        if scenario != "clean":
            previous = release_metadata(releases, "v" + baseline)
            require(not previous["draft"], "Mac upgrade requires a published recovery package.")
            if not historical:
                require(git("rev-parse", "--verify", f"refs/tags/v{baseline}^{{commit}}") == CURRENT_COMMIT,
                        "The published Mac bootstrap tag differs from its verified source.")
            required.append((previous, "v" + baseline, basename, BASELINE_SHA256 if historical else CURRENT_SHA256))
        downloaded: dict[str, pathlib.Path] = {}
        for metadata, selected_tag, name, expected_sha in required:
            asset_metadata(metadata, name, expected_sha)
            asset_metadata(metadata, name + ".sha256")
            folder = work / ("candidate" if selected_tag == tag else "baseline")
            file = fetch_asset(selected_tag, name, folder)
            require(file_digest(file) == expected_sha,
                    "Downloaded package did not match reviewed SHA-256.")
            checksum = fetch_asset(selected_tag, name + ".sha256", folder)
            checksum_asset(checksum, name, expected_sha)
            downloaded[name] = file
        asset_metadata(release, manifest_name)
        manifest_file = fetch_asset(tag, manifest_name, work / "candidate")
        unsigned = json.loads(manifest_file.read_text("utf-8"))
        recovery_entries = zip_entries(downloaded[recovery_name])
        ota_entries = zip_entries(downloaded[ota_name])
        candidate_payload = payload_entries(recovery_entries, candidate_version)
        candidate_ota = {name: value for name, value in ota_entries.items()}
        package = unsigned.get("package", {})
        require(package.get("sha256") == ota_sha
                and package.get("sizeBytes") == downloaded[ota_name].stat().st_size
                and package.get("unpackedSizeBytes") == sum(len(data) for data, _ in candidate_ota.values()),
                "Unsigned manifest does not match selected OTA archive size/hash.")
        validate_source_evidence(candidate_version, commit, tree, candidate_ota, candidate_payload, unsigned)
        baseline_root = work / "baseline-extracted"
        candidate_root = work / "candidate-extracted"
        if scenario != "clean":
            baseline_entries = zip_entries(downloaded[basename])
            baseline_payload = payload_entries(baseline_entries, baseline)
            require("package.json" in baseline_payload
                    and json.loads(baseline_payload["package.json"][0]).get("version") == baseline,
                    "Pinned recovery package has the wrong source version.")
            extract_verified(baseline_entries, baseline_root)
        command = recovery_entries[f"Sthang Studio {candidate_version}/Install Sthang Studio.command"][0]
        require(command == git("show", f"{commit}:packaging/macos/Install Sthang Studio.command", binary=True),
                "The candidate installer differs from the accepted .command source.")
        extract_verified(recovery_entries, candidate_root)
        extracted_candidate = candidate_root / f"Sthang Studio {candidate_version}" / "Sthang Studio Files"
        # Reuse Studio's existing unsigned release protocol validator. This is not
        # a signed or production live-OTA verification.
        run_logged("unsigned-protocol",
                   ["node", str(extracted_candidate / "scripts/update-release.mjs"), "verify-unsigned",
                    "--trust-root", str(extracted_candidate / "config/update-trust-root-macos.json"),
                    "--manifest", str(manifest_file), "--package", str(downloaded[ota_name])],
                   work, env=environment, cwd=extracted_candidate, timeout=50)
        results.append("PASS: selected GitHub asset checksums, "
                       "source commit/tree, recovery/OTA byte equivalence, signed-protocol *unsigned* candidate schema, "
                       "and committed derived-runtime hashes.")
        app = state / "app"
        if scenario == "clean":
            print("Installing clean Mac recovery candidate...", flush=True)
            install_recovery(candidate_root, candidate_version, work, environment)
            runtime = native_checks(app, candidate_version, work, environment, "seed")
            run_broker_probe(app, candidate_version, work, environment, "verify")
            results.append(f"PASS: clean .command installer and restart on system PATH only "
                           f"with Studio-managed Node 22.23.3, {runtime}, "
                           "API/web identity, KFA, native libass/libx264, synthetic library, history, "
                           "settings, Keychain, System Check and local Khmer timing.")
            print("Native clean Mac installation and restart PASSED.", flush=True)
            return
        print(f"Installing published v{baseline} Mac bootstrap...", flush=True)
        install_recovery(baseline_root, baseline, work, environment)
        baseline_runtime = native_checks(app, baseline, work, environment, "health" if historical else "seed")
        results.append(f"PASS: genuine v{baseline} Apple Silicon installer, KFA tokenizer/ONNX model-load smoke and "
                       "curated Node runtime, libass Khmer/English render, H.264 encoder and stable broker API/UI "
                       f"with existing PATH runtimes (Node 24.21.0, {baseline_runtime}).")
        if not historical:
            results.append("PASS: seeded synthetic project, context, locks, history, correction inbox, vocabulary, "
                           "settings and Keychain and exercised System Check and local Khmer timing.")
        records = state_sentinels(state)
        old_script_hash = file_digest(app / "run-macos.sh")
        old_trust_hash = file_digest(app / "config/update-trust-root-macos.json")
        if scenario.endswith("-ota"):
            ota_work = work / "native-ota"
            ota_work.mkdir()
            print(f"Checking actual v{baseline} broker preparation, OTA activation and rollback...", flush=True)
            ota_request = {
                "stateRoot": str(state),
                "candidatePackagePath": str(downloaded[ota_name]),
                "unsignedManifestPath": str(manifest_file),
                "expectedCommit": commit,
                "workRoot": str(ota_work),
            }
            run_logged("native-installed-ota",
                       ["node", str(NATIVE_HELPER),
                        "--request", json.dumps(ota_request, separators=(",", ":"))],
                       work, env=environment, timeout=3600)
            confirm_state(records)
            require(installed_version(app) == baseline
                    and file_digest(app / "run-macos.sh") == old_script_hash
                    and file_digest(app / "config/update-trust-root-macos.json") == old_trust_hash,
                    "Native OTA fixture did not restore the exact original baseline and production public trust.")
            results.append(f"PASS: installed v{baseline} broker checked/downloaded/prepared the exact candidate OTA ZIP, "
                           "rejected corruption, recovered preparation/interruption and injected health failures, "
                           "and served exact candidate API/web/KFA health while preserving state. "
                           "Signatures used an ephemeral CI fixture key; production signing/pointer verification is separate.")
            if not historical:
                results.append("PASS: installed synthetic library, settings, Keychain and timing verified after "
                               "preparation failure, successful OTA, normal restart and health rollback.")
                print("Native current Mac OTA and rollback PASSED.", flush=True)
                return

        # Preserve both manual recovery paths in the historical qualification.
        mode = "health" if historical else "verify"
        update_pointer = state / "updates/active.json"
        update_pointer.parent.mkdir(parents=True, exist_ok=True)
        update_pointer.write_text('{"ci":"synthetic manual recovery pointer"}\n', encoding="utf-8")
        previous_pointer = update_pointer.read_bytes()
        sabotaged = work / "candidate-injected-failure"
        shutil.copytree(extracted_candidate, sabotaged)
        (sabotaged / "apps/server/dist/index.js").unlink()
        print("Checking actual failed Mac manual installer rollback...", flush=True)
        run_logged("expected-rollback-installer",
                   ["/bin/bash", str(sabotaged / "scripts/install-release-package-macos.sh"),
                    str(sabotaged)], work, env=environment, timeout=180, must_fail=True)
        failure = (work / "command-expected-rollback-installer.log").read_bytes()
        require(b"The curated macOS package is missing a production build artifact" in failure
                and b"macOS dependency setup did not complete. Restoring the previous installed application." in failure,
                "Failed preparation did not reach the injected missing server artifact and rollback.")
        require(installed_version(app) == baseline
                and file_digest(app / "run-macos.sh") == old_script_hash
                and file_digest(app / "config/update-trust-root-macos.json") == old_trust_hash,
                "The failed Mac installer did not restore the old bootstrap.")
        require(update_pointer.read_bytes() == previous_pointer,
                "Failed manual upgrade lost previous OTA control data.")
        confirm_state(records)
        require((pathlib.Path.home() / "Applications/Sthang Studio.command").is_file()
                and (pathlib.Path.home() / "Applications/Sthang Studio.app").is_dir(),
                "Failed manual upgrade did not restore Mac launchers.")
        # Remove only the synthetic marker (never created from a real signed offer).
        update_pointer.unlink()
        run_broker_probe(app, baseline, work, environment, mode)
        results.append("PASS: genuine intentional manual upgrade setup failure restored "
                       f"the v{baseline} baseline, Finder/command launchers, synthetic state and control pointer.")
        # Manual recovery should deliberately reset obsolete OTA control pointers
        # only on a successful commit. This is a synthetic marker, never a signed
        # active update or a production trust alteration.
        update_pointer.write_bytes(previous_pointer)
        print("Installing exact selected Mac recovery candidate...", flush=True)
        install_recovery(candidate_root, candidate_version, work, environment)
        require(installed_version(app) == candidate_version,
                "Candidate manual install did not activate the selected version.")
        require(not update_pointer.exists(),
                "Successful manual recovery left a stale active OTA control pointer.")
        confirm_state(records)
        require(file_digest(app / "config/update-trust-root-macos.json") == old_trust_hash,
                "Candidate manual recovery changed the stable production Mac trust root.")
        candidate_runtime = native_checks(app, candidate_version, work, environment, mode)
        if not historical:
            run_broker_probe(app, candidate_version, work, environment, "verify")
            confirm_state(records)
            results.append("PASS: verified project, settings, Keychain and local timing after failed setup "
                           "rollback, successful manual upgrade and restart.")
        results.append("PASS: genuine candidate Mac manual recovery installation, state preservation, "
                       f"KFA tokenizer/model-load, native libass/libx264 and exact API/web runtime health "
                       f"({candidate_runtime}).")
    except AcceptanceFailure as error:
        results.append(f"FAIL: {error}")
        raise
    finally:
        summary(results, commit, recovery_sha, ota_sha)
    print("Native Mac recovery scenario PASSED; production signature/pointer verification remains separate.", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (AcceptanceFailure, AssertionError, KeyError, TypeError, ValueError, OSError) as error:
        print(f"MACOS ACCEPTANCE FAILED: {error}", file=sys.stderr)
        raise SystemExit(1) from None
