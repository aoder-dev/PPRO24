# Character Scenepack Builder — Premiere Pro 2024

Turns a **Main (Cut)** sequence that already carries Scene Edit Detection cuts into
per-character, **contiguous (zero-gap) scenepack sequences**, organised by a
character bin/naming convention.

```
STEPS_SDR (Main Cut)                   Character Scenepacks /
 ├─ V1 cut 1  ─┐                        ├─ Lilith / Lilith
 ├─ V1 cut 2  ─┼─ assign characters ─▶  ├─ Cinderella / Cinderella
 ├─ V1 cut 3  ─┘                        └─ Priscilla / Priscilla
```

**Download:** [v3.6.0](https://github.com/aoder-dev/PPRO24/releases/tag/v3.6.0) —
`com.scenepack.builder-3.6.0.zip`, plus `SHA256SUMS.txt` and a signed `.zxp`
when the release has one. Unzip the archive into the CEP extensions folder as
`com.scenepack.builder`; there is nothing to build. Tags of the form
`v2.0.1-rc.1` are published as **pre-releases**: they are installable, but they
never move the "latest" pointer.

## Target host

| | |
|---|---|
| Premiere Pro | 2024 (24.x) — the target; 25.x loads through CEP 11, unverified |
| Panel tech | **CEP 11** (HTML/CSS/JS) |
| Timeline API | **ExtendScript** (`app.project`, `Sequence`, `TrackItem`, `Track`, `Bin`) |

Premiere Pro 2024 has **no UXP panel runtime** — UXP panels start at 25.2 (public
beta) / 25.6 (GA). CEP is therefore the only way to ship a working `v24.x` panel
that can also drive the ExtendScript DOM. `extension/uxp/` contains the manifest
and a clearly-marked adapter skeleton for the 25.x+ port; see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#the-uxp-question).

## What it does

1. **Scan** — reads V1 (or any chosen video track) of the Main (Cut) sequence and
   lists every cut clip with in/out timecode, duration and source name. If the
   sequence was not split into clips, it falls back to scene **markers**
   (sequence markers *and* clip markers, converted to sequence time).
2. **Assign** — chips per cut, multi-select + bulk assign, filters, JSON/CSV
   import/export for external pre-labelling.
3. **Name** — root bin (`Character Scenepacks`), optional per-character sub-bin,
   and a pattern (`{character}`, `{character}_Scenepack`, `{character}_{date}`…).
4. **Assemble** — per character: create/refresh a sequence that matches the
   Main (Cut) resolution / frame rate / PAR / audio layout, then insert the cuts
   **back-to-back with zero gaps** in Main (Cut) order, optionally with clamped
   frame handles, or at their **original Main (Cut) timecode**.
5. **Guarded** — assignments survive closing the panel (per sequence + cut
   fingerprint), assign/bulk/unassign/import are undoable, a rebuild that would
   empty existing sequences asks first, a long build can be cancelled between
   characters, and handles can be kept inside their own shot.
6. **Mark back, read back** — writes each cut's characters back onto the Main
   (Cut) as a sequence marker (`Char: Lilith, Cinderella`) at the cut start, with
   the in→out range and source clip in the comments. Re-running syncs the markers
   in place instead of duplicating them; a cut you empty becomes
   `Char: (cleared)`, a cut that was never labelled stays `Char: (unlabelled)`,
   so "never touched" stays distinguishable from "deliberately cleared".
   Scanning reads those markers back, so reopening a project and pressing **Scan
   cuts** restores the labelling with no JSON import (cuts already labelled in
   the panel are never overwritten). **Undo marker write** puts the markers back
   exactly as they were before the last write, and a marker renamed by hand is
   preserved and reported instead of overwritten. Both the undo snapshot and
   the names written last time live in an `SPB markers` marker on the sequence
   (JSON in its comments), so they survive a panel reload and a project opened
   on another machine. A write also reports how long it took, so a very long
   timeline reads as slow instead of "stuck".
7. **Audit, then verify** — before anything is built the source track is checked
   for gaps, overlaps, duplicate media ranges, very short cuts, offline media,
   nested sequences and duration/media mismatches. After every build the new
   sequence is re-read and compared with the plan: clip count, clip positions,
   per-clip in/out and total duration.
8. **Remember what it built** — each built sequence carries an `SPB manifest`
   marker (JSON in the marker comments) recording the cut signature, the build
   settings, the source fingerprint, and whether that build verified and
   completed. With **Rebuild only changed characters** on, a character whose
   cuts, settings and source are unchanged is skipped and reported instead of
   being torn down and rebuilt.
9. **Hand off** — export the Main (Cut) as **Final Cut Pro XML**
   (`Sequence.exportAsFinalCutProXML`) so the same edit opens in Resolve or FCP
   without a manual rebuild, next to the existing JSON/CSV assignment exports.
   **Plan CSV** writes the exact insert plan (sequence names, insert times, media
   ranges) *before* anything is created, so a build can be reviewed first. It is
   also the preflight: existing sequences a rebuild would empty (with their clip
   counts), bin names that differ only in case, characters skipped as unchanged
   and cuts that cannot be inserted each get a row or a log line with the reason.
10. **Portable settings** — the naming pattern, build options and roster are
    stored on the sequence in an `SPB settings` marker as well as in the browser.
    Opening the project on another machine (or after clearing site data) keeps
    the roster and the pattern instead of starting from defaults. When a project's
    record differs from the panel's own settings, a notice offers **Keep** or
    **Use mine**, and **Reset settings** restores every default (assignments are
    kept). The record is written only when an edit is committed, and only if the
    payload changed, so typing in a field does not dirty the project.
11. **Safe names, honest support** — a character name that Premiere cannot use
    (illegal characters, a trailing dot, a Windows device name, over 64
    characters) is rejected before it becomes a bin, and a build is blocked
    until imported bad names are fixed. **Diagnostics** copies the versions,
    source, settings and recent log to the clipboard for a bug report, and a
    panel/hostscript version mismatch (a half-updated install) is called out at
    boot instead of failing later. **Records** lists the bookkeeping markers
    (`SPB manifest`, `SPB markers`, `SPB settings`) on every sequence and can drop
    the panel's records from the scanned sequence in one confirmed action without
    touching the `Char:` markers or the timeline.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:46c6c9e19ac5eacf1d84b5baf2550f83c37f6574f8d36ce10b08c2b411ba5e3b -->

12. **Undo the last build** — a rebuild prepares a separate sequence and keeps
    the previous sequence in `_Build undo`, including its clip edits. The
    rebuilt sequence gets the original name and a new ID; existing references
    still point to the previous sequence. **Undo last build** moves the original
    back to its name and bin, or deletes a sequence created by the build. It
    applies only to characters the build reached. Versioned builds do not
    replace a sequence and are not recorded for undo.



<!-- /coderabbit-ai-generated:v1 -->

13. **Batch a whole bin** — pick a bin and **Build bin**: every sequence in it is
    scanned for its own `Char:` markers and built from them, one character and
    one sequence at a time, with per-sequence progress and a summary. A sequence
    with no markers is skipped and reported, never guessed at.
14. **Long timelines** — markers are written in slices of 200 cuts, so the panel
    repaints between host calls, shows progress and logs the measured ms per cut.
    Above 300 visible cuts the table switches to a window: only the rows around
    the scroll position exist in the DOM, with spacers standing in for the rest,
    so 2,500 cuts do not build 15,000 nodes inside CEP's Chromium.
15. **Knows when it is out of date** — one cached request to the public releases
    API offers a newer version as a one-line banner with a download button. A
       pre-release is never offered, a failure is a single log line, and the panel is
   never blocked. **Diagnostics** now also writes `SPB-diagnostics.txt` next to
   the project (desktop, then temp folder, when the project is unsaved) as well
   as copying it.
16. **Character references** — a photo plus a name per character. **Photo…**
    reads a PNG/JPEG/WebP/GIF through the CEP file dialogs, shrinks it to a
    card-sized thumbnail and keeps it in this panel's own storage (capped: 400 KB
    per photo, 2 MB in total, 60 references); the name is filled from the file
    name (`Lilith_ref.png` → `Lilith`), stays editable and becomes the roster
    entry, so it travels with the project like any hand-typed character. The
    thumbnail shows on the roster chip and on the cut table's character chips.
    **Rename & bin** renames the character, every assignment, the existing
    `<root>/<character>` bin and the sequence inside it (when that still carries
    exactly the old name) in one step, and **Ctrl/Cmd+Z** undoes all of it
    together. A bin whose name is already taken is reported, never merged, and a
    host that ignores the rename is reported instead of assumed to have worked.

