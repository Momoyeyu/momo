"""Only the model interpreter imports ONNX Runtime and builds the tokenizer."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys

REVISION = "761b726dd34fb83930e26aab4e9ac3899aa1fa78"
MODEL_ID = f"Xenova/multilingual-e5-small@{REVISION}:int8:mean:l2:e5-prefix:v1:max512"
DIMENSION = 384
MAX_REQUEST = 1024 * 1024
ERRORS = {
    "identity": "Bundled embedding manifest has a different model identity",
    "size": "Bundled embedding resource has invalid size",
    "checksum": "Bundled embedding checksum failed",
    "resources": "Bundled embedding resources unavailable",
    "inference": "Local embedding inference failed",
}


def _verify(root: Path) -> str | None:
    manifest = json.loads((root / "manifest.json").read_bytes())
    if manifest["model_identity"] != MODEL_ID:
        return "identity"
    for entry in manifest["files"]:
        path = root / entry["path"]
        if path.stat().st_size != entry["size_bytes"]:
            return "size"
        with path.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != entry["sha256"]:
                return "checksum"
    return None


class Encoder:
    def __init__(self, root: Path):
        import onnxruntime as ort
        from tokenizers import Tokenizer

        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        self.tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
        self.tokenizer.enable_truncation(max_length=512)
        self.tokenizer.enable_padding(pad_id=1, pad_token="<pad>")
        self.session = ort.InferenceSession(
            str(root / "model_quantized.onnx"), sess_options=options, providers=["CPUExecutionProvider"]
        )

    def encode(self, role: str, text: str) -> list[float]:
        import numpy as np

        encoded = self.tokenizer.encode(f"{role}: {text}")
        values = {
            "input_ids": np.array([encoded.ids], dtype=np.int64),
            "attention_mask": np.array([encoded.attention_mask], dtype=np.int64),
            "token_type_ids": np.array([encoded.type_ids], dtype=np.int64),
        }
        feeds = {item.name: values[item.name] for item in self.session.get_inputs()}
        tokens = self.session.run(None, feeds)[0]
        mask = values["attention_mask"][..., None]
        pooled = (tokens * mask).sum(axis=1) / mask.sum(axis=1).clip(min=1)
        vector = pooled[0]
        norm = np.linalg.norm(vector)
        if not np.isfinite(vector).all() or norm <= 0 or len(vector) != DIMENSION:
            raise ValueError("Invalid local embedding output")
        return (vector / norm).astype(float).tolist()


def _reply(value: str | list[float]) -> None:
    sys.stdout.buffer.write(json.dumps(value, allow_nan=False).encode() + b"\n")
    sys.stdout.buffer.flush()


def serve() -> int:
    """Read only [role, text] on the inherited pipe. Never echo raw exceptions."""
    encoder = None
    while frame := sys.stdin.buffer.readline(MAX_REQUEST + 1):
        if len(frame) > MAX_REQUEST or not frame.endswith(b"\n"):
            return 2
        try:
            request = json.loads(frame)
        except (ValueError, RecursionError):
            return 2
        if (not isinstance(request, list) or len(request) != 2 or
                request[0] not in ("query", "passage") or not isinstance(request[1], str)):
            return 2
        if encoder is None:
            try:
                root = Path(os.environ["MOMO_E5_DIR"])
                error = _verify(root)
                if error:
                    _reply(error)
                    return 1
                encoder = Encoder(root)
            except Exception:
                _reply("resources")
                return 1
        try:
            _reply(encoder.encode(*request))
        except Exception:
            _reply("inference")
            return 1
        del frame, request
    return 0
