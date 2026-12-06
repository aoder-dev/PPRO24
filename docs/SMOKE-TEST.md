# Field verification in Premiere Pro

**Status: not yet field-verified.** The test suite runs `hostscript.jsx` against a
stubbed Premiere Pro DOM — 216 host assertions, the jsdom panel suite and the plan
fixtures all pass, and none of them has ever run inside Premiere Pro. This
runbook is how that gap closes, and until a results table from a real machine is
attached to a release, "works in Premiere Pro" means "works against a faithful
stub of it".

This document is the **gate for claiming 3.6.0 field-verified**: run it, fill in
the results template, and fix or file everything that fails before the release is
presented as verified.

---

## 1. Prerequisites

1. **Install the panel** — see [SETUP-AND-USAGE.md](SETUP-AND-USAGE.md). Either
   `tools/install-cep.sh` from a checkout or the release ZIP unzipped into the CEP
   extensions folder as `com.scenepack.builder`.
2. **Allow unsigned panels** (a development install is not signed):
   - macOS: `defaults write com.adobe.CSXS.11 PlayerDebugMode 1`, the same for
     `CSXS.12`, then `killall cfprefsd`.
   - Windows: a String value `PlayerDebugMode = 1` under
     `HKEY_CURRENT_USER\SOFTWARE\Adobe\CSXS.11` (and `CSXS.12`).
3. **Restart Premiere Pro.**
4. **Open a project with a real edit**: a sequence that carries Scene Edit
   Detection cuts on V1, or scene markers. Nothing in the self-test touches your
   media, but it does need a clip to work with.
5. Record the environment before you start: **Premiere Pro version** (Help ▸
   About), OS and version, and whether the panel came from the ZIP or a checkout.
   These go in the report — a result without a host version is not a result.

## 2. Run the in-panel Self-test

**Windows shortcut.** `testppro2024.exe` (a release asset, built from
`tools/testppro2024/main.go`) runs this self-test plus the scan, dry run and
environment checks without any clicking. Open the panel, then run it; it writes
`%USERPROFILE%\Documents\ScenePack Builder\testppro2024-latest.log` and exits
`0` (all passed), `1` (a check failed) or `2` (panel not reachable). It reads
the panel over the CEP debug port, so it needs `PlayerDebugMode` and the panel
installed from the same release. The log contains the panel's own Diagnostics
text plus one line per check with a hint; send that file.

1. **Window ▸ Extensions ▸ Character Scenepack Builder**.
2. Select the Main (Cut) sequence in **① Source** (or open it in the Timeline and
   press **Active**).
3. Click **Self-test** in the panel header.

The self-test creates a throwaway bin (`SPB Self Test <timestamp>`) and a
sequence, exercises the host calls the panel depends on, deletes both again and
re-selects your sequence. **Nothing you own is modified.**

## 3. What the run must cover

Four things decide whether the panel works at all. All four are covered by the
Self-test and the end-to-end build below; the report must show a row for each.

| # | Must be proven | Where it is exercised |
|---|---|---|
| 1 | `Track.overwriteClip` inserts a media range at a given time | Self-test row *a clip range can be inserted on V1 (`overwriteClip`)* |
| 2 | `Sequence.setSettings` matches resolution, PAR, frame rate and audio | Self-test row *Main (Cut) settings can be applied (`Sequence.setSettings`)* |
| 3 | A marker comment keeps long JSON (the `SPB` records are sized from this) | Self-test row *marker comments keep long text (record size probe)* — it reports the measured character limit |
| 4 | End-to-end build: scan → assign → build two characters, contiguous, verified | §5 **End-to-end build** below |

## 4. Expected result shape

The activity log prints one summary line and then **one row per call**: the call
name, a pass/fail mark, and — where there is one — the measured value. The shape
is what matters, not the exact wording:

