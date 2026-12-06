#!/usr/bin/env node
/*
 * check.js — the repo checks, in Node only.
 *
 * tools/check.sh needs bash, which is not on PATH on Windows and is exactly
 * where this panel runs (Premiere Pro is Windows/macOS only). Everything in
 * that script was Node plus a little glue, so this is a straight port: same
 * steps, same messages, same exit status, no shell required.
 *
 *   node tools/check.js          # everything
 *   node tools/check.js --quiet  # only failures and the summary
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
process.chdir(ROOT);
const QUIET = process.argv.includes('--quiet');

let failed = 0;

function step(name) {
  if (!QUIET) { console.log('\n== ' + name + ' =='); }
}
function ok(message) {
  if (!QUIET) { console.log('  ok   ' + message); }
}
function fail(message) {
  console.log('  FAIL ' + message);
  failed += 1;
}

function exists(rel) {
  try { return fs.statSync(path.join(ROOT, rel)).isFile(); } catch (e) { return false; }
}

/** Runs a node script in-process-ish; returns true when it exits 0. */
function runNode(script) {
  try {
    execFileSync(process.execPath, [script], { cwd: ROOT, stdio: QUIET ? 'pipe' : 'inherit' });
    return true;
  } catch (e) {
    return false;
  }
}

/* ── Version consistency ─────────────────────────────────────────────── */
step('Version consistency');
{
  let seen = null;
  try {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
    const host = fs.readFileSync('extension/jsx/hostscript.jsx', 'utf8').match(/var SPB_VERSION = '([^']+)'/);
    const state = fs.readFileSync('extension/js/state.js', 'utf8').match(/var VERSION = '([^']+)'/);
    const csxs = fs.readFileSync('extension/CSXS/manifest.xml', 'utf8');
    const uxp = JSON.parse(fs.readFileSync('extension/uxp/manifest.json', 'utf8'));
    const bundle = csxs.match(/ExtensionBundleVersion="([^"]+)"/);
    const panel = csxs.match(/<Extension [^>]*Version="([^"]+)"/);
    seen = {
      'package-lock.json': lock.version,
      'package-lock.json packages[""]': lock.packages && lock.packages[''] && lock.packages[''].version,
      'hostscript.jsx SPB_VERSION': host && host[1],
      'state.js VERSION': state && state[1],
      'CSXS ExtensionBundleVersion': bundle && bundle[1],
      'CSXS Extension Version': panel && panel[1],
      'uxp/manifest.json version': uxp.version
    };
    const bad = Object.keys(seen).filter((k) => seen[k] !== pkg.version);
    if (bad.length) {
      fail('package.json is ' + pkg.version + ' but ' +
        bad.map((k) => k + '=' + seen[k]).join(', '));
    } else {
      ok('every version field reads ' + pkg.version);
    }
  } catch (err) {
    fail('could not read the version fields: ' + err.message);
  }
}

/* ── Shell script syntax ────────────────────────────────────────────── */
/* Only checkable where bash exists; the Node sources are what actually ship. */
step('Shell script syntax');
{
  const scripts = fs.readdirSync('tools').filter((f) => f.endsWith('.sh'));
  let bash = null;
  try {
    execFileSync('bash', ['--version'], { stdio: 'ignore' });
    bash = 'bash';
  } catch (e) { bash = null; }
  if (!bash) {
    ok('skipped: no bash on PATH (' + scripts.length + ' script(s) not parsed)');
  } else {
    scripts.forEach((name) => {
      const rel = path.join('tools', name);
      try {
        execFileSync(bash, ['-n', rel], { cwd: ROOT, stdio: 'ignore' });
        ok(rel);
      } catch (e) {
        fail(rel);
      }
    });
  }
}

/* ── JavaScript syntax (panel) ──────────────────────────────────────── */
step('JavaScript syntax (panel)');
{
  const files = []
    .concat(fs.readdirSync('extension/lib').map((f) => path.join('extension/lib', f)))
    .concat(fs.readdirSync('extension/js').map((f) => path.join('extension/js', f)))
    .concat(['extension/uxp/host-uxp.js'])
    .filter((f) => f.endsWith('.js') && exists(f));
  files.forEach((rel) => {
    try {
      // Compile without running: catches syntax errors only.
      // eslint-disable-next-line no-new-func
      new Function(fs.readFileSync(rel, 'utf8'));
      ok(rel);
    } catch (err) {
      fail(rel + ': ' + err.message);
    }
  });
}

