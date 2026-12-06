# UI layout

> 3.6.0: adds the diagnostics runner and the panel export it reads; this layout is
> unchanged from 3.0.0.
>
> 3.0.0 additions: a **character reference** editor under the roster (photo +
> name, **Photo…**, **Save reference**, **Rename & bin**, **Remove photo**) and
> thumbnails on roster and cut chips.
>
> 2.0.0 additions: a dismissible one-line **update banner** under the header, an
> **Undo last build** button in the footer action row, and a **Batch: build a
> whole bin** row (`binSelect`, `btnRefreshBins`, `btnBatchBuild`) under the
> source card. The cut table renders a window of rows above 300 visible cuts;
> the `.cut-spacer` blocks are that window's only visual difference.

The panel is a single scrolling column of four numbered cards inside a fixed
header/footer shell, designed for a 400–480 px dock. Everything is native CEP
DOM (no framework) so it starts instantly and inherits the host theme.

```
┌───────────────────────────────────────────────────────────┐
│ Character Scenepacks  [Diagnostics][Records][Self-test] ↻ │  header
│ Premiere Pro · hostscript v3.6.0                          │
├───────────────────────────────────────────────────────────┤
│ ① MAIN (CUT) SOURCE                                       │
│ [ STEPS_SDR  ·  active           ▾ ] [Refresh] [Active]   │
│ Detect from [Auto ▾]  Video track [V1 ▾]      [Scan cuts] │
│ STEPS_SDR · 1920×1080 · 23.976 fps · PAR 1.00 · 2 ch · …  │
├───────────────────────────────────────────────────────────┤
│ ② CUTS & CHARACTERS                          148 cuts · … │
│ [Filter by clip name or #index____]  [All cuts ▾]         │
│ [Select all][Clear][Invert][Undo][Redo] [JSON][CSV][XML][Plan CSV][Import]│
│ Review [All characters ▾]  [‹ Prev] [Next ›]  148 cuts · …│
│ [Char: ] [Write markers][Clear][Undo marker write][Forget undo]│
│ [Character name (bulk assign) ▾] [Assign][Unassign][Timeline sel]│
│ ↑/↓ or J/K move · 1–9 assign · Space next unlabelled · Esc │
│ ┌───────────────────────────────────────────────────────┐ │
│ │☐  #   In → Out            Clip          Characters    │ │ ← sticky head
│ │☐  1   00:00:00:00 → 00:00:03:12  STEPS   ⓛLilith ×    │ │
│ │☑  2   00:00:03:12 → 00:00:07:01  STEPS   —            │ │ ← selected row
│ │☐  3   00:00:07:01 → 00:00:09:19  STEPS   Cinderella × │ │
│ └───────────────────────────────────────────────────────┘ │
│ [Show more (98 hidden)]                                   │
├───────────────────────────────────────────────────────────┤
│ ③ BINS & SEQUENCE NAMES                                   │
│ Root bin [Character Scenepacks____]  ☑ Per-character bin  │
│ Pattern  [{character}____________]   If exists [Reuse ▾]  │
│ ☐ Keep a copy of previous build   ☐ Rebuild only changed   │
│ Tokens: {character} {source} {date} {time} {index}        │
│ Creates: Character Scenepacks / Lilith / Lilith           │
│ [Add character (e.g. Lilith)____] [Add]                   │
│ [Lilith 24 ×] [Cinderella 11 ×] [Priscilla 0 ×]           │
├───────────────────────────────────────────────────────────┤
│ ④ ASSEMBLY                                                │
│ ● Contiguous scenepack                                    │
│      Back-to-back clips, zero gaps, Main (Cut) order.     │
│ ○ Original Main (Cut) timecode                            │
│      Clips sit at their source positions; gaps preserved.  │
│ ☐ Frame handles  Frames ±[6]  ☑ Keep handles inside shot   │
│ Audio [Video only ▾]                                      │
│ Handles are clamped to the source media bounds.           │
├───────────────────────────────────────────────────────────┤
│ ▓▓▓▓▓▓▓░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░ │ progress
│ Building Cinderella (3/3)         12 cuts · assigned · …  │
│ [Validate plan]   [Cancel]      [ Build scenepacks ]      │
│ ▸ Activity log                                            │
└───────────────────────────────────────────────────────────┘
```

## Component inventory

