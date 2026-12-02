"""Cross-platform provisioning logic tests; they do not claim native wheel health."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import types
import unittest
import venv
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location("provision", Path(__file__).resolve().parents[1] / "scripts/provision-timing.py")
m = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(m)
PROFILE = "macos-legacy-py312-arm64"


class ProvisionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="studio provisioning & spaces ")
        self.addCleanup(self.temp.cleanup)
        # GitHub Windows runners may expose TEMP through its 8.3 path alias.
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / "work/source"
        self.root.mkdir(parents=True)
        self.store = self.base / "state/.timing-envs"
        self.store.mkdir(parents=True)
        self.store_patch = patch.object(m, "environment_store", return_value=self.store)
        self.store_patch.start()
        self.addCleanup(self.store_patch.stop)
        self.candidate = self.store / "candidate"
        self.candidate.mkdir()
        self.active = self.root / ".venv"
        locks = self.root / "local-timing/locks"
        locks.mkdir(parents=True)
        files = []
        for name in (*m.PROFILES, "tooling"):
            lock = locks / f"{name}.txt"
            lock.write_text("fixture==1 --hash=sha256:" + "a" * 64)
            files.append({"path": lock.relative_to(self.root).as_posix(), "sha256": hashlib.sha256(lock.read_bytes()).hexdigest()})
        (locks / "manifest.json").write_text(json.dumps({"schemaVersion": 1, "files": files}))

    def legacy(self):
        self.active.mkdir()
        (self.active / "old.txt").write_text("user-owned prior environment")

    def journal(self, token="a" * 32, had_active=True):
        m.atomic_json(self.root / ".timing-transaction.json", {"schemaVersion": 1, "token": token, "candidate": str(self.candidate), "hadActive": had_active})
        return self.root / f".venv.rollback-{token}", self.root / f".venv.pending-{token}"

    def test_success_retains_legacy_environment(self):
        self.legacy()
        with patch.object(m, "validate") as validate:
            m.activate(self.candidate, self.active, PROFILE)
        self.assertEqual(self.active.resolve(), self.candidate)
        self.assertEqual(len(list(self.root.glob('.venv.rollback-*/old.txt'))), 1)
        self.assertFalse((self.root / '.timing-transaction.json').exists())
        validate.assert_called_once_with(self.active, PROFILE, ready=True)

    def test_final_path_failure_restores_real_directory(self):
        self.legacy()
        with patch.object(m, "validate", side_effect=RuntimeError("bad health")):
            with self.assertRaisesRegex(RuntimeError, "bad health"):
                m.activate(self.candidate, self.active, PROFILE)
        self.assertFalse(self.active.is_symlink())
        self.assertEqual((self.active / "old.txt").read_text(), "user-owned prior environment")
        self.assertFalse(list(self.root.glob('.venv.pending-*')))

    def test_final_path_failure_restores_existing_link(self):
        old = self.store / "old"
        old.mkdir()
        m.make_link(old, self.active)
        with patch.object(m, "validate", side_effect=RuntimeError("bad health")):
            with self.assertRaises(RuntimeError): m.activate(self.candidate, self.active, PROFILE)
        self.assertEqual(self.active.resolve(), old)

    def test_failed_link_creation_preserves_active(self):
        self.legacy()
        with patch.object(m, "make_link", side_effect=OSError("link failure")):
            with self.assertRaises(OSError): m.activate(self.candidate, self.active, PROFILE)
        self.assertTrue((self.active / "old.txt").is_file())

    def test_interrupted_rename_recovers_previous(self):
        for activated in [False, True]:
            with self.subTest(activated=activated):
                self.legacy()
                backup, pending = self.journal()
                m.make_link(self.candidate, pending)
                self.active.rename(backup)
                if activated: pending.rename(self.active)
                m.recover_activation(self.root)
                self.assertTrue((self.active / "old.txt").is_file())
                self.assertFalse(pending.exists())
                shutil.rmtree(self.active)

    def test_recovery_refuses_unexpected_active_directory(self):
        self.legacy()
        backup, _ = self.journal()
        self.active.rename(backup)
        self.active.mkdir()
        with self.assertRaisesRegex(RuntimeError, "unexpected active"):
            m.recover_activation(self.root)
        self.assertTrue((backup / "old.txt").is_file())

    def test_recovery_removes_only_empty_pending_junction_placeholder(self):
        for had_active in [False, True]:
            with self.subTest(had_active=had_active):
                if had_active:
                    self.legacy()
                _, pending = self.journal(had_active=had_active)
                pending.mkdir()
                m.recover_activation(self.root)
                self.assertFalse(m.present(pending))
                self.assertFalse((self.root / ".timing-transaction.json").exists())
                if had_active:
                    self.assertEqual((self.active / "old.txt").read_text(), "user-owned prior environment")
                    shutil.rmtree(self.active)
                else:
                    self.assertFalse(m.present(self.active))

    def test_recovery_refuses_nonempty_pending_directory(self):
        self.legacy()
        _, pending = self.journal()
        pending.mkdir()
        (pending / "user-data.txt").write_text("never remove")
        with self.assertRaisesRegex(RuntimeError, "nonempty or inaccessible pending"):
            m.recover_activation(self.root)
        self.assertEqual((pending / "user-data.txt").read_text(), "never remove")
        self.assertTrue((self.active / "old.txt").is_file())
        self.assertTrue((self.root / ".timing-transaction.json").is_file())

    def test_recovery_refuses_unexpected_pending_file_or_link(self):
        self.legacy()
        _, pending = self.journal()
        pending.write_text("do not remove")
        with self.assertRaisesRegex(RuntimeError, "unexpected pending entry"):
            m.recover_activation(self.root)
        self.assertEqual(pending.read_text(), "do not remove")
        pending.unlink()
        unrelated = self.store / "unrelated"
        unrelated.mkdir()
        m.make_link(unrelated, pending)
        with self.assertRaisesRegex(RuntimeError, "unexpected pending link"):
            m.recover_activation(self.root)
        self.assertEqual(pending.resolve(), unrelated)
        self.assertTrue((self.root / ".timing-transaction.json").exists())
        self.assertTrue((self.active / "old.txt").exists())

    def test_environment_survives_ota_source_move_and_work_cleanup(self):
        binary = m.python_in(self.candidate)
        if os.name == "nt":
            # A native Windows venv uses launcher entrypoints that must keep
            # working through the relocated .venv directory junction.
            venv.EnvBuilder(with_pip=False, symlinks=False).create(self.candidate)
        else:
            binary.parent.mkdir()
            binary.symlink_to(sys.executable)
        with patch.object(m, "validate"):
            m.activate(self.candidate, self.active, PROFILE)
        final = self.base / "versions/1.0.0"
        final.parent.mkdir()
        self.root.rename(final)
        shutil.rmtree(self.base / "work")
        command = 'import sys; print("healthy after move"); print("venv=" + str(sys.prefix != sys.base_prefix))'
        result = subprocess.run([str(m.python_in(final / '.venv')), '-c', command],
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('healthy after move', result.stdout)
        if os.name == "nt":
            self.assertIn('venv=True', result.stdout)

    def test_stale_ready_environment_is_rebuilt_without_mutating_it(self):
        self.legacy()
        calls = []
        def run(args, **kwargs):
            calls.append([str(arg) for arg in args])
        with patch.object(m, 'run', side_effect=run), patch.object(m, 'validate', side_effect=[RuntimeError('stale lock'), None, None]):
            m.provision(self.root, PROFILE)
        self.assertTrue(any('--require-hashes' in call and '--no-deps' in call for call in calls))
        runtime_call = next(call for call in calls if '--no-binary=emoji' in call)
        self.assertIn('--no-build-isolation', runtime_call)
        self.assertTrue(list(self.root.glob('.venv.rollback-*/old.txt')))

    def test_failed_candidate_is_removed_and_prior_environments_survive(self):
        self.legacy()
        for stage in ("venv", "tooling.txt", f"{PROFILE}.txt", "validation"):
            with self.subTest(stage=stage):
                def run(args, **kwargs):
                    if args[1:3] == ["-m", "venv"]:
                        (args[-1] / "partial").write_text("incomplete")
                        if stage == "venv":
                            raise RuntimeError(stage)
                    elif Path(args[-1]).name == stage:
                        raise RuntimeError(stage)

                with patch.object(m, "validate", side_effect=[RuntimeError("stale"), RuntimeError(stage)]), \
                     patch.object(m, "run", side_effect=run), patch.object(m, "activate") as activate:
                    with self.assertRaisesRegex(RuntimeError, stage):
                        m.provision(self.root, PROFILE)
                activate.assert_not_called()
                self.assertEqual(list(self.store.iterdir()), [self.candidate])
                self.assertEqual((self.active / "old.txt").read_text(), "user-owned prior environment")

    def test_exact_ready_shortcut_performs_validation(self):
        self.legacy()
        with patch.object(m, 'validate') as validate, patch.object(m, 'run') as run:
            m.provision(self.root, PROFILE)
        validate.assert_called_once_with(self.active, PROFILE, ready=True)
        run.assert_not_called()

    def test_tampered_lock_fails_before_any_environment_mutation(self):
        self.legacy()
        (self.root / f'local-timing/locks/{PROFILE}.txt').write_text('tampered')
        with patch.object(m, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'manifest verification'): m.provision(self.root, PROFILE)
        run.assert_not_called()
        self.assertTrue((self.active / 'old.txt').exists())

    def test_manifest_rejects_traversal_duplicate_and_missing_lock(self):
        manifest = self.root / 'local-timing/locks/manifest.json'
        original = json.loads(manifest.read_text())
        for kind in ['traversal', 'duplicate', 'missing']:
            record = json.loads(json.dumps(original))
            if kind == 'traversal': record['files'][0]['path'] = 'local-timing/locks/../../outside.txt'
            if kind == 'duplicate': record['files'][0] = record['files'][1]
            if kind == 'missing': record['files'].pop()
            manifest.write_text(json.dumps(record))
            with self.assertRaises(RuntimeError): m.verify_lock_manifest(self.root)

    def test_os_lock_rejects_concurrent_setup_and_recovers_after_process_death(self):
        script = "import importlib.util, pathlib, sys, time; s=importlib.util.spec_from_file_location('p', sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m);\nwith m.setup_lock(pathlib.Path(sys.argv[2])):\n print('locked', flush=True)\n time.sleep(60)"
        child = subprocess.Popen([sys.executable, '-c', script, m.__file__, str(self.root)], stdout=subprocess.PIPE, text=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), 'locked')
            with self.assertRaisesRegex(RuntimeError, 'Another timing setup'):
                with m.setup_lock(self.root): pass
        finally:
            child.terminate()
            child.wait(timeout=10)
            child.stdout.close()
        # On Windows an immediately re-acquired file lock can still report
        # contention briefly after the terminated owner's wait() completes.
        # Fail after a finite deadline if the OS never releases the lock.
        deadline = time.monotonic() + 3
        while True:
            try:
                with m.setup_lock(self.root): pass
                break
            except RuntimeError as error:
                if str(error) != "Another timing setup is running. Close it before retrying." or time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)


@unittest.skipUnless(os.name == "nt", "Native Windows junction acceptance only")
class WindowsJunctionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="studio junction & % ! ^ ( ) ")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.target = self.base / "target & % ! ^ ( )"
        self.target.mkdir()
        (self.target / "user-data.txt").write_text("preserve this")

    def test_junction_handles_shell_metacharacters_and_unlinks_safely(self):
        link = self.base / "link & % ! ^ ( )"
        m.make_link(self.target, link)
        self.assertTrue(link.is_junction())
        self.assertEqual(link.resolve(), self.target)
        self.assertEqual((link / "user-data.txt").read_text(), "preserve this")
        m.remove_link(link)
        self.assertFalse(m.present(link))
        self.assertEqual((self.target / "user-data.txt").read_text(), "preserve this")

    def test_existing_directory_is_never_replaced(self):
        link = self.base / "already-exists"
        link.mkdir()
        (link / "user-data.txt").write_text("original")
        with self.assertRaises(FileExistsError):
            m.make_link(self.target, link)
        self.assertFalse(link.is_junction())
        self.assertEqual((link / "user-data.txt").read_text(), "original")


class WindowsFunctionalProbeTests(unittest.TestCase):
    """No network, native libraries, or real model weights are used here."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="studio probe ")
        self.addCleanup(self.temp.cleanup)
        self.native_cache = Path(self.temp.name) / "native-known-folder-cache"
        self.redirected_localappdata = Path(self.temp.name) / "redirected-localappdata"
        self.redirected_localappdata.mkdir()
        self.model = self.native_cache / "kfa/wav2vec2-km-base-1500.onnx"
        self.model.parent.mkdir(parents=True)
        self.session = types.SimpleNamespace(get_inputs=Mock(return_value=["audio"]), get_outputs=Mock(return_value=["emissions"]))
        self.create_session = Mock(return_value=self.session)
        self.tokenize = Mock(return_value=["ភាសា", "ខ្មែរ"])
        self.appdirs = types.ModuleType("appdirs")
        self.appdirs.user_cache_dir = Mock(return_value=str(self.native_cache))
        self.modules = {
            "appdirs": self.appdirs,
            "onnxruntime": types.SimpleNamespace(disable_telemetry_events=Mock()),
            "kfa": types.SimpleNamespace(create_session=self.create_session),
            "khmercut": types.SimpleNamespace(tokenize=self.tokenize),
            "sosap": types.SimpleNamespace(Model=object()),
            "khmernormalizer": types.ModuleType("khmernormalizer"),
            "faster_whisper": types.ModuleType("faster_whisper"),
        }
        self.versions = {"khmercut": "0.0.2", "python-crfsuite": "0.9.9", "tqdm": "4.65.0", "sosap": "0.4.3"}

    def probe(self):
        with patch.dict(os.environ, {"LOCALAPPDATA": str(self.redirected_localappdata)}), patch.dict(sys.modules, self.modules), patch("importlib.metadata.version", side_effect=self.versions.__getitem__):
            exec(m.WINDOWS_FUNCTIONAL_PROBE, {})

    def cache_check(self):
        with patch.dict(os.environ, {"LOCALAPPDATA": str(self.redirected_localappdata)}), patch.dict(sys.modules, self.modules):
            exec(m.WINDOWS_MODEL_CACHE_CHECK, {})

    def test_missing_or_empty_model_never_opens_session(self):
        for exists in [False, True]:
            if exists: self.model.write_bytes(b"")
            with self.subTest(exists=exists), self.assertRaisesRegex(RuntimeError, "nonempty model cache"):
                self.probe()
        self.create_session.assert_not_called()

    def test_real_tokenization_and_kfa_session_contract_are_required(self):
        self.model.write_bytes(b"synthetic graph fixture")
        self.probe()
        self.appdirs.user_cache_dir.assert_called_once_with()
        self.tokenize.assert_called_once_with("ភាសាខ្មែរ")
        self.create_session.assert_called_once_with()
        self.session.get_inputs.assert_called_once_with()
        self.session.get_outputs.assert_called_once_with()
        self.modules["onnxruntime"].disable_telemetry_events.assert_called_once_with()

    def test_redirected_localappdata_cache_cannot_replace_kfa_known_folder_cache(self):
        alternate = self.redirected_localappdata / "kfa/wav2vec2-km-base-1500.onnx"
        alternate.parent.mkdir()
        alternate.write_bytes(b"wrong cache location")
        with self.assertRaisesRegex(RuntimeError, "nonempty model cache"):
            self.probe()
        self.create_session.assert_not_called()
        self.model.write_bytes(b"verified native-cache fixture")
        self.probe()
        self.create_session.assert_called_once_with()

    def test_tokenizer_failure_never_opens_session(self):
        self.model.write_bytes(b"synthetic graph fixture")
        self.tokenize.return_value = []
        with self.assertRaisesRegex(RuntimeError, "tokenizer smoke"):
            self.probe()
        self.create_session.assert_not_called()

    def test_unloadable_model_is_rejected_before_activation(self):
        self.model.write_bytes(b"synthetic broken graph")
        self.create_session.side_effect = RuntimeError("invalid ONNX graph")
        root = Path(self.temp.name) / "source"
        locks = root / "local-timing/locks"
        locks.mkdir(parents=True)
        files = []
        for name in (*m.PROFILES, "tooling"):
            file = locks / f"{name}.txt"
            file.write_text("fixture")
            files.append({"path": file.relative_to(root).as_posix(), "sha256": hashlib.sha256(file.read_bytes()).hexdigest()})
        (locks / "manifest.json").write_text(json.dumps({"schemaVersion": 1, "files": files}))
        store = Path(self.temp.name) / "environments"
        store.mkdir()
        def run(args, **kwargs):
            if args[-1] == m.WINDOWS_FUNCTIONAL_PROBE:
                self.probe()
        with patch.object(m, "environment_store", return_value=store), patch.object(m, "run", side_effect=run), patch.object(m, "activate") as activate:
            with self.assertRaisesRegex(RuntimeError, "invalid ONNX graph"):
                m.provision(root, "windows-py312-x64")
        activate.assert_not_called()
        self.assertFalse((root / ".venv").exists())

    def test_model_requires_usable_inputs_and_outputs(self):
        self.model.write_bytes(b"synthetic graph fixture")
        for missing in ["get_inputs", "get_outputs"]:
            with self.subTest(missing=missing):
                function = getattr(self.session, missing)
                function.return_value = []
                with self.assertRaisesRegex(RuntimeError, "no usable inputs/outputs"):
                    self.probe()
                function.return_value = ["tensor"]

    def test_ready_path_rejects_empty_cache_before_functional_imports(self):
        target = Path(self.temp.name) / "target-venv"
        for exists in (False, True):
            with self.subTest(empty=exists):
                if exists:
                    self.model.write_bytes(b"")
                commands = []
                def run(args, **kwargs):
                    commands.append(args)
                    if args[-1] == m.WINDOWS_MODEL_CACHE_CHECK:
                        self.cache_check()
                with patch.object(m, "run", side_effect=run):
                    with self.assertRaisesRegex(RuntimeError, "nonempty model cache"):
                        m.validate(target, "windows-py312-x64", ready=True)
                self.assertEqual(commands[-1], [m.python_in(target), "-c", m.WINDOWS_MODEL_CACHE_CHECK])
                self.assertNotEqual(str(commands[-1][0]), sys.executable)
                self.assertFalse(any(args[-1] == m.WINDOWS_FUNCTIONAL_PROBE for args in commands))
                self.create_session.assert_not_called()

    def test_ready_uses_target_venv_appdirs_not_ambient_or_localappdata(self):
        self.model.write_bytes(b"verified native-cache fixture")
        target = Path(self.temp.name) / "target-venv"
        commands = []
        def run(args, **kwargs):
            commands.append(args)
            if args[-1] == m.WINDOWS_MODEL_CACHE_CHECK:
                self.cache_check()
            if args[-1] == m.WINDOWS_FUNCTIONAL_PROBE:
                self.probe()
        with patch.object(m, "run", side_effect=run):
            m.validate(target, "windows-py312-x64", ready=True)
        self.assertEqual(commands[-2:], [
            [m.python_in(target), "-c", m.WINDOWS_MODEL_CACHE_CHECK],
            [m.python_in(target), "-c", m.WINDOWS_FUNCTIONAL_PROBE]])
        self.assertNotEqual(str(m.python_in(target)), sys.executable)
        self.create_session.assert_called_once_with()
        self.assertEqual(self.appdirs.user_cache_dir.call_count, 2)


if __name__ == '__main__': unittest.main()
