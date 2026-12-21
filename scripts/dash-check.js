#!/usr/bin/env node
// Customer copy must not use em or en dashes (CLAUDE.md). This lists dashes in visible text that are
// NEW compared with a git ref (default origin/main), so old article copy does not drown the signal.
//
//   node scripts/dash-check.js                  # every changed .html/.js file in the working tree
//   node scripts/dash-check.js index.html app.js
//   node scripts/dash-check.js --ref=HEAD
//
// HTML: visible text and alt/title/aria-label/placeholder/content attributes (scripts and styles
// skipped, JSON-LD skipped). JS: string literals and template text. Exit 1 if any new dash is found.
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const ref = (args.find(a => a.startsWith('--ref=')) || '--ref=origin/main').slice(6);
let files = args.filter(a => !a.startsWith('--'));
const SKIP = /^(supabase|scripts|stitch-designs|docs|marketing|workers|node_modules|test|\.planning)\//;
const INTERNAL = /^(admin\.html|gbp-launcher\.html|crm\.js|crm\.css)$/;
if (!files.length) {
  const changed = execSync(`git diff --name-only ${ref}`, { cwd: root }).toString().split('\n');
  const untracked = execSync('git ls-files --others --exclude-standard', { cwd: root }).toString().split('\n');
  files = [...new Set([...changed, ...untracked])].filter(f => /\.(html|js)$/.test(f) && !SKIP.test(f) && !INTERNAL.test(f));
}

const DASH = /[\u2013\u2014]|&mdash;|&ndash;|&#821[12];/;
function pieces(src, isHtml) {
  const out = [];
  if (isHtml) {
    const body = src.replace(/<script[^>]*type=["']application\/ld\+json["'][\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
    const scripts = [];
    const noScripts = body.replace(/<script[^>]*>([\s\S]*?)<\/script>/gi, (_, js) => { scripts.push(js); return ' '; });
    for (const m of noScripts.matchAll(/\s(?:alt|title|aria-label|placeholder|content|data-tip)\s*=\s*"([^"]*)"/gi)) out.push(m[1]);
    for (const t of noScripts.replace(/<[^>]+>/g, '\n').split('\n')) if (t.trim()) out.push(t.trim());
    for (const js of scripts) out.push(...pieces(js, false));
  } else {
    for (const m of src.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
      const s = m[1] ?? m[2] ?? m[3];
      if (!s) continue;
      for (const t of s.replace(/<[^>]+>/g, '\n').split('\n')) if (t.trim()) out.push(t.trim());
    }
    // comments are fine; only literals count
  }
  return out.filter(t => DASH.test(t));
}

let total = 0;
for (const f of files) {
  const p = path.join(root, f);
  if (!fs.existsSync(p)) continue;
  const now = fs.readFileSync(p, 'utf8');
  let before = '';
  try { before = execSync(`git show ${ref}:${f}`, { cwd: root, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) {}
  const isHtml = f.endsWith('.html');
  const old = new Map();
  for (const t of pieces(before, isHtml)) old.set(t, (old.get(t) || 0) + 1);
  const fresh = [];
  for (const t of pieces(now, isHtml)) {
    const n = old.get(t) || 0;
    if (n > 0) old.set(t, n - 1); else fresh.push(t);
  }
  if (fresh.length) {
    total += fresh.length;
    console.log(`${f}: ${fresh.length} new`);
    for (const t of fresh.slice(0, 20)) console.log('   ' + (t.length > 140 ? t.slice(0, 140) + '...' : t));
    if (fresh.length > 20) console.log(`   ... ${fresh.length - 20} more`);
  }
}
console.log(total ? `\n${total} new dash(es) in customer-facing text.` : `\nNo new em or en dashes in ${files.length} file(s).`);
process.exit(total ? 1 : 0);
