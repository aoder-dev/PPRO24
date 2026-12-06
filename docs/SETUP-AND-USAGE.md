# Setup, usage and troubleshooting

## 1. Install the panel (unsigned CEP)

CEP only loads extensions from fixed folders. Link (recommended, keeps edits live)
or copy the `extension/` folder there under the bundle id
`com.scenepack.builder`:

**macOS**
```bash
# system-wide (needs sudo once)
sudo ln -sfn "$(pwd)/extension" "/Library/Application Support/Adobe/CEP/extensions/com.scenepack.builder"
# …or per user
ln -sfn "$(pwd)/extension" "$HOME/Library/Application Support/Adobe/CEP/extensions/com.scenepack.builder"
```

**Windows**
```powershell
# per user, junction (no admin)
powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1
# copy instead of a junction (survives moving/deleting the checkout)
powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1 -Copy
# all users (elevated PowerShell; writes HKLM)
powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1 -System
# uninstall
powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1 -Remove
```

Or just run `tools/install-cep.sh` (macOS/Git Bash), which does the link and
prints the debug-mode command for your OS.

### Windows installer (PowerShell)

`tools/install-cep.ps1` is the Windows equivalent of `install-cep.sh`. It
validates `extension\CSXS\manifest.xml`, creates
`%APPDATA%\Adobe\CEP\extensions\com.scenepack.builder` (or the all-users folder
under `%CommonProgramFiles(x86)%` with `-System`), replaces an existing install
without leaving duplicates behind, and sets the debug key described in §2.

| Option | Effect |
|---|---|
| *(none)* | Junction from the CEP folder to your checkout — edits are live, no admin |
| `-Copy` | Copy the files instead; the panel keeps working if the checkout moves |
| `-System` | All users; needs an elevated shell and writes `HKLM\SOFTWARE\Adobe\CSXS.<n>` |
| `-Remove` | Delete **only** the `com.scenepack.builder` folder, never the extensions root |
| `-Remove -AlsoResetDebugMode` | Also remove the `PlayerDebugMode` values it set |
| `-CepVersions 11,12` | Which CSXS versions to enable (default `10,11,12`) |
| `-DryRun` | Print every planned file and registry change, change nothing |

**What `PlayerDebugMode` does:** CEP only loads a panel whose bundle is signed by
Adobe unless that registry value is `1`. It is a per-CEP-version flag, so the
installer writes it for each version in `-CepVersions` and reports any key a group
policy refuses to let it write. Nothing else in the registry is changed, and
uninstalling leaves the flag alone unless you pass `-AlsoResetDebugMode`.

If a junction cannot be created (a network share, a policy), the installer falls
back to copying and says so; `-Copy` skips the attempt entirely. Paths with spaces
and UNC paths are quoted throughout.

**Without the repo**: download `com.scenepack.builder-<version>.zip` from the
latest GitHub release, unzip it so the folder `com.scenepack.builder` (with
`index.html`, `js/`, `jsx/`, `CSXS/` inside) sits in the CEP `extensions`
folder, then enable `PlayerDebugMode` below. The release ZIP deliberately omits
`.debug` (the DevTools port) — build it yourself with `bash tools/package.sh` if
you want that file.

Keep the panel and the host script from the same release: the panel compares its
version with the one `hostscript.jsx` reports and shows a banner when a copied
install mixed two versions.

### Installing from a .zxp

A `.zxp` is Adobe's signed extension package (a ZIP plus a signature). Build one
with:

```bash
bash tools/package-zxp.sh        # dist/com.scenepack.builder-<version>.zxp
```

The script stages exactly the files the release ZIP has — never `.debug`, never
`uxp/` (see [.zxpignore](../.zxpignore)) — and signs them with Adobe's
[ZXPSignCmd](https://github.com/Adobe-CEP/CEP-Resources/tree/master/ZXPSignCMD).
It is not bundled here: put the executable on `PATH`, or point `ZXP_SIGN_CMD` at
it. Without it the script prints where to get it and exits with
`SKIPPED (no ZXPSignCmd)` — a checkout without the Adobe tool is not broken, it
just cannot sign.

| Build | Command | What it is |
|---|---|---|
| Development | `bash tools/package-zxp.sh` | Self-signed with a throwaway certificate generated under `dist/zxp-dev/` (reused on later runs). Installs only where `PlayerDebugMode` is `1`. Do not redistribute. |
| Production | `ZXP_CERT=~/certs/adobe.p12 ZXP_CERT_PASSWORD=… SPB_RELEASE=1 bash tools/package-zxp.sh` | Signed with your own certificate, timestamped. `SPB_RELEASE=1` refuses to fall back to the dev certificate. |

**Why a self-signed ZXP still needs `PlayerDebugMode`:** CEP trusts an Adobe-issued
signature, not merely the presence of one. A self-signed bundle is rejected by a
stock Premiere Pro just like an unsigned folder, so §2 still applies. The
certificate and its password come from the environment only — never commit a
`.p12`, and never echo the password into a log.

Install and remove it with Adobe's extension tooling (ExManCmd ships with the
Extension Manager command-line tools; double-clicking the `.zxp` works where that
tooling is installed):

