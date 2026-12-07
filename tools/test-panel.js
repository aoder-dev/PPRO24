#!/usr/bin/env node
/*
 * test-panel.js — headless DOM tests for extension/js/panel.js.
 *
 * panel.js is otherwise only syntax-checked and id-wired, so wiring and
 * persisted-settings regressions (the scene-safe checkbox that was never
 * saved, for example) could not be caught by tools/check.sh. jsdom gives the
 * panel a real document and localStorage; window.__adobe_cep__ is stubbed with
 * the same evalScript protocol the bridge uses, so host calls can be answered
 * deterministically without Premiere Pro.
 */
'use strict';

const fs = require('fs');
const assert = require('node:assert/strict');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
// Read the version instead of hard-coding it: a bump must not break the tests.
const VERSION = require(path.join(ROOT, 'package.json')).version;
const SETTINGS_KEY = 'scenepack.builder.settings.v1';
const REFS_KEY = 'scenepack.builder.references.v1';
const TPS = 254016000000;
const FPS = 24;
const FRAME = TPS / FPS;
const f = (frames) => Math.round(frames * FRAME);

let checks = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      checks += 1;
      console.log('  ok   ' + name);
    });
}

/* ── stub host ───────────────────────────────────────────────────────── */

function defaultCuts() {
  return [
    { index: 1, start: 0, end: f(17), inPoint: f(3), outPoint: f(20), duration: f(17), clipName: 'STEPS', mediaId: 'm1', mediaName: 'STEPS.mov', mediaPath: '/media/STEPS.mov', mediaDuration: f(100), track: 'V1', truncated: false, hasAudio: false },
    { index: 2, start: f(20), end: f(35), inPoint: f(30), outPoint: f(45), duration: f(15), clipName: 'STEPS', mediaId: 'm1', mediaName: 'STEPS.mov', mediaPath: '/media/STEPS.mov', mediaDuration: f(100), track: 'V1', truncated: false, hasAudio: true },
    { index: 3, start: f(40), end: f(88), inPoint: f(50), outPoint: f(98), duration: f(48), clipName: 'STEPS', mediaId: 'm1', mediaName: 'STEPS.mov', mediaPath: '/media/STEPS.mov', mediaDuration: f(100), track: 'V1', truncated: false, hasAudio: false }
  ];
}

function defaultSequences() {
  return {
    sequences: [
      { sequenceId: 'src', name: 'STEPS_SDR', videoTracks: 1, audioTracks: 1, durationTicks: f(90), isActive: true },
      { sequenceId: 'other', name: 'Other', videoTracks: 1, audioTracks: 1, durationTicks: 0, isActive: false }
    ],
    activeSequenceId: 'src',
    projectName: 'Test.prproj'
  };
}

function scanPayload() {
  return {
    sequence: {
      sequenceId: 'src', name: 'STEPS_SDR', fps: FPS, width: 1920, height: 1080,
      par: 1, audioChannels: 2, audioSampleRate: 48000, durationTicks: f(90),
      videoTracks: 1, audioTracks: 1, fpsSource: 'sequence'
    },
    mode: 'clips',
    videoTrackIndex: 0,
    cuts: defaultCuts(),
    markers: { prefix: 'Char: ', found: 0, applied: 0, orphaned: 0 },
    warnings: []
  };
}

function defaultEval(script) {
  if (script.indexOf('$._scenepack.version') >= 0) { return VERSION; }
  const match = /invoke\("([^"]+)"/.exec(script);
  if (!match) { return 'undefined'; }
  const command = match[1];
  let data = {};
  if (command === 'getSequences') { data = defaultSequences(); }
  else if (command === 'scanSequence') { data = scanPayload(); }
  else if (command === 'seekSequence') { data = { moved: true, active: true, sequenceId: 'src', targetTicks: 0, reason: '' }; }
  else if (command === 'auditSource') {
    data = { clean: true, cutCount: 3, issues: [], counts: {}, videoTrackIndex: 0, sequenceName: 'STEPS_SDR' };
  }
  else if (command === 'validateJob') {
    data = { sequence: { name: 'STEPS_SDR', fps: FPS }, characters: [], totalDurationTicks: 0, options: {} };
  }
  else if (command === 'getSelection') {
    data = {
      active: true, sequenceId: 'src', count: 2, reason: '',
      selected: [
        { track: 'V1', trackIndex: 0, start: 0, end: f(17) },
        { track: 'V1', trackIndex: 0, start: f(20), end: f(35) }
      ]
    };
  }
  else if (command === 'ping') { data = { version: VERSION, projectOpen: true }; }
  return JSON.stringify({ ok: true, data: data });
}

async function settle(window, rounds) {
  const n = rounds == null ? 4 : rounds;
  for (let i = 0; i < n; i++) {
    await new Promise((resolve) => window.setTimeout(resolve, 5));
  }
}

/** Boots the panel in jsdom and returns its window, DOM and the host calls. */
async function boot(options) {
  const opts = options || {};
  const html = fs.readFileSync(path.join(ROOT, 'extension/index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const window = dom.window;
  if (opts.settings) { window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(opts.settings)); }
  if (opts.session) { window.localStorage.setItem('scenepack.builder.session.v1', opts.session); }
  if (opts.references) { window.localStorage.setItem(REFS_KEY, JSON.stringify(opts.references)); }
  if (opts.updateCache) {
    window.localStorage.setItem('scenepack.builder.update.v1', JSON.stringify(opts.updateCache));
  }
  const calls = [];
  window.__adobe_cep__ = {
    evalScript(script, callback) {
      window.setTimeout(() => {
        calls.push(script);
        try { callback(opts.onEval ? opts.onEval(script, calls) : defaultEval(script)); }
        catch (err) { callback('EvalScript error: ' + err.message); }
      }, 0);
    },
    getSystemPath() { return 'file:///C:/extension'; },
    getHostEnvironment() {
      const color = opts.skin || { red: 35, green: 35, blue: 35 };
      return JSON.stringify({ appSkinInfo: { panelBackgroundColor: { color: color } } });
    },
    addEventListener() {},
    getExtensionId() { return 'com.scenepack.builder.panel'; }
  };
  window.confirm = () => true;
  window.alert = () => {};
  // The update check must never touch the network here: the fake answers with
  // opts.release, or fails immediately like an offline machine.
  window.XMLHttpRequest = function FakeXhr() {
    const self = this;
    self.open = function () {};
    self.setRequestHeader = function () {};
    self.send = function () {
      window.setTimeout(function () {
        if (!opts.release) {
          if (self.onerror) { self.onerror(); }
          return;
        }
        self.status = 200;
        self.responseText = JSON.stringify(opts.release);
        if (self.onload) { self.onload(); }
      }, 0);
    };
  };
  if (opts.files) {
    window.cep = {
      fs: {
        showSaveDialog(title, name, types) { return { err: 0, data: '/tmp/' + name }; },
        showOpenDialog() {
          return opts.openFile ? { err: 0, data: [opts.openFile.path] } : { err: 0, data: [] };
        },
        writeFile() { return { err: 0 }; },
        readFile() { return { err: 0, data: opts.openFile ? opts.openFile.data : '' }; },
        // Only present when a test asks for it: a real CEP host may or may not
        // have fs.stat, and the panel has to work both ways.
        ...(opts.statSize !== undefined
          ? { stat() { return { err: 0, data: { size: opts.statSize } }; } }
          : {})
      }
    };
  }
  ['lib/csinterface-lite.js', 'js/timecode.js', 'js/state.js', 'js/bridge.js', 'js/panel.js', 'js/diagnostics.js'].forEach((file) => {
    window.eval(fs.readFileSync(path.join(ROOT, 'extension', file), 'utf8'));
  });
  await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
  await settle(window, 5);
  return { dom: dom, window: window, document: window.document, calls: calls };
}

function sleep(window, ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function commandOf(script) {
  const match = /invoke\("([^"]+)"/.exec(script);
  return match ? match[1] : '';
}

/** The JSON arguments the panel sent with a host call. */
function argsOf(script) {
  const match = /invoke\("[^"]+", ("(?:[^"\\]|\\.)*")\)/.exec(script);
  if (!match) { return {}; }
  try { return JSON.parse(JSON.parse(match[1])); } catch (e) { return {}; }
}

function press(window, target, key, extra) {
  const ev = new window.KeyboardEvent('keydown', Object.assign({ key: key, bubbles: true, cancelable: true }, extra || {}));
  target.dispatchEvent(ev);
  return ev;
}

function toggle(window, el, checked) {
  el.checked = checked;
  // A real browser fires input and change for a checkbox; the panel listens
  // for input on some controls and change on others.
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
  return el;
}

function typeInto(document, id, value) {
  const el = document.getElementById(id);
  el.value = value;
  el.dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));
  return el;
}

function storedSettings(window) {
  return JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || '{}');
}

/* ── tests ───────────────────────────────────────────────────────────── */

