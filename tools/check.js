#!/usr/bin/env node
/*
 * tools/check.js — every repository check, on Node alone.
 *
 * The same steps used to live in tools/check.sh, which meant `npm run check`
 * could not run on Windows even though Premiere Pro (and most of this
 * project's users) live there and every check is Node plus a little glue.
 * `npm run check` now runs this file directly; tools/check.sh delegates to it,
 * so CI and a Windows shell run exactly the same checks.
 *
 * Exit status is 1 when any step fails, 0 when all of them pass.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
process.chdir(ROOT);

let failed = false;

function step(name) { console.log('\n== ' + name + ' =='); }
function fail(what) { console.log('FAIL: ' + what); failed = true; }
function node(args, opts) {
  return spawnSync(process.execPath, args, Object.assign({ encoding: 'utf8' }, opts || {}));
}

/* ── version consistency ─────────────────────────────────────────────── */
step('Version consistency');
{
  try {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
    const host = fs.readFileSync('extension/jsx/hostscript.jsx', 'utf8').match(/var SPB_VERSION = '([^']+)'/);
    const state = fs.readFileSync('extension/js/state.js', 'utf8').match(/var VERSION = '([^']+)'/);
    const csxs = fs.readFileSync('extension/CSXS/manifest.xml', 'utf8');
    const uxp = JSON.parse(fs.readFileSync('extension/uxp/manifest.json', 'utf8'));
    const bundle = csxs.match(/ExtensionBundleVersion="([^"]+)"/);
    const panel = csxs.match(/<Extension [^>]*Version="([^"]+)"/);
    const seen = {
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
      console.log('  ok   every version field reads ' + pkg.version);
    }
  } catch (err) {
    fail('version consistency: ' + err.message);
  }
}

/* ── shell script syntax (best effort: bash is optional) ─────────────── */
step('Shell script syntax');
{
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    console.log('  skipped: bash is not on PATH; the JavaScript checks below cover the same code');
  } else {
    for (const file of fs.readdirSync('tools').filter((n) => n.endsWith('.sh')).sort()) {
      const res = spawnSync('bash', ['-n', 'tools/' + file], { encoding: 'utf8' });
      if (res.status === 0) { console.log('  ok   tools/' + file); }
      else { fail('tools/' + file + '\n' + (res.stderr || '').trim()); }
    }
  }
}

/* ── JavaScript syntax (panel) ───────────────────────────────────────── */
step('JavaScript syntax (panel)');
{
  const files = [];
  for (const dir of ['extension/lib', 'extension/js']) {
    if (!fs.existsSync(dir)) { continue; }
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.js')) { files.push(dir + '/' + name); }
    }
  }
  if (fs.existsSync('extension/uxp/host-uxp.js')) { files.push('extension/uxp/host-uxp.js'); }
  for (const file of files) {
    if (node(['--check', file]).status === 0) { console.log('  ok   ' + file); }
    else { fail(file); }
  }
}

/* ── ExtendScript syntax (host) ──────────────────────────────────────── */
step('ExtendScript syntax (host)');
{
  // node --check refuses the .jsx extension, so parse a temporary .js copy.
  const temp = path.join(os.tmpdir(), 'hostscript-' + process.pid + '.js');
  try {
    fs.copyFileSync('extension/jsx/hostscript.jsx', temp);
    if (node(['--check', temp]).status === 0) {
      console.log('  ok   extension/jsx/hostscript.jsx');
    } else {
      fail('extension/jsx/hostscript.jsx');
    }
  } finally {
    try { fs.unlinkSync(temp); } catch (err) { /* already gone */ }
  }
}

