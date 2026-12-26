#!/usr/bin/env python3
"""Build web/data.json: commits and LOC per Home Assistant integration and release.

Standard library + git only. Releases that were already processed are kept in .cache/ and
reused on the next run, so an update only processes new releases.
"""

from __future__ import annotations

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import gzip
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / ".cache"
OUTPUT = ROOT / "web" / "data.json"
CORE_URL = "https://github.com/home-assistant/core.git"

# Predecessor of the first monthly release. Only needed to detect backports that were
# already part of 2020.12.0.
SEED_TAG = "0.118.0"
CACHE_VERSION = 6  # bump when parse_release() or the filter rules change

STABLE = re.compile(r"^20\d\d\.\d{1,2}\.\d+$")  # monthly (x.y.0) and patch releases, no betas
BETA = re.compile(r"^(20\d\d)\.(\d{1,2})\.0b(\d+)$")
DEV_REF = "refs/ha-integration-activity/dev"  # own ref, so no branch of the clone is touched
PR = re.compile(r"\(#(\d+)\)$")
COMPONENTS = "homeassistant/components/"
TESTS = "tests/components/"


def git(repo: Path, *args: str, stdin: bytes | None = None) -> bytes:
    """Run git and return stdout."""
    result = subprocess.run(
        ["git", "-C", str(repo), *args], input=stdin, capture_output=True, check=False
    )
    if result.returncode:
        sys.exit(f"git {args[0]} failed:\n{result.stderr.decode()}")
    return result.stdout


def fetch(repo: Path) -> None:
    """Fetch missing release tags and the current dev branch; existing tags stay as they are."""
    print("Fetching release tags and dev …")
    known = set(git(repo, "tag").decode().split())
    remote = git(repo, "ls-remote", "--tags", "--refs", CORE_URL).decode().splitlines()
    tags = [line.rpartition("refs/tags/")[2] for line in remote]
    missing = [t for t in tags if t not in known and (STABLE.match(t) or BETA.match(t))]
    git(
        repo, "fetch", "--no-tags", "--no-write-fetch-head", CORE_URL,
        f"+refs/heads/dev:{DEV_REF}", *(f"refs/tags/{t}:refs/tags/{t}" for t in missing),
    )  # fmt: skip


def prepare_repo(args: argparse.Namespace) -> Path:
    """Return the repo to analyse; without --repo a private clone is maintained."""
    if args.repo:
        repo = args.repo.expanduser().resolve()
        if args.fetch:
            fetch(repo)
        return repo
    repo = CACHE / "core.git"
    if not repo.exists():
        print("Cloning home-assistant/core (once, several hundred MB) …")
        CACHE.mkdir(exist_ok=True)
        partial = CACHE / "core.git.partial"
        if partial.exists():
            sys.exit(f"Found an incomplete clone, please delete it: {partial}")
        subprocess.run(["git", "clone", "--bare", CORE_URL, str(partial)], check=True)
        partial.rename(repo)
    fetch(repo)
    return repo


def find_dev(repo: Path) -> tuple[str, int] | None:
    """SHA and timestamp of the newest known dev: own ref or a remote-tracking branch."""
    refs = [DEV_REF]
    for line in git(repo, "remote", "-v").decode().splitlines():
        name, url, _ = line.split(maxsplit=2)
        if re.search(r"github\.com[:/]home-assistant/(core|home-assistant)(\.git)?$", url):
            refs.append(f"refs/remotes/{name}/dev")
    out = git(repo, "for-each-ref", "--format=%(objectname) %(committerdate:unix)", *refs)
    found = [(sha, int(date)) for sha, date in map(str.split, out.decode().splitlines())]
    return max(found, key=lambda item: item[1], default=None)


def unreleased(repo: Path, latest: str) -> list[tuple[str, str]]:
    """(name, SHA) of what comes after the latest release: newest beta (if any) and dev."""
    result = []
    current = tuple(map(int, latest.split(".")[:2]))
    betas = [
        (tuple(map(int, m.groups())), t)
        for t in git(repo, "tag").decode().split()
        if (m := BETA.match(t)) and tuple(map(int, m.groups()[:2])) > current
    ]
    if betas:
        tag = max(betas)[1]
        result.append((tag, git(repo, "rev-parse", f"{tag}^{{commit}}").decode().strip()))
    newest = result[-1][1] if result else f"{latest}^{{commit}}"
    released = int(git(repo, "log", "-1", "--format=%ct", newest))
    dev = find_dev(repo)
    if dev and dev[1] > released:
        result.append(("dev", dev[0]))
    else:
        print("No dev branch newer than the latest release found, use --fetch to include it.")
    return result