## Repository layout

```
extension/                       the panel (this is what you install)
  CSXS/manifest.xml              CEP manifest — bundle id com.scenepack.builder
  .debug                         Chrome DevTools port 8092
  index.html                     panel markup
  css/panel.css                  host-theme aware styles
  lib/csinterface-lite.js        minimal CSInterface (drop in Adobe's file instead if you prefer)
  js/timecode.js                 ticks ⇄ frames ⇄ timecode (incl. drop-frame)
  js/state.js                    settings, naming tokens, plan building
  js/bridge.js                   promise layer over ExtendScript
  js/panel.js                    controller: scan/assign/build/import/export
  jsx/hostscript.jsx             ExtendScript host: scan, plan, bins, sequences, inserts
  uxp/manifest.json              UXP plugin manifest (Premiere 25.2+; not in the release ZIP)
  uxp/host-uxp.js                UXP adapter skeleton (unverified — see its header)
  uxp/README.md                  port notes + API mapping
docs/
  ARCHITECTURE.md                layers, data contracts, algorithms, limits
  UI-LAYOUT.md                   wireframe + component/state inventory
  SETUP-AND-USAGE.md             install, run, walkthrough, troubleshooting
  SMOKE-TEST.md                  self-test runbook for a real Premiere session
  ASSIGNMENTS-FORMAT.md          JSON / CSV schemas for pre-labelling
package.json                     npm scripts + jsdom (dev only; the panel has no runtime deps)
tools/
  install-cep.sh                 link/copy the panel into the CEP extensions folder (macOS, bash)
  install-cep.ps1                Windows installer: junction/copy, PlayerDebugMode, -Remove, -DryRun
  package.sh                     builds dist/com.scenepack.builder-<version>.zip + SHA256SUMS.txt (no .debug, no uxp/)
  package-zxp.sh                 optional signed .zxp via ZXPSignCmd (self-signed dev cert when no cert is given)
  release-note-checksums.py      replaces only the SHA-256 block of a release body, never the hand-written notes
  check.js                       syntax + version + wiring + unit checks (npm run check); check.sh just calls it
  test-jsx.js                    runs hostscript.jsx against a stubbed Premiere DOM
  test-panel.js                  boots index.html in jsdom and drives the panel
  test-timecode.js               tick/timecode fuzz + drop-frame checks
  testppro2024/main.go           Windows runner: drives the open panel over its debug port, writes a log
.zxpignore                       what a .zxp build must never contain (the scripts enforce it; ZXPSignCmd does not read it)
.github/workflows/
  ci.yml                         npm ci + tools/check.sh on every push
  release.yml                    on a v* tag: check, verify tag == version, attach the ZIP
```