```
ExManCmd.exe /install "dist\com.scenepack.builder-<version>.zxp"
ExManCmd.exe /remove com.scenepack.builder
```

A ZXP install lands in the same CEP `extensions` folder, so §8 and
`tools/install-cep.ps1 -Remove` uninstall it just as well.

## 2. Allow unsigned panels (PlayerDebugMode)

Premiere Pro 23.x and 24.x use CEP 11; some builds read the CSXS.12 key. Set
both to be safe, then restart Premiere Pro.

**macOS**
```bash
defaults write com.adobe.CSXS.11 PlayerDebugMode 1
defaults write com.adobe.CSXS.12 PlayerDebugMode 1
killall cfprefsd          # make the change visible to running apps
```

**Windows** — registry, `String` value `PlayerDebugMode = 1` under both:
```
HKEY_CURRENT_USER\SOFTWARE\Adobe\CSXS.11
HKEY_CURRENT_USER\SOFTWARE\Adobe\CSXS.12
```

`tools/install-cep.ps1` sets these for you (§1); pass `-CepVersions` to choose
which ones, and `-Remove -AlsoResetDebugMode` to undo them later.

## 3. Load it in Premiere Pro 2024

1. Open a project and a sequence.
2. **Window ▸ Extensions ▸ Character Scenepack Builder**.
3. The header should read `Premiere Pro · hostscript v3.6.0`, with no banner
   underneath. A banner naming two versions means a half-updated install (see
   §7); `Host not connected` also means the JSX failed to evaluate, see §7.
4. Remote debugging (optional): with the panel open, browse
   `http://localhost:8092` in Chrome/Edge. Console snippets:
   ```js
   SPBHost.evalScript('$._scenepack.invoke("ping","{}")')
   await SPBHost.call('getSequences', {})
   ```

### First run on a new machine: press Self-test

Click **Self-test** in the panel header. It builds a throwaway bin + sequence
from the first clip of the chosen sequence, checks the DOM calls this panel
needs, deletes both again and re-opens your sequence — your project is not
modified. The log shows one line per call; [SMOKE-TEST.md](SMOKE-TEST.md) explains
what a failure means and which fallback kicks in.

## 4. Prepare the Main (Cut) sequence

1. Put the movie on `V1` of a new sequence (`STEPS_SDR` in the example).
2. Select the sequence in the Project panel and run
   **Sequence ▸ Scene Edit Detection** (Apply to: *Sequence*, or *Clips*).
   - *Apply to Sequence* splits the timeline into cut clips → detected by the
     default **Auto** mode.
   - *Apply to Clips* leaves one long clip with **clip markers**. Auto mode
     falls back to markers; the cut markers are converted from source time to
     sequence time for you.
3. Keep any audio on `A1` if you want the *Video + linked audio* option.

## 5. Build a scenepack

1. **① Source** — pick `STEPS_SDR` (it defaults to the active sequence), leave
   *Auto*, choose `V1`, press **Scan cuts**. The meta line confirms
   `1920×1080 · 23.976 fps · 2 ch · N cuts`.
2. **② Cuts** — assign characters:
   - click a chip `×` to remove one, or
   - tick several rows and type a name in the bulk field → **Assign**
     (comma separated adds several characters to the same cut), or
   - **Import** a JSON/CSV you prepared externally (see
     [ASSIGNMENTS-FORMAT.md](ASSIGNMENTS-FORMAT.md)).
   Filters (*Assigned only*, *Unassigned only*, the text box) narrow the table;
   bulk actions apply to the selection, or to everything visible when nothing is
   selected.
   - **Optional — mark the timeline.** Press **Write markers** (prefix field next
     to it, default `Char: `): every assigned cut gets a sequence marker such as
     `Char: Lilith, Cinderella` at its start, with the in→out range and source
     clip in the marker comments. Re-running syncs in place (no duplicates), a
     cut you unassign loses its marker, and **Clear** removes only markers that
     start with the prefix — Scene Edit Detection's own `Scene N` markers stay.
     Scanning reads those markers back: reopen the project, press **Scan cuts**
     and every cut with no assignment in the panel takes its characters from its
     marker — no JSON import needed. Cuts already labelled in the panel keep
     what they show, so a re-scan never overwrites work in progress; the log
     says how many cuts were restored, and warns if markers no longer line up
     with a cut start (the sequence was re-cut after labelling).
     Re-scanning also carries the panel's own labels across, but only for a cut
     that still starts on the exact same frame: a cut that moved by even one
     frame comes back unlabelled rather than inheriting the label of a shot it
     no longer is. Use **Write markers** first if a re-cut has to keep them.
