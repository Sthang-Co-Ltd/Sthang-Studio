import argparse
import contextlib
import hashlib
import json
import math
import os
import sys
import time
from collections import OrderedDict
from pathlib import Path
from types import SimpleNamespace

# Must precede every direct/transitive ONNX import: the API alone is too late
# to stop native initialization telemetry in official ONNX Runtime builds.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["DO_NOT_TRACK"] = "1"

# Portions of the KFA acoustic-emission and transcript-alignment flow below are
# adapted from KFA 0.2.0's Apache-2.0 forced_alignment.py implementation so
# Studio can cache transcript-independent emissions without changing KFA's
# alignment math. See THIRD_PARTY_NOTICES.md for attribution.

KFA_MODEL_ID = "wav2vec2-km-base-1500"
EMISSION_CACHE_VERSION = "kfa-emission-v1"
EMISSION_INTERVAL_SECONDS = 30
MAX_MEMORY_EMISSIONS = 8
MAX_DISK_EMISSION_FILES = 128
MAX_DISK_EMISSION_BYTES = 256 * 1024 * 1024

_kfa_session = None
_emission_memory = OrderedDict()
_window_pcm = None
_whisper_cache_key = None
_whisper_cache_value = None


def log(message: str):
    print(message, file=sys.stderr, flush=True)


def read_transcript(path: str) -> str:
    text = Path(path).read_text(encoding="utf-8").strip()
    if not text:
        raise RuntimeError("Gemini transcript file was empty.")
    return text


def clamp01(value):
    try:
        score = float(value)
        return max(0.0, min(1.0, score)) if math.isfinite(score) else None
    except (ValueError, TypeError):
        return None


def audio_identity(audio_path: Path) -> str:
    stat = audio_path.stat()
    inode = int(getattr(stat, "st_ino", 0) or 0)
    device = int(getattr(stat, "st_dev", 0) or 0)
    mtime_ns = int(getattr(stat, "st_mtime_ns", round(stat.st_mtime * 1_000_000_000)))
    ctime_ns = int(getattr(stat, "st_ctime_ns", round(stat.st_ctime * 1_000_000_000)))
    # Studio's cached WAVs are immutable once created. Hard-linked working files
    # retain inode + generation timestamps, so this identity survives legitimate
    # range-cache reuse while guarding against a filesystem reusing an old inode.
    if inode:
        raw = f"inode:{device}:{inode}:{stat.st_size}:{mtime_ns}:{ctime_ns}"
    else:
        raw = f"path:{audio_path.resolve()}:{stat.st_size}:{mtime_ns}:{ctime_ns}"
    return hashlib.sha256(f"{EMISSION_CACHE_VERSION}:{KFA_MODEL_ID}:{raw}".encode("utf-8")).hexdigest()[:32]


def emission_cache_path(cache_dir, key: str):
    if not cache_dir:
        return None
    directory = Path(str(cache_dir))
    try:
        directory.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        log(f"KFA emission cache unavailable ({type(error).__name__}); continuing without disk cache.")
        return None
    return directory / f"{key}.npz"


def trim_disk_emission_cache(cache_dir, keep_path=None):
    if not cache_dir:
        return
    try:
        directory = Path(str(cache_dir))
        if not directory.exists():
            return
        entries = []
        for item in directory.glob("*.npz"):
            try:
                stat = item.stat()
                entries.append((item, stat.st_size, stat.st_mtime_ns))
            except OSError:
                continue
        entries.sort(key=lambda row: row[2], reverse=True)
        kept_files = 0
        kept_bytes = 0
        keep_resolved = Path(keep_path).resolve() if keep_path else None
        for item, size, _mtime in entries:
            is_current = keep_resolved is not None and item.resolve() == keep_resolved
            fits = kept_files < MAX_DISK_EMISSION_FILES and kept_bytes + size <= MAX_DISK_EMISSION_BYTES
            if is_current or fits:
                kept_files += 1
                kept_bytes += size
            else:
                try:
                    item.unlink(missing_ok=True)
                except OSError:
                    pass
    except Exception as error:
        log(f"KFA emission cache cleanup skipped: {type(error).__name__}: {error}")


