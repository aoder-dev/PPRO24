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

## Target host

| | |
|---|---|
| Premiere Pro | 2024 (24.x) |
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
   in place instead of duplicating them, and a cut you unassign loses its marker.
   Scanning reads those markers back, so reopening a project and pressing **Scan
   cuts** restores the labelling with no JSON import (cuts already labelled in
   the panel are never overwritten).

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
  uxp/manifest.json              UXP plugin manifest (Premiere 25.2+)
  uxp/host-uxp.js                UXP adapter skeleton (unverified — see its header)
  uxp/README.md                  port notes + API mapping
docs/
  ARCHITECTURE.md                layers, data contracts, algorithms, limits
  UI-LAYOUT.md                   wireframe + component/state inventory
  SETUP-AND-USAGE.md             install, run, walkthrough, troubleshooting
  SMOKE-TEST.md                  self-test runbook for a real Premiere session
  ASSIGNMENTS-FORMAT.md          JSON / CSV schemas for pre-labelling
tools/
  install-cep.sh                 link/copy the panel into the CEP extensions folder
  check.sh                       syntax + unit checks for the repo
  test-jsx.js                    runs hostscript.jsx against a stubbed Premiere DOM
```

## Quick start

```bash
tools/install-cep.sh              # symlink into the CEP extensions folder, prints the PlayerDebugMode commands
tools/check.sh                    # node --check on all panel JS + JSX logic tests
```

Then: enable `PlayerDebugMode`, restart Premiere Pro, **Window ▸ Extensions ▸
Character Scenepack Builder**. Full steps:
[docs/SETUP-AND-USAGE.md](docs/SETUP-AND-USAGE.md).

## Verified vs. not verified

- Verified in this repo (`tools/check.sh`): 73 assertions. Every panel file
  parses; the
  ExtendScript host runs against a stubbed Premiere DOM — JSON shim round-trips,
  clip and marker scanning, handle clamping, contiguous/timecode insert
  positions, mark capture/restore, bin/sequence naming and reuse, marker
  write-back and read-back (create / rename in place / clear / prefix isolation /
  parse back onto cuts / orphan reporting), scene-safe handle clamping, the
  rebuild preview (`exists` / `existingClips`), the self-test's full create →
  verify → delete cycle, session persistence and the `ok/error` protocol.
- **Not** verified: behaviour inside a real Premiere Pro 2024 session (no host
  available here). Instead of guessing, the panel ships a **Self-test** button
  that creates a throwaway bin + sequence, exercises `setSettings`,
  `createNewSequenceFromClips`, `TrackItem.remove`, `overwriteClip` and marker
  create/delete on your install, deletes everything again and reports pass/fail
  per call. See [docs/SMOKE-TEST.md](docs/SMOKE-TEST.md). Each of those calls also
  has a documented fallback, and the build reports any setting mismatch.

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
