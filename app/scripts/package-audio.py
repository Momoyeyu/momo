"""Build the renderer's lossless game clips directly into the temporary ASAR tree."""

import hashlib
import json
import sys
import wave
from pathlib import Path

import av


def verify_samples(original: Path, encoded: Path) -> None:
    with wave.open(str(original)) as wav, av.open(str(encoded)) as flac:
        for frame in flac.decode(audio=0):
            if (frame.sample_rate != wav.getframerate()
                    or frame.layout.nb_channels != wav.getnchannels()
                    or frame.format.name != "s16"
                    or frame.to_ndarray().tobytes() != wav.readframes(frame.samples)):
                raise ValueError(f"Decoded audio differs from {original.name}")
        if wav.tell() != wav.getnframes():
            raise ValueError(f"Truncated audio: {original.name}")


def compress_clip(original: Path, encoded: Path) -> None:
    with av.open(str(original)) as source, av.open(
        str(encoded), "w", options={"metadata_header_padding": "0"},
    ) as output:
        audio = source.streams.audio[0]
        if audio.format.name != "s16" or audio.channels not in (1, 2):
            raise ValueError(f"Expected 16-bit mono or stereo PCM: {original.name}")
        stream = output.add_stream(
            "flac", rate=audio.rate, layout="mono" if audio.channels == 1 else "stereo", format="s16",
        )
        for frame in source.decode(audio=0):
            output.mux(stream.encode(frame))
        output.mux(stream.encode(None))
    verify_samples(original, encoded)


def stage_audio(build_path: Path) -> None:
    source = Path(__file__).resolve().parents[1] / "frontend/dist/audio"
    destination = build_path / "frontend/dist/audio"
    manifest = json.loads((destination / "manifest.json").read_bytes())
    for clip in manifest["music"].values():
        name = clip["file"]
        if Path(name).name != name or not name.endswith(".flac"):
            raise ValueError(f"Invalid built-in music name: {name}")
        # The master is already lossless. Check the staged bytes, never transcode it twice.
        with (destination / name).open("rb") as track:
            if hashlib.file_digest(track, "sha256").hexdigest() != clip["sha256"]:
                raise ValueError(f"Damaged music file: {name}")
    for clip in manifest["sfx"].values():
        name = clip["file"]
        if Path(name).name != name or not name.endswith(".wav"):
            raise ValueError(f"Invalid built-in clip name: {name}")
        compress_clip(source / name, (destination / name).with_suffix(".flac"))


if __name__ == "__main__":
    stage_audio(Path(sys.argv[1]))