def memory_emission_get(key: str):
    value = _emission_memory.get(key)
    if value is not None:
        _emission_memory.move_to_end(key)
    return value


def memory_emission_put(key: str, value):
    _emission_memory[key] = value
    _emission_memory.move_to_end(key)
    while len(_emission_memory) > MAX_MEMORY_EMISSIONS:
        _emission_memory.popitem(last=False)


def disable_onnx_telemetry():
    # Environment opt-out is already set before import; this also disables the
    # platform API (including Windows ETW) before KFA/Whisper initialization.
    import onnxruntime
    onnxruntime.disable_telemetry_events()


def get_kfa_session():
    global _kfa_session
    if _kfa_session is None:
        disable_onnx_telemetry()
        from kfa import create_session

        log("Loading KFA Khmer ONNX session once for the local timing worker...")
        _kfa_session = create_session()
    return _kfa_session


def load_disk_emission(cache_path):
    if cache_path is None:
        return None
    try:
        if not cache_path.exists():
            return None
        import numpy as np

        with np.load(str(cache_path), allow_pickle=False) as stored:
            emission = stored["emission"]
            sample_count = int(stored["sample_count"])
            sample_rate = int(stored["sample_rate"])
        now = None
        try:
            now = cache_path.stat().st_atime
            os.utime(cache_path, times=(now, __import__("time").time()))
        except OSError:
            pass
        if emission.ndim != 2 or sample_count < 1 or sample_rate < 1000:
            raise ValueError("cached emission shape/metadata is invalid")
        return emission, sample_count, sample_rate
    except Exception as error:
        log(f"Discarding invalid KFA emission cache {cache_path.name}: {type(error).__name__}: {error}")
        try:
            cache_path.unlink(missing_ok=True)
        except OSError:
            pass
        return None


def save_disk_emission(cache_path, emission, sample_count: int, sample_rate: int):
    if cache_path is None:
        return
    import numpy as np

    temp = cache_path.with_name(f"{cache_path.name}.{os.getpid()}.tmp")
    try:
        with temp.open("wb") as handle:
            np.savez(handle, emission=emission, sample_count=sample_count, sample_rate=sample_rate)
        os.replace(temp, cache_path)
        trim_disk_emission_cache(cache_path.parent, keep_path=cache_path)
    except OSError as error:
        # Cache persistence is optional; do not discard usable acoustic evidence
        # or select Whisper just because the disk is full, locked or unavailable.
        log(f"KFA emission cache write skipped ({type(error).__name__}); keeping acoustic results in memory.")
    finally:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass


def compute_kfa_emission(audio_path: Path, cache_dir=None):
    """Run the transcript-independent KFA acoustic model once per immutable WAV."""
    key = audio_identity(audio_path)
    cached = memory_emission_get(key)
    if cached is not None:
        log("KFA acoustic emission cache hit (memory).")
        return cached

    disk_path = emission_cache_path(cache_dir, key)
    cached = load_disk_emission(disk_path)
    if cached is not None:
        memory_emission_put(key, cached)
        log("KFA acoustic emission cache hit (disk).")
        return cached

    # This mirrors the acoustic stage of KFA 0.2.0's Apache-2.0
    # forced_alignment.align implementation, but stores the transcript-independent
    # log-probabilities so later alternative wording can reuse them.
    import librosa
    import numpy as np
    from scipy.special import log_softmax
    disable_onnx_telemetry()
    from kfa.utils import time_to_frame

    y, sr = librosa.load(str(audio_path), sr=16000, mono=True)
    if y is None or len(y) < 1600:
        raise RuntimeError("KFA received empty/too-short audio.")

    session = get_kfa_session()
    total_duration = y.shape[-1] / sr
    cursor = 0
    emissions_arr = []
    while cursor < total_duration:
        segment_start = cursor
        segment_end = cursor + EMISSION_INTERVAL_SECONDS
        context = EMISSION_INTERVAL_SECONDS * 0.1
        input_start = max(segment_start - context, 0)
        input_end = min(segment_end + context, total_duration)
        y_chunk = y[int(sr * input_start): int(sr * input_end)]
        emissions = session.run(None, {"input": [y_chunk]})[0][0]
        emission_start_frame = time_to_frame(segment_start)
        emission_end_frame = time_to_frame(segment_end)
        offset = time_to_frame(input_start)
        emissions_arr.append(emissions[emission_start_frame - offset: emission_end_frame - offset, :])
        cursor += EMISSION_INTERVAL_SECONDS

    if not emissions_arr:
        raise RuntimeError("KFA acoustic model produced no emissions.")
    emissions = np.concatenate(emissions_arr, axis=0).squeeze()
    emission = log_softmax(emissions, axis=-1)
    value = (emission, int(y.shape[-1]), int(sr))
    memory_emission_put(key, value)
    save_disk_emission(disk_path, emission, int(y.shape[-1]), int(sr))
    log(f"KFA acoustic emissions prepared: {emission.shape[0]} frames.")
    return value


