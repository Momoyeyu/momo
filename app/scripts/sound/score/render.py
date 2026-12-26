"""Publish the 48 kHz game loops and independent stereo album masters.

The outside-of-repo session contains annotated MIDI, a score and six real stems.
Only the finished FLAC loops and website MP3 files go to the public directory.
"""

from __future__ import annotations

import argparse
import json
import subprocess
from collections import defaultdict
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path

import mido
import numpy as np
import soundfile as sf
import soxr

from arrival import connection, title
from chair import window
from companions import comfort, uplift
from early import early
from hours import daily, night
from instruments import SR, Bank
from lamp import lamp
from session import lufs, mix
from summer import summer
from window import evening, morning

TRACKS = (title, connection, daily, night, uplift, comfort, morning, evening, early, window, summer, lamp)
TICKS = 960
PROGRAMS = {
    "piano": 0,
    "upright": 1,
    "tine": 4,
    "ribbon": 89,
    "spark": 10,
    "pulse": 38,
    "harp": 46,
    "concert": 46,
    "viola": 45,
    "plucked": 45,
    "cello": 42,
    "strings": 48,
    "bass": 32,
    "clarinet": 71,
    "flute": 73,
    "harmonica": 22,
    "folk": 24,
    "marimba": 12,
    "vibes": 11,
    "glock": 9,
}


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def midi(score, folder):
    doc = mido.MidiFile(ticks_per_beat=TICKS)
    head = doc.add_track("Conductor")
    head.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(score.bpm)))
    head.append(mido.MetaMessage("time_signature", numerator=4, denominator=4))
    last = 0
    for part in score.sections:
        tick = TICKS * 4 * part["startBar"]
        head.append(mido.MetaMessage("marker", text=part["section"], time=tick - last))
        last = tick
    head.append(mido.MetaMessage("end_of_track", time=score.bars * 4 * TICKS - last))
    tracks = defaultdict(list)
    for note in score.notes:
        tracks[note.instrument].append(note)
    channels = iter(i for i in range(16) if i != 9)
    for name, notes in tracks.items():
        channel = next(channels) if name in PROGRAMS else 9
        t = doc.add_track(name)
        if channel != 9:
            t.append(mido.Message("program_change", program=PROGRAMS[name], channel=channel))
        events = []
        last = 0
        for n in notes:
            a = round(score.time(n.beat) * score.bpm * TICKS / 60)
            b = round(score.time(n.beat + n.duration) * score.bpm * TICKS / 60)
            events.extend([(a, n.key, min(127, round(145 * n.velocity))), (b, n.key, 0)])
        for tick, pitch, v in sorted(events):
            t.append(
                mido.Message(
                    "note_on" if v else "note_off", channel=channel, note=pitch, velocity=v, time=tick - last
                )
            )
            last = tick
    path = folder / "score.mid"
    doc.save(path)
    result = mido.MidiFile(path)
    assert sum(m.type == "note_on" for track in result.tracks for m in track) == len(score.notes)


def metrics(signal):
    x = signal.astype(np.float32)
    if x.ndim != 2 or x.shape[1] != 2 or not np.isfinite(x).all():
        raise ValueError("Expected two finite channels")
    peak = float(abs(x).max())
    oversampled = max(
        float(abs(soxr.resample(block, SR, SR * 4, quality="HQ")).max())
        for block in np.array_split(x, max(1, len(x) // (8 * SR)))
    )
    mono = float(10 * np.log10(np.mean(x.mean(axis=1) ** 2) / np.mean(x * x)))
    return {
        "seconds": round(len(x) / SR, 6),
        "peak": round(peak, 6),
        "rms": round(float(np.sqrt(np.mean(x * x))), 6),
        "integratedLUFS": round(float(lufs(x)), 2),
        "truePeak": round(float(20 * np.log10(oversampled)), 2),
        "monoLossDB": round(mono, 3),
    }


def verify_seam(x):
    # Three cycles, measured against the nearby slopes in both channels.
    edge = SR // 5
    slopes = abs(np.diff(np.vstack([x[-edge:], x[:edge]]), axis=0))
    limit = np.percentile(slopes, 99.95, axis=0) * 1.3
    three = np.concatenate([x[:, 0], x[:, 0], x[:, 0]])
    for i in (1, 2):
        assert three[len(x) * i] - three[len(x) * i - 1] == x[0, 0] - x[-1, 0]
    seam = abs(x[-1] - x[0])
    if any(seam > limit):
        raise ValueError(f"Discontinuous loop {seam} exceeds {limit}")
    return {
        "seam": round(float(max(seam)), 7),
        "localDerivativeLimit": round(float(max(limit)), 7),
        "threeLoopBoundaryCheck": True,
    }


def index_loop(path, frames):
    """Seek just past the pickup, then about every three seconds (RFC 9639)."""
    first, stride = 6 * 4096, 32 * 4096
    cuts = [0, *range(first, frames - SR, stride)]
    subprocess.run(
        ["metaflac", "--dont-use-padding", *(f"--add-seekpoint={frame}" for frame in cuts), str(path)],
        check=True,
    )


def public_mp3(piece, number, master, dest):
    filename = f"{piece.name}-ost.mp3"
    tags = {
        "title": piece.title,
        "artist": "Momoyeyu",
        "album": "Phase & Presence",
        "track": str(number) + "/" + str(len(TRACKS)),
        "genre": "Soundtrack",
    }
    args = [part for k, v in tags.items() for part in ("-metadata", k + "=" + v)]
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(master),
            "-map_metadata",
            "-1",
            "-codec:a",
            "libmp3lame",
            "-b:a",
            "224k",
            "-ar",
            str(SR),
            *args,
            str(dest / filename),
        ],
        check=True,
    )
    decoded, sr = sf.read(dest / filename, dtype="float32", always_2d=True)
    assert sr == SR and len(decoded) == sf.info(master).frames
    return filename, metrics(decoded)