def classify(path: str) -> tuple[str, int, bool] | None:
    """Path -> (domain, 0=code/1=tests, counts towards LOC); None = not relevant."""
    for kind, prefix in enumerate((COMPONENTS, TESTS)):
        if path.startswith(prefix):
            domain, _, rest = path[len(prefix) :].partition("/")
            if not rest or (kind == 0 and rest.startswith("translations/")):
                return None  # translations/ used to be committed by a bot
            generated = kind == 1 and (
                rest.endswith(".ambr") or "fixtures/" in rest or "snapshots/" in rest
            )
            return domain, kind, not generated
    return None


def cache_file(prev: str, tag: str) -> Path:
    """Cache location of one release step."""
    return CACHE / "ranges" / f"v{CACHE_VERSION}-{prev[:12]}-{tag[:12]}.json.gz"


def parse_release(repo: Path, prev: str, tag: str) -> dict:
    """Analyse one release step; prev and tag are commit SHAs. Results are cached.

    commits: [sha, timestamp, author, subject, {domain: [+c, -c, +t, -t, touched]}].

    touched is a bit field: 1 = integration code, 2 = tests.
    domains: integrations contained in the release, date: its timestamp.
    """
    cache = cache_file(prev, tag)
    if cache.exists():
        return json.loads(gzip.decompress(cache.read_bytes()))

    raw = git(
        repo, "log", "--no-merges", "-M", "--numstat", "-z",
        "--format=%x01%H%x02%at%x02%an%x02%s", f"{prev}..{tag}",
        "--", COMPONENTS, TESTS,
    ).decode("utf-8", "replace")  # fmt: skip
    commits = []
    for chunk in raw.split("\x01")[1:]:
        tokens = chunk.split("\0")
        sha, timestamp, author, subject = tokens[0].split("\x02", 3)
        domains: dict[str, list[int]] = {}
        i = 1
        while i < len(tokens):
            parts = tokens[i].lstrip("\n").split("\t", 2)
            i += 1
            if len(parts) != 3:
                continue
            added, deleted, path = parts
            if not path:  # rename: old and new path follow
                path = tokens[i + 1]
                i += 2
                if added in "0-" and deleted in "0-":
                    continue  # moved only, content unchanged ("-" = binary file)
            if (hit := classify(path)) is None:
                continue
            domain, kind, count_loc = hit
            row = domains.setdefault(domain, [0, 0, 0, 0, 0])
            row[4] |= 1 << kind
            if count_loc and added != "-":  # "-" = binary file
                row[kind * 2] += int(added)
                row[kind * 2 + 1] += int(deleted)
        if domains:
            commits.append([sha, int(timestamp), author, subject.strip(), domains])

    result = {
        "commits": commits,
        "domains": sorted(domains_at(repo, tag)),
        "date": int(git(repo, "log", "-1", "--format=%ct", tag)),
    }
    cache.parent.mkdir(parents=True, exist_ok=True)
    tmp = cache.with_suffix(".tmp")
    tmp.write_bytes(gzip.compress(json.dumps(result).encode(), 5))
    tmp.replace(cache)
    return result


def domains_at(repo: Path, tag: str) -> set[str]:
    """Integrations (folders with a manifest.json) in a release."""
    names = git(repo, "ls-tree", "-r", "--name-only", tag, "--", COMPONENTS).decode()
    return {
        parts[2]
        for line in names.splitlines()
        if len(parts := line.split("/")) == 4 and parts[3] == "manifest.json"
    }


def read_manifests(repo: Path, wanted: list[tuple[str, str]]) -> dict[str, dict]:
    """Read the manifests for (domain, tag) pairs in a single git call."""
    query = "".join(f"{tag}:{COMPONENTS}{d}/manifest.json\n" for d, tag in wanted)
    out = git(repo, "cat-file", "--batch", stdin=query.encode())
    manifests, pos = {}, 0
    for domain, _ in wanted:
        end = out.index(b"\n", pos)
        size = int(out[pos:end].split()[2])
        manifests[domain] = json.loads(out[end + 1 : end + 1 + size])
        pos = end + size + 2
    return manifests


def deltas(values: list[int]) -> list[int]:
    """Differences between neighbours; ascending numbers get short and compress well."""
    return [b - a for a, b in zip([0, *values], values)]


def prune_cache(shas: list[str]) -> None:
    """Delete cached steps that are no longer needed, e.g. those of earlier dev states."""
    used = {cache_file(*step) for step in zip(shas, shas[1:])}
    for path in (CACHE / "ranges").glob("v*.json.gz"):
        if path not in used:
            path.unlink()


