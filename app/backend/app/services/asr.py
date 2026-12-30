"""内置 ASR：SenseVoice-Small(int8) + silero VAD，全部在 backend 进程内跑。

设计要点：
- 麦克风逐帧运行 VAD。起音立即通知聊天层，完整语段交给后台识别。
  SenseVoice 只能整段解码，下一次起音和停止录制不能等它返回。
- **语言**跟随设置里的对话语言（chatLang）：SenseVoice 支持
  auto/zh/en/ja/ko/yue。麦克风轻纠错模式使用 auto，支持混合输入。
- 安装资源不完整时报告错误；运行时不联网获取模型。
- 所有会话共用一个识别器，语言切换替换该实例；最后一条会话关闭即释放。
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .speech_window import SpeechWindow
from .spoken_language import multilingual, short_speech, shortened_pause

if TYPE_CHECKING:
    import numpy as np

SAMPLE_RATE = 16000
#: 单段最长 30s（超长由 VAD 自身切分；这里再兜一层，防内存爆）
MAX_SEGMENT_SECONDS = 30.0
VAD_THRESHOLD = 0.5
MIN_SILENCE_SECONDS = 0.45  # 断句灵敏度：太短会把句中停顿切成两句
MIN_SPEECH_SECONDS = 0.2

MODELS_DIR = Path(
    os.environ.get("MOMO_ASR_MODELS")
    or (Path(os.environ["MOMO_RESOURCES_DIR"]) / "asr" if os.environ.get("MOMO_RESOURCES_DIR")
        else Path(__file__).resolve().parents[2] / "models" / "asr")
)
SENSE_DIR = MODELS_DIR / "sense-voice"
MODEL_PATH = SENSE_DIR / "model.int8.onnx"
TOKENS_PATH = SENSE_DIR / "tokens.txt"
VAD_PATH = MODELS_DIR / "silero_vad.onnx"

#: chatLang → SenseVoice 语言码。ko/yue 暂不暴露（设置里只有中日英）。
_LANG = {"zh": "zh", "en": "en", "ja": "ja"}


class AsrError(RuntimeError):
    """内置 ASR 不可用（模型缺失/加载失败）。"""


def _ensure_onnxruntime_lib() -> None:
    """Preflight native libraries; packaged wheels must be usable as installed.

    The compatibility repair is restricted to a writable development virtualenv
    and discovers installed packages rather than assuming backend/.venv layout.
    Offline releases must pass native smoke tests during their platform build.
    """
    import importlib.metadata

    try:
        importlib.import_module("sherpa_onnx")
        return
    except ImportError as original:
        import sys
        if sys.prefix != sys.base_prefix:
            try:
                sherpa = importlib.metadata.distribution("sherpa-onnx")
                ort = importlib.metadata.distribution("onnxruntime")
                target = Path(sherpa.locate_file("sherpa_onnx/lib/libonnxruntime.dylib"))
                candidates = list(Path(ort.locate_file("onnxruntime/capi")).glob("libonnxruntime*.dylib"))
                if target.parent.is_dir() and candidates and not target.exists():
                    target.write_bytes(candidates[0].read_bytes())
                    importlib.import_module("sherpa_onnx")
                    return
            except (ImportError, OSError, importlib.metadata.PackageNotFoundError):
                pass
        raise AsrError(f"内置语音运行库不可用：{original}") from original


def missing_models() -> list[str]:
    """Missing/truncated model files; cheap status check, no model hashing."""
    need = {"sense-voice/model.int8.onnx": (MODEL_PATH, 239233841),
            "sense-voice/tokens.txt": (TOKENS_PATH, 315894),
            "silero_vad.onnx": (VAD_PATH, 1807522)}
    unavailable = []
    for name, (path, expected_size) in need.items():
        try:
            if not path.is_file() or path.stat().st_size != expected_size:
                unavailable.append(name)
        except OSError:
            unavailable.append(name)
    return unavailable


def ready() -> bool:
    return not missing_models()


# A single model remains resident even with multiple languages/sessions. All
# allocation and decoding use the same lock, so language changes cannot allocate
# duplicate recognizers concurrently.
_recognizers: dict[str, Any] = {}
_rec_lock = threading.RLock()
_session_lock = threading.Lock()
_verify_lock = threading.Lock()
_inference_active = False
_active_sessions = 0
_integrity_stamp: tuple | None = None


def _verify_models() -> None:
    """Hash at session start only when file metadata changes, never per frame."""
    global _integrity_stamp
    manifest_path = Path(__file__).resolve().parents[2] / "resources" / "asr" / "manifest.json"
    if os.environ.get("MOMO_RESOURCES_DIR") and not os.environ.get("MOMO_ASR_MODELS"):
        manifest_path = MODELS_DIR / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text())
        required = {"sense-voice/model.int8.onnx", "sense-voice/tokens.txt", "silero_vad.onnx"}
        entries = [entry for entry in manifest["files"] if entry["path"] in required]
        if {entry["path"] for entry in entries} != required or len(entries) != len(required):
            raise ValueError("Incomplete model manifest")
        files = [(MODELS_DIR / entry["path"], entry) for entry in entries]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise AsrError("内置语音资源清单缺失或损坏，请修复安装") from exc
    try:
        stamp = ((str(manifest_path), manifest_path.stat().st_mtime_ns),) + tuple(
            (str(path), path.stat().st_size, path.stat().st_mtime_ns) for path, _ in files)
        if stamp == _integrity_stamp:
            return
        for path, entry in files:
            if path.stat().st_size != entry.get("size_bytes"):
                raise AsrError(f"内置语音资源损坏：{entry['path']}")
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            if digest != entry.get("sha256"):
                raise AsrError(f"内置语音资源损坏：{entry['path']}")
    except OSError as exc:
        raise AsrError(f"内置语音资源缺失：{exc.filename}") from exc
    _integrity_stamp = stamp


def _drop_unused():
    # Called under _session_lock. A cancelled native ONNX call can finish
    # in its own thread. It still owns the only recognizer until it returns.
    if not _active_sessions and not _inference_active:
        _recognizers.clear()


@contextmanager
def _inference():
    global _inference_active
    with _rec_lock:
        with _session_lock:
            _inference_active = True
        try:
            yield
        finally:
            with _session_lock:
                _inference_active = False
                _drop_unused()


def _recognizer(lang: str) -> Any:
    """Return the sole resident recognizer, replacing it on language changes."""
    code = _LANG.get(lang, "auto")
    with _rec_lock:
        rec = _recognizers.get(code)
        if rec is not None:
            return rec
        _recognizers.clear()  # release old model before allocating its replacement
        try:
            _ensure_onnxruntime_lib()
            import sherpa_onnx

            rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(MODEL_PATH),
                tokens=str(TOKENS_PATH),
                num_threads=2,
                use_itn=True,
                language=code,
            )
        except Exception as e:
            raise AsrError(f"识别器加载失败：{e}") from e
        _recognizers[code] = rec
        return rec


def _vad(*, microphone=False, early=False) -> Any:
    _ensure_onnxruntime_lib()
    import sherpa_onnx

    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = str(VAD_PATH)
    # A short onset opens the interrupt path. Eleven silent 32 ms frames
    # avoid cutting a pause between a name and the rest of the sentence.
    cfg.silero_vad.threshold = .45 if microphone else VAD_THRESHOLD
    cfg.silero_vad.min_silence_duration = (.256 if early else .352) if microphone else MIN_SILENCE_SECONDS
    cfg.silero_vad.min_speech_duration = .064 if microphone else MIN_SPEECH_SECONDS
    cfg.silero_vad.window_size = 512
    cfg.sample_rate = SAMPLE_RATE
    return sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=MAX_SEGMENT_SECONDS)


@dataclass(frozen=True)
class Recognition:
    """An acoustic tag belongs to its segment, never to the shared decoder."""

    text: str
    event: str = ""

    @property
    def background(self) -> bool:
        # Speech_Noise is speech with noise. An absent/unknown tag is not
        # evidence against the speaker either.
        return self.event in {
            "<|BGM|>", "<|Sing|>", "<|nospeech|>", "<|Applause|>", "<|Laughter|>",
            "<|Cough|>", "<|Sneeze|>", "<|Breath|>", "<|Cry|>",
        }


@dataclass(frozen=True)
class SpeechSegment:
    session: AsrSession
    audio: np.ndarray
    preview: bool = False

    def check_withdrawal(self, preceding: SpeechSegment | None) -> Recognition | None:
        """One opportunistic local decode. No model queue or remote fallback."""
        if self.preview or len(self.audio) > 6 * SAMPLE_RATE:
            return None
        import numpy as np
        samples = self.audio
        if not isinstance(samples, np.ndarray):
            return None
        if preceding:
            if preceding.session is not self.session or len(preceding.audio) + len(samples) > 6 * SAMPLE_RATE:
                return None
            samples = np.concatenate((preceding.audio, samples))
        short = shortened_pause(samples, SAMPLE_RATE)
        if short is not None:
            return SpeechSegment(self.session, short, preview=True).recognize()
        return None

    def recognize(self) -> Recognition:
        if not self.preview:
            return self.session._decode(self.audio)
        # Do not queue speculation ahead of a confirmed segment while
        # warming the model or finishing a cancelled native inference.
        if not _rec_lock.acquire(blocking=False):
            raise AsrError("Preview skipped while the recognizer is busy")
        try:
            return self.session._decode(self.audio)
        finally:
            _rec_lock.release()


class AsrSession:
    """一条语音输入会话：喂 PCM 帧，吐出内部事件。

    事件形状（与前端约定）：
        {"type": "speech_started"}             VAD 判定开始说话（barge-in 用）
        SpeechSegment                         等待后台解码的语段
    """

    def __init__(self, lang: str, *, microphone=False) -> None:
        if not ready():
            raise AsrError("模型缺失：" + ", ".join(missing_models()))
        # Loading the array runtime belongs to the audio session, not status checks.
        try:
            import numpy as np
        except ImportError as error:
            raise AsrError("内置语音运行库不可用，请修复安装") from error
        global _active_sessions
        # A cancelled coroutine can leave one native VAD call in an executor.
        # Never release its detector mid-call. Decoding has its own lifetime.
        self._detector_lock = threading.Lock()
        self._closed = True
        self._lang = _LANG.get(lang, "auto")
        self._microphone = microphone
        self._speaking = False
        self._awaiting_segment = False
        self._quiet = 0
        self._early = None
        with _verify_lock:
            _verify_models()
        self._vad = _vad(microphone=True) if microphone else _vad()
        # A second endpoint previews the final three silent frames locally.
        if microphone:
            self._early = _vad(microphone=True, early=True)
        with _session_lock:
            _active_sessions += 1
            self._closed = False
        self._audio = None
        # int16 分帧残留（VAD 内部按 512 窗口处理，这里只需保证样本连续）
        self._carry = np.zeros(0, dtype=np.float32)
        if not microphone:
            try:
                self.warmup()
            except AsrError:
                self.close()
                raise

    def warmup(self):
        """Microphones start VAD immediately. Recorded clips load synchronously."""
        with _inference():
            if not self._closed:
                _recognizer(self._lang)

    def close(self) -> None:
        """Release VAD and, after the final session, the shared recognizer."""
        global _active_sessions
        with self._detector_lock, _session_lock:
            if self._closed:
                return
            self._closed = True
            self._vad = self._early = None
            self._audio = None
            self._carry = self._carry[:0].copy()
            _active_sessions -= 1
            _drop_unused()

    # ---- 音频入口 ----

    def transcribe_recording(self, pcm: bytes) -> str:
        """One complete QQ clip per session. Keep consonants before VAD onset."""
        if self._closed:
            raise AsrError("语音会话已关闭")
        if not pcm or len(pcm) % 2 or len(pcm) > 120 * SAMPLE_RATE * 2:
            raise ValueError("Invalid recording length")
        import numpy as np

        samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        window = 512
        # The saved clip has no pre-roll. Locate speech, then read the original
        # samples with 300 ms of context on each side. Do not feed silence or
        # count the same frames twice when two detections are close.
        margin = SAMPLE_RATE * 3 // 10
        previous_end = 0
        text = []
        for offset in range(0, samples.size, window):
            frame = samples[offset:offset + window]
            if frame.size < window:
                frame = np.pad(frame, (0, window - frame.size))
            self._vad.accept_waveform(frame)
            if offset + window >= samples.size:
                self._vad.flush()
            while not self._vad.empty():
                segment = self._vad.front
                start = max(previous_end, segment.start - margin)
                end = min(samples.size, segment.start + len(segment.samples) + margin)
                self._vad.pop()
                if end > start:
                    if words := self._transcribe(samples[start:end]).strip():
                        text.append(words)
                    previous_end = end
        return " ".join(text)

    def feed(self, pcm: bytes) -> list[dict[str, str] | SpeechSegment]:
        """喂一帧 s16le 16k mono，返回本帧产生的零到多个事件。"""
        with self._detector_lock:
            return self._feed(pcm)

    def _feed(self, pcm: bytes) -> list[dict[str, str] | SpeechSegment]:
        if self._closed:
            raise AsrError("语音会话已关闭")
        if not pcm:
            return []
        if len(pcm) % 2 or len(pcm) > SAMPLE_RATE * 2 * MAX_SEGMENT_SECONDS:
            raise AsrError("语音片段长度无效")
        import numpy as np

        samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        if self._carry.size:
            samples = np.concatenate([self._carry, samples])
            self._carry = np.zeros(0, dtype=np.float32)
        return self._consume(samples)

    def flush(self) -> list[dict[str, str] | SpeechSegment]:
        """在用户松手时交付尚未结束的语段。取消录音直接调用 close。"""
        with self._detector_lock:
            return self._flush()

    def _flush(self) -> list[dict[str, str] | SpeechSegment]:
        if self._closed:
            return []
        events: list[dict[str, str] | SpeechSegment] = []
        if self._carry.size:
            import numpy as np

            frame = np.pad(self._carry, (0, 512 - self._carry.size))
            self._carry = self._carry[:0].copy()
            events.extend(self._consume(frame))
        self._vad.flush()
        if self._early is not None:
            self._early.flush()
            while not self._early.empty():
                self._early.pop()
        self._quiet = 0
        if self._audio is not None:
            events.extend(self._drain_segments())
            self._audio.finish()
        if self._awaiting_segment:
            events.append({"type": "speech_discarded"})
            self._awaiting_segment = False
        self._speaking = False
        return events

    # ---- 内部 ----

    def _consume(self, samples: np.ndarray) -> list[dict[str, str] | SpeechSegment]:
        events: list[dict[str, str] | SpeechSegment] = []
        if self._audio is None:
            self._audio = SpeechWindow(
                int(SAMPLE_RATE * (MAX_SEGMENT_SECONDS + 2)), microphone=self._microphone,
            )
        # VAD 需要定长窗口；按 window_size 切，剩余留到下一帧
        win = 512
        n = samples.size
        usable = n - (n % win)
        for start in range(0, usable, win):
            frame = samples[start : start + win]
            self._audio.push(frame)
            self._vad.accept_waveform(frame)
            now = self._vad.is_speech_detected()
            if now and not self._speaking:
                # A residual single-bit impulse can fire Silero even in an
                # otherwise silent stream. Recheck while high so a real quiet
                # interruption can still start immediately after that impulse.
                if self._audio.confirms_onset():
                    self._speaking = True
                    self._awaiting_segment = self._microphone
                    events.append({"type": "speech_started"})
            elif not now:
                self._speaking = False
            if self._early is not None:
                self._early.accept_waveform(frame)
                self._quiet = self._quiet + 1 if frame.max() < .004 and frame.min() > -.004 else 0
                while not self._early.empty():
                    # Skip partial words, noisy pauses and speculative work
                    # on long speech. A missed preview only costs latency.
                    draft = self._early.front
                    if self._speaking:
                        audio = self._audio.take(draft, preview=True)
                        if self._quiet >= 6 and 0 < audio.size <= 7 * SAMPLE_RATE:
                            events.append(SpeechSegment(self, audio.copy(), preview=True))
                    self._early.pop()
            if not self._vad.empty():
                events.extend(self._drain_segments())
            if self._awaiting_segment and not now:
                # A retracted onset has no transcript. Do not leave typing
                # suspended or commit an old command on a silence timeout.
                self._awaiting_segment = False
                events.append({"type": "speech_discarded"})
        if n > usable:
            self._carry = samples[usable:].copy()
        return events

    def _drain_segments(self) -> list[SpeechSegment]:
        out = []
        while not self._vad.empty():
            samples = self._audio.take(self._vad.front)
            self._vad.pop()
            if not samples.size:
                continue
            # The recording ring is immediately reusable by the next frame.
            out.append(SpeechSegment(self, samples.copy()))
            self._awaiting_segment = False
        return out

    def _transcribe(self, samples: np.ndarray) -> str:
        # Stored voice attachments are deliberate recordings, not live input.
        return self._decode(samples).text

    def _decode(self, samples: np.ndarray) -> Recognition:
        with _inference():
            if self._closed:
                return Recognition("")
            rec = _recognizer(self._lang)

            def decode(audio):
                if self._closed:
                    raise AsrError("语音会话已关闭")
                stream = rec.create_stream()
                stream.accept_waveform(SAMPLE_RATE, audio)
                rec.decode_stream(stream)
                return stream.result

            if self._closed:
                return Recognition("")
            if self._microphone:
                samples = short_speech(samples, SAMPLE_RATE)
            result = decode(samples)
            if self._closed:
                return Recognition("")
            if self._lang == "auto" and self._audio is not None:
                text = multilingual(result, samples, SAMPLE_RATE, decode)
            else:
                text = str(result.text or "")
            return Recognition("") if self._closed else Recognition(text, getattr(result, "event", ""))


def status(lang: str) -> dict[str, Any]:
    """给设置页/探针用的状态。"""
    return {
        "engine": "sensevoice",
        "ready": ready(),
        "language": _LANG.get(lang, "auto"),
        "missing": missing_models(),
    }