def render(make, album, bank, public, session, index):
    score = make(album)
    piece = score.piece
    folder = session / ("album" if album else "game") / piece.name
    folder.mkdir(exist_ok=True, parents=True)
    midi(score, folder)
    write_json(
        folder / "score.json",
        {"piece": asdict(piece), "sections": score.sections, "notes": [asdict(n) for n in score.notes]},
    )
    target = -19.4 if album else -21.7
    signal, stems = mix(score, bank, loop=not album, target=target)
    recovered = np.zeros_like(signal)
    for name, stem in stems.items():
        path = folder / (name + ".flac")
        sf.write(path, stem, SR, subtype="PCM_24")
        recovered += sf.read(path, dtype="float32")[0]
    assert np.max(np.abs(recovered - signal)) < 1e-6, "Stems do not reconstruct the bus"
    del recovered, stems
    master = (folder / "master.flac") if album else public / (piece.name + ".flac")
    # Round once, at the destination bit depth. Retain exact silent gaps.
    raw = np.rint(signal * 32768).astype(np.int16)
    sf.write(master, raw, SR, subtype="PCM_16", compression_level=1.0)
    if not album:
        index_loop(master, len(raw))
    actual, sr = sf.read(master, dtype="int16")
    assert sr == SR and np.array_equal(actual, raw)
    pcm = actual.astype(np.float32) / 32768
    data = metrics(pcm)
    if abs(data["integratedLUFS"] - target) > 0.7 or data["truePeak"] > -1.3 or data["monoLossDB"] < -3.1:
        raise ValueError(f"{piece.name}: master outside limits {data}")
    data["stemsReconstructMaster"] = True
    if not album:
        data.update(verify_seam(pcm))
        clip = {
            "file": master.name,
            "title": piece.title,
            "titleEn": piece.english,
            "titleJa": piece.japanese,
            "bpm": piece.bpm,
            "key": piece.key,
            "bars": score.bars,
            "beatsPerBar": 4,
            "sampleRate": SR,
            "frames": len(pcm),
            "loopStart": 0,
            "loopEnd": len(pcm),
            "peak": data["peak"],
            "rms": data["rms"],
            "seam": data["seam"],
            "switchBars": list(range(0, score.bars, 4)),
            "sha256": sha256(master.read_bytes()).hexdigest(),
            "loudness": {"input_i": data["integratedLUFS"], "input_tp": data["truePeak"]},
        }
    else:
        name, web = public_mp3(piece, index, master, public)
        if web["truePeak"] > -0.7 or abs(web["integratedLUFS"] - target) > 0.8:
            raise ValueError("Encoded master outside limits")
        clip = {
            "number": index,
            "id": piece.name,
            "title": piece.title,
            "titleEn": piece.english,
            "titleJa": piece.japanese,
            "seconds": len(pcm) / SR,
            "file": name,
            "format": "MP3 224 kbps / 48 kHz",
            "sections": score.sections,
            "sha256": sha256((public / name).read_bytes()).hexdigest(),
            "qc": web,
        }
    print(piece.name, "album" if album else "game", data, flush=True)
    write_json(folder / "metrics.json", data)
    return clip, data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bank", type=Path, required=True)
    parser.add_argument("--session", type=Path, required=True)
    parser.add_argument("--public", type=Path, required=True)
    parser.add_argument("--sfx", type=Path, required=True)
    args = parser.parse_args()
    library = Bank(args.bank)
    args.public.mkdir(parents=True, exist_ok=True)
    records = json.loads(args.sfx.read_text(encoding="utf-8"))
    manifest = {"version": 3, "sfx": records.get("sfx", records), "music": {}, "album": []}
    quality = {}
    for number, make in enumerate(TRACKS, 1):
        loop, audit = render(make, False, library, args.public, args.session, number)
        track, master = render(make, True, library, args.public, args.session, number)
        loop["ostSeconds"] = track["seconds"]
        manifest["music"][track["id"]] = loop
        quality[track["id"]] = audit
        manifest["album"].append(track)
    write_json(args.public / "manifest.json", manifest)
    write_json(args.public / "quality.json", quality)