```
Self-test on Premiere 24.6.0: N passed, M failed.
  ✓ project is open — STEPS.prproj
  ✓ a Main (Cut) sequence is available — STEPS_SDR · 23.976 fps · V1
  ✓ that sequence has a clip to test with — STEPS.mov
  ✓ a temporary bin can be created — SPB Self Test 1764…
  ✓ a sequence can be created from that clip — SPB Self Test
  ✓ the new sequence can be emptied (TrackItem.remove) — 1 clip(s) removed
  ✓ Main (Cut) settings can be applied (Sequence.setSettings) — resolution, PAR, fps and audio channels match
  ✓ a clip range can be inserted on V1 (overwriteClip) — V1 now holds 1 clip(s)
  ✓ marker comments keep long text (record size probe) — marker comments kept 16000 characters (records need 16000)
  ✓ a sequence marker can be created, found and deleted — create, name, find and delete all work
  ✓ the self-test cleans up after itself — temporary bin and sequence removed
```

Every row above is a check, and the run passes only when **`0 failed`**. The
measured number on the record-size row is the one to quote in the report: it is
the limit the settings and marker-undo records are sized against, and the host
caps its records below it.

## 5. End-to-end build (the check a self-test cannot fake)

1. **Scan cuts** on the Main (Cut) → the cut count matches Scene Edit Detection.
2. Assign **two** characters to at least one cut each (e.g. cut 1 → `Lilith`,
   cut 2 → `Cinderella`).
3. **Build scenepacks** → two sequences appear under `Character Scenepacks/`,
   each back-to-back with no gaps, and the log ends with
   `verified: N clip(s) on V1 match the plan`.
4. Scrub both cut points in each built sequence: no frame of the neighbouring
   shot, and the first clip starts at `00:00:00:00` in contiguous mode.
5. **Write markers**, then **Scan cuts** again → the chips come back from the
   markers, proving the round trip through Premiere's marker API.

A build that inserts in the wrong place, drops a clip, or produces a sequence
whose settings differ from the Main (Cut) is a **failed** row even if the
self-test passed.

## 6. Capture the results

Attach all three to the report:

1. **Activity log** — open **Activity log** at the bottom of the panel, select
   all, copy. It holds every host call and its result.
2. **Diagnostics** — press **Diagnostics** in the header. It copies both
   versions, the project and sequence, the scan summary, the settings and the
   last log lines to the clipboard; paste it into the report.
3. **The results table** from §7, filled in by hand from the log.

Screenshots help for anything visual (a chip that did not appear, a marker in
the wrong place). If a call failed, also attach the panel version and the
`hostscript.jsx` version from the Diagnostics header — a half-updated install is
the most common cause of a "missing" command.

## 7. Results template

Copy this into the issue or release note and fill in one row per call. Use the
Premiere build string (e.g. `24.6.0 (Build 68)`) in the header.

```
Premiere Pro: ______   OS: ______   Panel version: ______
Install: release ZIP / checkout   Sequence: ______   Cuts scanned: ______
```

| Call | Expected | Observed | Pass/Fail | Notes |
|---|---|---|---|---|
| project is open | project name reported | | | |
| Main (Cut) sequence available | sequence + fps + track | | | |
| sequence has a clip to test with | clip name | | | |
| temporary bin can be created | bin name created | | | |
| sequence from clip (`createNewSequenceFromClips`) | sequence created | | | |
| sequence can be emptied (`TrackItem.remove`) | `n clip(s) removed` | | | |
| settings applied (`Sequence.setSettings`) | resolution/PAR/fps/audio match | | | |
| insert on V1 (`overwriteClip`) | `V1 now holds n clip(s)` | | | |
| marker comment size probe | measured character limit | | | |
| marker create / find / delete | all three work | | | |
| self-test cleans up | temporary bin + sequence gone | | | |
| end-to-end 2-character build | 2 sequences, contiguous, `verified: n clip(s) match the plan` | | | |
| markers → re-scan round trip | chips restored from markers | | | |

Verdict: **field-verified** only when every row is Pass on a stated Premiere
build. Anything else is *partially verified* and must be reported that way.

## 8. When a call fails