## Shipping the Windows diagnostics tool

`testppro2024.exe` is a build artifact, not source: `dist/` is git-ignored and
nothing under it is committed. The release workflow builds it from the single
reviewed file `tools/testppro2024/main.go` (Go standard library only), next to
the ZIP, and lists it in `SHA256SUMS.txt` and the release's checksum block. The
same build by hand:

```bash
cd tools/testppro2024
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o ../../dist/testppro2024.exe .
```

It drives the panel that is already running over the CEP debug port
(`extension/.debug`, 8092), so it needs no Premiere menu and no clipboard: see
[docs/SMOKE-TEST.md](docs/SMOKE-TEST.md) §2.

## Quick start

```bash
npm ci                            # jsdom, for the headless panel tests only
bash tools/install-cep.sh         # macOS/Git Bash: symlink into the CEP extensions folder + PlayerDebugMode commands
#   Windows PowerShell instead:
#   powershell -ExecutionPolicy Bypass -File tools/install-cep.ps1 -Copy
npm run check                     # syntax, versions, wiring, host logic, timecode and the jsdom panel suite
#   (node tools/check.js; runs on Windows too, no bash needed)
bash tools/package.sh             # optional: dist/com.scenepack.builder-<version>.zip to copy elsewhere
```

Tagged releases (`v2.0.0` and later) attach that ZIP and its `SHA256SUMS.txt` to
the GitHub release, so a machine without the repo only needs to unzip it into the
CEP extensions folder. `bash tools/package-zxp.sh` builds the optional signed
`.zxp` (a self-signed development certificate needs `PlayerDebugMode`; a
production build needs your own `.p12` via `ZXP_CERT`/`ZXP_CERT_PASSWORD`).