3. **③ Bins & names** — set the root bin, decide on per-character sub-bins and
   the sequence pattern. The preview line shows the exact path:
   `Character Scenepacks / Lilith / Lilith`.
4. **④ Assembly** —
   - *Contiguous scenepack* (default): back-to-back, zero gaps, Main (Cut) order.
   - *Original Main (Cut) timecode*: same positions as the source timeline.
   - *Frame handles*: ±N frames, clamped to the media (head at frame 0, tail at
     the media end; unknown media length ⇒ tail handles skipped) **and** stopped
     at the neighbouring cut while *Keep handles inside the shot* is ticked
     (default), so a handle never contains frames from the next shot.
   - *Audio*: video-only (clean scenepack) or video + linked audio.
5. **Validate plan** — read-only: per character `valid/requested`, target
   sequence name, duration, clamp warnings and skipped cuts.
6. **Build scenepacks** — validates again, then builds one character per host
   call. Progress reads `Building Lilith (1/3)`.
7. Premiere opens each new sequence as it is built. Finished sequences land in
   the bins you configured; the log ends with
   `Finished: 42 clip(s) inserted, 0 skipped.`

While the build runs, **Cancel** stops it at the next character boundary and
keeps whatever was already built. If *Reuse & rebuild* is about to empty existing
sequences, a confirmation lists them with their clip counts first.

