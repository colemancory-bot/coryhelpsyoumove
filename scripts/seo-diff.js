#!/usr/bin/env node
// SEO regression check for redesign work: compares the SEO-relevant parts of HTML pages in the
// working tree against a git ref (default origin/main).
//
//   node scripts/seo-diff.js                 # every tracked public .html page
//   node scripts/seo-diff.js index.html towns/sylva.html
//   node scripts/seo-diff.js --ref=HEAD index.html
//
// Compares: <title>, meta description, canonical, robots, og:* and twitter:* tags, JSON-LD blocks
// (parsed and re-serialized), H1 text, the h2/h3 text sequence, and the set of internal link hrefs
// (fragment-only links ignored). Exits 1 if anything differs.
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const ref = (args.find(a => a.startsWith('--ref=')) || '--ref=origin/main').slice(6);
let files = args.filter(a => !a.startsWith('--'));
const SKIP = /^(supabase|scripts|stitch-designs|docs|marketing|workers|node_modules|test|\.planning|css)\//;
const INTERNAL_ONLY = ['admin.html', 'gbp-launcher.html'];
if (!files.length) {
  files = execSync(`git ls-tree -r --name-only ${ref}`, { cwd: root }).toString().split('\n')
    .filter(f => f.endsWith('.html') && !SKIP.test(f) && !INTERNAL_ONLY.includes(f));
}

const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&mdash;/g, '\u2014').replace(/&ndash;/g, '\u2013')
  .replace(/&rsquo;/g, '\u2019').replace(/&lsquo;/g, '\u2018').replace(/&rdquo;/g, '\u201d').replace(/&ldquo;/g, '\u201c')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
const text = s => decode(s.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i')); return m ? decode(m[2] ?? m[3]) : null; };

function extract(html) {
  const out = {};
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i); out.title = t ? text(t[1]) : null;
  const metas = html.match(/<meta\b[^>]*>/gi) || [];
  out.meta = {};
  for (const m of metas) {
    const key = attr(m, 'name') || attr(m, 'property');
    if (!key) continue;
    const k = key.toLowerCase();
    if (k === 'description' || k === 'robots' || k.startsWith('og:') || k.startsWith('twitter:')) out.meta[k] = attr(m, 'content');
  }
  const links = html.match(/<link\b[^>]*>/gi) || [];
  const canon = links.find(l => /rel\s*=\s*["']canonical["']/i.test(l)); out.canonical = canon ? attr(canon, 'href') : null;
  out.jsonld = (html.match(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || []).map(b => {
    const body = b.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
    try { return JSON.stringify(JSON.parse(body)); } catch (e) { return 'UNPARSEABLE: ' + body.trim().slice(0, 80); }
  });
  // Headings and links come from the served markup only; markup built inside <script> is not crawled as HTML.
  const page = html.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  out.h1 = (page.match(/<h1\b[\s\S]*?<\/h1>/gi) || []).map(text);
  out.h23 = (page.match(/<h[23]\b[\s\S]*?<\/h[23]>/gi) || []).map(h => h.slice(0, 3).toLowerCase() + ' ' + text(h));
  const hrefs = new Set();
  for (const a of page.match(/<a\b[^>]*>/gi) || []) {
    const h = attr(a, 'href');
    if (!h || h.startsWith('#') || /^(mailto|tel|sms|javascript):/i.test(h)) continue;
    if (/^https?:\/\//i.test(h) && !/coryhelpsyoumove\.com/i.test(h)) continue;
    hrefs.add(h.replace(/#.*$/, ''));
  }
  out.links = [...hrefs].sort();
  return out;
}

let failed = 0;
for (const f of files) {
  let before, after;
  try { before = execSync(`git show ${ref}:${f}`, { cwd: root, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch (e) { console.log(`NEW   ${f} (not in ${ref})`); continue; }
  const p = path.join(root, f);
  if (!fs.existsSync(p)) { console.log(`GONE  ${f}`); failed++; continue; }
  after = fs.readFileSync(p, 'utf8');
  const a = extract(before), b = extract(after);
  const diffs = [];
  for (const k of ['title', 'canonical']) if (a[k] !== b[k]) diffs.push(`${k}: "${a[k]}" -> "${b[k]}"`);
  for (const k of new Set([...Object.keys(a.meta), ...Object.keys(b.meta)])) if (a.meta[k] !== b.meta[k]) diffs.push(`meta ${k}: "${a.meta[k]}" -> "${b.meta[k]}"`);
  if (JSON.stringify(a.jsonld) !== JSON.stringify(b.jsonld)) diffs.push(`JSON-LD blocks changed (${a.jsonld.length} -> ${b.jsonld.length})`);
  if (JSON.stringify(a.h1) !== JSON.stringify(b.h1)) diffs.push(`H1: ${JSON.stringify(a.h1)} -> ${JSON.stringify(b.h1)}`);
  if (JSON.stringify(a.h23) !== JSON.stringify(b.h23)) {
    const lost = a.h23.filter(h => !b.h23.includes(h)), added = b.h23.filter(h => !a.h23.includes(h));
    diffs.push(`h2/h3 sequence changed${lost.length ? '; missing: ' + JSON.stringify(lost) : ''}${added.length ? '; new: ' + JSON.stringify(added) : ''}${!lost.length && !added.length ? ' (order only)' : ''}`);
  }
  const lostLinks = a.links.filter(h => !b.links.includes(h)), newLinks = b.links.filter(h => !a.links.includes(h));
  if (lostLinks.length) diffs.push(`internal links lost: ${JSON.stringify(lostLinks)}`);
  if (newLinks.length) diffs.push(`internal links added (ok if intended): ${JSON.stringify(newLinks)}`);
  const hard = diffs.filter(d => !d.startsWith('internal links added'));
  if (hard.length) failed++;
  console.log(`${hard.length ? 'DIFF ' : 'OK   '} ${f}${diffs.length ? '\n      ' + diffs.join('\n      ') : ''}`);
}
console.log(failed ? `\n${failed} page(s) with SEO differences.` : `\nAll ${files.length} pages match ${ref} on SEO elements.`);
process.exit(failed ? 1 : 0);