Then: enable `PlayerDebugMode`, restart Premiere Pro, **Window ▸ Extensions ▸
Character Scenepack Builder**. Full steps:
[docs/SETUP-AND-USAGE.md](docs/SETUP-AND-USAGE.md).

## Verified vs. not verified

| Runtime | Status |
|---|---|
| Premiere Pro **2024 (24.x)** | The target. Every assertion below runs against a **stubbed** Premiere DOM; the field run on real hardware is still pending — [docs/SMOKE-TEST.md](docs/SMOKE-TEST.md) is the runbook and   the results template, and it is the gate for calling 3.5.0 field-verified. |
| Premiere Pro **2025 (25.x)** | Expected to load (CEP 11, same panel runtime). Never run. |
| Premiere Pro **2022–2023** | Not supported: `CSXS/manifest.xml` starts its host range at 24.0. |
| **UXP** (25.2+) | Not supported. `extension/uxp/` is a skeleton only and is not in any release artifact. |

- Verified in this repo (`tools/check.js`): **219 host assertions + 101 panel
  assertions + 13 timecode checks**, jsdom booting the real `index.html`, plus a
  1,000-cut marker write and a 2,500-cut render. Every panel file parses, every
  version field agrees, the release ZIP/sums are checked in CI, and CI also runs
  `go vet` plus a `GOOS=windows` build of the diagnostics runner.
  The ExtendScript host runs against a stubbed Premiere DOM — JSON shim
  round-trips, clip and marker scanning, handle clamping, contiguous/timecode
  insert positions, mark capture/restore, bin/sequence naming and reuse,
  previous-build clones, marker write-back and read-back (create / rename in
  place / clear / placeholders / prefix isolation / manual-edit conflicts /
  snapshot undo / parse back onto cuts / orphan reporting), marker states, the
  `SPB markers` memory record (write/read after a host reload, conflict
  detection from it, undo from it and its removal when consumed),
  scene-safe handle clamping, the rebuild preview (`exists` / `existingClips`),
  source audit, post-build verification, build manifests and incremental
  skipping, XML export (including the file-written check), the `SPB settings`
  record (write/read after a host reload, size refusal, prefix isolation) and the
  plan preview (rows, insert times, nothing created, compared against
  `tools/fixtures/plan-preview.json`; regenerate with `UPDATE_FIXTURES=1 node
  tools/test-jsx.js`), the plan preflight (existing sequence and clip counts,
  skipped cuts with reasons, case-only bin collisions), host-side name
  validation, the records inventory and its scoped cleanup, the marker-comment
  size probe, the self-test's full
  create → verify → delete cycle, session persistence and the `ok/error`
  protocol, the build journal (record, restore, created-sequence delete,
  versioned-build refusal), bin listing, the chunked marker write (a re-write
  must not replace the snapshot with its own result), the diagnostics file
  (project folder, sanitised name, desktop fallback), 1,000-cut scale, the
  bin rename (success with read-back, name conflict, missing bin, per-character
  bins off, illegal name, sequence rename when the name matches) and the
  reference store (name from a photo path, size and total caps, rename
  migration, corrupt-photo rejection). The panel suite covers boot/settings,
  scan and cut table, keyboard labelling, review queue, Timeline selection,
  playhead sync, marker undo, marker-history cleanup, incremental skipping,
  import merging, XML and plan export, name validation, version skew,
  diagnostics (clipboard and file), shortcut targets, the update banner (newer
  release, dismissal, prerelease, failure), the undo button, a batch build over
  a bin, chunked marker writes, windowed rendering of 2,500 cuts, and the
  reference editor (photo pick with the name taken from the file, save, photo
  removal, oversized refusal, rename with the bin arguments, duplicate refusal,
  and one undo/redo step covering the name, the assignments and the photo).