| Failing check | Consequence in the panel | Fallback already in the code |
|---|---|---|
| `TrackItem.remove` | **Reuse & rebuild** cannot empty an existing sequence | The build creates a versioned copy (`Lilith (2)`) and warns |
| `Sequence.setSettings` | Sequences keep media-derived settings | Build warns with the exact mismatch (width/height/PAR/fps/channels) |
| `createNewSequenceFromClips` | Sequence creation | Falls back to `createNewSequence` (default settings), then warns |
| insert on V1 (`overwriteClip`) | Nothing can be built | — the build fails with a clear error; report this one |
| marker create/find/delete | Write-back / Clear markers | Write renames stale markers instead of deleting them |
| record size probe | The `SPB settings` / `SPB markers` records may be truncated | The log states the real limit; report it. `SPB_SETTINGS_MAX_CHARS` in `hostscript.jsx` is the cap to lower |
| cleanup | A leftover `SPB Self Test` bin | Delete it by hand — and report whether `Project.deleteSequence()` or `ProjectItem.deleteBin()` refused |

Attach for a failure: the failing log lines, the Diagnostics output, the Premiere
build and OS, and — if the panel reported a JSX error — the exact message. If
**`a Main (Cut) sequence is available`** fails, the panel simply has no sequence
selected; pick one and run it again.

## 9. Manual pass (the parts a self-test cannot judge)

Run these once on the verifying machine; they cover behaviour rather than API
availability.

1. **Scan** the Main (Cut) → the cut count matches what Scene Edit Detection made.
2. **Assign** one character to one cut, then press **Undo** (or `Ctrl/Cmd+Z`) →
   the chip disappears; **Redo** brings it back.
3. **Keyboard**: press `↓` twice, then `1` → the roster's first character lands on
   the focused cut and the Timeline playhead jumps to that cut's start. Move with
   `J`/`K`, press `Space` to jump to the next unlabelled cut, `Esc` to clear the
   cursor. While a button has focus, `Space` must still press the button.
4. **Timeline selection**: select a few clips on V1 of the Main (Cut), type a
   character in the bulk field, press **Assign Timeline selection** → only the
   matching cuts get the chip, and clips outside the scan are reported as
   unmatched.
5. **Write markers** → the marker named `Char: <character>` sits at the cut start
   on the Main (Cut) timeline ruler. Run it again: the log says
   `0 written, 0 updated, N already current` (no duplicates). Unassigned cuts get
   `Char: (unlabelled)`; a cut you empty becomes `Char: (cleared)`.
6. **Marker conflicts**: rename one `Char:` marker by hand in the Markers panel,
   then press **Write markers** → the log reports the marker as kept (not
   renamed), and the count appears in the `kept` line. Rename it back or continue.
7. **Undo marker write** → every `Char:` marker returns to the names and comments
   it had before the last write (including the one you edited by hand). The button
   then disables itself: it undoes one write, not the whole history. The snapshot
   is kept in an `SPB markers` marker at `00:00:00:00` (JSON in its comment),
   separate from the `Char:` namespace and the `SPB manifest` record. On a very
   long sequence the history is capped; if the snapshot itself could not be
   stored, the button explains that undo is unavailable for that write instead of
   restoring part of it. **Forget undo** removes the record and the button
   disables.
   Note the panel's own bookkeeping markers at `00:00:00:00`: `SPB manifest` on a
   built sequence, `SPB markers` after a marker write, `SPB settings` after any
   settings change. All three must survive **Clear** with a prefix of `SPB `.
8. **Close and reopen the panel** (Window ▸ Extensions), then write markers again
   after renaming one by hand → the hand edit is still reported as `kept`, and
   **Undo marker write** is enabled again without a new write. This is the check
   that the `SPB markers` memory, not the browser, is what the panel reads.
   Press **Scan cuts** → the chip is back, logged as restored from the panel session.
9. **Keep a copy of the previous build**: turn it on, rebuild a character →
   `<root>/_Previous builds/<name> YYYY-MM-DD HH:mm` holds a clone of the old
   sequence, and the log names the path. Rebuild a few more times: the bin keeps
   the newest five copies and deletes the rest (the log says how many).
10. **Build** with handles on → the result is contiguous, and no clip contains
    frames from the shot next door (scrub the cut points). The log ends with
    `verified: N clip(s) on V1 match the plan`.