Assignments are saved as you go (per sequence and cut list), so closing the panel
and reopening it keeps the labelling; **Undo**/**Redo** (`Ctrl/Cmd+Z`,
`Ctrl/Cmd+Shift+Z`) cover assign, bulk, unassign, character removal and import.

### Rebuilds

`If sequence exists` governs collisions with the sequence name:

| Policy | Behaviour |
|---|---|
| **Reuse & rebuild** | Empties every track of the existing sequence and rebuilds it in place. Destructive by design — that is what makes re-running after fixing assignments cheap. |
| **Create versioned copy** | Leaves the old sequence alone and creates `Lilith (2)`. |

Bins are never deleted, and a character with no assigned cuts is skipped (never
created empty).

### Character references (photo + name)

A reference is a photo plus the name its bin should carry — useful when several
characters look alike and you label faster by sight than by name.

1. In **③ Bins & sequence names**, press **Photo…** and pick a PNG, JPEG, WebP or
   GIF. The photo is shrunk to a card-sized thumbnail and the name is filled from
   the file name (`Lilith_ref.png` → `Lilith`); type over it if you prefer.
2. Press **Save reference**. The name joins the roster (if it was not there yet)
   and its thumbnail appears on the chip and next to the character in the cut
   table.
3. To change one, click its chip, edit the name and press **Rename & bin**: the
   character, every assignment, the existing `<root>/<character>` bin and the
   sequence inside it (when it still has exactly the old name) are renamed
   together, and `Ctrl/Cmd+Z` undoes the lot. If the new bin name is already
   taken the panel says so and changes nothing in the project.
4. **Remove photo** drops the picture and keeps the character; removing the
   character, or **Reset settings**, drops the picture too.

Photos stay on this machine (capped at 400 KB each, 2 MB in total and 60
references). The names travel with the project in the `SPB settings` marker, so
opening the project elsewhere keeps the roster and the naming — only the
pictures have to be added again there.

## 6. Handling the edge cases

| Situation | What the panel does |
|---|---|
| No sequence selected / active | `Choose a Main (Cut) sequence first.` / `No sequence is open in the Timeline.` |
| Sequence with no cuts | Scan fails with a hint to run Scene Edit Detection or change the mode. |
| Multi-character scene | Assign several characters to the same cut; it is inserted into **each** character's pack. |
| Unassigned cuts | Ignored by the build; the header shows `assigned / total` so nothing is silently lost. |
| Cuts from an offline/renamed clip | Skipped individually with `cut #N: Source media is not in the project…`; the rest still builds. |
| Handles beyond media | Clamped; the log reports `N cut(s) had handles clamped at the end of their media.` |
| Marker segment longer than its clip | Shortened to the clip, marked with `*` in the table. |
| Locked track | Reading still works; if Premiere refuses an insert the cut is reported as `Insert failed: …` rather than failing the whole character. |
| Sequence settings cannot match | Build proceeds and reports the mismatch (`width is 3840, Main (Cut) is 1920`). |
| Panel closed mid-build | The in-flight character finishes; the rest are simply not requested. Re-run with *Reuse & rebuild*. |

## 7. Troubleshooting

| Symptom | Fix |
|---|---|
| No menu entry under **Window ▸ Extensions** | Wrong folder name (must be the bundle id `com.scenepack.builder`), or `PlayerDebugMode` not set, or Premiere was not restarted. |
| Menu entry, panel blank | `manifest.xml` must point at `./index.html`; check the CEP log at `~/Library/Logs/CSXS/CEP11-PPRO.log` (macOS) or `%TEMP%\CEP11-PPRO.log`. |
| `Host not connected` | `jsx/hostscript.jsx` failed to evaluate. Open DevTools (port 8092) and run `SPBHost.evalScript('$.evalFile("/full/path/to/jsx/hostscript.jsx")')` — the returned error is the actual syntax/runtime error. `npm run check` catches most syntax problems before you get here. |
| `Unreadable host response` | The JSX returned something that is not JSON — usually an uncaught error outside `spbInvoke`; reload the host with ↻ and re-check the log. |
| Scan finds 1 cut only | The sequence was not actually split: switch *Detect from* to **Scene markers**, or re-run Scene Edit Detection with *Apply to: Sequence*. |
| Timecodes look wrong | `fpsSource:"fallback"` in the meta line means the frame rate was unreadable and 25 fps is assumed for display only — the inserted media is unaffected. |
| Inserts land at the wrong place | *Original Main (Cut) timecode* keeps source positions; switch to *Contiguous* for back-to-back packs. |
| Exported file missing | Export uses the CEP file dialogs (`window.cep.fs`); if the host does not provide them the JSON is printed into the activity log instead. |
| Banner: panel and hostscript versions differ | A copied install is half-updated. Re-run `tools/install-cep.sh` (or copy `extension/` again), then press ↻ in the header. |
| A character name is refused | Premiere cannot use it as a bin/sequence name: `/ \ : * ? " < > |`, a trailing dot or space, a Windows device name (`CON`, `NUL`, `COM1`…) or more than 64 characters. Rename it and add it again. |
| "Settings could not be stored on the sequence" | The record exceeded the marker comment limit (a very large roster). Trim the roster or the naming pattern; the panel keeps working from its local copy. |
| Reference photo was not saved | The photo is above 400 KB after shrinking, the 2 MB reference budget is full, or this host build has no file dialogs. The log names the limit; remove a reference or pick a smaller image. |
| "Bin not renamed" after a rename | The project has no `<root>/<character>` bin yet (it will be created with the new name), a bin with the new name already exists, or the host refused the write. The roster rename has already been saved either way. |
| Reporting a bug | Press **Diagnostics**: both versions, project/sequence, scan summary, settings and the last log lines are copied to the clipboard (or printed into the activity log when the clipboard is unavailable). |

## 8. Uninstall

```bash
rm "/Library/Application Support/Adobe/CEP/extensions/com.scenepack.builder"   # or the user copy
```

On Windows either delete `%APPDATA%\Adobe\CEP\extensions\com.scenepack.builder`
or run:
```powershell
powershell -ExecutionPolicy Bypass -File tools\install-cep.ps1 -Remove -AlsoResetDebugMode
```

A panel installed from a `.zxp` is removed with `ExManCmd.exe /remove
com.scenepack.builder` (§1). In every case, set `PlayerDebugMode` back to `0` (or
remove the value) if you no longer load unsigned panels.

## 9. Making a release (maintainers)

```bash
bash tools/bump-version.sh 1.6.0    # rewrites all 8 version fields, prints what it found; --dry-run to preview
npm run check                      # versions agree, syntax, host + panel + timecode tests
bash tools/package.sh               # dist/com.scenepack.builder-1.6.0.zip (no .debug, no uxp/)
git add -A && git commit -m "chore: release 1.6.0"
git tag v1.6.0 && git push origin main --tags
```

The tag starts `.github/workflows/release.yml`, which re-runs the checks, refuses
a tag that disagrees with `package.json`, and attaches the ZIP to the GitHub
release. Bumping without a tag still ships nothing; tagging without bumping fails
the workflow instead of publishing a mislabelled ZIP.