def main() -> None:
    """Build the data file."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", type=Path, help="existing full core clone")
    parser.add_argument(
        "--fetch", action="store_true", help="with --repo: fetch new release tags and dev first"
    )
    parser.add_argument(
        "--jobs", type=int, default=max(1, min(8, (os.cpu_count() or 4) - 2)),
        help="parallel git processes (default: %(default)s)",
    )  # fmt: skip
    args = parser.parse_args()
    start = time.monotonic()
    repo = prepare_repo(args)
    if git(repo, "rev-parse", "--is-shallow-repository").strip() == b"true":
        sys.exit("The clone is shallow, but the full history is required.")

    tags = sorted(
        (t for t in git(repo, "tag").decode().split() if STABLE.match(t)),
        key=lambda t: tuple(map(int, t.split("."))),
    )
    chain = [SEED_TAG, *tags]
    monthly = sum(t.endswith(".0") for t in tags)
    print(f"{monthly} monthly + {len(tags) - monthly} patch releases: {tags[0]} – {tags[-1]}")
    shas = git(repo, "rev-parse", *(f"{t}^{{commit}}" for t in chain)).decode().split()
    for name, sha in unreleased(repo, tags[-1]):
        print(f"Unreleased: {name} ({sha[:10]})")
        tags.append(name)
        shas.append(sha)

    with ThreadPoolExecutor(args.jobs) as pool:
        steps = list(pool.map(lambda p: parse_release(repo, *p), zip(shas, shas[1:])))
    prune_cache(shas)

    # Integrations: first/last release, metadata from the most recent manifest
    first: dict[str, int] = {}
    last: dict[str, int] = {}
    for index, step in enumerate(steps):
        for domain in step["domains"]:
            first.setdefault(domain, index)
            last[domain] = index
    manifests = read_manifests(repo, [(d, shas[last[d] + 1]) for d in sorted(last)])
    integrations = [
        {
            "domain": d,
            "name": m.get("name", d),
            "type": m.get("integration_type", ""),
            "quality": m.get("quality_scale", ""),
            "first": first[d],
            "last": last[d],
        }
        for d, m in manifests.items()
        if m.get("integration_type") != "virtual"  # references only, no code
    ]
    ids = {item["domain"]: i for i, item in enumerate(integrations)}

    # Backports exist twice (original on dev, cherry-pick in the rc/patch release).
    # Only the first release that shipped the change is counted.
    seen: set = set()
    commits: list[tuple] = []
    changes: list[tuple[int, ...]] = []
    duplicates = 0
    for release, step in enumerate(steps):
        kept = []
        for sha, timestamp, author, subject, domains in step["commits"]:
            match = PR.search(subject)
            key = int(match[1]) if match else (author, timestamp)
            if key in seen:
                duplicates += 1
                continue
            seen.add(key)
            rows = [(ids[d], *row) for d, row in domains.items() if d in ids]
            if release == 0 or not rows:
                continue  # release 0 is only the baseline
            if match:
                subject = subject[: match.start()].rstrip()
            pr = int(match[1]) if match else 0
            kept.append((timestamp, release, sha[:10], author, subject, pr, rows))
        # Newest first within a release; the web page relies on this order
        for _, *commit, rows in sorted(kept, key=lambda item: -item[0]):
            changes += [(len(commits), *row) for row in rows]
            commits.append(tuple(commit))

    # Most frequent authors first, so that they get the shortest numbers
    ranking = Counter(c[2] for c in commits).most_common()
    authors = {name: i for i, (name, _) in enumerate(ranking)}
    columns = list(zip(*changes))

    data = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "releases": [
            {"name": t.removesuffix(".0"), "tag": t, "date": s["date"]}
            for t, s in zip(tags, steps)
        ],
        "integrations": integrations,
        "authors": list(authors),
        # One array per field. "release" and "commit" hold differences to the previous entry.
        # The SHA is only needed (for the link) if a commit has no PR number (pr = 0).
        "commits": {
            "release": deltas([c[0] for c in commits]),
            "author": [authors[c[2]] for c in commits],
            "subject": [c[3] for c in commits],
            "pr": [c[4] for c in commits],
            "sha": {i: c[1] for i, c in enumerate(commits) if not c[4]},
        },
        "changes": {
            "commit": deltas(columns[0]),
            "integration": columns[1],
            "codeAdded": columns[2],
            "codeDeleted": columns[3],
            "testsAdded": columns[4],
            "testsDeleted": columns[5],
            "touched": columns[6],
        },
    }  # fmt: skip
    tmp = OUTPUT.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), "utf-8")
    tmp.replace(OUTPUT)
    print(
        f"{len(integrations)} integrations, {len(commits)} Commits "
        f"({duplicates} backport duplicates removed), {len(changes)} commit/integration pairs\n"
        f"{OUTPUT.relative_to(ROOT)}: {OUTPUT.stat().st_size / 1e6:.1f} MB "
        f"in {time.monotonic() - start:.0f} s"
    )


if __name__ == "__main__":
    main()
