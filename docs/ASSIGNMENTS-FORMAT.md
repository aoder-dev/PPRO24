# Assignment exchange format

Two files are supported by **Export JSON / CSV** and **Import** in card ②.
Both are designed so you can label cuts in a spreadsheet (or with a script)
before opening Premiere, then import and build.

The separate **XML** button is not an assignment format: it asks Premiere for a
Final Cut Pro 7 XML of the Main (Cut) sequence (`Sequence.exportAsFinalCutProXML`)
so the whole edit can be opened in Resolve/FCP. Assignments can also live in the
project itself as markers — see [Markers as an assignment store](#markers-as-an-assignment-store).

## JSON

```json
{
  "schema": "character-scenepacks/assignments",
  "version": 1,
  "exportedAt": "2026-12-05T10:12:44.918Z",
  "source": {
    "sequenceId": "8b1f…",
    "sequenceName": "STEPS_SDR",
    "fps": 23.976,
    "mode": "clips"
  },
  "options": {
    "rootBinName": "Character Scenepacks",
    "perCharBin": true,
    "namePattern": "{character}",
    "existingPolicy": "reuse",
    "keepPreviousBuild": false,
    "incrementalRebuild": false,
    "placement": "contiguous",
    "audioMode": "none",
    "handles": { "enabled": false, "frames": 6, "sceneSafe": true }
  },
  "characters": ["Cinderella", "Lilith", "Priscilla"],
  "cuts": [
    {
      "index": 1,
      "startTicks": 0,
      "endTicks": 3459456000,
      "start_tc": "00:00:00:00",
      "end_tc": "00:00:03:00",
      "clipName": "STEPS",
      "characters": ["Lilith"]
    },
    {
      "index": 2,
      "startTicks": 3459456000,
      "endTicks": 5806080000,
      "start_tc": "00:00:03:00",
      "end_tc": "00:00:05:06",
      "clipName": "STEPS",
      "characters": ["Lilith", "Priscilla"]
    }
  ]
}
```

Only `cuts[]` matters on import; everything else is documentation for humans.

| Field | Required | Notes |
|---|---|---|
| `index` | fallback | 1-based cut index from the last scan |
| `startTicks` | preferred | exact tick position; matched with ±1 frame tolerance |
| `start_tc` | alternative | `HH:MM:SS:FF` or `HH:MM:SS;FF` (drop-frame) |
| `characters` | ✔ | array, or a string with `|`, `,` or `;` separators. Present but empty removes the cut's characters |
| `characters_list` / `character` | alternative key names | accepted for round-tripping other tools |
| `endTicks` / `end_tc` / `clipName` | ignored on import | written for humans and diffing |

A minimal hand-written file is equally valid:

```json
{
  "characters": ["Lilith", "Cinderella"],
  "cuts": [
    { "index": 1, "characters": ["Lilith"] },
    { "index": 2, "characters": "Lilith|Cinderella" },
    { "index": 5, "characters": ["Cinderella"] }
  ]
}
```

## CSV

Exported header (exact order):

```csv
index,start_tc,end_tc,start_ticks,clip_name,characters
1,00:00:00:00,00:00:03:00,0,STEPS,Lilith
2,00:00:03:00,00:00:05:06,3459456000,STEPS,Lilith|Priscilla
3,00:00:05:06,00:00:09:11,5806080000,STEPS,Cinderella
```

- `characters` uses `|` inside the cell so the CSV stays comma-safe; `,` and `;`
  are also split on import. A blank `characters` cell clears that cut on import.
- Quoted cells are handled (`"STEPS, take 2"`), and a UTF-8 BOM is stripped.
- Column order does not matter on import — headers are matched case-insensitively
  (`index` / `cut_index`, `start_ticks` / `startTicks`, `start_tc`).
- A spreadsheet edit that changes row order is fine: rows are matched to the
  current scan by tick position first, then by index. Deleting rows is also
  safe: only the cuts still in the file are touched.

## Matching rules on import

```
for each row:
    ticks = startTicks (0 is a valid first cut) or timecodeToTicks(start_tc)
    if ticks present        → match the scanned cut whose start is within ±1 frame
    else                    → match by index
    no match                → counted as "matched no scanned cut" and skipped
```

Rows the file **names** win; cuts it does not mention keep their current
characters. That makes a single-character sheet safe to import — it no longer
wipes everyone else's work. A row whose character field is present but empty
(`"characters": []`, or a blank `characters` cell) clears that cut; a row with
no character field at all says nothing about the cut and is ignored on import.
New characters are added to the roster.

If *no* row matches the current scan (for example the file belongs to a
different sequence), the existing assignments are left untouched and the log
says so. Scan the Main (Cut) sequence first — the import needs the scan to
resolve tick positions — and expect a log line like
`Imported assignments for 12 cut(s) from … · 2 cut(s) cleared by an empty row · 1 row(s) matched no scanned cut`.

## Markers as an assignment store

**Write markers** puts the labelling into the project itself, on the Main (Cut),
so it is visible on the timeline and survives a panel reinstall:

| Marker name at the cut start | Meaning |
|---|---|
| `Char: Lilith, Cinderella` | the cut's characters |
| `Char: (unlabelled)` | a scanned cut that was never labelled |
| `Char: (cleared)` | a cut that had characters and was emptied in the panel |
| `Char: (unassigned)` | legacy fallback when this build cannot delete markers |

Markers whose name does not start with the configured prefix (Scene Edit
Detection's `Scene 3`, your own notes) are never renamed or deleted, and the
`SPB manifest` build record is a separate marker that Clear cannot remove.
**Scan cuts** reads the `Char:` markers back; placeholders restore as "no
characters", and cuts already labelled in the panel keep the panel's version.

A marker renamed by hand is treated as an edit and preserved (reported as
`kept`, with the conflicts listed), unless the write is explicitly sent with
`onConflict: "replace"`. The names the panel wrote last time are stored on the
sequence itself, in an `SPB markers` marker at `00:00:00:00` (JSON in its
comment, keyed by prefix), so the first write after a panel reload or on another
machine still recognises a hand edit. **Undo marker write** restores every
`Char:` marker to the name and comments it had before the last write (one step),
which is the fastest way back from a wrong sync; the same `SPB markers` record
carries that snapshot until it is used.

These markers are not the JSON/CSV format above: they are a project-side cache
for the same information, not a file you edit by hand.

## Re-labelling workflow

1. Scan the sequence in the panel.
2. **Export CSV**, label in a spreadsheet, save as UTF-8 CSV.
3. **Import** — the panel matches by tick position, so re-scanning the same
   sequence (even after adding cuts elsewhere) keeps your labels.
4. **Validate plan**, then **Build scenepacks**.

Keep the exported JSON next to the project; it doubles as a record of which
character owns which cut, and it survives project relinks because it stores tick
positions rather than clip node ids.
