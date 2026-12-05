# Assignment exchange format

Two files are supported by **Export JSON / CSV** and **Import** in card ②.
Both are designed so you can label cuts in a spreadsheet (or with a script)
before opening Premiere, then import and build.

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
    "placement": "contiguous",
    "audioMode": "none",
    "handles": { "enabled": false, "frames": 6 }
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
| `characters` | ✔ | array, or a string with `|`, `,` or `;` separators |
| `characters_list` / `character` | alternative key names | accepted for round-tripping other tools |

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
  are also split on import.
- Quoted cells are handled (`"STEPS, take 2"`), and a UTF-8 BOM is stripped.
- Column order does not matter on import — headers are matched case-insensitively
  (`index` / `cut_index`, `start_ticks` / `startTicks`, `start_tc`).
- A spreadsheet edit that changes row order is fine: rows are matched to the
  current scan by tick position first, then by index.

## Matching rules on import

```
for each row:
    ticks = startTicks || timecodeToTicks(start_tc)
    if ticks > 0            → match the scanned cut whose start is within ±1 frame
    else                    → match by index
    no match                → counted as "matched no scanned cut" and skipped
```

Import **replaces** the current assignment map (it does not merge), and adds the
characters it finds to the roster. Scan the Main (Cut) sequence first — the
import needs the scan to resolve tick positions, and the log tells you if rows
were dropped. If *no* row matches the current scan (for example the file belongs
to a different sequence), the existing assignments are left untouched.

## Re-labelling workflow

1. Scan the sequence in the panel.
2. **Export CSV**, label in a spreadsheet, save as UTF-8 CSV.
3. **Import** — the panel matches by tick position, so re-scanning the same
   sequence (even after adding cuts elsewhere) keeps your labels.
4. **Validate plan**, then **Build scenepacks**.

Keep the exported JSON next to the project; it doubles as a record of which
character owns which cut, and it survives project relinks because it stores tick
positions rather than clip node ids.