| Area | Controls | Notes |
|---|---|---|
| Header | host badge, **Diagnostics**, **Records**, **Self-test**, reload button | Badge shows the hostscript version once the bridge boots; ↻ re-runs `$.evalFile` after you edit the JSX. **Diagnostics** copies panel/host versions, project, scanned source, settings and the log tail for a bug report (and prints it into the log when there is no clipboard). A banner under the header appears only when the panel and hostscript versions differ, naming both. **Records** lists the `SPB manifest` / `SPB markers` / `SPB settings` records per sequence and offers a confirmed cleanup of the scanned sequence's panel data. A second notice appears when a sequence's stored settings replaced different local ones, with **Keep** and **Use mine**. |
| ① Source | sequence select, Refresh, Active, detect mode, video track, Scan | Sequence options are annotated `· active`. Track list is rebuilt from the selected sequence's `videoTracks` count. |
| Meta line | one line of chips | `name · WxH · fps (assumed) · PAR · channels · cuts · detected from clips|markers`. |
| ② Cuts | filter, assignment filter, select all/clear/invert, undo/redo, import/export (JSON, CSV, XML, **Plan CSV**), bulk field, review picker, table | Table is a CSS grid, header row is `position: sticky`. **Plan CSV** asks the host for the exact insert plan and saves it without creating anything, so names/times can be reviewed before a build. The CSV marks each row `insert` or `skipped` (with the reason) and the log warns about sequences a rebuild would empty, case-only bin collisions and unchanged characters. A log line about a cut carries a **Show** button that clears the filters and jumps to that cut. |
| Review row | character picker, Prev, Next, meta | `All characters` or one roster character. `Prev`/`Next` walk the **filtered** list and move the keyboard cursor + playhead, so a review pass never loses its place. Meta reads `Lilith · 12 cut(s) · 1:24`, and the picker resets to `All characters` if that character is removed. |
| Bulk row | character field (datalist), Assign, Unassign, **Assign Timeline selection** | Assign/Unassign cover the selected cuts, or every cut in the current view when nothing is selected. **Assign Timeline selection** reads `Sequence.getSelection()` and matches clips to scanned cuts by start *and* end within one frame. |
| Shortcut hint | one meta line under the bulk row | Documents the keyboard cursor without opening a help panel. |
| Table row | checkbox, index, in→out TC, clip name, character chips | Click a row to select; chip `×` removes one character from that cut; `*` after the name means a marker segment was shortened to the clip. |
| Markers row | prefix field, **Write markers**, **Clear**, **Undo marker write** | `Write markers` syncs one sequence marker per cut onto the Main (Cut) — `prefix + characters`, `prefix + (unlabelled)` or `prefix + (cleared)` — so the labelling survives in the project. `Clear` deletes only markers with that prefix; markers from other tools and the `SPB manifest` record are untouched. **Undo marker write** restores the exact marker set from before the last write (stored per sequence + prefix in an `SPB markers` marker on the Main (Cut)) and then disables itself; because it lives on the sequence, it survives closing the panel and opening the project on another machine. **Forget undo** deletes that history without touching the markers. The same prefix is used by **Scan cuts** to restore characters from markers, so changing it starts a separate, parallel set of markers. |
| ③ Naming | root bin, per-character bin, pattern, policy, keep-previous-build, incremental rebuild, preview, roster | Preview line renders the exact bin path + sequence name the host will create, and follows typing without writing to the project. Roster chips show how many cuts each character owns. **Reset settings** restores every default and clears the roster (assignments are kept); settings and roster are written to the sequence only when a field is left or a control changes, and only if the payload actually changed. **Keep a copy of the previous build** clones the sequence into `<root>/_Previous builds` before a reuse-clear (the bin keeps the newest five copies); **Rebuild only changed characters** skips characters whose manifest matches the current cuts, settings and source. Under the roster sits the **reference editor**: `refName` (with the roster datalist), **Photo…**, **Save reference**, **Rename & bin** and **Remove photo**, plus a thumbnail preview line. Clicking a roster chip loads that character into the editor; a chip with a stored photo shows a 14 px thumbnail, one without is dashed. **Photo…** fills an empty name from the file name, and **Rename & bin** renames the character, its assignments and its bin (and the sequence inside it when it still has exactly the old name); the button is disabled until a chip is selected and the typed name differs. |
| ④ Assembly | placement radios, handles toggle + frames, scene-safe toggle, audio mode | Handles and the scene-safe toggle are disabled while handles are off; the note under the row explains the active clamp rule. |
| Header | host badge, Self-test, reload | Self-test builds and deletes a throwaway bin + sequence and logs one line per DOM call; see [SMOKE-TEST.md](SMOKE-TEST.md). |
| Footer | progress bar, status, progress text, Validate, Cancel, Build, log | **Cancel** appears only while a build runs and stops it at the next character boundary (ExtendScript cannot be interrupted mid-call). Log keeps the last 300 lines, colour-coded `ok / warn / err`. |
| Undo/redo | two buttons in ② plus `Ctrl/Cmd+Z` / `Ctrl+Shift+Z` | Covers assign, bulk, unassign, remove-character, character rename and import; disabled while a build runs. A snapshot carries the assignments, the roster and the reference photos, so undoing a rename puts the name, the assignments and the photo back together. Adding a character is captured by the next snapshot rather than being a step of its own. |

## States

