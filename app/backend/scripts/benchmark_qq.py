"""Offline phone history comparison. Run from app/backend via python -m scripts.benchmark_qq.

Use the same file on both revisions. Compare matching digests only. For each
case, populate a fresh database and time repeated full snapshots after warmup.
The progress handler samples SQLite instructions in a separate untimed run.
"""
import argparse
import hashlib
import json
import os
import statistics
import tempfile
from pathlib import Path
from time import perf_counter


def measure(connection, snapshot, repeats):
    steps = 0

    def progress():
        nonlocal steps
        steps += 100
        return 0

    result = snapshot()
    digest = hashlib.sha256(json.dumps(result, sort_keys=True).encode()).hexdigest()[:16]
    connection.set_progress_handler(progress, 100)
    try:
        assert snapshot() == result
    finally:
        connection.set_progress_handler(None, 0)
    timings = []
    for _ in range(repeats):
        start = perf_counter()
        value = snapshot()
        timings.append((perf_counter() - start) * 1000)
        assert value == result
    return dict(ms=round(statistics.median(timings), 3), steps=steps, digest=digest)


def benchmark(case, messages, replies, repeats):
    with tempfile.TemporaryDirectory() as profile:
        os.environ["MOMO_DATA_DIR"] = profile
        from app.core import db, state
        from app.services import phone, delivery_ledger

        # Never open a player's profile, QQ or network connection.
        if state.DATA_DIR.resolve() != Path(profile).resolve():
            raise RuntimeError("Run each case in a fresh Python process")
        phone.social.get = lambda _: dict(accountId="bench", expectedSelfId="10001", enabled=True)
        phone.mods.integration_root = lambda _: profile
        try:
            delivery_ledger.ensure_schema()
            label = "{}" if case == "nameless" else '{"nickname":"Friend"}'
            start = perf_counter()
            with db.tx() as conn:
                conn.executemany("""
                    INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,
                                      peer_id,self_id,qq_metadata,sender_id)
                    VALUES(?,'qq','bench',?,?,'completed',?,?,?,'10001',?,?)
                """, ((str(i), str(i), f"Incoming {i}", str(i), f"{i:09}", str(20000+i%100),
                       label, str(20000+i%100)) for i in range(messages)))
                conn.executemany("""
                    INSERT INTO messages(session_id,seq,role,text,event_id,run_id,source,visible,at)
                    VALUES('live',?,'assistant','Reply',?,?,'qq',1,?)
                """, ((i+1, str(i), str(i), f"{i:09}a") for i in range(replies)))
                conn.executemany("""
                    INSERT INTO messages(session_id,seq,role,text,event_id,run_id,source,visible)
                    VALUES('live',?,'assistant','Local',?,?,'meeting',1)
                """, ((i+1, f"local-{i}", f"local-{i}") for i in range(replies, replies + messages//2)))
            populate = round((perf_counter()-start)*1000)
            pages = conn.execute("PRAGMA page_count").fetchone()[0]
            size = pages * conn.execute("PRAGMA page_size").fetchone()[0]
            return dict(case=case, messages=messages, answers=replies, samples=repeats,
                        populateMs=populate, dbBytes=size, home=measure(conn, phone.qq_snapshot, repeats),
                        thread=measure(conn, lambda: phone.qq_snapshot("20001"), repeats))
        finally:
            db.reset()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    cases = {"small": (1000, 500), "dense": (10000, 10000), "sparse": (100000, 50), "nameless": (100000, 50)}
    parser.add_argument("case", choices=cases)
    parser.add_argument("--samples", type=int, default=7)
    args = parser.parse_args()
    print(json.dumps(benchmark(args.case, *cases[args.case], args.samples)))
