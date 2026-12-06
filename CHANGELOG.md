# Changelog

All notable changes to Character Scenepack Builder are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [3.0.0] - 2026-12-06

### Added

- **Build info button.** Reads the `SPB manifest` off the selected sequence and
  prints the character, cut count, duration, build time, source and verification
  state. The host has exposed `readManifest` since 1.0, but nothing in the panel
  ever called it — the only way to see what a build recorded was to open the
  Markers panel and read JSON out of a marker comment by hand.
- The manifest now records **why** a build came out incomplete (`problems`), plus
  `requestedCuts` and `insertedCount`, so "verified: no" is actionable.
- `clearBuildJournal` command, used to drop an undo record for a build that
  created nothing.
- `_Previous builds` is now **pruned to three copies per sequence**. Every copy
  is a full sequence of clip references, so an unbounded bin made the `.prproj`
  grow on every rebuild. Copies renamed by hand are never touched.

### Changed

- **`npm run check` runs on Windows.** The checks moved from `tools/check.sh` to
  `tools/check.js` (Node only); the shell script is now a one-line shim, and CI
  and the release workflow call the Node runner. Premiere Pro is Windows/macOS
  only, so the previous bash-only runner could not be used where the panel is
  actually installed.
- The marker-history record keeps the newest **eight prefixes** instead of
  growing one entry per prefix ever written.
- The records report counts the build record as panel data and reports sizes in
  characters rather than labelling a character count "KB".
- `Docs`: `check.sh` references updated to `check.js`.

### Fixed

- **`compareVersions` sorted `rc.10` before `rc.9`.** Prerelease identifiers were
  compared as text, so the tenth release candidate was never offered to anyone
  on the ninth — and the release workflow only allows `-rc.<n>` tags.
- **Diagnostics never wrote next to the project.** `app.project.path` is the
  `.prproj` file, and a `Folder` built from a file path never exists, so the
  "beside the project" branch silently fell through to the desktop every time.
  The test fixture asserted the broken behaviour because its `Folder` stub
  claimed every path existed.
- **A source mark at tick 0 was treated as no mark.** An untrimmed master clip
  reports in point 0, which captured as "absent", so `spbRestoreMarks` cleared it
  and every build mutated the source clips it touched.
- **Master clip marks were not restored when the insert loop threw.** The restore
  ran after the loop with no `finally`, so an unexpected error left the project
  holding the build's in/out points permanently.
- **`humanDuration` could print `60.0s`.** The m:ss switch happened at a whole
  minute rather than where the one-decimal form would read 60.0.
- **`timecodeToTicks` accepted impossible timecode.** `99:99:99:99` became a cut
  far off the timeline; minutes, seconds, frame numbers and the dropped numbers
  of drop-frame timecode are now rejected.
- **An `audioSampleRate` mismatch warned on every build.** A freshly created
  sequence can report 0, and that was compared against the source rate.
- **Clearing marker history destroyed the build record.** The `markers` scope
  included `SPB build`, so a cleanup action silently removed the last build's
  undo; only `scope: all` drops it now.
- A sequence change made while `readManifest` was in flight is reported instead
  of being attributed to the wrong sequence.
- The previous-build prune grouped multi-word character names correctly and
  reports copies it could not delete instead of leaving them silently.
- Rescanning an unchanged sequence no longer loses labels to sub-frame rounding
  in the reported cut start (half-frame tolerance, as the import path already had).
- The panel reads host skin colours on both scales: CEP reports 0-255 channels
  but some hosts report 0-1 floats, and dividing those by 255 pinned the panel to
  the dark theme forever.
- The update banner no longer stays dismissed after a newer release appears, and
  its cache is stamped when the answer arrives rather than when the request left.

## [2.0.0] - 2026-12-05

### Added

- **Undo last build.** Before a rebuild touches anything, the clips each target
  sequence holds (track, position, media range) are recorded in an `SPB build`
  marker on the Main (Cut). One confirmed action refills the emptied sequences or
  deletes the ones the build created, then drops the record. Versioned builds are
  not recorded because they replace nothing; the journal is capped at 800 clips /
  14,000 characters and says so instead of offering a partial undo.
- **Batch build across a bin.** Pick a bin, press **Build bin**: every sequence
  in it is scanned for its own `Char:` markers and built from them, one sequence
  and one character at a time, with progress and a per-run summary. Unlabelled
  sequences are skipped and reported.
- **Update banner.** A cached, non-blocking request to the public releases API
  offers a newer stable version as a one-line banner with a download button and a
  per-version dismiss. Pre-releases are never offered.
- **`SPB-diagnostics.txt`.** Diagnostics writes the report next to the project
  (desktop, then temp folder, when the project is unsaved) in addition to the
  clipboard copy, so a bug report can be attached instead of retyped.
- **Field-verification harness.** The self-test now covers an end-to-end
  two-clip build, reports an `environment` block (host, project, project path,
  sequence, track) and keeps its per-call rows; `docs/SMOKE-TEST.md` is a runbook
  with a copy-paste results template for a physical Premiere 2024 machine.
- **Optional signed `.zxp`** (`tools/package-zxp.sh`) with a dev self-signed
  certificate, a production path through `ZXP_CERT`/`ZXP_CERT_PASSWORD`, and a
  documented `SKIPPED` exit when ZXPSignCmd is not installed.