11. **Build again** with the same names → the confirmation lists the sequences and
    their clip counts before anything is emptied.
12. **Manifest**: on a built sequence, open the Markers panel → there is one
    `SPB manifest` marker at `00:00:00:00`. Its comment is JSON with
    `signature`, `optionsKey`, `sourceFingerprint`, `verified`, `complete`,
    `builtAt` and the cut count. It is not in the `Char:` namespace and Clear
    markers must not remove it.
13. **Incremental rebuild**: tick **Rebuild only changed characters** and build
    again → the log lists each character as unchanged and skipped, and pressing
    build with nothing changed says `Nothing to rebuild` without touching the
    sequences. Now re-label one cut of one character and build again → only that
    character is rebuilt. Delete a built sequence and build → it is rebuilt, not
    skipped.
14. **XML export**: press **XML**, pick a path, then open the file in Resolve (or
    FCP) → the cut order and durations match the Main (Cut). If the path cannot be
    written, the panel must say `no file was written` rather than reporting
    success.
15. **Plan CSV**: press **Plan CSV** → a CSV opens with one row per inserted
    clip, the sequence name each row lands in and the insert timecode; the project
    must be unchanged (no new bins or sequences) and the log must say
    `Nothing was created`.
16. **Settings travel with the project**: set a non-default pattern, a roster and
    a build option, then check the Markers panel for one `SPB settings` marker at
    `00:00:00:00`. Close the panel, clear the browser storage for the extension if
    you can, reopen → the pattern and roster come back from the sequence. Open the
    project on another machine and confirm the same. A notice appears when the
    project's record replaces different local settings: **Use mine** restores the
    local ones (and rewrites the record), **Keep** leaves the project's in place.
    **Reset settings** puts every field back to its default; the assigned cuts are
    untouched. Typing in a field must not dirty the project — only leaving it or
    toggling a control writes the record.
17. **Name validation**: type `CON`, `Lilith/V2` or a 70-character name into the
    roster → each is refused with the reason and nothing is added. Import a CSV
    with `CON` → the log warns, and **Build** stops with the name listed before
    any host call.
18. **Build** with several characters and press **Cancel** → it stops after the
    character being built, keeps what was finished, and says so.
19. **Character reference**: build one character, then in ③ press **Photo…** and
    pick a small PNG named `Lilith_ref.png`. The name field must read `Lilith`,
    the preview must show the picture, and **Save reference** must put a
    thumbnail on the `Lilith` chip. Change the name to `Lilith Prime` and press
    **Rename & bin** → the log names the bin and the sequence rename, and the
    Project panel shows `Character Scenepacks / Lilith Prime` with the sequence
    renamed inside it (not a second bin, and not a second sequence beside the
    old one). `Ctrl/Cmd+Z` must put the name, the thumbnail and the assignments
    back. Rename it to an existing character → refused, project unchanged.
    **Remove photo** → the chip keeps the character and loses the picture.
20. **Self-test** again after all of this → still `0 failed` (proves nothing was
    left behind or corrupted).
21. **Records**: press **Records** → the log lists only the sequences that carry
    `SPB manifest` / `SPB markers` / `SPB settings`, with their sizes, and asks
    before dropping the settings and marker history of the scanned sequence. After
    confirming, the `SPB settings` and `SPB markers` markers are gone from that
    sequence, the `Char:` markers and the `SPB manifest` record are still there.

## 10. Where to look when something is off

- Panel with `Host not connected`: the JSX failed to evaluate. Click the ↻
  **reload** button and read the log; a syntax error names the line.
- Banner reading `Panel v… is running with hostscript v…`: a half-updated install.
  Re-run `tools/install-cep.sh` (or copy `extension/` again) and press ↻. Building
  with mismatched halves is how a new command shows up as "Unknown command".
- **Diagnostics** copies everything needed for a report: both versions, the
  project and sequence, the scan summary, the settings and the last log lines.
- DevTools: `http://localhost:8092` while the panel is open (`.debug` in the
  bundle sets the port).
- Every host call is logged with its result, so a bug report can be reconstructed
  from the activity log alone.
