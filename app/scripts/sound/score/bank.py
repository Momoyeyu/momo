"""Fetch public domain acoustic instruments for the offline score renderer.

The sample cache belongs outside the checkout. No network or samples at runtime.
The recordings are from the two CC0 libraries credited in README.md.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# Library filenames name middle C 'C3'. Score notes use scientific pitch (C4).
SOURCES = {
    "VCSL": (
        "c1ea7bcc3c7309650ab0da9d15c9cd1fbc4a4c7e",
        {
            "folk": r"/Strumstick_Finger_Str[1-3]_Main_[A-G]#?[2-6]_vl[12]_rr[12]",
            "harmonica": r"/Harmonica-Hohner-Special20-C/Sustains/Soft/Hohner-Special20_Soft_[CEG][3-5]",
            "piano": r"/GPiano_sus_\S+_v[123]_rr1_Player",
            "upright": r"/Player_vl[12]_rr1_[A-G]#?[1-5]",
            "harp": r"/EWHarp_Normal_\S+_v[23]_RR1",
            "vibes": r"/Vibes_soft_\S+_v[12]_rr1_Main",
            "marimba": r"/Marimba_hit_Outrigger_\S+_(?:soft|med)_01",
            "glock": r"/glock_medium_\S+_01",
            "shaker": r"/Mid_Shaker(?:High|Low)Faster_(?:Down|Up)_rr[12]",
            "cajon": r"/Cajon_hit\d_(?:mp|pp)_rr[12]",
        },
    ),
    "VSCO-2-CE": (
        "440300901dfe9275fd84e0b7763af1f8443ae62e",
        {
            "concert": r"/Harp/KSHarp_\S+_mf",
            "plucked": r"/Cello Section/pizzT/pizzT_\S+_v[12]_RR[12]",
            "cello": r"/Cello Section/susvib/susvib_\S+_v[13]_1",
            "strings": r"/VlnEns_susVib_\S+_v[12]",
            "viola": r"/ViolaEns_pizz_\S+_v1_rr[12]",
            "bass": r"/BKCtbss_Pizz_\S+_v1_rr[12]",
            "clarinet": r"/DCClar_susLong_\S+_v[12]_rr1_sum",
            "flute": r"/LDFlute_susNV_\S+_v[12]_1",
        },
    ),
}


def download(url: str) -> bytes:
    return subprocess.check_output(["curl", "-fsSL", "--connect-timeout", "8", "--max-time", "37", url])


def catalog(folder: Path, repo: str):
    revision, patterns = SOURCES[repo]
    tree = folder / f"{repo}.json"
    if not tree.exists():
        tree.write_bytes(
            download(f"https://api.github.com/repos/sgossner/{repo}/git/trees/{revision}?recursive=1")
        )
    data = json.loads(tree.read_text())
    if data["sha"] != revision or data.get("truncated"):
        raise ValueError(f"Unexpected tree for {repo}")
    for entry in data["tree"]:
        path = entry["path"]
        for name, pattern in patterns.items():
            if not re.search(pattern + r"\.wav$", path):
                continue
            if name == "piano" and not re.search(r"_[A-G]#?[1-5]_", path):
                continue
            yield (folder / name / Path(path).name, repo, revision, path, entry["sha"])


def fetch(job):
    dest, repo, revision, path, expected = job

    def valid(data):
        prefix = f"blob {len(data)}\0".encode("ascii")
        return data.startswith(b"RIFF") and hashlib.sha1(prefix + data).hexdigest() == expected

    if dest.exists() and valid(dest.read_bytes()):
        return
    escaped = urllib.parse.quote(path)
    for url in [
        f"https://cdn.jsdelivr.net/gh/sgossner/{repo}@{revision}/{escaped}",
        f"https://fastly.jsdelivr.net/gh/sgossner/{repo}@{revision}/{escaped}",
        f"https://raw.githubusercontent.com/sgossner/{repo}/{revision}/{escaped}",
    ]:
        try:
            data = download(url)
        except subprocess.CalledProcessError:
            continue
        if valid(data):
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            return
    print(f"Recording unavailable or checksum mismatch: {path}", flush=True)
    return path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--workers", type=int, default=5)
    args = parser.parse_args()
    args.folder.mkdir(parents=True, exist_ok=True)
    jobs = [job for repo in SOURCES for job in catalog(args.folder, repo)]
    jobs.sort(
        key=lambda x: (
            any(v in x[0].stem for v in ("_v3_", "_v2_", "_vl2_", "_rr2", "_RR2")),
            x[0].parent.name,
        )
    )
    print(f"Checking {len(jobs)} recordings", flush=True)
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        failures = [x for x in pool.map(fetch, jobs) if x]
    if failures:
        raise SystemExit(f"{len(failures)} failures. Run again to retry.")
