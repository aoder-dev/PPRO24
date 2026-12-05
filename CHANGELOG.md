# Changelog

All notable changes to Character Scenepack Builder are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
