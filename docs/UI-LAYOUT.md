# UI layout

The panel is a single scrolling column of four numbered cards inside a fixed
header/footer shell, designed for a 400–480 px dock. Everything is native CEP
DOM (no framework) so it starts instantly and inherits the host theme.

```
┌───────────────────────────────────────────────────────────┐
│ Character Scenepacks                          ↻ (reload) │  header
│ Premiere Pro · hostscript v1.0.0                          │
├───────────────────────────────────────────────────────────┤
│ ① MAIN (CUT) SOURCE                                       │
│ [ STEPS_SDR  ·  active           ▾ ] [Refresh] [Active]   │
│ Detect from [Auto ▾]  Video track [V1 ▾]      [Scan cuts] │
│ STEPS_SDR · 1920×1080 · 23.976 fps · PAR 1.00 · 2 ch · …  │
├───────────────────────────────────────────────────────────┤
│ ② CUTS & CHARACTERS                          148 cuts · … │
│ [Filter by clip name or #index______]  [All cuts ▾]       │
│ [Select all][Clear][Invert]      [Export JSON][CSV][Import]│
│ [Char: ] [Write markers][Clear]   markers on Main (Cut)   │
│ [Character name (bulk assign to selection) ▾] [Assign][–] │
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
│ ☐ Frame handles   Frames ±[6]  Audio [Video only ▾]       │
│ Handles are clamped to the source media bounds.           │
├───────────────────────────────────────────────────────────┤
│ ▓▓▓▓▓▓▓░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░ │ progress
│ Building Cinderella (3/3)         12 cuts · assigned · …  │
│ [Validate plan]            [ Build scenepacks ]           │
│ ▸ Activity log                                            │
└───────────────────────────────────────────────────────────┘
```

## Component inventory

| Area | Controls | Notes |
|---|---|---|
| Header | host badge, reload button | Badge shows the hostscript version once the bridge boots; ↻ re-runs `$.evalFile` after you edit the JSX. |
| ① Source | sequence select, Refresh, Active, detect mode, video track, Scan | Sequence options are annotated `· active`. Track list is rebuilt from the selected sequence's `videoTracks` count. |
| Meta line | one line of chips | `name · WxH · fps (assumed) · PAR · channels · cuts · detected from clips|markers`. |
| ② Cuts | filter, assignment filter, select all/clear/invert, import/export, bulk field, table | Table is a CSS grid, header row is `position: sticky`. |
| Table row | checkbox, index, in→out TC, clip name, character chips | Click a row to select; chip `×` removes one character from that cut; `*` after the name means a marker segment was shortened to the clip. |
| Markers row | prefix field, **Write markers**, **Clear** | `Write markers` syncs one sequence marker per assigned cut onto the Main (Cut) — `prefix + characters` — so the labelling survives in the project. `Clear` deletes only markers with that prefix; markers from other tools are untouched. The same prefix is used by **Scan cuts** to restore characters from markers, so changing it starts a separate, parallel set of markers. |
| ③ Naming | root bin, per-character bin, pattern, policy, preview, roster | Preview line renders the exact bin path + sequence name the host will create. Roster chips show how many cuts each character owns. |
| ④ Assembly | placement radios, handles toggle + frames, audio mode | Handles input is disabled while handles are off; help text explains the clamp rule. |
| Footer | progress bar, status, progress text, Validate, Build, log | Log keeps the last 300 lines, colour-coded `ok / warn / err`. |

## States

| State | What the user sees |
|---|---|
| Empty project | Sequence select shows `No sequences in project`; status `Ready`; log hint. |
| Host not loaded | Badge `Host not connected`, red status, error text in the log (usually a JSX syntax error or a missing folder). |
| Scanned, nothing assigned | `0 assigned`; Build logs "Assign at least one cut to a character before building." |
| Filter hides everything | Table body empty, "Show more" hidden; bulk assign warns "No cuts match the current filter." |
| Busy | Scan/Build/Validate/Refresh/Import/Export disabled; progress bar moves per character. |
| Build finished | Status `Built N sequence(s), inserted M clip(s).` ; per character a log line `Lilith: 18/18 clip(s) → Character Scenepacks / Lilith / Lilith (1:24) [reused]`. |
| Partial failure | Same line in `warn`, plus `cut #7: Insert failed: …` in `err`. |

## Keyboard

| Key | Action |
|---|---|
| `Enter` in the bulk character field | Assign to selection (or all visible cuts) |
| `Enter` in the add-character field | Add to roster |
| `Space` on a focused row checkbox | Toggle multi-select |
| `Tab` | Standard focus order; every control is a native input/select/button |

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
