"""Run TLC on the page watch model and its deliberately broken versions."""

import argparse
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOLS = Path.home() / ".pstack-tools" / "tla"
JAVA_NAME = "java.exe" if os.name == "nt" else "java"
JAVA = os.environ.get("GIRAFFES_TLA_JAVA") or str(TOOLS / "jdk-21.0.13+9" / "bin" / JAVA_NAME)
JAR = os.environ.get("GIRAFFES_TLA_JAR") or str(TOOLS / "tla2tools.jar")

# Each edit replaces an exact line in PageWatch.tla. The expected value names
# the invariant TLC must report first, or "pass" if the model must hold.
CHECKS = [
    ("code", "pass", []),
    # agent.ts:1494-1495 checks for waiting chat work before starting page reads.
    ("broken-start-ignores-stop", "NoReadStartsWhileStopWaiting", [
        ("CanCheckWatches == ~ChannelEventWaiting", "CanCheckWatches == TRUE"),
    ]),
    # agent.ts:1504 checks again when the page read returns.
    ("broken-result-ignores-stop", "NoNoticeQueuedWhileStopWaiting", [
        ("CanUseRead == ~ChannelEventWaiting", "CanUseRead == TRUE"),
    ]),
    # store.ts:2184 checks end_at in the update after the read.
    ("broken-result-ignores-expiry", "NoNoticeQueuedAtOrAfterExpiry", [
        ("ReadBeforeExpiry == now < EndAt", "ReadBeforeExpiry == TRUE"),
    ]),
    # store.ts:2148-2150 drops a queued notice in the same stop transaction.
    ("broken-stop-keeps-notice", "NoPendingNoticeAfterStop", [
        (
            "        /\\ outbox' = IF listed /\\ outbox = \"pending\" THEN \"dropped\" ELSE outbox",
            "        /\\ outbox' = outbox",
        ),
    ]),
]


def run(name, expected, edits, out):
    folder = out / name
    folder.mkdir()
    model_path = folder / "PageWatch.tla"
    spec = (HERE / model_path.name).read_text(encoding="utf-8")
    for old, new in edits:
        if spec.count(old) != 1:
            print(f"FAIL {name}: edit must match PageWatch.tla exactly once: {old.strip()}")
            return False
        spec = spec.replace(old, new)
    model_path.write_text(spec, encoding="utf-8", newline="\n")
    shutil.copyfile(HERE / "PageWatch.cfg", folder / "PageWatch.cfg")
    start = time.monotonic()
    proc = subprocess.run(
        [JAVA, "-XX:+UseParallelGC", "-cp", JAR, "tlc2.TLC", "-config", "PageWatch.cfg",
         "-workers", "1", "-metadir", "states", model_path.name],
        cwd=folder, capture_output=True, encoding="utf-8", errors="replace",
    )
    output = proc.stdout + proc.stderr
    (folder / "tlc.out").write_text(output, encoding="utf-8")
    broken = re.search(r"Invariant (\w+) is violated", output)
    if proc.returncode == 12 and broken:
        actual = broken.group(1)
    elif proc.returncode == 0 and "No error has been found" in output:
        actual = "pass"
    elif "Deadlock reached" in output:
        actual = "Deadlock"
    else:
        actual = f"error ({proc.returncode})"

    states = re.search(r"(\d+) distinct states found", output)
    distinct = states.group(1) if states else "?"
    passed = actual == expected
    verdict = "PASS" if passed else "FAIL"
    print(f"{verdict} {name}: expected {expected}, got {actual}. "
          f"{distinct} distinct states, {time.monotonic() - start:.1f}s")
    if not passed:
        print(f"  Read {folder / 'tlc.out'}")
    return passed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="a new or empty folder")
    parser.add_argument("--only", nargs="+", choices=[name for name, _, _ in CHECKS])
    args = parser.parse_args()
    out = args.out.expanduser().resolve()
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        parser.error("--out must be a new or empty folder")
    for path, override in [(JAVA, "GIRAFFES_TLA_JAVA"), (JAR, "GIRAFFES_TLA_JAR")]:
        if not Path(path).is_file():
            parser.error(f"missing {path}; see SKILL.md or set {override}")
    out.mkdir(parents=True, exist_ok=True)
    results = [run(*check, out) for check in CHECKS if not args.only or check[0] in args.only]
    return 0 if all(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