async function main() {
  console.log('\nPanel boot and settings');

  {
    const app = await boot();
    const d = app.document;
    await ok('boots, connects to the host and lists sequences', () => {
      const options = Array.from(d.querySelectorAll('#seqSelect option'), (o) => o.value);
      if (options.indexOf('src') < 0) { throw new Error('sequence select was not populated: ' + options.join(', ')); }
      if (d.getElementById('hostBadge').textContent.indexOf(VERSION) < 0) {
        throw new Error('host badge did not report the host version: ' + d.getElementById('hostBadge').textContent);
      }
    });

    await ok('reflects the default settings in the controls', () => {
      if (d.getElementById('handlesSceneSafe').checked !== true) { throw new Error('scene-safe should default to on'); }
      if (d.getElementById('handlesEnabled').checked !== false) { throw new Error('handles should default to off'); }
      if (d.getElementById('handleFrames').disabled !== true) { throw new Error('the frame count should be disabled while handles are off'); }
      if (d.getElementById('perCharBin').checked !== true) { throw new Error('per-character bin should default to on'); }
      if (d.getElementById('namePattern').value !== '{character}') { throw new Error('unexpected name pattern'); }
    });

    await ok('persists the scene-safe checkbox when it is toggled', () => {
      toggle(app.window, d.getElementById('handlesEnabled'), true);
      toggle(app.window, d.getElementById('handlesSceneSafe'), false);
      const saved = storedSettings(app.window);
      if (saved.handlesSceneSafe !== false) {
        throw new Error('handlesSceneSafe was not saved: ' + JSON.stringify(saved));
      }
      if (saved.handlesEnabled !== true) { throw new Error('handlesEnabled was not saved'); }
    });

    app.window.close();
  }

  {
    const app = await boot({ settings: { handlesEnabled: true, handlesSceneSafe: false, handleFrames: 9 } });
    const d = app.document;
    await ok('restores a saved scene-safe=false instead of the markup default', () => {
      if (d.getElementById('handlesSceneSafe').checked !== false) {
        throw new Error('a saved false was overwritten by the HTML checked attribute');
      }
      if (d.getElementById('handleFrames').value !== '9') { throw new Error('frame count not restored'); }
      if (d.getElementById('handleFrames').disabled !== false) { throw new Error('frame count should be enabled'); }
      if (d.getElementById('handleNote').textContent.indexOf('neighbouring shot') < 0) {
        throw new Error('the handle note does not describe the unsafe setting: ' + d.getElementById('handleNote').textContent);
      }
    });

    await ok('defaults incremental rebuild to off and persists it', () => {
      if (d.getElementById('incrementalRebuild').checked !== false) { throw new Error('incremental rebuild should default to off'); }
      toggle(app.window, d.getElementById('incrementalRebuild'), true);
      if (storedSettings(app.window).incrementalRebuild !== true) {
        throw new Error('incrementalRebuild was not persisted');
      }
    });

    await ok('defaults the previous-build copy to off and persists it', () => {
      if (d.getElementById('keepPreviousBuild').checked !== false) { throw new Error('the copy should default to off'); }
      toggle(app.window, d.getElementById('keepPreviousBuild'), true);
      if (storedSettings(app.window).keepPreviousBuild !== true) {
        throw new Error('keepPreviousBuild was not persisted');
      }
    });

    await ok('disabling handles disables both handle inputs', () => {
      toggle(app.window, d.getElementById('handlesEnabled'), false);
      if (!d.getElementById('handleFrames').disabled || !d.getElementById('handlesSceneSafe').disabled) {
        throw new Error('handle inputs stayed enabled');
      }
      if (storedSettings(app.window).handlesEnabled !== false) { throw new Error('the change was not persisted'); }
    });
    app.window.close();
  }

  console.log('\nScanning and the cut table');
  {
    const app = await boot();
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    await ok('scans the sequence and renders one row per cut', () => {
      const rows = d.querySelectorAll('#cutTable .cut-row');
      if (rows.length !== 3) { throw new Error('expected 3 rows, got ' + rows.length); }
      if (rows[0].getAttribute('data-index') !== '1') { throw new Error('rows are not indexed by cut'); }
      if (d.getElementById('cutCount').textContent.indexOf('3 cuts') < 0) {
        throw new Error('count line was not updated: ' + d.getElementById('cutCount').textContent);
      }
    });
    await ok('shows the timecodes and clip name for each cut', () => {
      const first = d.querySelector('#cutTable .cut-row');
      if (first.textContent.indexOf('00:00:00:00') < 0) { throw new Error('start timecode missing: ' + first.textContent); }
      if (first.textContent.indexOf('STEPS') < 0) { throw new Error('clip name missing'); }
    });
    app.window.close();
  }

  console.log('\nKeyboard labelling');
  {
    const app = await boot({ settings: { characters: ['Lilith', 'Cinderella'] } });
    const d = app.document;
    const body = d.body;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);

    await ok('arrow keys and J/K move the keyboard cursor', () => {
      press(app.window, body, 'ArrowDown');
      let focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '1') { throw new Error('ArrowDown did not focus cut 1'); }
      press(app.window, body, 'j');
      focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '2') { throw new Error('J did not focus cut 2'); }
      press(app.window, body, 'ArrowUp');
      focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '1') { throw new Error('ArrowUp did not return to cut 1'); }
    });

    await ok('number keys assign the matching roster character', () => {
      // effectiveCharacters() sorts: 1 = Cinderella, 2 = Lilith.
      press(app.window, body, '1');
      const row = d.querySelector('.cut-row[data-index="1"]');
      if (row.textContent.indexOf('Cinderella') < 0) { throw new Error('cut 1 was not assigned: ' + row.textContent); }
      if (d.getElementById('btnUndo').disabled) { throw new Error('the assignment did not reach the undo history'); }
      const sessions = JSON.parse(app.window.localStorage.getItem('scenepack.builder.session.v1') || '{}');
      const saved = sessions.sessions && sessions.sessions.src;
      if (!saved || !saved.assignments['1'] || saved.assignments['1'][0] !== 'Cinderella') {
        throw new Error('the assignment was not persisted in the session: ' + JSON.stringify(saved));
      }
    });

    await ok('digits typed into an input are left alone', () => {
      const input = d.getElementById('cutFilter');
      input.focus();
      press(app.window, input, '2');
      const row = d.querySelector('.cut-row[data-index="1"]');
      if (row.textContent.indexOf('Lilith') >= 0) { throw new Error('a shortcut fired while typing in an input'); }
    });

    await ok('Space jumps to the next unlabelled cut', () => {
      press(app.window, body, ' ');
      const focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '2') {
        throw new Error('Space focused ' + (focused && focused.getAttribute('data-index')) + ' instead of cut 2');
      }
      if (d.getElementById('status').textContent.indexOf('Next unlabelled') < 0) {
        throw new Error('the status line did not report the jump');
      }
    });

    await ok('Escape clears the keyboard cursor and the selection', () => {
      press(app.window, body, 'Escape');
      if (d.querySelector('#cutTable .cut-row.focus')) { throw new Error('the cursor stayed on a row'); }
      if (d.querySelector('#cutTable .cut-row.sel')) { throw new Error('rows stayed selected'); }
    });

    await ok('a number past the end of the roster changes nothing', () => {
      const before = d.querySelector('.cut-row[data-index="3"]').textContent;
      press(app.window, body, 'ArrowDown');
      press(app.window, body, '9');
      const after = d.querySelector('.cut-row[data-index="3"]').textContent;
      if (before !== after) { throw new Error('a non-existent roster slot assigned something'); }
      if (d.getElementById('logBody').textContent.indexOf('nothing to assign') < 0) {
        throw new Error('the panel did not explain the empty roster slot');
      }
    });

    app.window.close();
  }

  console.log('\nPer-character review');
  {
    const app = await boot({ settings: { characters: ['Lilith', 'Cinderella'] } });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);

    // Roster is sorted: 1 = Cinderella, 2 = Lilith.
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '2');
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '2');
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');

    const select = d.getElementById('reviewCharacter');
    const change = (value) => {
      select.value = value;
      select.dispatchEvent(new app.window.Event('change', { bubbles: true }));
    };

    await ok('offers every roster character in the review picker', () => {
      const values = Array.from(select.options, (o) => o.value);
      if (values.join(',') !== ',Cinderella,Lilith') { throw new Error('unexpected review options: ' + values.join(',')); }
    });

    await ok('filters the table to one character and reports count + runtime', () => {
      change('Lilith');
      const rows = d.querySelectorAll('#cutTable .cut-row');
      if (rows.length !== 2) { throw new Error('expected 2 Lilith rows, got ' + rows.length); }
      const meta = d.getElementById('reviewMeta').textContent;
      if (meta.indexOf('Lilith') < 0 || meta.indexOf('2 cut') < 0) { throw new Error('unexpected meta: ' + meta); }
      if (!/1\.3s/.test(meta)) { throw new Error('runtime missing from the review meta: ' + meta); }
    });

    await ok('steps cut to cut inside the character queue', () => {
      d.getElementById('btnReviewNext').click();
      let focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '1') { throw new Error('Next did not start at cut 1'); }
      d.getElementById('btnReviewNext').click();
      focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '2') { throw new Error('Next did not advance to cut 2'); }
      d.getElementById('btnReviewPrev').click();
      focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '1') { throw new Error('Prev did not return to cut 1'); }
    });

    await ok('returns to every cut when the review picker is cleared', () => {
      change('');
      if (d.querySelectorAll('#cutTable .cut-row').length !== 3) { throw new Error('the table stayed filtered'); }
      if (d.querySelector('#cutTable .cut-row.focus')) { throw new Error('the cursor survived the filter change'); }
      if (d.getElementById('reviewMeta').textContent.indexOf('3 cut') < 0) {
        throw new Error('review meta was not reset: ' + d.getElementById('reviewMeta').textContent);
      }
    });

    await ok('resets the review when the character is removed', () => {
      change('Lilith');
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'));
      const chip = chips.find((c) => c.textContent.indexOf('Lilith') === 0);
      if (!chip) { throw new Error('no Lilith chip'); }
      chip.querySelector('button').click();
      if (select.value !== '') { throw new Error('the review picker kept a removed character'); }
      if (d.querySelectorAll('#cutTable .cut-row').length !== 3) { throw new Error('the table stayed filtered'); }
    });

    app.window.close();
  }

  console.log('\nPlayhead sync');
  {
    const app = await boot();
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);

    await ok('asking for a cut seeks the host playhead', async () => {
      press(app.window, d.body, 'ArrowDown');
      await sleep(app.window, 140);
      if (!app.calls.some((s) => s.indexOf('seekSequence') >= 0)) {
        throw new Error('the panel never asked the host to move the playhead');
      }
      if (d.getElementById('status').textContent.indexOf('not active') >= 0) {
        throw new Error('the status wrongly reported an inactive sequence');
      }
    });
    app.window.close();
  }

  {
    const app = await boot({
      onEval: (script) => (script.indexOf('seekSequence') >= 0
        ? JSON.stringify({ ok: true, data: { moved: false, active: false, reason: 'The scanned sequence is not the one open in the Timeline.' } })
        : defaultEval(script))
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    await sleep(app.window, 140);
    await ok('reports an inactive sequence instead of moving the wrong playhead', () => {
      if (d.getElementById('logBody').textContent.indexOf('not the one open in the Timeline') < 0) {
        throw new Error('the refusal was not logged: ' + d.getElementById('logBody').textContent);
      }
      if (d.getElementById('status').textContent.indexOf('not active') < 0) {
        throw new Error('the status did not mention the inactive sequence');
      }
    });
    app.window.close();
  }

  console.log('\nTimeline selection');
  {
    const app = await boot();
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);

    await ok('assigns the timeline selection to the typed character', async () => {
      d.getElementById('bulkChar').value = 'Lilith';
      d.getElementById('btnAssignSelection').click();
      await settle(app.window, 6);
      if (d.querySelector('.cut-row[data-index="1"]').textContent.indexOf('Lilith') < 0) {
        throw new Error('cut 1 was not assigned');
      }
      if (d.querySelector('.cut-row[data-index="2"]').textContent.indexOf('Lilith') < 0) {
        throw new Error('cut 2 was not assigned');
      }
      if (d.querySelector('.cut-row[data-index="3"]').textContent.indexOf('Lilith') >= 0) {
        throw new Error('cut 3 was assigned but is not in the selection');
      }
      if (d.getElementById('logBody').textContent.indexOf('2 cut(s) matched') < 0) {
        throw new Error('the match result was not logged');
      }
    });
    app.window.close();
  }

  {
    const app = await boot({
      onEval: (script) => (script.indexOf('getSelection') >= 0
        ? JSON.stringify({ ok: true, data: { active: false, count: 0, reason: 'The scanned sequence is not the one open in the Timeline, so its selection cannot be read.' } })
        : defaultEval(script))
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    d.getElementById('bulkChar').value = 'Lilith';
    d.getElementById('btnAssignSelection').click();
    await settle(app.window, 6);
    await ok('refuses the selection of an inactive sequence', () => {
      if (d.querySelector('.cut-row[data-index="1"]').textContent.indexOf('Lilith') >= 0) {
        throw new Error('a cut was assigned from an unreadable selection');
      }
      if (d.getElementById('logBody').textContent.indexOf('not the one open in the Timeline') < 0) {
        throw new Error('the refusal was not logged');
      }
    });
    app.window.close();
  }

  console.log('\nSource audit');
  {
    const app = await boot({ settings: { characters: ['Lilith'] } });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    // validate() needs at least one assigned cut before it has a plan to check.
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    d.getElementById('btnValidate').click();
    await settle(app.window, 8);
    await ok('audits the source before validating the plan', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Source audit: 3 cut(s), no gaps') < 0) {
        throw new Error('the clean audit was not logged: ' + text);
      }
    });
    app.window.close();
  }

  {
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => (script.indexOf('auditSource') >= 0
        ? JSON.stringify({
          ok: true,
          data: {
            clean: false, cutCount: 3, videoTrackIndex: 0, sequenceName: 'STEPS_SDR',
            counts: { gap: 1 },
            issues: [{ type: 'gap', index: 2, detail: 'Gap of 3 frame(s) before this cut.' }]
          }
        })
        : defaultEval(script))
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    d.getElementById('btnValidate').click();
    await settle(app.window, 8);
    await ok('logs each source issue with its timecode and a jump to the cut', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('cut #2 (00:00:00:20): Gap of 3 frame') < 0) { throw new Error('the issue was not logged: ' + text); }
      if (text.indexOf('Source audit found 1 issue') < 0) { throw new Error('the summary was not logged'); }
      const jump = d.querySelector('#logBody .log-jump[data-cut="2"]');
      if (!jump) { throw new Error('the issue has no Show button'); }
    });

    await ok('Show on a source issue reveals that cut', () => {
      d.querySelector('#logBody .log-jump[data-cut="2"]').click();
      const focused = d.querySelector('#cutTable .cut-row.focus');
      if (!focused || focused.getAttribute('data-index') !== '2') {
        throw new Error('the cut was not focused: ' + (focused && focused.getAttribute('data-index')));
      }
      if (d.getElementById('status').textContent.indexOf('Cut #2') < 0) {
        throw new Error('the status line did not confirm the jump: ' + d.getElementById('status').textContent);
      }
    });
    app.window.close();
  }

  console.log('\nPost-build verification');
  {
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => {
        if (script.indexOf('validateJob') >= 0) {
          return JSON.stringify({
            ok: true,
            data: {
              sequence: { name: 'STEPS_SDR', fps: FPS },
              characters: [{
                character: 'Lilith', requested: 3, valid: 3, failed: 0, failures: [], warnings: [],
                durationTicks: f(80), sequenceName: 'Lilith', exists: false, existingClips: 0,
                binNameCollisions: []
              }],
              totalDurationTicks: f(80), options: {}
            }
          });
        }
        if (script.indexOf('buildCharacter') >= 0) {
          return JSON.stringify({
            ok: true,
            data: {
              character: 'Lilith', inserted: 3, requestedCuts: 3, skipped: 0, failures: [], warnings: [],
              binPath: 'Character Scenepacks / Lilith', sequenceName: 'Lilith', sequenceId: 'new1',
              durationTicks: f(80), reused: false,
              verified: false,
              verification: {
                ok: false, clipCount: 2, expectedClips: 3, durationTicks: f(32),
                expectedDurationTicks: f(80),
                issues: [{ index: 3, type: 'count', detail: 'V1 holds 2 clip(s); the plan inserted 3.' }]
              }
            }
          });
        }
        return defaultEval(script);
      }
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    d.getElementById('btnBuild').click();
    await sleep(app.window, 400);

    await ok('surfaces a failed verification after the build', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('verification failed') < 0) { throw new Error('no verification failure was logged: ' + text); }
      if (text.indexOf('V1 holds 2 clip(s)') < 0) { throw new Error('the verification detail was not logged'); }
      if (d.getElementById('status').textContent.indexOf('Built 1') < 0) {
        throw new Error('the build summary was lost: ' + d.getElementById('status').textContent +
          ' | log: ' + d.getElementById('logBody').textContent);
      }
    });
    app.window.close();
  }

  console.log('\nMarker safety');
  {
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => {
        if (script.indexOf('writeMarkers') >= 0) {
          return JSON.stringify({
            ok: true,
            data: {
              sequenceName: 'STEPS_SDR', written: 1, updated: 0, unchanged: 0, cleared: 0,
              unlabelled: 2, kept: 1, totalMarkers: 3, failures: [], warnings: [],
              conflicts: [{ index: 2, currentName: 'Char: Manual', wanted: 'Char: Lilith' }],
              snapshot: [{ start: 0, name: 'Char: Old', comments: '' }],
              previous: [{ start: 0, name: 'Char: Lilith' }]
            }
          });
        }
        if (script.indexOf('restoreMarkers') >= 0) {
          return JSON.stringify({ ok: true, data: { restored: 1, removed: 2, refused: 0, failures: [], warnings: [], totalMarkers: 1 } });
        }
        return defaultEval(script);
      }
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    d.getElementById('btnWriteMarkers').click();
    await settle(app.window, 8);

    await ok('logs a preserved manual edit and remembers the write', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('edited by hand') < 0) { throw new Error('the conflict summary was not logged: ' + text); }
      if (text.indexOf('kept "Char: Manual" instead of "Char: Lilith"') < 0) {
        throw new Error('the conflicted marker was not named');
      }
      if (d.getElementById('btnUndoMarkers').disabled) { throw new Error('undo stayed disabled after a write'); }
    });

    await ok('undoes the last marker write from the stored snapshot', async () => {
      d.getElementById('btnUndoMarkers').click();
      await settle(app.window, 8);
      if (!app.calls.some((s) => s.indexOf('restoreMarkers') >= 0)) {
        throw new Error('restoreMarkers was never called');
      }
      if (d.getElementById('logBody').textContent.indexOf('Restored 1 marker(s)') < 0) {
        throw new Error('the restore result was not logged');
      }
      if (!d.getElementById('btnUndoMarkers').disabled) { throw new Error('undo stayed available after restoring'); }
    });
    app.window.close();
  }

  console.log('\nMarker memory after a reload');
  {
    const snapshot = [{ start: 0, name: 'Char: Old', comments: 'kept by hand' }];
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => {
        if (commandOf(script) === 'readMarkerMemory') {
          return JSON.stringify({
            ok: true,
            data: {
              sequenceId: 'src', prefix: 'Char: ',
              memory: { prefix: 'Char: ', previous: [], snapshot: snapshot, savedAt: '2026-12-05T00:00:00.000Z' }
            }
          });
        }
        if (script.indexOf('restoreMarkers') >= 0) {
          return JSON.stringify({ ok: true, data: { restored: 1, removed: 0, refused: 0, failures: [], warnings: [], totalMarkers: 1 } });
        }
        return defaultEval(script);
      }
    });
    const d = app.document;
    await settle(app.window, 6);

    await ok('offers undo from the memory stored on the sequence after a reload', () => {
      if (d.getElementById('btnUndoMarkers').disabled) {
        throw new Error('undo stayed disabled although the sequence carries a snapshot');
      }
    });

    await ok('restores the stored snapshot without a fresh write', async () => {
      d.getElementById('btnUndoMarkers').click();
      await settle(app.window, 8);
      const restore = app.calls.find((s) => s.indexOf('restoreMarkers') >= 0);
      if (!restore) { throw new Error('restoreMarkers was never called'); }
      if (restore.indexOf('kept by hand') < 0) { throw new Error('the stored snapshot was not sent: ' + restore); }
      if (d.getElementById('logBody').textContent.indexOf('Restored 1 marker(s)') < 0) {
        throw new Error('the restore result was not logged');
      }
    });
    app.window.close();
  }

  console.log('\nIncremental rebuild');
  {
    const rowFor = (character, unchanged) => ({
      character: character, requested: 3, valid: 3, failed: 0, failures: [], warnings: [],
      durationTicks: f(80), sequenceName: character, exists: true, existingClips: 3,
      binNameCollisions: [], unchanged: unchanged
    });
    const makeApp = (rows) => boot({
      settings: { characters: ['Lilith', 'Cinderella'], incrementalRebuild: true },
      onEval: (script) => {
        const command = commandOf(script);
        if (command === 'validateJob') {
          return JSON.stringify({
            ok: true,
            data: {
              sequence: { name: 'STEPS_SDR', fps: FPS }, characters: rows(),
              totalDurationTicks: f(160), options: {}
            }
          });
        }
        if (command === 'buildCharacter') {
          return JSON.stringify({
            ok: true,
            data: {
              character: 'Lilith', inserted: 3, requestedCuts: 3, skipped: 0, failures: [], warnings: [],
              binPath: 'Character Scenepacks / Lilith', sequenceName: 'Lilith', sequenceId: 'built-1',
              durationTicks: f(80), reused: true, verified: true,
              verification: { ok: true, clipCount: 3, expectedClips: 3, durationTicks: f(80), expectedDurationTicks: f(80), issues: [] },
              manifest: { signature: 'abc' }
            }
          });
        }
        return defaultEval(script);
      }
    });

    const assignBoth = (app) => {
      const d = app.document;
      d.getElementById('btnScan').click();
      return settle(app.window, 6).then(() => {
        press(app.window, d.body, 'ArrowDown');
        press(app.window, d.body, '1');   // Cinderella
        press(app.window, d.body, 'ArrowDown');
        press(app.window, d.body, '2');   // Lilith
      });
    };

    const app = await makeApp(() => [rowFor('Cinderella', true), rowFor('Lilith', false)]);
    await assignBoth(app);
    app.document.getElementById('btnBuild').click();
    await sleep(app.window, 400);
    await ok('skips a character whose manifest says it is unchanged', () => {
      const builds = app.calls.filter((s) => commandOf(s) === 'buildCharacter');
      if (builds.length !== 1) { throw new Error('expected 1 build, got ' + builds.length); }
      const text = app.document.getElementById('logBody').textContent;
      if (text.indexOf('Cinderella: cuts, settings and source are unchanged') < 0) {
        throw new Error('the skip was not logged: ' + text);
      }
      if (text.indexOf('Incremental build: 1 unchanged character(s) skipped') < 0) {
        throw new Error('the incremental summary was not logged');
      }
    });
    app.window.close();

    const stale = await makeApp(() => [rowFor('Cinderella', true), rowFor('Lilith', true)]);
    await assignBoth(stale);
    stale.document.getElementById('btnBuild').click();
    await sleep(stale.window, 400);
    await ok('builds nothing when every character is unchanged', () => {
      if (stale.calls.filter((s) => commandOf(s) === 'buildCharacter').length !== 0) {
        throw new Error('a build ran even though nothing changed');
      }
      if (stale.document.getElementById('status').textContent.indexOf('Nothing to rebuild') < 0) {
        throw new Error('the status did not report an up-to-date project: ' + stale.document.getElementById('status').textContent);
      }
    });
    stale.window.close();
  }

  console.log('\nImport merge, scrolling and shortcut targets');
  {
    const csv = [
      'index,start_tc,end_tc,start_ticks,clip_name,characters',
      '2,00:00:00:20,00:00:01:11,' + f(20) + ',STEPS,',
      '3,00:00:01:16,00:00:03:16,' + f(40) + ',STEPS,Lilith'
    ].join('\n');
    const app = await boot({
      files: true,
      openFile: { path: '/tmp/partial.csv', data: csv },
      settings: { characters: ['Lilith', 'Cinderella'] }
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    // Cut 1 -> Cinderella, cut 2 -> Lilith (roster is alphabetical).
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '2');

    d.getElementById('btnImport').click();
    await settle(app.window, 6);

    await ok('a partial import keeps the cuts it does not mention', () => {
      const first = d.querySelector('.cut-row[data-index="1"]').textContent;
      if (first.indexOf('Cinderella') < 0) {
        throw new Error('cut 1 lost its character to an unrelated import: ' + first);
      }
      const third = d.querySelector('.cut-row[data-index="3"]').textContent;
      if (third.indexOf('Lilith') < 0) { throw new Error('the imported row was not applied: ' + third); }
    });

    await ok('an empty character field clears only that cut', () => {
      const second = d.querySelector('.cut-row[data-index="2"]');
      if (second.textContent.indexOf('Lilith') >= 0) {
        throw new Error('cut 2 kept the character its row said was empty: ' + second.textContent);
      }
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Imported assignments for 2 cut(s)') < 0) {
        throw new Error('the import was not reported: ' + text);
      }
      if (text.indexOf('1 cut(s) cleared by an empty row') < 0) {
        throw new Error('the cleared row was not reported: ' + text);
      }
    });

    await ok('selecting a row keeps the table scroll position', () => {
      const scroller = d.querySelector('.cuts');
      scroller.scrollTop = 120;
      d.querySelector('.cut-row[data-index="3"]').click();
      if (!d.querySelector('.cut-row[data-index="3"]').classList.contains('sel')) {
        throw new Error('the click did not select the row');
      }
      if (scroller.scrollTop !== 120) {
        throw new Error('the table jumped to ' + scroller.scrollTop + ' after a click');
      }
    });

    await ok('Space on a focused button is left to the button', () => {
      press(app.window, d.body, 'Escape');
      const button = d.getElementById('btnScan');
      button.focus();
      press(app.window, button, ' ');
      if (d.querySelector('#cutTable .cut-row.focus')) {
        throw new Error('Space moved the cut cursor while a button had focus');
      }
      press(app.window, d.body, ' ');
      if (!d.querySelector('#cutTable .cut-row.focus')) {
        throw new Error('Space stopped jumping to the next unlabelled cut');
      }
    });

    app.window.close();
  }

  console.log('\nRe-scanning a re-cut sequence');
  {
    let scanCount = 0;
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => {
        if (commandOf(script) !== 'scanSequence') { return defaultEval(script); }
        scanCount += 1;
        if (scanCount === 1) { return defaultEval(script); }
        // The edit changed: every cut now starts one frame later, and the
        // first cut moved far enough that old row 1 is a different shot.
        const payload = JSON.parse(defaultEval(script));
        payload.data.cuts = payload.data.cuts.map((cut) => Object.assign({}, cut, {
          start: cut.start + f(1),
          end: cut.end + f(1)
        }));
        return JSON.stringify(payload);
      }
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');

    d.getElementById('btnScan').click();
    await settle(app.window, 8);
    await ok('does not carry a label over to a cut that moved', () => {
      const first = d.querySelector('.cut-row[data-index="1"]');
      if (first.textContent.indexOf('Lilith') >= 0) {
        throw new Error('a stale label followed the row number onto a different shot');
      }
    });
    app.window.close();
  }

  await ok('removing a chip persists the clear across a scan and a panel reload', async () => {
    const onEval = (script) => {
      if (commandOf(script) !== 'scanSequence') { return defaultEval(script); }
      const response = JSON.parse(defaultEval(script));
      response.data.cuts[0].markerCharacters = ['Lilith'];
      return JSON.stringify(response);
    };
    const app = await boot({ onEval });
    const chip = (panel) => panel.document.querySelector('.cut-row[data-index="1"] [data-act="unassign"]');
    const scan = async (panel) => {
      panel.document.getElementById('btnScan').click();
      await settle(panel.window, 8);
    };
    await scan(app);
    assert.ok(chip(app), 'the marker supplies the initial label');
    chip(app).click();
    const session = app.window.localStorage.getItem('scenepack.builder.session.v1');
    await scan(app);
    assert.strictEqual(chip(app), null);
    app.window.close();

    const reopened = await boot({ onEval, session });
    await scan(reopened);
    assert.strictEqual(chip(reopened), null);
    reopened.window.close();
  });

  console.log('\nXML export');
  {
    const app = await boot({
      files: true,
      onEval: (script) => (script.indexOf('exportXml') >= 0
        ? JSON.stringify({ ok: true, data: { exported: true, path: '/tmp/STEPS_SDR.xml', sequenceName: 'STEPS_SDR', sequenceId: 'src', file: { exists: true, bytes: 1024 } } })
        : defaultEval(script))
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    d.getElementById('btnExportXml').click();
    await settle(app.window, 8);
    await ok('exports the scanned sequence through the host', () => {
      if (!app.calls.some((s) => commandOf(s) === 'exportXml')) {
        throw new Error('the panel never asked the host to export XML');
      }
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Exported "STEPS_SDR" to /tmp/STEPS_SDR.xml') < 0) {
        throw new Error('the export was not logged: ' + text);
      }
      if (d.getElementById('status').textContent.indexOf('XML exported') < 0) {
        throw new Error('the status did not confirm the export');
      }
    });
    app.window.close();
  }

  {
    const app = await boot({
      files: true,
      onEval: (script) => (script.indexOf('exportXml') >= 0
        ? JSON.stringify({ ok: true, data: { exported: true, path: '/tmp/refused.xml', sequenceName: 'STEPS_SDR', sequenceId: 'src', file: { exists: false, bytes: 0 } } })
        : defaultEval(script))
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    d.getElementById('btnExportXml').click();
    await settle(app.window, 8);
    await ok('does not claim a success when no file was written', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('no file was written') < 0) {
        throw new Error('the missing file was not reported: ' + text);
      }
      if (d.getElementById('status').textContent.indexOf('XML export wrote no file') < 0) {
        throw new Error('the status still claims success: ' + d.getElementById('status').textContent);
      }
    });
    app.window.close();
  }

  console.log('\nVersion skew, settings on the sequence and diagnostics');
  {
    const app = await boot({
      onEval: (script) => (script.indexOf('$._scenepack.version') >= 0
        ? '1.3.4'
        : defaultEval(script))
    });
    const d = app.document;
    await ok('warns when the panel and hostscript versions differ', () => {
      const notice = d.getElementById('skewWarning');
      if (notice.hidden) { throw new Error('the skew banner stayed hidden'); }
      if (notice.textContent.indexOf('1.3.4') < 0 || notice.textContent.indexOf('v' + VERSION) < 0) {
        throw new Error('the banner does not name both versions: ' + notice.textContent);
      }
      const log = d.getElementById('logBody').textContent;
      if (log.indexOf('is running with hostscript v1.3.4') < 0) {
        throw new Error('the skew was not logged: ' + log);
      }
    });
    app.window.close();
  }

  {
    const app = await boot();
    const d = app.document;
    await ok('says nothing when the versions match', () => {
      if (!d.getElementById('skewWarning').hidden) {
        throw new Error('a matching host produced a warning: ' + d.getElementById('skewWarning').textContent);
      }
    });
    app.window.close();
  }

  {
    const app = await boot({
      onEval: (script) => (script.indexOf('readSettings') >= 0
        ? JSON.stringify({
          ok: true,
          data: {
            sequenceId: 'src', sequenceName: 'STEPS_SDR', savedAt: '2026-11-01T10:00:00.000Z',
            settings: { namePattern: '{character}_{date}', perCharBin: false, characters: ['Lilith', 'Cinderella'] }
          }
        })
        : defaultEval(script))
    });
    const d = app.document;
    await settle(app.window, 8);
    await ok('applies the settings and roster stored on the sequence', () => {
      if (d.getElementById('namePattern').value !== '{character}_{date}') {
        throw new Error('the stored name pattern was not applied: ' + d.getElementById('namePattern').value);
      }
      if (d.getElementById('perCharBin').checked !== false) {
        throw new Error('the stored per-character-bin setting was not applied');
      }
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'), (c) => c.textContent);
      if (!chips.some((t) => t.indexOf('Lilith') >= 0) || !chips.some((t) => t.indexOf('Cinderella') >= 0)) {
        throw new Error('the stored roster is missing: ' + chips.join(' | '));
      }
      if (d.getElementById('logBody').textContent.indexOf('stored on this sequence') < 0) {
        throw new Error('the restore was not reported');
      }
    });
    app.window.close();
  }

  {
    const app = await boot();
    const d = app.document;
    d.getElementById('charInput').value = 'CON';
    d.getElementById('btnAddChar').click();
    await settle(app.window, 3);
    await ok('refuses a character name Premiere cannot use', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('device name') < 0) { throw new Error('the refusal was not explained: ' + text); }
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'), (c) => c.textContent);
      if (chips.some((t) => t.indexOf('CON') >= 0)) { throw new Error('the invalid name reached the roster'); }
    });
    await ok('still accepts a normal name afterwards', () => {
      d.getElementById('charInput').value = 'Lilith';
      d.getElementById('btnAddChar').click();
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'), (c) => c.textContent);
      if (!chips.some((t) => t.indexOf('Lilith') >= 0)) { throw new Error('a valid name was not added'); }
    });
    app.window.close();
  }

  console.log('\nReference photo size guard');
  {
    /*
     * A 40 MP phone photo used to be base64-encoded in full and decoded into an
     * <img> before the stored-size cap was ever consulted, blocking the panel
     * and then rejecting the pick. The file is refused before a byte is read.
     */
    const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const big = 40 * 1024 * 1024;

    const app = await boot({
      files: true,
      statSize: big,
      openFile: { path: 'C:\\refs\\Huge.png', data: PNG_BASE64 },
      settings: { characters: [] },
      onEval: (script) => defaultEval(script)
    });
    const d = app.document;
    await settle(app.window, 4);
    d.getElementById('btnRefPhoto').click();
    await settle(app.window, 8);

    await ok('refuses an oversized photo before reading it', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('the limit for a reference is') < 0) {
        throw new Error('the size was not explained: ' + text);
      }
      // The read must not have happened: no data URL was built from the file.
      if (text.indexOf('Reference photo ready') >= 0) {
        throw new Error('the oversized photo was accepted');
      }
    });
    await ok('leaves the reference editor empty after a refused photo', () => {
      if (d.getElementById('refThumb').hidden !== true) {
        throw new Error('a thumbnail was shown for a refused photo');
      }
    });
    app.window.close();
  }

  {
    // No fs.stat on this host: the guard after the read still has to hold.
    const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const app = await boot({
      files: true,
      openFile: { path: 'C:\\refs\\Huge.png', data: 'A'.repeat(20 * 1024 * 1024) },
      settings: { characters: [] },
      onEval: (script) => defaultEval(script)
    });
    const d = app.document;
    await settle(app.window, 4);
    d.getElementById('btnRefPhoto').click();
    await settle(app.window, 10);

    await ok('a host without fs.stat still refuses a huge read', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('reference limit') < 0) {
        throw new Error('the oversized read was not refused: ' + text);
      }
      if (text.indexOf('Reference photo ready') >= 0) {
        throw new Error('the oversized read was accepted');
      }
    });
    app.window.close();
    void PNG_BASE64;
  }

  console.log('\nCharacter references (photo + name)');
  {
    // A 1x1 PNG. The panel stores whatever it reads as a data URL; jsdom cannot
    // decode an image or draw to a canvas, so this also covers the fallback.
    const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const app = await boot({
      files: true,
      openFile: { path: 'C:\\refs\\Lilith_ref.png', data: PNG_BASE64 },
      settings: { characters: [] },
      onEval: (script) => {
        if (commandOf(script) === 'renameCharacterBin') {
          const args = argsOf(script);
          return JSON.stringify({
            ok: true,
            data: {
              renamed: true, verified: true, sequenceRenamed: true,
              path: 'Character Scenepacks / ' + args.to, sequenceCount: 1
            }
          });
        }
        return defaultEval(script);
      }
    });
    const d = app.document;
    app.window.Image = function FakeImage() {
      const self = this;
      Object.defineProperty(self, 'src', {
        set() {
          app.window.setTimeout(function () {
            self.width = 64;
            self.height = 64;
            if (self.onload) { self.onload(); }
          }, 0);
        }
      });
    };

    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    d.getElementById('btnRefPhoto').click();
    await settle(app.window, 8);

    await ok('Photo… reads the file and fills the name from its file name', () => {
      if (d.getElementById('refName').value !== 'Lilith') {
        throw new Error('the name was not taken from the file: ' + d.getElementById('refName').value);
      }
      if (d.getElementById('refThumb').hidden !== false) { throw new Error('no photo preview was shown'); }
      if (d.getElementById('logBody').textContent.indexOf('Reference photo ready') < 0) {
        throw new Error('the pick was not reported');
      }
    });

    await ok('Save reference stores the photo and adds the character', () => {
      d.getElementById('btnRefSave').click();
      const chip = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith') === 0);
      if (!chip) { throw new Error('the character was not added to the roster'); }
      if (!chip.querySelector('img.ref-thumb')) { throw new Error('the chip shows no reference photo'); }
      const stored = JSON.parse(app.window.localStorage.getItem(REFS_KEY) || '{}');
      if (!stored.lilith || stored.lilith.photo.indexOf('data:image/png;base64,') !== 0) {
        throw new Error('the photo was not stored: ' + JSON.stringify(stored));
      }
    });

    await ok('refuses to save a reference without a photo', () => {
      d.getElementById('charInput').value = 'Cinderella';
      d.getElementById('btnAddChar').click();
      const chip = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Cinderella') === 0);
      chip.click();
      d.getElementById('refName').value = 'Priscilla';
      d.getElementById('btnRefSave').click();
      if (d.getElementById('logBody').textContent.indexOf('Pick a photo first') < 0) {
        throw new Error('the missing photo was not explained');
      }
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'), (c) => c.textContent);
      if (chips.some((t) => t.indexOf('Priscilla') === 0)) { throw new Error('a photoless reference was added'); }
    });

    await ok('Rename & bin moves the assignments, the photo and the bin', async () => {
      d.getElementById('bulkChar').value = 'Lilith';
      d.getElementById('btnBulkAssign').click();
      const chip = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith') === 0);
      chip.click();
      const field = d.getElementById('refName');
      field.value = 'Lilith Prime';
      field.dispatchEvent(new app.window.Event('input', { bubbles: true }));
      d.getElementById('btnRefRename').click();
      await settle(app.window, 8);

      const row = d.querySelector('.cut-row[data-index="1"]');
      if (row.textContent.indexOf('Lilith Prime') < 0) {
        throw new Error('the cut assignment was not renamed: ' + row.textContent);
      }
      const call = app.calls.find((s) => s.indexOf('renameCharacterBin') >= 0);
      if (!call) { throw new Error('the panel never asked the host to rename the bin'); }
      const args = argsOf(call);
      if (args.from !== 'Lilith' || args.to !== 'Lilith Prime') {
        throw new Error('unexpected rename args: ' + JSON.stringify(args));
      }
      if (!args.options || args.options.rootBinName !== 'Character Scenepacks') {
        throw new Error('the root bin name was not sent: ' + JSON.stringify(args.options));
      }
      if (args.sequenceFrom !== 'Lilith' || args.sequenceTo !== 'Lilith Prime') {
        throw new Error('the sequence names were not sent: ' + JSON.stringify(args));
      }
      const stored = JSON.parse(app.window.localStorage.getItem(REFS_KEY) || '{}');
      if (!stored['lilith prime'] || stored.lilith) {
        throw new Error('the photo did not move with the name: ' + JSON.stringify(stored));
      }
      const report = d.getElementById('logBody').textContent;
      if (report.indexOf('Renamed bin') < 0) { throw new Error('the bin rename was not reported'); }
      if (report.indexOf('Renamed the sequence') < 0) {
        throw new Error('the sequence rename was not reported');
      }

      // One Ctrl+Z puts the name, the assignments and the photo back together.
      press(app.window, d.body, 'z', { ctrlKey: true });
      const undone = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith') === 0);
      if (!undone) { throw new Error('undo did not restore the old character name'); }
      if (!undone.querySelector('img.ref-thumb')) {
        throw new Error('undo left the reference photo under the new name');
      }
      if (d.querySelector('.cut-row[data-index="1"]').textContent.indexOf('Lilith Prime') >= 0) {
        throw new Error('undo did not restore the old assignment');
      }
      if (d.getElementById('refName').value !== '') {
        throw new Error('the reference editor kept a name the roster no longer has: ' + d.getElementById('refName').value);
      }
      press(app.window, d.body, 'z', { ctrlKey: true, shiftKey: true });
      const redone = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith Prime') === 0);
      if (!redone || !redone.querySelector('img.ref-thumb')) {
        throw new Error('redo did not re-apply the rename and its photo');
      }
    });

    await ok('refuses to rename onto an existing character', async () => {
      const callsBefore = app.calls.filter((s) => s.indexOf('renameCharacterBin') >= 0).length;
      const chip = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith Prime') === 0);
      chip.click();
      const field = d.getElementById('refName');
      field.value = 'Cinderella';
      field.dispatchEvent(new app.window.Event('input', { bubbles: true }));
      d.getElementById('btnRefRename').click();
      await settle(app.window, 4);
      if (d.getElementById('logBody').textContent.indexOf('already exists') < 0) {
        throw new Error('the duplicate name was not refused');
      }
      const callsAfter = app.calls.filter((s) => s.indexOf('renameCharacterBin') >= 0).length;
      if (callsAfter !== callsBefore) { throw new Error('a refused rename still called the host'); }
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'), (c) => c.textContent);
      if (!chips.some((t) => t.indexOf('Cinderella') === 0)) { throw new Error('the existing character was renamed away'); }
    });

    await ok('Remove photo keeps the character and drops only the photo', () => {
      const chip = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith Prime') === 0);
      chip.click();
      d.getElementById('btnRefClear').click();
      const after = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith Prime') === 0);
      if (!after) { throw new Error('the character was removed with its photo'); }
      if (after.querySelector('img.ref-thumb')) { throw new Error('the chip still shows a photo'); }
      const stored = JSON.parse(app.window.localStorage.getItem(REFS_KEY) || '{}');
      if (stored['lilith prime']) { throw new Error('the photo stayed in storage: ' + JSON.stringify(stored)); }
    });

    app.window.close();
  }

  {
    const app = await boot({
      files: true,
      openFile: { path: 'C:\\refs\\huge.png', data: 'A'.repeat(500 * 1024) }
    });
    const d = app.document;
    app.window.Image = function FakeImage() {
      const self = this;
      Object.defineProperty(self, 'src', {
        set() {
          app.window.setTimeout(function () {
            self.width = 4000;
            self.height = 4000;
            if (self.onload) { self.onload(); }
          }, 0);
        }
      });
    };
    d.getElementById('btnRefPhoto').click();
    await settle(app.window, 8);
    d.getElementById('btnRefSave').click();
    await ok('refuses a photo larger than the storage budget', () => {
      if (d.getElementById('logBody').textContent.indexOf('not a small') < 0) {
        throw new Error('the oversized photo was not refused');
      }
      if (app.window.localStorage.getItem(REFS_KEY)) { throw new Error('the oversized photo was stored anyway'); }
    });
    app.window.close();
  }

  {
    const app = await boot({
      settings: { characters: ['Lilith'] },
      references: { lilith: { name: 'Lilith', photo: 'data:image/png;base64,AAAA', addedAt: '2026-12-01T00:00:00.000Z' } }
    });
    const d = app.document;
    await ok('loads stored references at boot', () => {
      const chip = Array.from(d.querySelectorAll('#charRoster .chip'))
        .find((c) => c.textContent.indexOf('Lilith') === 0);
      if (!chip || !chip.querySelector('img.ref-thumb')) {
        throw new Error('the stored photo was not shown on the chip');
      }
    });
    d.getElementById('btnDiagnostics').click();
    await settle(app.window, 6);
    await ok('diagnostics report the reference photos', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('references: 1 with photo') < 0) {
        throw new Error('the references line is missing: ' + text.slice(-400));
      }
    });
    app.window.close();
  }

  console.log('\nCopy diagnostics');
  {
    const app = await boot();
    const d = app.document;
    d.execCommand = () => true;
    d.getElementById('btnDiagnostics').click();
    await settle(app.window, 6);
    await ok('copies a diagnostic report to the clipboard', () => {
      if (d.getElementById('logBody').textContent.indexOf('Diagnostics copied') < 0) {
        throw new Error('the copy was not reported: ' + d.getElementById('logBody').textContent);
      }
    });
    app.window.close();
  }

  {
    const app = await boot();
    const d = app.document;
    d.getElementById('btnDiagnostics').click();
    await settle(app.window, 6);
    await ok('falls back to the activity log when there is no clipboard', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('clipboard is not available') < 0) { throw new Error('no fallback message: ' + text); }
      if (text.indexOf('panel: v' + VERSION) < 0) { throw new Error('the report is missing the panel version: ' + text); }
    });
    app.window.close();
  }

  console.log('\nPlan export');
  {
    const app = await boot({
      files: true,
      settings: { characters: ['Lilith'] },
      onEval: (script) => (script.indexOf('previewPlan') >= 0
        ? JSON.stringify({
          ok: true,
          data: {
            sequence: { name: 'STEPS_SDR', fps: FPS },
            characters: [{
              character: 'Lilith', sequenceName: 'Lilith', binPath: 'Character Scenepacks / Lilith',
              clipCount: 1, durationTicks: f(17), failed: 0, failures: [], warnings: [],
              cuts: [{
                index: 1, clipName: 'STEPS', startTc: '00:00:00:00', endTc: '00:00:00:17',
                insertTc: '00:00:00:00', inFrame: 3, outFrame: 20, durationTicks: f(17)
              }]
            }],
            totalCuts: 1, totalDurationTicks: f(17)
          }
        })
        : defaultEval(script))
    });
    const d = app.document;
    const writes = [];
    app.window.cep.fs.writeFile = (path, text) => { writes.push({ path: path, text: text }); return { err: 0 }; };
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    d.getElementById('btnPlanCsv').click();
    await settle(app.window, 8);
    await ok('exports the exact insert plan as CSV without building', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Plan: 1 character(s), 1 clip(s)') < 0) { throw new Error('the plan was not reported: ' + text); }
      if (text.indexOf('Nothing was created') < 0) { throw new Error('the report does not say nothing was built'); }
      if (!writes.length) { throw new Error('no CSV was written'); }
      if (writes[0].text.indexOf('sequence_name') < 0 || writes[0].text.indexOf('Lilith') < 0) {
        throw new Error('the CSV is missing the plan columns: ' + writes[0].text);
      }
      if (app.calls.filter((s) => commandOf(s) === 'buildCharacter').length !== 0) {
        throw new Error('the plan export built something');
      }
    });
    app.window.close();
  }

  console.log('\nName preflight and marker history');
  {
    const csv = [
      'index,start_tc,end_tc,start_ticks,clip_name,characters',
      '3,00:00:01:16,00:00:03:16,' + f(40) + ',STEPS,CON'
    ].join('\n');
    const app = await boot({
      files: true,
      openFile: { path: '/tmp/badname.csv', data: csv }
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    d.getElementById('btnImport').click();
    await settle(app.window, 6);
    await ok('warns about an imported name that cannot be used', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Imported name "CON"') < 0) { throw new Error('the import warning is missing: ' + text); }
    });
    await ok('refuses to build until that name is fixed', () => {
      d.getElementById('btnBuild').click();
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Cannot build: 1 character name(s)') < 0) {
        throw new Error('the build was not blocked: ' + text);
      }
      if (app.calls.filter((s) => commandOf(s) === 'buildCharacter').length !== 0) {
        throw new Error('a build ran with an unusable character name');
      }
    });
    app.window.close();
  }

  {
    const app = await boot({
      onEval: (script) => {
        if (script.indexOf('readMarkerMemory') >= 0) {
          return JSON.stringify({
            ok: true,
            data: {
              sequenceId: 'src', prefix: 'Char: ',
              memory: {
                previous: [], truncated: { previous: 0, snapshot: 0 },
                snapshot: [{ start: 0, name: 'Char: Lilith', comments: '' }]
              }
            }
          });
        }
        if (script.indexOf('clearMarkerMemory') >= 0) {
          return JSON.stringify({ ok: true, data: { sequenceId: 'src', prefix: 'Char: ', cleared: true } });
        }
        return defaultEval(script);
      }
    });
    const d = app.document;
    await settle(app.window, 6);
    await ok('offers the forget button when a history is stored', () => {
      if (d.getElementById('btnUndoMarkers').disabled) { throw new Error('undo should be enabled'); }
      if (d.getElementById('btnForgetMarkers').disabled) { throw new Error('forget should be enabled'); }
    });
    d.getElementById('btnForgetMarkers').click();
    await settle(app.window, 6);
    await ok('forgets the history and disables undo', () => {
      if (d.getElementById('logBody').textContent.indexOf('Cleared the stored marker history') < 0) {
        throw new Error('the clear was not reported');
      }
      if (!d.getElementById('btnUndoMarkers').disabled) { throw new Error('undo stayed enabled'); }
    });
    app.window.close();
  }

  console.log('\nSwitching sequences');
  {
    const app = await boot();
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    const select = d.getElementById('seqSelect');
    select.value = 'other';
    select.dispatchEvent(new app.window.Event('change', { bubbles: true }));
    await settle(app.window, 5);
    await ok('drops the previous sequence\u2019s cuts when the picker changes', () => {
      if (d.querySelectorAll('#cutTable .cut-row').length !== 0) {
        throw new Error('the old sequence\u2019s cuts stayed in the table');
      }
      if (d.getElementById('cutCount').textContent.indexOf('0 cuts') < 0) {
        throw new Error('the cut count was not reset: ' + d.getElementById('cutCount').textContent);
      }
      if (d.getElementById('status').textContent.indexOf('Sequence changed') < 0) {
        throw new Error('the switch was not explained: ' + d.getElementById('status').textContent);
      }
    });
    await ok('refuses to build after a switch instead of using the old cuts', () => {
      d.getElementById('btnBuild').click();
      if (d.getElementById('logBody').textContent.indexOf('Assign at least one cut') < 0) {
        throw new Error('the build was not stopped: ' + d.getElementById('logBody').textContent);
      }
      if (app.calls.filter((s) => commandOf(s) === 'buildCharacter').length !== 0) {
        throw new Error('a build ran against the previous sequence\u2019s cuts');
      }
    });
    app.window.close();
  }

  console.log('\nCommitted settings writes');
  {
    const app = await boot();
    const d = app.document;
    const writes = () => app.calls.filter((s) => commandOf(s) === 'writeSettings');
    typeInto(d, 'namePattern', '{character}_{date}');
    await sleep(app.window, 700);
    await ok('typing alone does not write settings into the project', () => {
      if (writes().length) { throw new Error('a keystroke wrote to the project: ' + writes()[0]); }
      if (d.getElementById('patternPreview').textContent.indexOf('Lilith_') < 0) {
        throw new Error('the preview did not follow the typing: ' + d.getElementById('patternPreview').textContent);
      }
    });

    d.getElementById('namePattern').dispatchEvent(new app.window.Event('change', { bubbles: true }));
    await sleep(app.window, 700);
    await ok('committing the field writes the settings once, for the scanned sequence', () => {
      if (writes().length !== 1) { throw new Error('expected 1 write, got ' + writes().length); }
      if (writes()[0].indexOf('_{date}') < 0) { throw new Error('the write did not carry the new value: ' + writes()[0]); }
      if (writes()[0].indexOf('src') < 0) { throw new Error('the write did not target the scanned sequence'); }
    });

    d.getElementById('namePattern').dispatchEvent(new app.window.Event('change', { bubbles: true }));
    await sleep(app.window, 700);
    await ok('an unchanged payload is not written again', () => {
      if (writes().length !== 1) { throw new Error('the same settings were written ' + writes().length + ' times'); }
    });

    // An edit just before a switch belongs to the sequence it was made on.
    typeInto(d, 'rootBinName', 'Moved Bin');
    d.getElementById('rootBinName').dispatchEvent(new app.window.Event('change', { bubbles: true }));
    const select = d.getElementById('seqSelect');
    select.value = 'other';
    select.dispatchEvent(new app.window.Event('change', { bubbles: true }));
    await settle(app.window, 4);
    await sleep(app.window, 700);
    await ok('a write that lands after a switch still goes to the sequence it was edited on', () => {
      const last = writes()[writes().length - 1];
      if (writes().length !== 2) { throw new Error('expected a second write, got ' + writes().length); }
      if (last.indexOf('Moved Bin') < 0) { throw new Error('the switched write lost the value'); }
      if (last.indexOf('src') < 0) { throw new Error('the write went to the new sequence: ' + last); }
    });
    app.window.close();
  }

  console.log('\nSettings stored on the project');
  {
    const app = await boot({
      onEval: (script) => (commandOf(script) === 'readSettings'
        ? JSON.stringify({
          ok: true,
          data: {
            sequenceId: 'src', sequenceName: 'STEPS_SDR', savedAt: '2026-11-01T10:00:00.000Z',
            settings: { namePattern: '{character}_{date}', characters: ['Lilith'] }
          }
        })
        : defaultEval(script))
    });
    const d = app.document;
    await settle(app.window, 8);
    await ok('offers to keep the project settings or go back to the local ones', () => {
      const notice = d.getElementById('settingsNotice');
      if (notice.hidden) { throw new Error('no notice was shown after the project settings were applied'); }
      if (notice.textContent.indexOf('STEPS_SDR') < 0) {
        throw new Error('the notice does not say which sequence it came from: ' + notice.textContent);
      }
      if (d.getElementById('namePattern').value !== '{character}_{date}') {
        throw new Error('the project settings were not applied');
      }
    });

    await ok('"Use mine" restores the local settings and hides the notice', async () => {
      d.getElementById('btnUseMySettings').click();
      await settle(app.window, 8);
      // The record is rewritten on the usual debounce.
      await sleep(app.window, 700);
      if (!d.getElementById('settingsNotice').hidden) { throw new Error('the notice stayed on screen'); }
      if (d.getElementById('namePattern').value !== '{character}') {
        throw new Error('the local settings were not restored: ' + d.getElementById('namePattern').value);
      }
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'), (c) => c.textContent);
      if (chips.some((t) => t.indexOf('Lilith') >= 0)) {
        throw new Error('the project roster was kept after switching to the local settings');
      }
      const writes = app.calls.filter((s) => commandOf(s) === 'writeSettings');
      if (!writes.length) { throw new Error('the sequence record was not replaced'); }
      if (writes[writes.length - 1].indexOf('_{date}') >= 0) {
        throw new Error('the old project settings were written back');
      }
    });
    app.window.close();
  }

  {
    const app = await boot({
      onEval: (script) => (commandOf(script) === 'readSettings'
        ? JSON.stringify({
          ok: true,
          data: {
            sequenceId: 'src', sequenceName: 'STEPS_SDR', savedAt: '2026-11-01T10:00:00.000Z',
            settings: { namePattern: '{character}_{date}', characters: ['Lilith'] }
          }
        })
        : defaultEval(script))
    });
    const d = app.document;
    await settle(app.window, 8);
    await ok('"Keep" leaves the project settings in place', () => {
      d.getElementById('btnKeepProjectSettings').click();
      if (!d.getElementById('settingsNotice').hidden) { throw new Error('the notice stayed on screen'); }
      if (d.getElementById('namePattern').value !== '{character}_{date}') {
        throw new Error('keeping the project settings changed them');
      }
      if (d.getElementById('logBody').textContent.indexOf('Keeping the settings stored on the sequence') < 0) {
        throw new Error('the choice was not reported');
      }
    });
    await ok('the reset button returns every setting and the roster to defaults', async () => {
      d.getElementById('btnResetSettings').click();
      await settle(app.window, 8);
      await sleep(app.window, 700);
      if (d.getElementById('namePattern').value !== '{character}') {
        throw new Error('the naming pattern was not reset: ' + d.getElementById('namePattern').value);
      }
      if (d.getElementById('rootBinName').value !== 'Character Scenepacks') {
        throw new Error('the bin name was not reset: ' + d.getElementById('rootBinName').value);
      }
      const chips = Array.from(d.querySelectorAll('#charRoster .chip'), (c) => c.textContent);
      if (chips.length !== 1 || chips[0].indexOf('No characters yet') < 0) {
        throw new Error('the roster was not cleared: ' + chips.join(' | '));
      }
      if (d.getElementById('logBody').textContent.indexOf('reset to defaults') < 0) {
        throw new Error('the reset was not reported');
      }
    });
    app.window.close();
  }

  console.log('\nPlan preflight');
  {
    const app = await boot({
      files: true,
      settings: { characters: ['Lilith'] },
      onEval: (script) => (commandOf(script) === 'previewPlan'
        ? JSON.stringify({
          ok: true,
          data: {
            sequence: { name: 'STEPS_SDR', fps: FPS },
            characters: [{
              character: 'Lilith', sequenceName: 'Lilith', binPath: 'Character Scenepacks / Lilith',
              clipCount: 1, skippedCount: 1, durationTicks: f(17), failed: 1, failures: [], warnings: [],
              exists: true, existingClips: 5, unchanged: false, binNameCollisions: ['lilith'],
              cuts: [{
                index: 1, clipName: 'STEPS', startTc: '00:00:00:00', endTc: '00:00:00:17',
                insertTc: '00:00:00:00', inFrame: 3, outFrame: 20, durationTicks: f(17)
              }],
              skipped: [{
                index: 2, clipName: 'GONE', startTc: '00:00:01:00',
                reason: 'Source media "GONE.mov" is not in the project.'
              }]
            }],
            totalCuts: 1, totalSkipped: 1, totalDurationTicks: f(17),
            willClear: 1, clearClips: 5
          }
        })
        : defaultEval(script))
    });
    const d = app.document;
    const writes = [];
    app.window.cep.fs.writeFile = (path, text) => { writes.push({ path: path, text: text }); return { err: 0 }; };
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    d.getElementById('btnPlanCsv').click();
    await settle(app.window, 10);
    await ok('the plan warns about the sequence it would empty and what it would replace', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('would empty 1 existing sequence(s) holding 5 clip(s)') < 0) {
        throw new Error('the destructive reuse was not warned about: ' + text);
      }
      if (text.indexOf('would replace "Lilith" (5 clip(s))') < 0) {
        throw new Error('the replaced sequence was not named');
      }
      if (text.indexOf('differs only in case') < 0) { throw new Error('the bin collision was not reported'); }
      if (text.indexOf('1 skipped') < 0) { throw new Error('the skipped count is missing'); }
    });
    await ok('the CSV carries skipped cuts as rows with a reason', () => {
      if (!writes.length) { throw new Error('no CSV was written'); }
      const text = writes[0].text;
      if (text.indexOf('status') < 0 || text.indexOf('reason') < 0) {
        throw new Error('the CSV has no status/reason columns: ' + text);
      }
      if (text.indexOf(',skipped,2,GONE') < 0) { throw new Error('the skipped cut is missing: ' + text); }
      if (text.indexOf('not in the project') < 0) { throw new Error('the skip reason is missing from the CSV'); }
      if (text.indexOf(',insert,1,') < 0) { throw new Error('the inserted cut is missing: ' + text); }
    });
    app.window.close();
  }

  console.log('\nRecords and marker timing');
  {
    const app = await boot({
      onEval: (script) => {
        const cmd = commandOf(script);
        if (cmd === 'projectRecords') {
          return JSON.stringify({
            ok: true,
            data: {
              sequences: [
                { sequenceId: 'src', name: 'STEPS_SDR', hasManifest: true, hasMarkerMemory: true, hasSettings: true, recordsBytes: 1200, error: '' },
                { sequenceId: 'other', name: 'Other', hasManifest: false, hasMarkerMemory: false, hasSettings: false, recordsBytes: 0, error: '' }
              ],
              sequenceCount: 2, withRecords: 1, totalBytes: 1200
            }
          });
        }
        if (cmd === 'clearRecords') {
          return JSON.stringify({
            ok: true,
            data: {
              sequenceId: 'src', scope: 'panel', removed: ['SPB markers', 'SPB settings'],
              remaining: { hasManifest: true, hasMarkerMemory: false, hasSettings: false }
            }
          });
        }
        return defaultEval(script);
      }
    });
    const d = app.document;
    d.getElementById('btnRecords').click();
    await settle(app.window, 10);
    await ok('lists the project records and clears the scanned sequence\u2019s panel data', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('1 of 2 sequence(s) carry panel data') < 0) {
        throw new Error('the inventory was not reported: ' + text);
      }
      if (text.indexOf('STEPS_SDR: manifest, marker history, settings') < 0) {
        throw new Error('the per-sequence inventory is missing');
      }
      if (text.indexOf('Removed SPB markers, SPB settings from "STEPS_SDR"') < 0) {
        throw new Error('the cleanup was not reported: ' + text);
      }
      const clears = app.calls.filter((s) => commandOf(s) === 'clearRecords');
      if (clears.length !== 1) { throw new Error('expected one cleanup call, got ' + clears.length); }
      if (clears[0].indexOf('panel') < 0) { throw new Error('the cleanup did not use the panel scope'); }
    });
    app.window.close();
  }

  {
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => (commandOf(script) === 'writeMarkers'
        ? JSON.stringify({
          ok: true,
          data: {
            sequenceId: 'src', sequenceName: 'STEPS_SDR',
            written: 1, updated: 0, unchanged: 0, cleared: 0, unlabelled: 0, totalMarkers: 1,
            kept: 0, failures: [], conflicts: [],
            snapshot: [], previous: [], memorySaved: true, durationMs: 2500
          }
        })
        : defaultEval(script))
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 6);
    press(app.window, d.body, 'ArrowDown');
    press(app.window, d.body, '1');
    d.getElementById('btnWriteMarkers').click();
    await settle(app.window, 10);
    await ok('reports how long the marker write blocked the panel', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('The write took 2.5s') < 0) {
        throw new Error('the slow marker write was not reported: ' + text);
      }
    });
    app.window.close();
  }

  console.log('\nHost theme');
  {
    const dark = await boot({ skin: { red: 35, green: 35, blue: 35 } });
    await settle(dark.window, 2);
    await ok('reads 0-255 host colours as dark', () => {
      if (dark.document.body.getAttribute('data-theme') !== 'dark') {
        throw new Error('theme was ' + dark.document.body.getAttribute('data-theme'));
      }
    });
    dark.window.close();

    const normalized = await boot({ skin: { red: 0.95, green: 0.95, blue: 0.95 } });
    await settle(normalized.window, 2);
    await ok('scales normalized 0-1 host colours instead of going dark', () => {
      if (normalized.document.body.getAttribute('data-theme') !== 'light') {
        throw new Error('theme was ' + normalized.document.body.getAttribute('data-theme'));
      }
    });
    normalized.window.close();

    const nearBlack = await boot({ skin: { red: 1, green: 0, blue: 0 } });
    await settle(nearBlack.window, 2);
    await ok('keeps a 0-255 near-black colour dark', () => {
      if (nearBlack.document.body.getAttribute('data-theme') !== 'dark') {
        throw new Error('theme was ' + nearBlack.document.body.getAttribute('data-theme'));
      }
    });
    nearBlack.window.close();
  }

  console.log('\nUpdate check');
  {
    const app = await boot({ release: { tag_name: 'v9.9.0', html_url: 'https://example.invalid/release' } });
    await settle(app.window, 6);
    const d = app.document;
    await ok('offers a newer release in a one-line banner', () => {
      if (d.getElementById('updateBanner').hidden) {
        throw new Error('no banner for a newer release: ' + d.getElementById('logBody').textContent);
      }
      if (d.getElementById('updateText').textContent.indexOf('9.9.0') < 0) {
        throw new Error('the banner does not name the version: ' + d.getElementById('updateText').textContent);
      }
    });
    d.getElementById('btnUpdateDismiss').click();
    await ok('dismiss hides it and remembers the version', () => {
      if (!d.getElementById('updateBanner').hidden) { throw new Error('the banner stayed visible'); }
      const cache = JSON.parse(app.window.localStorage.getItem('scenepack.builder.update.v1'));
      if (!cache || cache.dismissedVersion !== '9.9.0') {
        throw new Error('the dismissal was not stored: ' + JSON.stringify(cache));
      }
    });
    app.window.close();
  }

  {
    const now = Date.now();
    const app = await boot({
      release: { tag_name: 'v9.9.0', html_url: 'https://example.invalid/release' },
      updateCache: {
        version: '9.9.0', url: 'https://example.invalid/release', checkedAt: now - 1000,
        dismissedVersion: '9.9.0', dismissedAt: now - 1000, dismissedPanel: VERSION
      }
    });
    await settle(app.window, 6);
    await ok('keeps a fresh dismissal hidden', () => {
      if (!app.document.getElementById('updateBanner').hidden) {
        throw new Error('a fresh dismissal was ignored');
      }
    });
    app.window.close();
  }

  {
    const now = Date.now();
    const app = await boot({
      release: { tag_name: 'v9.9.0', html_url: 'https://example.invalid/release' },
      updateCache: {
        version: '9.9.0', url: 'https://example.invalid/release', checkedAt: now - 1000,
        dismissedVersion: '9.9.0', dismissedAt: now - 8 * 24 * 60 * 60 * 1000, dismissedPanel: VERSION
      }
    });
    await settle(app.window, 6);
    await ok('offers the update again once a dismissal expires', () => {
      if (app.document.getElementById('updateBanner').hidden) {
        throw new Error('an expired dismissal still hides the update');
      }
    });
    app.window.close();
  }

  {
    const now = Date.now();
    const app = await boot({
      release: { tag_name: 'v9.9.0', html_url: 'https://example.invalid/release' },
      updateCache: {
        version: '9.9.0', url: 'https://example.invalid/release', checkedAt: now - 1000,
        dismissedVersion: '9.9.0', dismissedAt: now - 1000, dismissedPanel: '0.0.1'
      }
    });
    await settle(app.window, 6);
    await ok('offers the update again after the panel version changes', () => {
      if (app.document.getElementById('updateBanner').hidden) {
        throw new Error('a dismissal from another panel version still hides the update');
      }
    });
    app.window.close();
  }

  {
    const app = await boot({ release: { tag_name: 'v9.9.0-rc.1', prerelease: true, html_url: 'https://example.invalid/rc' } });
    await settle(app.window, 6);
    await ok('never offers a prerelease as an update', () => {
      if (!app.document.getElementById('updateBanner').hidden) {
        throw new Error('an rc tag was offered to the user');
      }
    });
    app.window.close();
  }

  {
    const app = await boot();
    await settle(app.window, 6);
    await ok('survives a failed update check', () => {
      if (!app.document.getElementById('updateBanner').hidden) { throw new Error('a failed check showed a banner'); }
      if (app.document.getElementById('logBody').textContent.indexOf('Update check skipped') < 0) {
        throw new Error('the failure was not logged: ' + app.document.getElementById('logBody').textContent);
      }
    });
    app.window.close();
  }

  console.log('\nLong cut lists (2,500 cuts)');
  {
    const many = [];
    for (let i = 1; i <= 2500; i++) {
      many.push({
        index: i, start: f(i * 20), end: f(i * 20 + 18), inPoint: f(i), outPoint: f(i + 18),
        duration: f(18), clipName: 'STEPS', mediaId: 'm1', mediaName: 'STEPS.mov',
        mediaPath: '/media/STEPS.mov', mediaDuration: f(5000), track: 'V1',
        truncated: false, hasAudio: false
      });
    }
    const payload = scanPayload();
    payload.cuts = many;
    payload.sequence.durationTicks = f(50000);
    const app = await boot({
      onEval: (script) => (script.indexOf('scanSequence') >= 0
        ? JSON.stringify({ ok: true, data: payload })
        : defaultEval(script))
    });
    const d = app.document;
    const started = Date.now();
    d.getElementById('btnScan').click();
    await settle(app.window, 10);
    const scanMs = Date.now() - started;
    await ok('keeps the DOM bounded instead of rendering 2,500 rows', () => {
      const rows = d.querySelectorAll('#cutTable .cut-row').length;
      if (!rows) { throw new Error('no rows rendered at all'); }
      if (rows > 320) { throw new Error(rows + ' rows rendered; the table is not windowed'); }
      if (!d.querySelectorAll('#cutTable .cut-spacer').length) {
        throw new Error('no spacers: the entire list is in the DOM');
      }
      // A loose budget: it exists to catch an O(n²) regression, not to measure
      // jsdom's speed (jsdom has no layout, so this is the floor, not the cost).
      if (scanMs > 5000) { throw new Error('scanning 2,500 cuts took ' + scanMs + ' ms'); }
    });
    const box = d.getElementById('cutTable').parentNode;
    box.scrollTop = 30 * 1200;
    box.dispatchEvent(new app.window.Event('scroll'));
    await settle(app.window, 10);
    await ok('scrolling moves the window instead of rendering everything', () => {
      const first = d.querySelector('#cutTable .cut-row');
      if (!first) { throw new Error('no rows after scrolling'); }
      if (Number(first.getAttribute('data-index')) < 500) {
        throw new Error('the window did not move: first row #' + first.getAttribute('data-index'));
      }
    });
    app.window.close();
  }

  console.log('\nChunked marker writes');
  {
    const many = [];
    for (let i = 1; i <= 450; i++) {
      many.push({
        index: i, start: f(i * 20), end: f(i * 20 + 18), inPoint: f(i), outPoint: f(i + 18),
        duration: f(18), clipName: 'STEPS', mediaId: 'm1', mediaName: 'STEPS.mov',
        mediaPath: '/media/STEPS.mov', mediaDuration: f(5000), track: 'V1',
        truncated: false, hasAudio: false
      });
    }
    const payload = scanPayload();
    payload.cuts = many;
    const chunkStarts = [];
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => {
        if (script.indexOf('scanSequence') >= 0) { return JSON.stringify({ ok: true, data: payload }); }
        if (script.indexOf('writeMarkers') >= 0) {
          const args = argsOf(script);
          const start = args.chunk ? args.chunk.start : 0;
          const count = (args.cuts || []).length;
          const next = start + count;
          chunkStarts.push(args.chunk ? start : -1);
          return JSON.stringify({
            ok: true,
            data: {
              sequenceName: 'STEPS_SDR', prefix: 'Char: ', written: count, updated: 0, unchanged: 0,
              cleared: 0, unlabelled: 0, kept: 0, conflicts: [], failures: [], warnings: [],
              totalMarkers: next, snapshot: [], previous: [], memorySaved: true,
              memoryTruncated: { previous: 0, snapshot: 0 }, durationMs: 1,
              chunk: { start: start, count: count, total: many.length, next: next, done: next >= many.length }
            }
          });
        }
        return defaultEval(script);
      }
    });
    const d = app.document;
    d.getElementById('btnScan').click();
    await settle(app.window, 8);
    d.getElementById('bulkChar').value = 'Lilith';
    d.getElementById('btnSelectAll').click();
    d.getElementById('btnBulkAssign').click();
    await settle(app.window, 8);
    d.getElementById('btnWriteMarkers').click();
    await settle(app.window, 20);
    await ok('writes a long timeline in chunks, not one blocking call', () => {
      if (chunkStarts.length < 3) {
        throw new Error('only ' + chunkStarts.length + ' write call(s): ' + chunkStarts.join(', '));
      }
      if (chunkStarts[0] !== 0 || chunkStarts[1] !== 200) {
        throw new Error('unexpected chunk starts: ' + chunkStarts.join(', '));
      }
      if (chunkStarts[chunkStarts.length - 1] !== 400) {
        throw new Error('the last chunk did not start at 400: ' + chunkStarts.join(', '));
      }
    });
    app.window.close();
  }

  console.log('\nUndo last build');
  {
    const app = await boot({
      onEval: (script) => {
        if (script.indexOf('readBuildJournal') >= 0) {
          return JSON.stringify({
            ok: true,
            data: {
              available: true, reason: '', at: '2026-12-05T00:00:00.000Z',
              entries: [{ character: 'Lilith', sequenceName: 'Lilith', existed: true, clipCount: 3 }]
            }
          });
        }
        if (script.indexOf('undoBuild') >= 0) {
          return JSON.stringify({
            ok: true,
            data: {
              ok: true, entries: 1, problems: [],
              results: [{ character: 'Lilith', action: 'restored', ok: true, clips: 3 }]
            }
          });
        }
        return defaultEval(script);
      }
    });
    await settle(app.window, 8);
    const d = app.document;
    await ok('offers undo when a build was recorded', () => {
      const button = d.getElementById('btnUndoBuild');
      if (button.disabled) { throw new Error('the undo button stayed disabled: ' + button.title); }
    });
    d.getElementById('btnUndoBuild').click();
    await settle(app.window, 10);
    await ok('reports the undo and what it restored', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Undo complete') < 0) { throw new Error('undo was not reported: ' + text); }
      if (text.indexOf('restored') < 0) { throw new Error('the restored sequence was not listed: ' + text); }
    });
    app.window.close();
  }

  console.log('\nBatch build across a bin');
  {
    const app = await boot({
      settings: { characters: ['Lilith'] },
      onEval: (script) => {
        const args = argsOf(script);
        if (script.indexOf('binSequences') >= 0) {
          return JSON.stringify({
            ok: true,
            data: args.binPath
              ? {
                bins: [],
                binPath: 'Cuts',
                sequences: [
                  { name: 'EP1', sequenceId: 'ep1', clipCount: 2 },
                  { name: 'Empty', sequenceId: 'ep2', clipCount: 0 }
                ]
              }
              : { bins: [{ path: 'Cuts', name: 'Cuts', sequenceCount: 2 }], binPath: '', sequences: [] }
          });
        }
        if (script.indexOf('scanSequence') >= 0) {
          const scan = scanPayload();
          scan.sequence.sequenceId = 'ep1';
          scan.sequence.name = 'EP1';
          scan.cuts = defaultCuts().map((cut, i) => Object.assign({}, cut, {
            markerCharacters: i === 0 ? ['Lilith'] : []
          }));
          return JSON.stringify({ ok: true, data: scan });
        }
        if (script.indexOf('beginBuild') >= 0) {
          return JSON.stringify({ ok: true, data: { available: true, entries: 1, clipCount: 2, reason: '' } });
        }
        if (script.indexOf('buildCharacter') >= 0) {
          return JSON.stringify({
            ok: true,
            data: {
              character: 'Lilith', sequenceName: 'Lilith', inserted: 1, requestedCuts: 1,
              skipped: 0, verified: true, warnings: [], failures: [], durationTicks: 0
            }
          });
        }
        return defaultEval(script);
      }
    });
    await settle(app.window, 8);
    const d = app.document;
    await ok('lists the bins a batch can target', () => {
      const options = Array.from(d.querySelectorAll('#binSelect option'), (o) => o.value);
      if (options.indexOf('Cuts') < 0) { throw new Error('bin not listed: ' + options.join(', ')); }
    });
    d.getElementById('btnBatchBuild').click();
    await settle(app.window, 18);
    await ok('builds every labelled sequence in the bin', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('Batch finished: 1/1') < 0) {
        throw new Error('the batch summary is missing: ' + text);
      }
      if (!app.calls.some((s) => s.indexOf('buildCharacter') >= 0)) {
        throw new Error('no character was built');
      }
      const calls = app.calls.map((s) => commandOf(s));
      if (calls.indexOf('clearBuildJournal') >= 0) {
        throw new Error('the batch clears journals the batch may not touch');
      }
      if (calls.indexOf('beginBuild') < 0) {
        throw new Error('the batch did not record its own undo: ' + calls.join(', '));
      }
    });
    app.window.close();
  }

  console.log('\nDiagnostics file');
  {
    const app = await boot({
      onEval: (script) => (script.indexOf('readManifest') >= 0
        ? JSON.stringify({
          ok: true,
          data: {
            manifest: {
              character: 'Lilith', cutCount: 3, builtAt: '2026-12-01T10:00:00.000Z',
              verified: true, complete: true
            }
          }
        })
        : (script.indexOf('writeDiagnostics') >= 0
          ? JSON.stringify({
            ok: true,
            data: {
              path: '/tmp/SPB-diagnostics.txt', folder: '/tmp', where: 'project',
              bytes: 12, fileName: 'SPB-diagnostics.txt'
            }
          })
          : defaultEval(script)))
    });
    const d = app.document;
    d.execCommand = () => true;
    d.getElementById('btnDiagnostics').click();
    await settle(app.window, 8);
    await ok('also writes SPB-diagnostics.txt beside the project', () => {
      const text = d.getElementById('logBody').textContent;
      if (text.indexOf('/tmp/SPB-diagnostics.txt') < 0) {
        throw new Error('the file path was not reported: ' + text);
      }
    });
    await ok('includes the build manifest in the report', () => {
      const call = app.calls.find((s) => s.indexOf('writeDiagnostics') >= 0);
      if (!call || call.indexOf('build manifest: Lilith') < 0) {
        throw new Error('the manifest is missing from the written report');
      }
    });
    app.window.close();
  }

  console.log('\nDiagnostics (SPBDiagnostics.run)');
  {
    const app = await boot();
    const window = app.window;
    await settle(window, 4);
    // Diagnostics asks the host more than the panel's own boot does, so the stub
    // answers those commands here rather than changing the shared default.
    window.cep = { fs: { writeFile() { return { err: 0 }; }, showSaveDialog() { return { err: 1 }; } } };
    window.__adobe_cep__.getHostEnvironment = () =>
      JSON.stringify({ appName: 'PPRO', appVersion: '24.6.0' });
    window.__adobe_cep__.evalScript = (script, callback) => {
      let result;
      if (script.indexOf('app.project.sequences.numSequences') >= 0) { result = '3'; }
      else {
        const match = /invoke\("([^"]+)"/.exec(script);
        const command = match && match[1];
        if (command === 'ping') {
          result = JSON.stringify({
            ok: true,
            data: { version: VERSION, app: '24.6.0', project: 'Test.prproj', projectOpen: true }
          });
        } else if (command === 'getSequences') {
          result = JSON.stringify({ ok: true, data: defaultSequences() });
        } else if (command === 'scanSequence') {
          result = JSON.stringify({ ok: true, data: scanPayload() });
        } else if (command === 'validateJob') {
          result = JSON.stringify({ ok: true, data: {
            sequence: { name: 'STEPS_SDR', fps: FPS },
            characters: [{
              character: 'SPB Diagnostics', requested: 3, valid: 3, failed: 0,
              failures: [], warnings: [], exists: false,
              sequenceName: 'SPB Diagnostics', signature: 'sig', durationTicks: f(80)
            }],
            totalDurationTicks: f(80), options: {}
          } });
        } else if (command === 'selfTest') {
          result = JSON.stringify({ ok: true, data: {
            allPassed: true, cleaned: true, passed: 10, failed: 0, warnings: [],
            checks: [
              { name: 'project is open', ok: true, detail: 'Test.prproj' },
              { name: 'the self-test cleans up after itself', ok: true, detail: 'removed' }
            ]
          } });
        } else {
          result = defaultEval(script);
        }
      }
      window.setTimeout(() => callback(result), 0);
    };

    const report = await window.SPBDiagnostics.run();
    await ok('runs every check against the stubbed host without failures', () => {
      const bad = report.checks.filter((c) => c.status !== 'PASS');
      if (bad.length) throw new Error(JSON.stringify(bad, null, 2));
      if (report.checks.length !== 12) throw new Error('expected 12 checks, ran ' + report.checks.length);
      if (!report.text || report.text.indexOf('Character Scenepack Builder diagnostics') !== 0) {
        throw new Error('the panel report text is missing');
      }
      if (report.notes.length < 2) throw new Error('no notes were collected');
    });
    await ok('reports the panel and host versions', () => {
      if (report.panel !== VERSION) throw new Error('panel version is ' + report.panel);
      if (report.host.app !== 'PPRO') throw new Error('host app is ' + report.host.app);
      if (report.host.version !== '24.6.0') throw new Error('host version is ' + report.host.version);
      if (report.summary.pass !== 12 || report.summary.fail !== 0) {
        throw new Error('summary ' + JSON.stringify(report.summary));
      }
    });
    window.close();
  }

  console.log('\n' + checks + ' panel checks passed.');
}

main().catch((err) => {
  console.error('\nFAIL: ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