def phonetic_words(lines, tokenize_phonemize, intersperse, vocabs):
    tokens, labels, words = [], [], []
    leading = []
    for owner, line in enumerate(lines):
        for item in tokenize_phonemize(line):
            # KFA can also return (text, "", []) for an unpronounced token.
            # merge_words skips empty runs, so keep its text without adding a boundary.
            if len(item) == 2 or (item[1] == "" and not item[2]):
                # A non-acoustic prefix belongs to the first measured word.
                # Later continuations retain KFA's preceding-word ownership.
                (words[-1][2] if words else leading).append(item[0])
            else:
                tokens.append(item[2])
                labels.append(item[1])
                words.append((item[1], owner, [*leading, item[0]]))
                leading.clear()
    if not words:
        return "", [], []
    phonetic = "".join(intersperse(labels, "|"))
    ids = [value for group in intersperse(tokens, [vocabs["|"]]) for value in group]
    return phonetic, ids, words


def align_kfa_emission(emission, sample_count: int, sr: int, transcript: str):
    disable_onnx_telemetry()
    from kfa.text_normalize import tokenize_phonemize
    from kfa.utils import backtrack, get_trellis, intersperse, merge_repeats, merge_words, vocabs

    blank_id = vocabs["[PAD]"]
    phonetic_text, token_ids, words = phonetic_words(
        (line.strip() for line in transcript.splitlines() if line.strip()), tokenize_phonemize, intersperse, vocabs)
    if not token_ids:
        raise RuntimeError("KFA produced no transcript tokens for alignment.")

    frame_count = int(emission.shape[0])
    if frame_count < len(token_ids):
        raise RuntimeError(
            f"KFA audio window is too short for this transcript "
            f"({frame_count} acoustic frames for {len(token_ids)} alignment tokens)."
        )

    trellis = get_trellis(emission, token_ids, blank_id=blank_id)
    try:
        path = backtrack(trellis, emission, token_ids, blank_id=blank_id)
    except AssertionError as error:
        raise RuntimeError(
            "KFA could not fit this transcript into the available acoustic window."
        ) from error
    segments = merge_repeats(path, phonetic_text)
    word_segments = merge_words(segments)
    if len(word_segments) != len(words):
        raise RuntimeError("KFA word and transcript counts disagree.")

    rows = []
    second_start = 0
    for index, word in enumerate(word_segments):
        ratio = sample_count / trellis.shape[0]
        actual_second_start = ratio * word.start / sr
        second_end = ratio * word.end / sr
        actual_second_end = second_end
        if index < len(word_segments) - 1:
            second_end = max(ratio * word_segments[index + 1].start / sr, second_end)
        text_segment = "".join(words[index][2])
        rows.append((
            text_segment,
            second_start,
            second_end,
            actual_second_start,
            actual_second_end,
            word.score,
        ))
        second_start = second_end
    return rows


class SilentAudioError(RuntimeError):
    pass


def require_audible_pcm(audio_path):
    import soundfile

    # Studio supplies normalized mono WAV. Check even on an emission cache hit,
    # and stop reading as soon as a block reaches the window highlight peak floor.
    peak_floor = 2 ** -14
    try:
        with soundfile.SoundFile(str(audio_path)) as audio:
            for block in audio.blocks(blocksize=16_000, dtype="float32", always_2d=True):
                if not block.size:
                    continue
                mono = block.mean(axis=1) if audio.channels > 1 else block
                if max(float(mono.max()), -float(mono.min())) >= peak_floor:
                    return
    except soundfile.LibsndfileError:
        # The one-shot CLI also accepts formats supported by librosa's decoder.
        import librosa
        mono, _ = librosa.load(str(audio_path), sr=16000, mono=True)
        if len(mono) and max(float(mono.max()), -float(mono.min())) >= peak_floor:
            return
    raise SilentAudioError("Audio is silent; no local word timing is available.")


