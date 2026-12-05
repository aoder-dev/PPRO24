# Smoke test in Premiere Pro

Nothing in this repo can prove how Premiere's DOM behaves — the test suite runs
`hostscript.jsx` against a stubbed DOM. This is the five-minute check that turns
"should work" into "does work" on a real install.

## 1. Run the built-in self-test

1. Install the panel ([SETUP-AND-USAGE.md](SETUP-AND-USAGE.md)) and open a project
   with a sequence that has at least one clip on V1.
2. Pick that sequence in **① Source** (or open it in the Timeline).
3. Click **Self-test** in the header.

The self-test runs 10 checks, creates a throwaway bin (`SPB Self Test <timestamp>`) plus a
sequence, exercises the calls the panel depends on, deletes both again and
re-opens your sequence. **Nothing you own is modified.**

The activity log prints one line per check. It should read:

```
Self-test on Premiere 24.6.0: 10 passed, 0 failed.
  ✓ project is open — STEPS.prproj
  ✓ a Main (Cut) sequence is available — STEPS_SDR · 23.976 fps · V1
  ✓ that sequence has a clip to test with — STEPS.mov
  ✓ a temporary bin can be created — SPB Self Test 1764…
  ✓ a sequence can be created from that clip — SPB Self Test
  ✓ the new sequence can be emptied (TrackItem.remove) — 1 clip(s) removed
  ✓ Main (Cut) settings can be applied (Sequence.setSettings) — resolution, PAR, fps and audio channels match
  ✓ a clip range can be inserted on V1 (overwriteClip) — V1 now holds 1 clip(s)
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
| cleanup | A leftover `SPB Self Test` bin | Delete it by hand — and please report which `ProjectItem.delete()` failed |

If **`a Main (Cut) sequence is available`** fails, the panel just has no sequence
selected; pick one and run it again.

## 2. Manual pass (the parts a self-test cannot judge)

1. **Scan** the Main (Cut) → the cut count matches what Scene Edit Detection made.
2. **Assign** one character to one cut, then press **Undo** (or `Ctrl/Cmd+Z`) →
   the chip disappears; **Redo** brings it back.
3. **Write markers** → the marker named `Char: <character>` sits at the cut start
   on the Main (Cut) timeline ruler. Run it again: the log says
   `0 written, 0 updated, N already current` (no duplicates).
4. **Close and reopen the panel** (Window ▸ Extensions) → press **Scan cuts** →
   the chip is back, logged as restored from the panel session.
5. **Build** with handles on → the result is contiguous, and no clip contains
   frames from the shot next door (scrub the cut points).
6. **Build again** with the same names → the confirmation lists the sequences and
   their clip counts before anything is emptied.
7. **Build** with several characters and press **Cancel** → it stops after the
   character being built, keeps what was finished, and says so.
8. **Self-test** again after all of this → still 0 failed (proves nothing was left
   behind or corrupted).

## 3. Where to look when something is off

- Panel with `Host not connected`: the JSX failed to evaluate. Click the ↻
  **reload** button and read the log; a syntax error names the line.
- DevTools: `http://localhost:8092` while the panel is open (`.debug` in the
  bundle sets the port).
- Every host call is logged with its result, so a bug report can be reconstructed
  from the activity log alone.
