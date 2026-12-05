#!/usr/bin/env python3
"""Keep the SHA-256 block of a GitHub release body current without touching notes.

The release workflow pipes an existing release body through this script, so a
re-run of the same tag updates only the delimited block:

    <!-- spb:checksums:start -->
    ...generated from dist/SHA256SUMS.txt...
    <!-- spb:checksums:end -->

Everything outside those markers is copied byte for byte. That is the point:
hand-written release notes survive a workflow re-run, and a body that has never
had the block (an older release, or one created by hand) simply gets it
appended.

Usage
    python3 tools/release-note-checksums.py --sums-file dist/SHA256SUMS.txt < body.md > body.new.md
    python3 tools/release-note-checksums.py --sums-file dist/SHA256SUMS.txt --check < body.md
    python3 tools/release-note-checksums.py --self-test

Exit status: 0 on success, 1 on a bad sums file or (with --check) a missing or
stale block, 2 on a usage error. No third-party modules, no network access.
"""

import argparse
import re
import sys

START = "<!-- spb:checksums:start -->"
END = "<!-- spb:checksums:end -->"

# POSIX ``sha256sum`` writes "<digest>  <name>"; ``shasum -a 256`` writes the
# same thing and BSD adds a "*" for binary mode, so both are accepted.
_SUM_LINE = re.compile(r"^([0-9a-fA-F]{64})\s+\*?(.+)$")


def parse_sums(text):
    """Turn SHA256SUMS text into a sorted [(digest, name)] list.

    Raises ValueError with the offending line number, so a malformed or empty
    sums file fails the release instead of publishing an empty checksum block.
    """
    sums = []
    for number, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = _SUM_LINE.match(line)
        if not match:
            raise ValueError(
                "line %d is not '<sha256>  <file>': %s" % (number, line[:120])
            )
        digest, name = match.group(1).lower(), match.group(2).strip()
        if not name:
            raise ValueError("line %d has no file name" % number)
        sums.append((digest, name))
    if not sums:
        raise ValueError("no checksums found; package the archive before publishing")
    sums.sort(key=lambda entry: entry[1])
    return sums


def render_block(sums):
    """The exact text that lives between (and including) the markers."""
    width = max(len(name) for _, name in sums)
    del width  # names are printed as-is; keeps the block diff-friendly
    lines = [START, "", "**SHA-256**", "", "```"]
    lines.extend("%s  %s" % (digest, name) for digest, name in sums)
    lines.extend(
        [
            "```",
            "",
            "Verify with `sha256sum -c SHA256SUMS.txt` "
            "(macOS: `shasum -a 256 -c SHA256SUMS.txt`).",
            "",
            END,
        ]
    )
    return "\n".join(lines)


def apply_block(body, sums):
    """Return ``body`` with its checksum block replaced, or appended if absent."""
    block = render_block(sums)
    start = body.find(START)
    if start == -1:
        base = body.rstrip()
        return (base + "\n\n" + block + "\n") if base else (block + "\n")
    end = body.find(END, start + len(START))
    if end == -1:
        raise ValueError(
            "the release body contains %s without a matching %s; fix the body by hand"
            % (START, END)
        )
    end += len(END)
    # body[:start] and body[end:] are used verbatim: nothing outside the markers
    # is re-rendered, re-wrapped or re-ordered.
    return body[:start] + block + body[end:]


def check_body(body, sums):
    """(ok, message) for --check; ok means the block exists and is current."""
    block = render_block(sums)
    start = body.find(START)
    if start == -1:
        return False, "checksum block is missing"
    end = body.find(END, start + len(START))
    if end == -1:
        return False, "checksum block starts but never ends"
    end += len(END)
    current = body[start:end]
    if current == block:
        return True, "checksum block is current"
    return False, "checksum block is stale"


def _self_test():
    sums = parse_sums(
        "b" * 64 + "  com.scenepack.builder-9.9.9.zip\n"
        + "A" * 64 + "  com.scenepack.builder-9.9.9.zxp\n"
    )
    # Sorted by file name, so the block is stable between runs and machines.
    assert [name for _, name in sums] == [
        "com.scenepack.builder-9.9.9.zip",
        "com.scenepack.builder-9.9.9.zxp",
    ], sums
    assert sums[1][0] == "a" * 64, "digests are lower-cased"

    block = render_block(sums)
    assert block.startswith(START) and block.endswith(END), block

    # 1. empty body: the block alone, with one trailing newline
    out = apply_block("", sums)
    assert out == block + "\n", repr(out)

    # 2. body without markers: notes kept, block appended
    notes = "Hand written notes.\n\n- one\n- two"
    out = apply_block(notes, sums)
    assert out.startswith("Hand written notes.\n\n- one\n- two\n\n"), repr(out)
    assert out.endswith(block + "\n"), repr(out[-80:])

    # 3. body with markers: only the block changes, the surroundings survive
    body = (
        "Intro paragraph.\n\n"
        + START
        + "\nold checksums\n"
        + END
        + "\n\nOutro with trailing spaces   \n"
    )
    out = apply_block(body, sums)
    assert "old checksums" not in out
    assert out.startswith("Intro paragraph.\n\n" + START), repr(out[:80])
    assert out.endswith("\n\nOutro with trailing spaces   \n"), repr(out[-80:])
    assert out.count(START) == 1 and out.count(END) == 1

    # 4. applying twice is the same as applying once
    assert apply_block(out, sums) == out, "the replacement is not idempotent"

    # 5. --check agrees with apply_block
    ok, message = check_body(body, sums)
    assert not ok and "stale" in message, message
    ok, message = check_body(out, sums)
    assert ok, message
    ok, message = check_body("no block here", sums)
    assert not ok and "missing" in message, message

    # 6. a half-written block is an error rather than a silent duplicate
    try:
        apply_block(START + "\nno end marker\n", sums)
    except ValueError:
        pass
    else:
        raise AssertionError("a block without an end marker should be refused")

    # 7. refusing junk, empty and nameless lines
    for bad in ("", "not a checksum", "b" * 63 + "  short.zip", "b" * 64 + "   "):
        try:
            parse_sums(bad)
        except ValueError:
            pass
        else:
            raise AssertionError("parse_sums accepted %r" % bad)

    # 8. a hash-only change is still a change (no stale cached block)
    other = parse_sums("c" * 64 + "  com.scenepack.builder-9.9.9.zip")
    assert render_block(other) != block
    assert not check_body(out, other)[0]

    print("release-note-checksums: 8 self-test groups passed")


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Maintain the delimited SHA-256 block of a release body."
    )
    parser.add_argument("--sums-file", help="SHA256SUMS.txt to render into the block")
    parser.add_argument(
        "--check", action="store_true", help="report whether the block is current"
    )
    parser.add_argument("--self-test", action="store_true", help="run the self-tests")
    args = parser.parse_args(argv)

    if args.self_test:
        _self_test()
        return 0
    if not args.sums_file:
        parser.error("--sums-file is required unless --self-test is used")

    try:
        with open(args.sums_file, "r", encoding="utf-8") as handle:
            sums = parse_sums(handle.read())
    except (OSError, ValueError) as exc:
        sys.stderr.write("release-note-checksums: %s\n" % exc)
        return 1

    body = sys.stdin.read()
    if args.check:
        ok, message = check_body(body, sums)
        print("release-note-checksums: %s" % message)
        return 0 if ok else 1
    try:
        sys.stdout.write(apply_block(body, sums))
    except ValueError as exc:
        sys.stderr.write("release-note-checksums: %s\n" % exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