| State | What the user sees |
|---|---|
| Empty project | Sequence select shows `No sequences in project`; status `Ready`; log hint. |
| Host not loaded | Badge `Host not connected`, red status, error text in the log (usually a JSX syntax error or a missing folder). |
| Scanned, nothing assigned | `0 assigned`; Build logs "Assign at least one cut to a character before building." |
| Filter hides everything | Table body empty, "Show more" hidden; bulk assign warns "No cuts match the current filter." |
| Busy | Scan/Build/Validate/Refresh/Import/Export disabled; progress bar moves per character. |
| Build finished | Status `Built N sequence(s), inserted M clip(s).` ; per character a log line `Lilith: 18/18 clip(s) → Character Scenepacks / Lilith / Lilith (1:24) [reused]`, followed by `verified: 18 clip(s) on V1 match the plan`. |
| Source audit found problems | `warn` lines per issue (`gap`, `overlap`, `duplicate`, `short`, `offline`, `nested`, `mismatch`) and status `Source audit: N issue(s)`; the build still runs. |
| Post-build verification failed | `verification failed:` in `err` with one detail line per problem (count / position / range / duration); the build is kept and the manifest stores `verified:false`, so the next run rebuilds it. |
| Incremental skip | Per character `… unchanged since its last build; skipped.` and `Incremental build: N unchanged character(s) skipped, M to rebuild.` With nothing left: status `Nothing to rebuild`, progress `Up to date`, and no sequence is touched. |
| Marker write kept a hand edit | `kept` count in `warn`, plus `cut #7: kept "Char: Priscilla" instead of "Char: Lilith".` |
| Playhead not moved | Status `Playhead not moved: sequence is not active` in `warn`; the row still focuses. |
| XML export wrote nothing | `Premiere reported the export but no file was written to …` in `err`, status `XML export wrote no file`; an empty file warns instead. |
| Project settings vs local settings | The notice under the header names the sequence the settings came from; **Use mine** reverts and rewrites the record, **Keep** dismisses it. |
| Slow marker write | An extra log line, `The write took N.Ns; Premiere blocks the panel for the whole call.` in `warn` above 5s. |
| Rebuild would empty a sequence | A native confirm lists `Lilith — 42 clip(s)` per target before anything is cleared; declining logs "nothing was changed". |
| Cancelling | Status `Cancelling after the current character…`, then `Cancelled after 2 of 5 character(s)`; finished sequences are kept. |
| Self-test failed | Status `N self-test check(s) failed`, each failing call in `err` with Premiere's message. |
| Partial failure | Same line in `warn`, plus `cut #7: Insert failed: …` in `err`. |

## Keyboard

| Key | Action |
|---|---|
| `↑` / `↓`, `J` / `K` | Move the keyboard cursor through the filtered cuts and move the playhead with it |
| `1`–`9` | Assign the matching roster character (roster order, as shown) to the selection or the focused cut |
| `Space` | Jump to the next unlabelled cut in the current view |
| `Esc` | Clear the cursor and the multi-selection |
| `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z` | Undo / redo assignment edits |
| `Enter` in the bulk character field | Assign to selection (or all visible cuts) |
| `Enter` in the add-character field | Add to roster |
| `Space` on a focused row checkbox | Toggle multi-select |
| `Tab` | Standard focus order; every control is a native input/select/button |

Shortcuts are ignored while typing in an input, textarea, select or
contenteditable, and `Space` is left to a focused button/link/`<summary>` so the
keyboard cursor never eats a control's own activation. The focused row carries
`.cut-row.focus` (outline) on top of the `.sel` multi-select tint.

## Visual tokens (`css/panel.css`)

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | `#1d1d1d` | `#f2f2f5` | Panel background |
| `--panel` | `#262626` | `#ffffff` | Cards, header, footer |
| `--panel-2` | `#2b2b2b` | `#fafafc` | Inputs, table body |
| `--line` | `#3b3b3b` | `#dcdce4` | Borders, dividers |
| `--text` / `--muted` | `#ececec` / `#9b9b9b` | `#1c1c22` / `#6c6c7a` | Copy |
| `--accent` | `#8b6dff` | `#6f4bff` | Primary button, focus ring, step badge |
| `--chip-bg` / `--chip-ink` | `#3a3357` / `#d6caff` | `#ece7ff` / `#3a2b93` | Character chips |
| `--ok` / `--warn` / `--err` | `#4bcf8b` / `#e2b25c` / `#ff7b7b` | `#1f8f52` / `#a86a12` / `#c02b2b` | Status + log |

Theme selection reads `appSkinColorValues` from the CEP host environment and
falls back to dark (Premiere's default). To force a palette, hard-code
`data-theme="light"` on `<body>` in `index.html`.

Accessibility: every control has a label or `aria-label`; timecodes use tabular
numerals and a monospace stack; colour is never the only signal (status text,
`*` markers and `[reused]` tags carry the meaning too).