def run_kfa(audio_path: Path, transcript: str, emission_cache_dir=None):
    """Force-align Gemini's Khmer transcript directly onto cached acoustic evidence."""
    log("Trying KFA Khmer forced alignment (local ONNX / CPU)...")
    require_audible_pcm(audio_path)
    emission, sample_count, sr = compute_kfa_emission(audio_path, emission_cache_dir)
    rows = align_kfa_emission(emission, sample_count, sr, transcript)
    words = []
    duration_ms = round(sample_count / sr * 1000)

    for row in rows:
        if not isinstance(row, (tuple, list)) or len(row) < 6:
            continue
        text_segment, _padded_start, _padded_end, actual_start, actual_end, score = row[:6]
        raw = str(text_segment or "").strip()
        if not raw:
            continue
        start_ms = max(0, min(duration_ms, round(float(actual_start) * 1000)))
        end_ms = min(duration_ms, round(float(actual_end) * 1000))
        if end_ms <= start_ms:
            continue
        item = {"text": raw, "startMs": start_ms, "endMs": end_ms}
        conf = clamp01(score)
        if conf is not None:
            item["confidence"] = conf
        words.append(item)

    if not words:
        raise RuntimeError("KFA produced no usable word alignments.")

    transcript_chars = len("".join(transcript.split()))
    aligned_chars = sum(len("".join(word["text"].split())) for word in words)
    char_coverage = aligned_chars / max(1, transcript_chars)
    if char_coverage < 0.35:
        raise RuntimeError(f"KFA alignment covered only {char_coverage:.0%} of transcript characters.")

    log(f"KFA complete: {len(words)} forced word anchors ({char_coverage:.0%} rough text coverage).")
    return {
        "transcript": transcript,
        "words": words,
        "engine": "kfa-local",
        "provider": "local",
        "model": KFA_MODEL_ID,
        "device": "cpu",
        "computeType": "onnxruntime",
        "directAlignment": True,
    }


def choose_device(requested: str):
    requested = requested.lower()
    if requested in {"cpu", "cuda"}:
        return requested
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda"
    except Exception:
        pass
    return "cpu"


def compute_type_for(device: str, requested: str):
    if requested.lower() != "auto":
        return requested
    return "float16" if device == "cuda" else "int8"


def load_whisper_model(model_name: str, requested_device: str, requested_compute: str):
    global _whisper_cache_key, _whisper_cache_value
    requested_key = (model_name, requested_device.lower(), requested_compute.lower())
    if _whisper_cache_key == requested_key and _whisper_cache_value is not None:
        log(f"Reusing faster-whisper fallback '{model_name}' from memory.")
        return _whisper_cache_value

    disable_onnx_telemetry()
    from faster_whisper import WhisperModel

    device = choose_device(requested_device)
    compute_type = compute_type_for(device, requested_compute)
    try:
        log(f"Loading faster-whisper fallback '{model_name}' on {device}/{compute_type}...")
        value = (WhisperModel(model_name, device=device, compute_type=compute_type), device, compute_type)
    except Exception as error:
        if requested_device.lower() == "auto" and device == "cuda":
            log(f"CUDA fallback initialization failed; retrying CPU/int8. Details: {error}")
            device = "cpu"
            compute_type = "int8" if requested_compute.lower() == "auto" else requested_compute
            value = (WhisperModel(model_name, device=device, compute_type=compute_type), device, compute_type)
        else:
            raise
    _whisper_cache_key = requested_key
    _whisper_cache_value = value
    return value