- **Not** verified: behaviour inside a real Premiere Pro 2024 session (no host
  available here). The Self-test now reports per-call rows plus the measured
  marker-comment limit, and `SPB-diagnostics.txt` records the environment for a
  report; [docs/SMOKE-TEST.md](docs/SMOKE-TEST.md) states the four calls a field
  run must prove. Instead of guessing, the panel ships a **Self-test** button
  that creates a throwaway bin + sequence, exercises `setSettings`,
  `createNewSequenceFromClips`, `TrackItem.remove`, `overwriteClip` and marker
  create/delete on your install, deletes everything again and reports pass/fail
  per call. It also measures the **marker-comment limit** of your build — how
  many characters a marker actually keeps — so the `SPB` record and undo
  snapshots are sized against a measured number rather than a guess. See
  [docs/SMOKE-TEST.md](docs/SMOKE-TEST.md). Each of those calls also has a
  documented fallback, and the build reports any setting mismatch.

## Design decisions worth knowing

- **Insert by media range, not by copy.** ExtendScript cannot copy a `TrackItem`
  between sequences. Each cut is re-inserted from its *source* `ProjectItem`
  with `setInPoint/setOutPoint` (mediaType `4`) and `Track.overwriteClip`, so the
  result is clean, full-quality media — never a nested sequence or a rendered
  copy. The master clip's source marks are captured and restored afterwards.
- **Contiguous is the default.** Insert positions are a running cursor, so gaps
  are impossible by construction; `timecode` mode is opt-in.
- **One host call per character.** ExtendScript blocks the panel, so the build
  loop yields between characters and the progress bar stays honest.
- **Never guess a media length.** Tail handles extend only when the media length
  is readable; otherwise they are skipped and reported.
- **Markers are matched by prefix, not by position alone.** A marker counts as
  the panel's only when its name starts with the configured prefix, so writing
  is idempotent and Scene Edit Detection's own markers are never renamed or
  deleted.
- **The build record is a marker, not a side file.** Premiere exposes no API for
  a text project item, so the manifest lives as an `SPB manifest` marker at 0
  with JSON in its comments. It travels with the project, is deleted with the
  sequence, and is never confused with an assignment marker (different name).
- **"Unchanged" means verified and complete, not merely built.** A sequence that
  failed read-back or landed short of its plan is rebuilt on the next run; only
  a clean, fully inserted build can be skipped.
- **Undo is never lossy.** The marker history is capped on very long sequences,
  and when the snapshot itself would not fit it is dropped entirely (the button
  says so) rather than restoring a subset over markers that were just deleted.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:b6f2c5a01e4bf5ab02c11131ae280e448896ffccda1997bf179ae1b869b06b45 -->

- **Build undo keeps the original sequence.** The `SPB build` marker records
  sequence IDs and requires the previous sequences in `_Build undo`. Keep
  these sequences while they are referenced or needed for undo. Older records
  that stored only clip positions and ranges cannot safely restore clip edits.



<!-- /coderabbit-ai-generated:v1 -->

- **Long work is sliced, never interrupted.** ExtendScript cannot be
  interrupted, so marker writes go out in 200-cut chunks with a repaint between
  them, and the cut table renders a window of rows instead of the whole timeline.
- **The update check never gets in the way.** One cached request, no prompt, no
  blocking call, no telemetry: a newer stable tag adds a banner, anything else
  (offline, rate limit, pre-release) adds nothing or one log line.
- **One release, one version.** `tools/check.js` fails unless the host, panel,
  both manifests and `package.json`/`package-lock.json` all read the same
  version, and the release workflow refuses a tag that does not match it.
