// Corner shapes (2026-11-19): every radius comes from the tokens in report-theme.mjs, the restyle changed only
// classes, styles and the frame wrappers (the text, links, fields and scripts of every page are the same as
// before it), and in Chrome no text enters a rounded corner and nested corners are concentric
// (scripts/shape-check.mjs; skipped where playwright-core or Chrome is not installed, as on CI).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORNER_K, RADIUS_TOKENS, REPORT_STYLES, SQUIRCLE_STYLES } from '../src/report-theme.mjs';
import { createHash } from 'node:crypto';
import { readAsset } from '../src/hub/assets.mjs';
import { buildUiPages } from './helpers/ui-pages.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SNAPSHOTS = new URL('./fixtures/snapshots/shapes/', import.meta.url);

async function sourceFiles(directory) {
  const out = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) out.push(...await sourceFiles(file));
    else if (/\.(mjs|js|css|html|sh)$/.test(entry.name)) out.push(file);
  }
  return out;
}

test('every border radius names a token: no length in a border-radius outside the token definitions', async () => {
  const files = [...await sourceFiles(path.join(ROOT, 'src')), ...await sourceFiles(path.join(ROOT, 'scripts'))];
  const offenders = [];
  for (const file of files) {
    const text = await fs.readFile(file, 'utf8');
    for (const [declaration, value] of text.matchAll(/border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius\s*:\s*([^;}"'`]*)/g)) {
      // Allowed: var(--…) and calc()/max() of tokens, 0, and 50% for a circle. Not allowed: any other length.
      const rest = value.replace(/var\(--[\w-]+(?:,\s*var\(--[\w-]+\))?\)/g, '').replace(/\b50%/g, '');
      if (/\d*\.?\d+(px|rem|em|%|vh|vw)\b/.test(rest) || /(?<![\w.-])[1-9]\d*(?![\w.%-])/.test(rest)) offenders.push(`${path.relative(ROOT, file)}: ${declaration.trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.doesNotMatch(REPORT_STYLES, /--radius(-sm)?\b/, 'the old --radius / --radius-sm tokens are gone');
  for (const [token, px] of [['xs', 6], ['sm', 10], ['md', 14], ['lg', 20], ['xl', 28]]) assert.ok(RADIUS_TOKENS.includes(`--r-${token}: calc(${px}px * var(--corner-k))`), token);
  assert.match(RADIUS_TOKENS, /--r-pill: 999px/);
  assert.match(SQUIRCLE_STYLES, /^@supports \(corner-shape: squircle\)\{/);
  assert.ok(SQUIRCLE_STYLES.includes(`--corner-k:${CORNER_K}`));
  assert.match(SQUIRCLE_STYLES, /\.ring,\.ring::before[^{]*\{corner-shape:round\}/, 'the score ring stays a circle');
  assert.doesNotMatch(REPORT_STYLES, /clip-path|mask-image|-webkit-mask/, 'no mask or clip-path stands in for the corners');
});

// The wrappers the restyle added: each holds the corners and clips, while the element inside it scrolls.
// clock and rel-part (2026-11-27) split the sidebar's Next Run line so the relative part can fold into the title.
const WRAPPERS = ['jd-frame', 'log-frame', 'table-wrap', 'cal-body', 'text-frame', 'clock', 'rel-part'];
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

// A page reduced to what it says and does: the stylesheets and the asset hashes left out, class and style
// attributes dropped, the frame wrappers taken out (their contents kept), the hub's render timings blanked.
export function contentOf(html) {
  const tokens = String(html)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style></style>')
    .replace(/\/assets\/hub-[a-f0-9]{16}\.(css|js)/g, '/assets/hub-HASH.$1')
    .split(/(<[^>]+>)/);
  const out = [];
  const stack = [];
  let raw = null;
  for (const token of tokens) {
    if (raw) {
      if (token.toLowerCase() === `</${raw}>`) raw = null;
      out.push(token);
      continue;
    }
    const open = /^<([a-zA-Z][\w-]*)\b([^>]*)>$/.exec(token);
    const close = /^<\/([a-zA-Z][\w-]*)\s*>$/.exec(token);
    if (open) {
      const tag = open[1].toLowerCase();
      const classes = (/\sclass="([^"]*)"/.exec(open[2])?.[1] || '').split(/\s+/);
      const selfClosing = VOID.has(tag) || open[2].trim().endsWith('/');
      const wrapper = classes.some(name => WRAPPERS.includes(name)) && !selfClosing;
      if (!selfClosing) stack.push({ tag, wrapper });
      if (tag === 'script' || tag === 'textarea') raw = tag;
      if (!wrapper) out.push(`<${open[1]}${open[2].replace(/\s(class|style)="[^"]*"/g, '')}>`);
    } else if (close) {
      const tag = close[1].toLowerCase();
      let item = stack.pop();
      while (item && item.tag !== tag) item = stack.pop();
      if (!item?.wrapper) out.push(token);
    } else {
      out.push(token);
    }
  }
  // The Status page's table of the hub's own page timings records wall-clock times: its rows are left out.
  // The backup folder differs by platform (Application Support on macOS); the snapshots were taken on macOS.
  // The sidebar (2026-11-27): Next Run's hover title, and the Login line "Claude · Not Used" the local-only
  // fixtures now show, are left out, and so is the Engine Mode switch at the top of Subscriptions & Models.
  // Status → Next Run (2026-12-01): its id and the install command after "showing the 18:00 default".
  // Role Scope (2026-12-01): the note under Title Families; Sample Letters also take .docx and .md.
  return out.join('').replace('accept=".pdf,.docx,.md,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/markdown,text/plain"', 'accept=".pdf,.txt,application/pdf,text/plain"').replace(/\n\s*<span data-note="titleFamilies">[^<]*<\/span>/g, '').replace(/<dd id="next-run-line">/g, '<dd>').replace(/(showing the \d{2}:\d{2} default); install with(<\/span>) <code>[^<]*<\/code>/g, '$1$2').replace(/<form method="post" action="\/settings\/engine-mode"[\s\S]*?<\/form>/g, '').replace(/(<span id="next-run" data-at="[^"]*" data-overdue-suffix="[^"]*") title="[^"]*"/g, '$1').replace(/<b>Login<\/b><span data-auth="not-used">Claude · Not Used<\/span>/g, '').replace(/title="ROOT\/[^"]*\/backups"/g, 'title="ROOT/BACKUPS"').replace(/(<table id="hub-timings">)[\s\S]*?<\/table>/, '$1</table>').replace(/\d+(?:\.\d+)? ms\b/g, 'N ms');
}

// The one script change: the letter editor puts a new paragraph's text area in its frame. With that change
// undone, the page script is byte for byte the one the snapshot was taken with (its content hash matches).
const HUB_NEXT_RUN_FIT = `    var clock = next.querySelector('.clock');
    // One line: when "Nov 28, 6:00 PM · in 19h 48m" does not fit the column, the relative part moves into
    // the hover title (which always holds the whole line).
    function fit() {
      next.classList.remove('compact');
      if (next.scrollWidth > next.clientWidth + 1) next.classList.add('compact');
    }
    function tick() {
      var text = relative();
      rel.textContent = text === 'overdue' ? text + suffix : text;
      rel.classList.toggle('overdue', text === 'overdue');
      next.title = (clock ? clock.textContent + ' · ' : '') + rel.textContent;
      fit();
    }
    tick();
    setInterval(tick, 60000);
    window.addEventListener('resize', fit);`;
const HUB_NEXT_RUN_ORIGINAL = `    function tick() { var text = relative(); rel.textContent = text === 'overdue' ? text + suffix : text; rel.classList.toggle('overdue', text === 'overdue'); }
    tick();
    setInterval(tick, 60000);`;
const SCRIPT_CHANGES = [[
  // The Run Now confirmation in English (2026-12-01); the old text is written as escapes.
  "window.confirm('Run the full pipeline now? It uses your subscription usage, and the results merge into the report for today.')",
  "window.confirm('\u5c06\u7acb\u5373\u6267\u884c\u5b8c\u6574\u7ba1\u9053\u5e76\u6d88\u8017 Claude \u8ba2\u9605\u989d\u5ea6\uff0c\u7ed3\u679c\u5408\u5e76\u8fdb\u5f53\u65e5\u62a5\u544a\u3002\u7ee7\u7eed\uff1f')",
], [
  "var frame = document.createElement('div'); frame.className = 'text-frame'; frame.appendChild(area);\n      row.appendChild(num); row.appendChild(frame); box.appendChild(row);",
  'row.appendChild(num); row.appendChild(area); box.appendChild(row);',
], [
  // The sidebar's Next Run line stays on one line (2026-11-27): the countdown also writes the hover title and
  // folds the relative part into it when the line does not fit.
  HUB_NEXT_RUN_FIT,
  HUB_NEXT_RUN_ORIGINAL,
]];

function assertSameScript(name, before, after) {
  const was = /<script src="\/assets\/(hub-[a-f0-9]{16}\.js)"><\/script>/.exec(before)?.[1];
  const now = /<script src="\/assets\/(hub-[a-f0-9]{16}\.js)"><\/script>/.exec(after)?.[1];
  assert.equal(Boolean(was), Boolean(now), `${name}: page script link`);
  if (!was || was === now) return;
  let script = readAsset(now).body.toString('utf8');
  for (const [changed, original] of SCRIPT_CHANGES) script = script.split(changed).join(original);
  assert.equal(`hub-${createHash('sha256').update(script).digest('hex').slice(0, 16)}.js`, was, `${name}: the page script changed beyond the text-area frame`);
}

test('content snapshots: each page says and does what it did before the restyle; only classes, styles and frame wrappers changed', async () => {
  const ui = await buildUiPages();
  try {
    for (const page of ui.pages) {
      const before = await fs.readFile(new URL(`${page.name}.html`, SNAPSHOTS), 'utf8');
      const after = await ui.html(page);
      assertSameScript(page.name, before, after);
      const a = contentOf(before);
      const b = contentOf(after);
      if (a !== b) {
        let at = 0;
        while (a[at] === b[at]) at += 1;
        assert.fail(`${page.name}: content changed at ${at}\nbefore: …${a.slice(Math.max(0, at - 120), at + 160)}\nafter:  …${b.slice(Math.max(0, at - 120), at + 160)}`);
      }
      // The wrappers are there: the JD, the logs and the picker each have their frame.
      if (page.name === 'report') {
        assert.match(after, /<div class="jd-frame"><div class="jd-body">/);
        assert.match(after, /<div class="cal" id="calendar"[^>]*><div class="cal-body">/);
      }
      if (page.name === 'desktop') assert.match(after, /<div class="jd-frame"><div class="jd-body">/);
      if (page.name === 'status') assert.match(after, /<div class="log-frame"><pre class="log"/);
      if (page.name === 'settings-letters') assert.match(after, /<div class="text-frame"><textarea name="companyAliases"/);
    }
  } finally {
    await ui.close();
  }
});

test('contentOf keeps text, links and fields, and drops only classes, styles and the named wrappers', () => {
  const before = '<div class="a" style="x"><p>Hi <a href="/x">there</a></p><input id="q" name="q" value="1"></div>';
  assert.equal(contentOf(before), contentOf('<div class="b"><div class="jd-frame"><p>Hi <a href="/x" class="c">there</a></p></div><input id="q" name="q" value="1" style="y"></div>'));
  assert.notEqual(contentOf(before), contentOf(before.replace('there', 'here')));
  assert.notEqual(contentOf(before), contentOf(before.replace('/x', '/y')));
  assert.notEqual(contentOf(before), contentOf(before.replace('value="1"', 'value="2"')));
  assert.notEqual(contentOf(before), contentOf(before.replace('<p>', '<section><p>').replace('</p>', '</p></section>')), 'a new element that is not a frame wrapper counts');
});

async function chromeAvailable() {
  try {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

test('in Chrome, on every page at 1440 and 1100, light and dark, squircle and plain corners: no text in a corner, concentric nesting, padding, no rounded scroller', { timeout: 600_000 }, async t => {
  if (!await chromeAvailable()) {
    t.skip('playwright-core or Chrome is not installed (npm install --no-save playwright-core; Chrome channel)');
    return;
  }
  const { runShapeCheck, summarize } = await import('../scripts/shape-check.mjs');
  const { results, outside } = await runShapeCheck();
  assert.ok(results.length >= 100, `${results.length} page states checked`);
  assert.ok(results.every(result => result.checked > 0));
  const failures = summarize(results).map(failure => `${failure.page} [${failure.rule}] ${failure.element}: ${failure.detail} (${failure.where[0]})`);
  assert.deepEqual(failures, []);
  assert.deepEqual(outside, [], 'no request leaves the machine');
});