- **Windows installer** (`tools/install-cep.ps1`): junction or copy, `-System`,
  `-Remove`, `-DryRun`, idempotent `PlayerDebugMode` per CEP version.
- **Pre-release channel.** `vX.Y.Z-rc.N` tags publish a GitHub prerelease and
  never move the "latest" pointer; `vX.Y.Z` publishes as latest.
- **Release checksums.** `tools/package.sh` writes `dist/SHA256SUMS.txt`, the
  release attaches it, and a delimited block in the release body carries the
  ZIP/ZXP SHA-256 values.

### Changed

- **Marker writes are chunked** (200 cuts per host call) with progress between
  chunks and the measured cost per cut in the log, so a 1,000+ cut timeline no
  longer freezes the panel for one long call.
- **The cut table is windowed above 300 visible cuts:** only the rows around the
  scroll position are in the DOM, with spacers keeping the scrollbar honest.
- **Host calls are queued instead of refused.** Two panel features asking for
  something at the same moment used to produce "Another host command is already
  running"; the bridge now serialises them.
- The release workflow is re-runnable: it creates a missing release, updates an
  existing one in place, uploads with `--clobber`, and edits only the checksum
  block of the notes, so hand-written release notes survive a re-run.
- The manifest's host range is now `[24.0,25.99]` (was `[22.0,99.9]`), matching
  what the project can claim; `docs/ARCHITECTURE.md` and the README carry a
  verified/expected/unsupported table.

### Fixed

- A chunked marker write reported its first slice as the whole timeline, so the
  panel stopped after 200 cuts. The panel now sends `chunk.total` and the host
  reports `done` against it.
- The host sliced the incoming chunk a second time (it is already the slice), so
  every chunk after the first wrote markers from the wrong offset.
- Later chunks recomputed the undo snapshot from the partially written timeline,
  which would have made "Undo marker write" restore a half-written state.
- Diagnostics reported its result only after a host round trip, so a failed
  clipboard produced no fallback message at the moment the user pressed it.

## [1.5.0] - 2026-12-05

### Added

- **Self-test measures the marker-comment limit** on your install and reports how
  many characters Premiere actually keeps on a marker, so the settings and undo
  records can be sized against a real number instead of a guess.
- **Plan CSV is now a full preflight**: it reports existing sequences that a
  rebuild would empty, bin names that differ only in case, characters that would
  be skipped as unchanged, and cuts that cannot be inserted, each with its reason.
- **Project records** inventory: the panel lists the `SPB manifest`,
  `SPB markers` and `SPB settings` records on every sequence, and can drop the
  records belonging to the scanned sequence in one confirmed action.
- **Use my settings** in the notice shown when a project's stored settings
  replace the local ones, plus a **reset to defaults** action for the naming
  card, so a project record can be escaped without hand-editing markers.
- The log reports how long a marker write took, so a very long timeline can be
  recognised as slow rather than "stuck".

### Changed

- Settings are written to the sequence only when an edit is committed (leaving a
  field, toggling a control) and only when the payload actually changed, instead
  of on every keystroke. This keeps Premiere's undo history and the project's
  dirty state out of simple typing.
- Character names are validated in the host as well as in the panel, so a bad
  name cannot reach a bin even when a command is called outside the panel.
- The release ZIP no longer contains the `uxp/` adapter skeleton, which is
  unverified and only relevant to the 25.x port.

### Fixed

- Changing the sequence while a settings write was pending could write the new
  sequence's record with the old sequence's values.

## [1.4.0] - 2026-12-05

### Added

- **Tagged releases attach an installable ZIP.** `tools/package.sh` builds
  `dist/com.scenepack.builder-<version>.zip` without the `.debug` DevTools port,
  and the release workflow refuses a tag that disagrees with `package.json`.
- **Settings and roster travel with the project.** Naming pattern, build options
  and characters are stored in an `SPB settings` marker on the sequence, so the
  same project opened on another machine keeps them.
- **Name validation** for characters that Premiere cannot use in a bin name
  (illegal characters, trailing dot or space, Windows device names, over 64
  characters); imported bad names warn and block the build until fixed.
- **Plan CSV** exports the exact insert plan — sequence names, insert times and
  media ranges — without creating anything.
- **Diagnostics** copies versions, project, scan summary, settings and recent log
  for a bug report.
- A **version-skew banner** when the panel and `hostscript.jsx` come from
  different installs.
- **Show** buttons on audit and failure log lines jump to the cut they mention.
- Timecode fuzz tests (including drop-frame round-trips) and a checked-in plan
  fixture.

### Changed

- Marker undo history is capped on very long sequences, and **Forget undo**
  removes it without touching the markers. A snapshot too large to store is
  dropped whole rather than restoring a subset.
- Changing the sequence in the picker drops cuts that belong to the old one.

### Fixed

- The panel no longer reports a marker write as undoable when the snapshot could
  not be stored on the sequence.

## [1.0.0] - 2026-11-01

First release: Scene Edit Detection cut scanning (clips or scene markers),
character assignment with keyboard labelling and review queue, per-character
contiguous or original-timecode sequence building with clamped and scene-safe
frame handles, marker write-back with read-back and conflict detection, source
audit, post-build verification, build manifests with incremental rebuild,
previous-build copies, Final Cut Pro XML export, and a self-test for the host
calls the panel depends on.