def run_faster_whisper(audio_path: Path, args, kfa_error: str):
    """Local-only ASR fallback. It supplies timing text; Gemini still owns final wording."""
    log(f"KFA could not be used for this clip. Falling back to local faster-whisper. Reason: {kfa_error}")
    model, device, compute_type = load_whisper_model(args.model, args.device, args.compute_type)

    segments, info = model.transcribe(
        str(audio_path),
        language=args.language,
        task="transcribe",
        beam_size=args.beam_size,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": args.vad_min_silence_ms},
        condition_on_previous_text=False,
    )

    words = []
    transcript_parts = []
    for segment in segments:
        text = (segment.text or "").strip()
        if text:
            transcript_parts.append(text)
        for word in segment.words or []:
            raw = (word.word or "").strip()
            if not raw or word.start is None or word.end is None:
                continue
            start_ms = max(0, round(float(word.start) * 1000))
            end_ms = round(float(word.end) * 1000)
            if end_ms <= start_ms:
                continue
            probability = getattr(word, "probability", None)
            item = {"text": raw, "startMs": start_ms, "endMs": end_ms}
            if probability is not None:
                item["confidence"] = clamp01(probability)
            words.append(item)

    if not words:
        raise RuntimeError("faster-whisper fallback returned no word timing anchors.")

    log(f"faster-whisper fallback complete: {len(words)} word anchors.")
    return {
        "transcript": " ".join(transcript_parts).strip() or " ".join(word["text"] for word in words),
        "words": words,
        "engine": "faster-whisper-local",
        "provider": "local",
        "model": args.model,
        "device": device,
        "computeType": compute_type,
        "detectedLanguage": getattr(info, "language", None),
        "languageProbability": getattr(info, "language_probability", None),
        "fallbackReason": kfa_error,
        "directAlignment": False,
    }


def options_namespace(options):
    return SimpleNamespace(
        disable_kfa=bool(options.get("disableKfa", False)),
        disable_whisper_fallback=bool(options.get("disableWhisperFallback", False)),
        model=str(options.get("model") or "turbo"),
        device=str(options.get("device") or "auto"),
        compute_type=str(options.get("computeType") or "auto"),
        language=str(options.get("language") or "km"),
        beam_size=max(1, int(options.get("beamSize") or 5)),
        vad_min_silence_ms=max(100, int(options.get("vadMinSilenceMs") or 400)),
        emission_cache_dir=options.get("emissionCacheDir"),
    )


def process_alignment(audio_path: Path, transcript: str, args):
    if not audio_path.exists():
        raise FileNotFoundError(f"Audio not found: {audio_path}")
    if not transcript.strip():
        raise RuntimeError("Gemini transcript was empty.")

    payload = None
    kfa_error = "KFA disabled by configuration"
    if not args.disable_kfa:
        try:
            payload = run_kfa(audio_path, transcript, args.emission_cache_dir)
        except SilentAudioError:
            raise
        except Exception as error:
            kfa_error = f"{type(error).__name__}: {error}"
            log(f"KFA alignment failed: {kfa_error}")

    if payload is None:
        if args.disable_whisper_fallback:
            raise RuntimeError(f"KFA failed and local Whisper fallback is disabled. {kfa_error}")
        payload = run_faster_whisper(audio_path, args, kfa_error)
    return payload


def window_frame_bounds(start_ms, end_ms, frame_count, sample_count, sample_rate):
    denominator = 1000 * sample_count
    return (
        min(frame_count, max(0, math.floor(start_ms * frame_count * sample_rate / denominator))),
        min(frame_count, max(0, math.ceil(end_ms * frame_count * sample_rate / denominator))),
    )