/* ── panel wiring ────────────────────────────────────────────────────── */
step('Panel wiring (ids used by panel.js exist in index.html)');
{
  const html = fs.readFileSync('extension/index.html', 'utf8');
  const js = fs.readFileSync('extension/js/panel.js', 'utf8');
  const htmlIds = new Set(Array.from(html.matchAll(/id="([^"]+)"/g), (m) => m[1]));
  const used = new Set(Array.from(js.matchAll(/\$\('([^']+)'\)/g), (m) => m[1]));
  const missing = Array.from(used).filter((id) => !htmlIds.has(id));
  if (missing.length) {
    fail('panel.js references missing ids: ' + missing.join(', '));
  } else {
    console.log('  ok   ' + used.size + ' ids wired, ' + htmlIds.size + ' in the markup');
  }
}

/* ── XML / JSON validity ─────────────────────────────────────────────── */
step('XML / JSON validity');

/** Well-formedness only: tag balance, comments, CDATA, declarations. */
function xmlProblem(text) {
  const stack = [];
  let roots = 0;
  let i = 0;
  const s = String(text);
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      if (s.slice(i).trim()) { return 'text outside the root element at offset ' + i; }
      break;
    }
    if (lt > i) {
      const between = s.slice(i, lt);
      if (between.trim() && !stack.length) {
        return 'text outside the root element at offset ' + i;
      }
      if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(between)) {
        return 'unescaped & in text at offset ' + i;
      }
    }
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      if (end < 0) { return 'unterminated comment'; }
      i = end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      if (end < 0) { return 'unterminated CDATA section'; }
      i = end + 3;
      continue;
    }
    if (s.startsWith('<?', lt)) {
      const end = s.indexOf('?>', lt + 2);
      if (end < 0) { return 'unterminated processing instruction'; }
      i = end + 2;
      continue;
    }
    if (s.startsWith('<!', lt)) {
      const end = s.indexOf('>', lt + 2);
      if (end < 0) { return 'unterminated declaration'; }
      i = end + 1;
      continue;
    }
    const gt = s.indexOf('>', lt + 1);
    if (gt < 0) { return 'unterminated tag at offset ' + lt; }
    const raw = s.slice(lt + 1, gt);
    const match = raw.match(/^(\/?)\s*([^\s/>]+)/);
    const closing = !!match && match[1] === '/';
    const name = match && match[2];
    if (!name) { return 'tag without a name at offset ' + lt; }
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name)) {
      return 'invalid tag name <' + name + '> at offset ' + lt;
    }
    const rest = raw.slice(match[0].length);
    if (closing) {
      if (rest.trim()) { return 'attributes on closing </' + name + '> at offset ' + lt; }
      const top = stack.pop();
      if (top !== name) {
        return 'closing </' + name + '> does not match <' + (top || 'nothing') + '>';
      }
    } else {
      const selfClosing = /\/\s*$/.test(rest);
      const attrs = selfClosing ? rest.replace(/\/\s*$/, '') : rest;
      if (attrs.trim()) {
        const pair = '[^\\s=/>]+\\s*=\\s*(?:"[^"]*"|\'[^\']*\')';
        if (!new RegExp('^\\s+' + pair + '(?:\\s+' + pair + ')*\\s*$').test(attrs)) {
          return 'malformed attributes in <' + name + '> at offset ' + lt;
        }
        const seen = {};
        const attrRx = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let attr;
        while ((attr = attrRx.exec(attrs))) {
          if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(attr[1])) {
            return 'invalid attribute name ' + attr[1] + ' in <' + name + '>';
          }
          if (seen[attr[1]]) { return 'duplicate attribute ' + attr[1] + ' in <' + name + '>'; }
          seen[attr[1]] = true;
          if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(attr[2] || attr[3] || '')) {
            return 'unescaped & in attribute ' + attr[1] + ' of <' + name + '>';
          }
        }
      }
      if (!stack.length) { roots += 1; }
      if (!selfClosing) { stack.push(name); }
    }
    i = gt + 1;
  }
  if (stack.length) { return 'unclosed <' + stack[stack.length - 1] + '>'; }
  if (roots !== 1) { return 'expected exactly one root element, found ' + roots; }
  return '';
}

{
  // Prove the fallback validator can fail before trusting it to pass.
  const fixtures = [
    ['<a><b/></a>', ''],
    ['<a>', 'unclosed <a>'],
    ['<a/><b/>', 'expected exactly one root element'],
    ['<a x=1/>', 'malformed attributes'],
    ['<a></b>', 'does not match'],
    ['<a x="1" x="2"/>', 'duplicate attribute'],
    ['<1a/>', 'invalid tag name'],
    ['<a/>junk', 'text outside the root element'],
    ['<a>&</a>', 'unescaped &'],
    ['<a b="1"c="2"/>', 'malformed attributes'],
    ['<a 1x="y"/>', 'invalid attribute name']
  ];
  let selfOk = true;
  for (const [text, expected] of fixtures) {
    const got = xmlProblem(text);
    const good = expected === '' ? got === '' : got.indexOf(expected) >= 0;
    if (!good) {
      selfOk = false;
      fail('XML self-check ' + JSON.stringify(text) + ' returned: ' + (got || 'accepted'));
    }
  }
  if (selfOk) { console.log('  ok   validator self-check (' + fixtures.length + ' fixtures)'); }

  for (const file of ['extension/CSXS/manifest.xml', 'extension/.debug']) {
    if (!fs.existsSync(file)) { continue; }
    const problem = xmlProblem(fs.readFileSync(file, 'utf8'));
    if (problem) { fail(file + ': ' + problem); }
    else { console.log('  ok   ' + file); }
  }
  for (const file of ['extension/uxp/manifest.json']) {
    try {
      JSON.parse(fs.readFileSync(file, 'utf8'));
      console.log('  ok   ' + file);
    } catch (err) {
      fail(file + ': ' + err.message);
    }
  }
}

/* ── tests ───────────────────────────────────────────────────────────── */
function runTests(title, file) {
  step(title);
  const res = spawnSync(process.execPath, [file], { stdio: 'inherit' });
  if (res.status === 0) { console.log('  ok   ' + file); }
  else { fail(file); }
}

runTests('Timecode conversion tests (fuzz + drop-frame)', 'tools/test-timecode.js');
runTests('Host logic tests (stubbed Premiere DOM)', 'tools/test-jsx.js');

step('Panel DOM tests (jsdom)');
{
  let hasJsdom = false;
  try { require.resolve('jsdom'); hasJsdom = true; } catch (err) { hasJsdom = false; }
  if (!hasJsdom) {
    console.log('  jsdom is not installed: run "npm ci" (or "npm install") once.');
    fail('jsdom missing');
  } else {
    const res = spawnSync(process.execPath, ['tools/test-panel.js'], { stdio: 'inherit' });
    if (res.status === 0) { console.log('  ok   tools/test-panel.js'); }
    else { fail('tools/test-panel.js'); }
  }
}

/* ── result ──────────────────────────────────────────────────────────── */
step('Result');
console.log(failed ? 'Checks failed.' : 'All checks passed.');
process.exit(failed ? 1 : 0);
