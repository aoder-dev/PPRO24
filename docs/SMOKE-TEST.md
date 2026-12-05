# Smoke test in Premiere Pro

Nothing in this repo can prove how Premiere's DOM behaves — the test suite runs
`hostscript.jsx` against a stubbed DOM. This is the five-minute check that turns
"should work" into "does work" on a real install.

## 1. Run the built-in self-test

1. Install the panel ([SETUP-AND-USAGE.md](SETUP-AND-USAGE.md)) and open a project
   with a sequence that has at least one clip on V1.
2. Pick that sequence in **① Source** (or open it in the Timeline).
3. Click **Self-test** in the header.

The self-test runs 12 checks, creates a throwaway bin (`SPB Self Test <timestamp>`) plus a
sequence, exercises the calls the panel depends on, deletes both again and
re-opens your sequence. **Nothing you own is modified.**

The activity log prints one line per check. It should read:

```
Self-test on Premiere 24.6.0: 12 passed, 0 failed.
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

### What each failure means

| Failing check | Consequence in the panel | Fallback already in the code |
|---|---|---|
| `TrackItem.remove` | **Reuse & rebuild** cannot empty an existing sequence | The build creates a versioned copy (`Lilith (2)`) and warns |
| `Sequence.setSettings` | Sequences keep media-derived settings | Build warns with the exact mismatch (width/height/PAR/fps/channels) |
| `createNewSequenceFromClips` | Sequence creation | Falls back to `createNewSequence` (default settings), then warns |
| insert on V1 (`overwriteClip`) | Nothing can be built | — the build fails with a clear error; report this one |
| marker create/find/delete | Write-back / Clear markers | Write renames stale markers instead of deleting them |
| record size probe | The `SPB settings`/`SPB markers` records may be truncated | The log states the real limit; report it. `SPB_SETTINGS_MAX_CHARS` in `hostscript.jsx` is the cap to lower |
| cleanup | A leftover `SPB Self Test` bin | Delete it by hand — and please report whether `Project.deleteSequence()` or `ProjectItem.deleteBin()` refused |

If **`a Main (Cut) sequence is available`** fails, the panel just has no sequence
selected; pick one and run it again.

## 2. Manual pass (the parts a self-test cannot judge)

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
   sequence, and the log names the path.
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
19. **Self-test** again after all of this → still 0 failed (proves nothing was left
    behind or corrupted).
20. **Records**: press **Records** → the log lists only the sequences that carry
    `SPB manifest` / `SPB markers` / `SPB settings`, with their sizes, and asks
    before dropping the settings and marker history of the scanned sequence. After
    confirming, the `SPB settings` and `SPB markers` markers are gone from that
    sequence, the `Char:` markers and the `SPB manifest` record are still there.

## 3. Where to look when something is off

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