def align_window_variant(emission, pcm, clock, variant, budgets):
    import numpy as np
    from kfa.text_normalize import tokenize_phonemize
    from kfa.utils import backtrack, get_trellis, intersperse, merge_repeats, merge_words, vocabs

    n, rate, total_frames = clock
    first, end = window_frame_bounds(variant["startMs"], variant["endMs"], total_frames, n, rate)
    sliced = emission[first:end]
    phonetic, ids, owned_words = phonetic_words(
        (" ".join(line["text"].split()) for line in variant["lines"]), tokenize_phonemize, intersperse, vocabs)
    attempt = {"variant": variant["name"], "frames": len(sliced), "ids": len(ids)}
    if not ids:
        return {**attempt, "result": "no-fit"}, None
    if len(sliced) < len(ids):
        return {**attempt, "result": "frames-short"}, None
    cells = len(sliced) * len(ids)
    has_context = len(variant["lines"]) > 1
    if (has_context and (len(ids) > budgets["maxIds"] or cells > budgets["maxCells"])) or (
        not has_context and cells > budgets["maxCellsTargetOnly"]
    ):
        return {**attempt, "result": "budget"}, None
    blank_id = vocabs["[PAD]"]
    trellis = get_trellis(sliced, ids, blank_id=blank_id)
    try:
        path = backtrack(trellis, sliced, ids, blank_id=blank_id)
    except AssertionError:
        return {**attempt, "result": "no-fit"}, None
    segments = merge_words(merge_repeats(path, phonetic))
    # intersperse adds leading and trailing separators. merge_words emits
    # only non-separator runs, in the original acoustic item order.
    if len(segments) != len(owned_words) or any(
        segment.label != label for segment, (label, _, _) in zip(segments, owned_words)
    ):
        raise ValueError("KFA word and caption-line counts disagree.")

    # KFA has one trellis row per emission row. backtrack records time_index
    # in that row space; merge_repeats adds one to the last row for an exclusive
    # end, and merge_words takes the outer boundaries without shifting them.
    words = []
    for segment, (_, line, pieces) in zip(segments, owned_words):
        start_frame = first + segment.start
        end_frame = first + segment.end
        start_sample = start_frame * n // total_frames
        end_sample = (end_frame * n + total_frames - 1) // total_frames
        peak = float(np.max(np.abs(pcm[start_sample:end_sample])))
        words.append({
            "line": line, "text": "".join(pieces), "startFrame": start_frame,
            "endFrame": end_frame, "score": float(segment.score), "peak": peak,
        })
    return {**attempt, "result": "ok"}, words


def align_window_target(emission, pcm, clock, target, budgets):
    started = time.perf_counter()
    attempts = []
    result = {"id": target["id"], "attempts": attempts}
    for variant in target["variants"]:
        if variant["name"] == "target-wide" and (
            not attempts or attempts[-1]["result"] not in ("frames-short", "no-fit")
        ):
            continue
        try:
            attempt, words = align_window_variant(emission, pcm, clock, variant, budgets)
        except Exception:
            attempt, words = {
                "variant": variant["name"], "result": "error",
                "message": "KFA could not produce owned segments for this window.",
            }, None
        attempts.append(attempt)
        if words is not None:
            result["words"] = words
            break
    return {**result, "elapsedMs": (time.perf_counter() - started) * 1000}


def read_window_pcm(audio, namespace, expected_count, expected_rate):
    global _window_pcm
    import soundfile

    key = (namespace, audio_identity(audio))
    if _window_pcm is not None and _window_pcm[0] == key:
        return _window_pcm[1]
    _window_pcm = None
    # Studio normalizes to mono 16 kHz WAV. SoundFile supplies the same
    # float32 PCM as librosa.load and as the whole-audio peak check, without
    # initializing resamplers when no conversion is needed.
    pcm = None
    rate = 16000
    try:
        with soundfile.SoundFile(str(audio)) as source:
            if source.samplerate == rate and source.channels == 1:
                pcm = source.read(dtype="float32")
    except soundfile.LibsndfileError:
        pass
    if pcm is None:
        import librosa
        pcm, rate = librosa.load(str(audio), sr=16000, mono=True)
    if len(pcm) != expected_count or rate != expected_rate:
        raise ValueError("KFA PCM and emission clocks disagree.")
    if pcm.nbytes <= 64 * 1024 * 1024:
        _window_pcm = (key, pcm)
    return pcm


def invalidate_window_audio(request):
    global _window_pcm
    if _window_pcm is not None and _window_pcm[0][0] == request.get("cacheNamespace"):
        _window_pcm = None
    try:
        _emission_memory.pop(audio_identity(Path(request["audio"])), None)
    except OSError:
        pass
    return {"invalidated": True}