/* ── ExtendScript syntax (host) ─────────────────────────────────────── */
step('ExtendScript syntax (host)');
{
  const rel = 'extension/jsx/hostscript.jsx';
  try {
    // node --check refuses the .jsx extension, so compile the text directly.
    // eslint-disable-next-line no-new-func
    new Function(fs.readFileSync(rel, 'utf8'));
    ok(rel);
  } catch (err) {
    fail(rel + ': ' + err.message);
  }
}

/* ── Panel wiring ───────────────────────────────────────────────────── */
step('Panel wiring (ids used by panel.js exist in index.html)');
{
  try {
    const html = fs.readFileSync('extension/index.html', 'utf8');
    const js = fs.readFileSync('extension/js/panel.js', 'utf8');
    const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    const used = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
    const missing = [...used].filter((id) => !htmlIds.has(id));
    if (missing.length) {
      fail('panel.js references missing ids: ' + missing.join(', '));
    } else {
      ok(used.size + ' ids wired, ' + htmlIds.size + ' in the markup');
    }
  } catch (err) {
    fail('panel wiring: ' + err.message);
  }
}

/* ── XML / JSON validity ────────────────────────────────────────────── */
/* A tiny well-formedness check: real XML parsing needs a dependency, and the
 * only XML here is the CEP manifest and the .debug port file. */
step('XML / JSON validity');
{
  function checkXml(rel) {
    try {
      const text = fs.readFileSync(rel, 'utf8');
      // Strip comments, declarations and CDATA before balancing tags.
      const stripped = text
        .replace(/<\?[\s\S]*?\?>/g, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
      const stack = [];
      const tagRe = /<\/?([A-Za-z_][\w.:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
      let m;
      while ((m = tagRe.exec(stripped)) !== null) {
        const closing = m[0][1] === '/';
        const selfClosing = m[3] === '/';
        if (selfClosing) { continue; }
        if (!closing) {
          stack.push(m[1]);
        } else {
          const open = stack.pop();
          if (open !== m[1]) {
            throw new Error('</' + m[1] + '> closes <' + (open || 'nothing') + '>');
          }
        }
      }
      if (stack.length) { throw new Error('<' + stack[stack.length - 1] + '> is never closed'); }
      ok(rel);
    } catch (err) {
      fail(rel + ': ' + err.message);
    }
  }
  checkXml('extension/CSXS/manifest.xml');
  checkXml('extension/.debug');
  try {
    JSON.parse(fs.readFileSync('extension/uxp/manifest.json', 'utf8'));
    ok('extension/uxp/manifest.json');
  } catch (err) {
    fail('extension/uxp/manifest.json: ' + err.message);
  }
}

/* ── Test suites ────────────────────────────────────────────────────── */
step('Timecode conversion tests (fuzz + drop-frame)');
if (runNode('tools/test-timecode.js')) { ok('tools/test-timecode.js'); }
else { fail('tools/test-timecode.js'); }

step('Host logic tests (stubbed Premiere DOM)');
if (runNode('tools/test-jsx.js')) { ok('tools/test-jsx.js'); }
else { fail('tools/test-jsx.js'); }

step('Panel DOM tests (jsdom)');
{
  let hasJsdom = false;
  try { require.resolve('jsdom'); hasJsdom = true; } catch (e) { hasJsdom = false; }
  if (!hasJsdom) {
    fail('jsdom is not installed: run "npm ci" (or "npm install") once.');
  } else if (runNode('tools/test-panel.js')) {
    ok('tools/test-panel.js');
  } else {
    fail('tools/test-panel.js');
  }
}

step('Result');
console.log(failed === 0 ? 'All checks passed.' : 'Checks failed (' + failed + ').');
process.exit(failed === 0 ? 0 : 1);
