# Changelog

All notable changes to Character Scenepack Builder are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [4.0.0] - 2026-12-06

### Added

- **The build manifest records why a build came out incomplete.** It already
  said `verified: false` / `complete: false`, but the reasons only existed in the
  activity log — once that scrolled away, or the panel was reopened, an
  incomplete sequence carried no explanation. A `problems` list (capped at 20,
  one line per failed cut or verification issue) now travels with the sequence,
  alongside `requestedCuts` and `insertedCount`, and the diagnostics report
  prints it under the build-manifest line. Older manifests simply lack the key.
- **CI compiles the Windows diagnostics runner.** `tools/testppro2024` was only
  ever built inside `release.yml`, so a Go compile error or `go vet` finding was
  first discovered during a tagged release, on the one artifact that exists
  solely as a build product. Every push now runs `go vet` and a
  `GOOS=windows` cross-build.

### Fixed

- **A large reference photo is refused before it is read.** Picking a 40 MP
  photo base64-encoded the whole file and decoded it into an `<img>` before the
  400 KB stored-size cap was consulted, blocking the panel and then reporting
  "not a small image". The file size is checked first (`fs.stat` where the host
  provides it, with a post-read length guard for hosts that do not) and anything
  over 12 MB is refused with an explanation, since the photo is shrunk to 128 px
  regardless.

### Changed

- The panel's diagnostics report prints each recorded build problem under the
  manifest line, so a copy-paste bug report carries the reason too.

## [3.6.0] - 2026-12-06

### Fixed

- **Timestamps are ES3-safe.** The host script called `Date#toISOString`,
  which ExtendScript does not provide, so marker memory, saved sessions,
  diagnostics and build records could fail on a real host while the Node stubs
  passed. Timestamps now come from `spbIsoNow()`, and the host suite removes
  `Date#toISOString` before loading the script so the dependency cannot return.
- **A marker deletion is verified.** `spbDeleteNamedMarker` re-finds the marker
  after deleting it instead of trusting `remove()`, and `clearRecords` reports
  only removals it has confirmed. A host that accepts the delete and keeps the
  marker is covered by a test.

## [3.5.0] - 2026-12-06

Correctness and tooling release: no new features, but a build can no longer
change your master clips' marks, a batch can no longer leave a misleading undo
record, and version/prerelease comparison, timecode validation, diagnostics
placement and the release checks are fixed. See below.

### Fixed

- **Prerelease versions compare numerically.** `compareVersions('2.0.1-rc.10',
  '2.0.1-rc.9')` returned -1, so a tester on `rc.9` was never offered `rc.10`;
  the suffix is now compared segment by segment with numeric segments as numbers.
- **Diagnostics writes next to the project again.** `app.project.path` is the
  `.prproj` file and `new Folder(file).exists` is false, so the "next to the
  project" branch never fired and every report silently went to the desktop; the
  file now goes into the project file's parent folder.
- **An in point at tick 0 survives a build.** An untrimmed clip starts at 0,
  which was captured as "no mark" and cleared afterwards — the build mutated the
  master clips' source marks for the commonest case on every run.
- **Source marks are restored in a `finally`.** If anything escaped the insert
  loop, the build's in/out points stayed on the user's media.
- **`59.96s` prints `1:00`,** not `60.0s`: the duration is rounded (to one
  decimal) before the one-minute branch.
- **`timecodeToTicks` rejects impossible timecode** (`99:99:99:99`, or frame 24
  at 24 fps) instead of silently turning a typo into a cut position.
- **A sequence reporting `audioSampleRate` 0 no longer warns** on every build;
  the fps comparison was already guarded this way.
- **`clearRecords` keeps the build journal** when asked to clear marker history
  or panel data. A new `build` scope drops only the one-step undo record; `all`
  still covers everything.
- **A build journal is replaced, never merged:** `beginBuild` deletes the
  previous record before writing the new one, and a batch only records the
  sequences it actually builds. A failed write leaves no undo rather than an
  older build's undo; a skipped sequence keeps the record it had.
- **`_Previous builds` keeps the newest five copies** and deletes older ones, so
  a full clone per reuse-and-rebuild no longer grows the `.prproj` for ever.
- **The bin list reports truncation** instead of silently hiding bins nested
  more than six levels deep.
- **Undo-build failure messages use the sequence's real frame rate** instead of a
  hardcoded 25 fps.
- **A dismissed update expires after a week or a panel version change,** and the
  update cache is stamped after the request rather than before it.
- **`spbDeleteNamedMarker` reports whether it removed anything,** and both
  branches are covered.
- **The build journal's clip cap is checked before an entry is recorded,** not
  after it.

### Changed

- `npm run check` works on Windows: the checks live in `tools/check.js`, and
  `tools/check.sh` is a thin wrapper that calls it (CI unchanged).
- Diagnostics includes the selected sequence's build manifest, so `readManifest`
  is no longer a host command the panel never calls.
- A host that reports skin colours as normalized 0-1 floats is scaled to 0-255
  instead of painting the panel dark; both shapes are tested.
- The panel's in-memory marker-memory cache is bounded (the record persisted on
  the sequence was already capped at 500 entries per list).
- Documented that a re-scan carries a label over only when the cut still starts
  on the same frame.

## [3.0.0] - 2026-12-06

### Added

- **Character references (photo + name).** Each character can carry a reference
  photo. **Photo…** reads a PNG/JPEG/WebP/GIF through the CEP file dialogs,
  shrinks it to a 128 px thumbnail and keeps it in the panel's own storage; the
  name is filled from the file name and stays editable. The thumbnail shows on
  the roster chip and on the cut table's character chips, so labelling is visual
  as well as by name. Photos never enter the 16,000-character `SPB settings`
  marker: they live under `scenepack.builder.references.v1` with caps (400 KB per
  photo, 2 MB in total, 60 references) that are checked before anything is
  written. Only `data:image/…;base64` URLs are accepted, on load and on save.
- **Rename & bin.** Renaming a character reference renames the roster entry,
  every cut assignment and the existing `<root>/<character>` bin through the new
  `renameCharacterBin` host command — which looks bins up without creating any,
  refuses a name that is already taken, renames the sequence inside the bin when
  it still carries exactly the old name, and reads the new name back so a host
  that ignores the write is reported instead of assumed to have worked.

### Changed

- An undo snapshot now carries the roster and the reference photos as well as the
  assignments, so a character rename undoes as one step (name, assignments and
  photo together) and can never leave a photo filed under a name the roster no
  longer has. Roster additions are still captured by the next snapshot rather
  than being a step of their own.
- Removing a character, **Reset settings** and undo all drop the matching
  reference photos, so no orphan picture can be left in storage.
- Diagnostics reports how many references carry a photo, how many are name-only
  and how much storage they use.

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