def process_window_request(request):
    options = options_namespace(request.get("options") or {})
    if options.disable_kfa:
        return {"unavailable": True}
    try:
        # The pinned KFA package downloads on import if its model is absent.
        # This route has no network authority; only the setup workflow may do so.
        from appdirs import user_cache_dir
        if not (Path(user_cache_dir()) / "kfa" / f"{KFA_MODEL_ID}.onnx").is_file():
            return {"unavailable": True}
        from kfa.text_normalize import tokenize_phonemize  # ensure runtime before per-window processing
        import librosa
    except ImportError:
        return {"unavailable": True}

    audio = Path(request["audio"])
    namespace = options.emission_cache_dir
    emission, n, rate = compute_kfa_emission(audio, None if request.get("audioSource") == "chunk" else namespace)
    if not request["targets"]:
        return {"prepared": True}
    frame_count = len(emission)
    pcm = read_window_pcm(audio, namespace, n, rate)
    clock = (n, rate, frame_count)
    return {
        "clock": {"sampleCount": n, "sampleRate": rate, "frameCount": frame_count},
        "targets": [
            align_window_target(emission, pcm, clock, target, request["budgets"])
            for target in request["targets"]
        ],
    }


def run_window_cli(args):
    if not args.output:
        raise RuntimeError("--output is required with --align-windows-request.")
    request = json.loads(Path(args.align_windows_request).read_text(encoding="utf-8"))
    payload = process_window_request(request)
    Path(args.output).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def process_server_request(request):
    action = str(request.get("action") or "align")
    if action == "align-windows":
        return process_window_request(request)
    if action == "invalidate-window-audio":
        return invalidate_window_audio(request)
    options = options_namespace(request.get("options") or {})
    if action == "warm":
        if not options.disable_kfa:
            get_kfa_session()
        return {"ready": True}
    if action == "prepare":
        audio = Path(str(request.get("audio") or ""))
        if not audio.exists():
            raise FileNotFoundError(f"Audio not found: {audio}")
        if options.disable_kfa:
            return {"prepared": False, "reason": "KFA disabled"}
        compute_kfa_emission(audio, options.emission_cache_dir)
        return {"prepared": True}
    if action != "align":
        raise ValueError(f"Unsupported local timing action: {action}")
    audio = Path(str(request.get("audio") or ""))
    transcript = str(request.get("transcript") or "").strip()
    return process_alignment(audio, transcript, options)


def serve():
    # The Node JSON-lines protocol is UTF-8 even when Windows pipes default
    # to a legacy code page. Set both directions before reading any requests.
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    log("Persistent local timing worker ready.")
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("request must be a JSON object")
            request_id = str(request.get("id") or "")
            if not request_id:
                raise ValueError("request id is required")
            # Third-party libraries occasionally print informational messages to
            # stdout. Redirect them to stderr so stdout remains a strict JSON-line
            # protocol for the Node parent process.
            with contextlib.redirect_stdout(sys.stderr):
                result = process_server_request(request)
            response = {"id": request_id, "ok": True, "result": result}
        except Exception as error:
            response = {
                "id": request_id,
                "ok": False,
                "error": f"{type(error).__name__}: {error}",
            }
        sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def cli_args():
    parser = argparse.ArgumentParser(description="Local Khmer timing worker for Sthang Studio Captions")
    parser.add_argument("--server", action="store_true")
    parser.add_argument("--align-windows-request")
    parser.add_argument("--audio")
    parser.add_argument("--transcript-file")
    parser.add_argument("--output")
    parser.add_argument("--disable-kfa", action="store_true")
    parser.add_argument("--disable-whisper-fallback", action="store_true")
    parser.add_argument("--model", default="turbo")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--compute-type", default="auto")
    parser.add_argument("--language", default="km")
    parser.add_argument("--beam-size", type=int, default=5)
    parser.add_argument("--vad-min-silence-ms", type=int, default=400)
    parser.add_argument("--emission-cache-dir")
    return parser.parse_args()


def run_cli(args):
    if not args.audio or not args.transcript_file or not args.output:
        raise RuntimeError("--audio, --transcript-file and --output are required outside --server mode.")
    audio = Path(args.audio)
    transcript = read_transcript(args.transcript_file)
    args.emission_cache_dir = args.emission_cache_dir or None
    payload = process_alignment(audio, transcript, args)
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def main():
    args = cli_args()
    if args.server:
        serve()
    elif args.align_windows_request:
        run_window_cli(args)
    else:
        run_cli(args)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"LOCAL_TIMING_ERROR: {error}", file=sys.stderr, flush=True)
        raise
