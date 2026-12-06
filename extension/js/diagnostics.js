/*
 * diagnostics.js — the machine-readable half of the panel's bug reporting.
 *
 * The Diagnostics button produces text for a person. This produces the same
 * facts (SPBDiagnosticsPanel.text) plus PASS/FAIL rows for a program, so
 * tools/testppro2024.exe can collect a report from a panel that is already
 * running in Premiere Pro, without anyone clicking through the UI.
 *
 *   SPBDiagnostics.run() -> Promise<{
 *     version, generated, url, userAgent, panel,
 *     host: {app, version},
 *     checks: [{id, status: "PASS"|"FAIL"|"SKIP", ms, detail, hint}],
 *     notes: [string], text: "the Diagnostics button's report",
 *     summary: {pass, fail, skip, ms}
 *   }>
 *
 * Nothing here changes the project: the host calls are reads, one dry run and
 * the built-in self-test, which creates and deletes its own throwaway items.
 */
(function (global) {
  'use strict';

  var VERSION = 1;

  var REQUIRED_IDS = [
    'hostBadge', 'seqSelect', 'btnScan', 'cutTable', 'btnBuild',
    'logBody', 'btnSelfTest', 'btnDiagnostics', 'charRoster', 'btnValidate'
  ];

  function clock() {
    if (global.performance && typeof global.performance.now === 'function') {
      return global.performance.now();
    }
    return new Date().getTime();
  }

  function oneLine(text) {
    var s = String(text === null || text === undefined ? '' : text).replace(/[\r\n\t]+/g, ' ');
    if (s.length > 300) { s = s.slice(0, 297) + '...'; }
    return s;
  }

  function skip(message, hint) {
    var error = new Error(message);
    error.diagSkip = true;
    error.hint = hint || '';
    return error;
  }

  function problem(message, hint) {
    var error = new Error(message);
    error.hint = hint || '';
    return error;
  }

  function attempt(checks, id, fn) {
    var started = clock();
    return Promise.resolve().then(fn).then(function (detail) {
      checks.push({
        id: id, status: 'PASS', ms: Math.round(clock() - started),
        detail: oneLine(detail), hint: ''
      });
    }, function (error) {
      checks.push({
        id: id,
        status: error && error.diagSkip ? 'SKIP' : 'FAIL',
        ms: Math.round(clock() - started),
        detail: oneLine(error && error.message ? error.message : error),
        hint: oneLine(error && error.hint ? error.hint : '')
      });
    });
  }

  /** The panel scans on load; the runner can arrive while that is in flight. */
  function waitIdle(tries) {
    if (!global.SPBHost || !global.SPBHost.busy || tries <= 0) {
      return Promise.resolve();
    }
    return new Promise(function (resolve) { global.setTimeout(resolve, 250); }).then(function () {
      return waitIdle(tries - 1);
    });
  }

  function hostCall(command, args) {
    if (!global.SPBHost || typeof global.SPBHost.call !== 'function') {
      throw problem('The host bridge (js/bridge.js) is not loaded.');
    }
    if (global.SPBHost.busy) {
      throw skip('The panel is busy with another host command.',
        'Let the current build or scan finish, then run this again.');
    }
    return global.SPBHost.call(command, args);
  }

  function panelText() {
    var exporter = global.SPBDiagnosticsPanel;
    if (!exporter || typeof exporter.text !== 'function') {
      throw problem('The panel does not export its diagnostics text.',
        'panel.js is older than this module; the Diagnostics button still works.');
    }
    return String(exporter.text());
  }

  function pickSequence(list) {
    var i;
    for (i = 0; i < list.length; i++) {
      if (list[i].isActive && list[i].videoTracks > 0) { return list[i]; }
    }
    for (i = 0; i < list.length; i++) {
      if (list[i].videoTracks > 0) { return list[i]; }
    }
    return null;
  }

  function run() {
    var checks = [], notes = [], hostEnv = {}, sequence = null, scan = null;
    var sample = [], text = '', started = clock(), panelVersion = '';
    var exporter = global.SPBDiagnosticsPanel;
    if (exporter && exporter.version) { panelVersion = String(exporter.version); }

    var steps = [
      ['panel.cep', function () {
        var cep = global.__adobe_cep__;
        if (!cep) {
          throw problem('window.__adobe_cep__ is missing: this page is not inside CEP.',
            'Open the panel from Window > Extensions in Premiere Pro.');
        }
        if (typeof cep.evalScript !== 'function') {
          throw problem('cep.evalScript is missing; the panel cannot reach ExtendScript.');
        }
        return 'CEP bridge present';
      }],

      ['panel.env', function () {
        var cs = new global.CSInterface();
        hostEnv = cs.getHostEnvironment() || {};
        if (!hostEnv.appName) {
          throw problem('CEP reported no host application.',
            'The panel is loaded outside Premiere, or the host did not attach.');
        }
        return hostEnv.appName + ' ' + (hostEnv.appVersion || '?');
      }],

      ['panel.dom', function () {
        var missing = [], i;
        for (i = 0; i < REQUIRED_IDS.length; i++) {
          if (!global.document.getElementById(REQUIRED_IDS[i])) { missing.push(REQUIRED_IDS[i]); }
        }
        if (missing.length) {
          throw problem('Missing panel element(s): ' + missing.join(', '),
            'index.html and panel.js are out of sync; the panel will throw on these ids.');
        }
        return REQUIRED_IDS.length + ' required element(s) present';
      }],

      ['panel.storage', function () {
        var store = global.localStorage;
        if (!store) { throw problem('localStorage is not available; sessions and settings will not persist.'); }
        var key = 'spb.diagnostics.probe';
        store.setItem(key, 'ok');
        var echoed = store.getItem(key) === 'ok';
        store.removeItem(key);
        if (!echoed || store.getItem(key) !== null) {
          throw problem('localStorage did not return or clear what was written.');
        }
        var used = 0, i;
        try {
          for (i = 0; i < store.length; i++) {
            if (String(store.key(i)).indexOf('scenepack.') === 0) { used++; }
          }
        } catch (e) { used = -1; }
        return 'round trip ok' + (used >= 0 ? ' | ' + used + ' scenepack key(s) stored' : '');
      }],

      ['panel.fs', function () {
        var fs = global.cep && global.cep.fs;
        if (!fs) {
          throw problem('cep.fs is missing; import/export and the diagnostics file cannot work.');
        }
        if (typeof fs.writeFile !== 'function' || typeof fs.showSaveDialog !== 'function') {
          throw problem('cep.fs is present but lacks writeFile/showSaveDialog.');
        }
        return 'file API present';
      }],

      ['panel.report', function () {
        text = panelText();
        if (text.indexOf('Character Scenepack Builder diagnostics') !== 0) {
          throw problem('The diagnostics report does not start with its header.');
        }
        if (text.indexOf('panel: v') < 0) {
          throw problem('The diagnostics report does not name the panel version.');
        }
        return text.length + ' characters, version line present';
      }],

      ['logic.timecode', function () {
        var tc = global.TC;
        if (!tc || typeof tc.timecodeToTicks !== 'function') { throw problem('js/timecode.js is not loaded.'); }
        var ticks = tc.timecodeToTicks('00:00:01:00', 24);
        if (!isFinite(ticks) || ticks <= 0) {
          throw problem('24 fps "00:00:01:00" parsed to ' + ticks + ' ticks.');
        }
        var back = tc.ticksToTimecode(ticks, 24);
        if (back !== '00:00:01:00') { throw problem('Timecode round trip changed the value: ' + back); }
        return '"00:00:01:00" -> ' + ticks + ' ticks -> back';
      }],

      ['host.ping', function () {
        return hostCall('ping', {}).then(function (data) {
          if (!data.version) { throw problem('The host reported no version.'); }
          if (!data.projectOpen) {
            throw problem('No project is open.', 'Open a project in Premiere Pro, then run again.');
          }
          notes.push('hostscript v' + data.version + ' | Premiere ' + (data.app || '?') +
            ' | project ' + (data.project || '(untitled)'));
          return 'hostscript v' + data.version + ' | Premiere ' + (data.app || '?') +
            ' | ' + (data.project || '(untitled)');
        });
      }],

      ['host.sequences', function () {
        return hostCall('getSequences', {}).then(function (data) {
          var list = data.sequences || [];
          if (!list.length) {
            throw problem('The project has no sequences.',
              'Create a sequence (or open the Main (Cut)) and run again.');
          }
          sequence = pickSequence(list);
          if (!sequence) { throw problem('No sequence with a video track is open.'); }
          return list.length + ' sequence(s) | testing ' + sequence.name;
        });
      }],

      ['host.scan', function () {
        if (!sequence) { throw skip('No sequence to scan.', 'host.sequences failed.'); }
        return hostCall('scanSequence', {
          sequenceId: sequence.sequenceId,
          videoTrackIndex: 0,
          mode: 'clips'
        }).then(function (data) {
          var cuts = data.cuts || [], i, cut;
          if (!cuts.length) {
            throw problem('The scan found no cuts.',
              'Run Scene Edit Detection on the Main (Cut), or pick another sequence.');
          }
          for (i = 0; i < cuts.length; i++) {
            cut = cuts[i];
            if (!(cut.end > cut.start)) { throw problem('Cut #' + (i + 1) + ' has no duration.'); }
            if (cut.index !== i + 1) { throw problem('Cut #' + (i + 1) + ' is indexed ' + cut.index + '.'); }
            if (!cut.mediaId) { throw problem('Cut #' + (i + 1) + ' has no media id.'); }
          }
          scan = data;
          (data.warnings || []).forEach(function (warning) { notes.push('scan: ' + warning); });
          return cuts.length + ' cut(s) | ' + data.sequence.name + ' | ' + data.sequence.fps + ' fps';
        });
      }],

      ['host.validate', function () {
        if (!scan) { throw skip('No scan to validate.', 'host.scan failed.'); }
        var i;
        for (i = 0; i < scan.cuts.length && i < 12; i++) { sample.push(scan.cuts[i]); }
        return hostCall('validateJob', {
          sourceSequenceId: sequence.sequenceId,
          videoTrackIndex: 0,
          characters: [{ character: 'SPB Diagnostics', cuts: sample }],
          options: { placement: 'contiguous', audioMode: 'none', handles: { enabled: false, frames: 0 } }
        }).then(function (data) {
          var row = data.characters && data.characters[0];
          if (!row) { throw problem('validateJob returned no character row.'); }
          if (row.requested !== sample.length) {
            throw problem('The dry run planned ' + row.requested + ' of ' + sample.length + ' cuts.');
          }
          if (row.valid === 0) {
            throw problem('Every cut failed to plan.',
              row.failures && row.failures.length ? String(row.failures[0].reason) : 'Check that the media is online.');
          }
          (row.warnings || []).forEach(function (warning) { notes.push('plan: ' + warning); });
          return row.valid + ' of ' + row.requested + ' cut(s) planned | no project change';
        });
      }],

      ['host.selfTest', function () {
        if (!sequence) { throw skip('No sequence for the DOM self-test.', 'host.sequences failed.'); }
        return hostCall('selfTest', {
          sequenceId: sequence.sequenceId,
          videoTrackIndex: 0
        }).then(function (data) {
          var rows = data.checks || [], failed = [], i;
          for (i = 0; i < rows.length; i++) {
            notes.push((rows[i].ok ? 'ok   ' : 'FAIL ') + rows[i].name +
              (rows[i].detail ? ' - ' + rows[i].detail : ''));
            if (!rows[i].ok) { failed.push(rows[i].name); }
          }
          (data.warnings || []).forEach(function (warning) { notes.push('dom: ' + warning); });
          if (!data.allPassed) {
            throw new Error(failed.length + ' of ' + rows.length + ' DOM check(s) failed: ' + failed.join('; '));
          }
          if (!data.cleaned) {
            throw problem('The self-test passed but did not clean up its throwaway bin.',
              'Delete the leftover "SPB Self Test" bin by hand.');
          }
          return data.passed + ' of ' + rows.length + ' DOM check(s) passed | cleaned up';
        });
      }]
    ];

    var chain = waitIdle(80);
    steps.forEach(function (step) {
      chain = chain.then(function () { return attempt(checks, step[0], step[1]); });
    });

    return chain.then(function () {
      var pass = 0, fail = 0, skipped = 0, i;
      for (i = 0; i < checks.length; i++) {
        if (checks[i].status === 'PASS') { pass++; }
        else if (checks[i].status === 'SKIP') { skipped++; }
        else { fail++; }
      }
      return {
        version: VERSION,
        generated: new Date().toISOString(),
        url: String((global.location && global.location.href) || ''),
        userAgent: String((global.navigator && global.navigator.userAgent) || ''),
        panel: panelVersion,
        host: {
          app: String(hostEnv.appName || ''),
          version: String(hostEnv.appVersion || '')
        },
        checks: checks,
        notes: notes,
        text: text,
        summary: { pass: pass, fail: fail, skip: skipped, ms: Math.round(clock() - started) }
      };
    });
  }

  global.SPBDiagnostics = { version: VERSION, run: run };
})(window);
