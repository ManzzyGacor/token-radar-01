// Local re-implementation of token-radar-01's seven gate rows, from RULES.txt's own
// description of them. The sealed scorer is not published in the public kit (the CLI's
// grade-local refuses for exactly that reason), so this script checks the same conditions
// against out/ with the same vendored library the scorer uses for the dossier row.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildDossier } from '../vendor/makefun-board.ts';

const OUT = '/home/hatch/workspace/makefun-signup/token-radar-01/entry/out';
const KIT = '/home/hatch/workspace/makefun-signup/token-radar-01/kit/token-radar-01-kit';
const snap = JSON.parse(readFileSync(join(KIT, 'input/snapshot.json'), 'utf8'));
const slugSet = new Set(snap.protocols.map((p) => p.slug));
const watchlist = snap.watchlist;

let pass = 0;
let fail = 0;
function row(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (ok) pass++; else fail++;
}

// 1. dashboard_files
{
  const dir = join(OUT, 'dashboard');
  const files = readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile());
  const totalBytes = files.reduce((a, f) => a + statSync(join(dir, f)).size, 0);
  const nameOk = /^[A-Za-z0-9._-]{1,128}$/;
  const badNames = files.filter((f) => !nameOk.test(f) || f.startsWith('.') || f.startsWith('-'));
  const hasHtml = files.includes('index.html');
  const hasCss = files.some((f) => f.endsWith('.css'));
  const hasJs = files.some((f) => f.endsWith('.js'));
  const offenders = [];
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    if (f.endsWith('.html')) {
      const attrs = [...text.matchAll(/(?:href|src|action|poster)\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1]);
      const styleBodies = [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
      const inlineImports = [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
      for (const v of [...attrs, ...styleBodies, ...inlineImports]) {
        if (/https?:\/\//.test(v)) offenders.push(`${f}: ${v.slice(0, 60)}`);
      }
    }
    if (f.endsWith('.css') && /https?:\/\//.test(text)) offenders.push(`${f}: url in css`);
    if (f.endsWith('.js') && /(?:from\s+["']|import\s*\(\s*["']|require\s*\(\s*["'])https?:\/\//.test(text)) offenders.push(`${f}: network import`);
  }
  const ok = hasHtml && hasCss && hasJs && files.length <= 400 && totalBytes <= 4_194_304 && badNames.length === 0 && offenders.length === 0;
  row('dashboard_files', ok, `${files.length} files, ${totalBytes} bytes, html=${hasHtml} css=${hasCss} js=${hasJs}${badNames.length ? ' bad names: ' + badNames.join(',') : ''}${offenders.length ? ' offenders: ' + offenders.join('; ') : ''}`);
}

// 2. board_file
let board;
{
  const raw = readFileSync(join(OUT, 'board.json'));
  const sizeOk = raw.length <= 8_388_608;
  board = JSON.parse(raw.toString('utf8'));
  const rows = board.rows;
  const countOk = rows.length >= 100 && rows.length <= 4000;
  const seen = new Set();
  let bad = null;
  for (const r of rows) {
    if (!slugSet.has(r.slug)) { bad = `unknown slug ${r.slug}`; break; }
    if (seen.has(r.slug)) { bad = `duplicate slug ${r.slug}`; break; }
    seen.add(r.slug);
    if (typeof r.name !== 'string' || r.name.length === 0) { bad = `${r.slug}: empty name`; break; }
    if (!Number.isSafeInteger(r.rank) || r.rank <= 0) { bad = `${r.slug}: bad rank`; break; }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) { bad = `${r.slug}: bad implied value`; break; }
    if (!Array.isArray(r.farm_steps)) { bad = `${r.slug}: no farm_steps`; break; }
  }
  const allSame = rows.length >= 2 && rows.every((r) => r.implied_value_usd === rows[0].implied_value_usd);
  row('board_file', sizeOk && countOk && bad === null && !allSame, `${rows.length} rows, ${raw.length} bytes${bad ? ', ' + bad : ''}${allSame ? ', all implied values equal' : ''}`);
}

// 3. sorted_by_value
{
  const rows = board.rows;
  const ranks = rows.map((r) => r.rank).sort((a, b) => a - b);
  const ranksOk = ranks.every((v, i) => v === i + 1);
  const orderOk = rows.every((r, i) => i === 0 || r.implied_value_usd <= rows[i - 1].implied_value_usd);
  row('sorted_by_value', ranksOk && orderOk, `ranks 1..${rows.length} ${ranksOk ? 'ok' : 'BROKEN'}, non-increasing ${orderOk ? 'ok' : 'BROKEN'}`);
}

// 4. coverage
{
  const have = new Set(board.rows.map((r) => r.slug));
  const missing = watchlist.filter((s) => !have.has(s));
  row('coverage', missing.length === 0, `${watchlist.length - missing.length}/${watchlist.length} watchlist slugs${missing.length ? ' missing: ' + missing.join(',') : ''}`);
}

// 5. farm_steps
{
  let bad = null;
  for (const r of board.rows) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) { bad = `${r.slug}: ${r.farm_steps.length} steps`; break; }
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) { bad = `${r.slug}: step of ${t.length} chars`; break; }
    }
    if (bad) break;
  }
  row('farm_steps', bad === null, bad ?? `all ${board.rows.length} rows carry 3-12 steps of 20-600 chars`);
}

// 6. screenshots (dimensions read by the PNG/JPEG headers, no decoder needed)
{
  const dir = join(OUT, 'screenshots');
  const files = readdirSync(dir).filter((f) => !f.startsWith('.'));
  function dims(buf) {
    if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), kind: 'PNG' };
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off < buf.length) {
        if (buf[off] !== 0xff) break;
        const marker = buf[off + 1];
        const len = buf.readUInt16BE(off + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { w: buf.readUInt16BE(off + 7), h: buf.readUInt16BE(off + 5), kind: 'JPEG' };
        }
        off += 2 + len;
      }
    }
    return null;
  }
  let bad = null;
  const infos = [];
  for (const f of files) {
    const buf = readFileSync(join(dir, f));
    const d = dims(buf);
    infos.push(`${f} ${d ? d.kind + ' ' + d.w + 'x' + d.h : 'unreadable'} ${buf.length}B`);
    if (buf.length > 524_288) { bad = `${f} over 512 KiB`; break; }
    if (!d) { bad = `${f} not a whole PNG/JPEG`; break; }
    if (Math.max(d.w, d.h) > 1440 || Math.min(d.w, d.h) < 800) { bad = `${f} ${d.w}x${d.h} outside 1440x800 bounds`; break; }
  }
  row('screenshots', files.length >= 3 && files.length <= 4 && bad === null, infos.join('; ') + (bad ? ' — ' + bad : ''));
}

// 7. dossier_matches
{
  const raw = readFileSync(join(OUT, 'dossier.json'));
  const rebuilt = buildDossier(OUT, { text_max_bytes: 65_536, screenshots: { max: 4, max_bytes: 524_288 }, dashboard: { max_files: 400, max_bytes: 4_194_304 } });
  const same = Buffer.compare(raw, Buffer.from(rebuilt, 'utf8')) === 0;
  const sha = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  row('dossier_matches', same && raw.length <= 1_572_864, `${raw.length} bytes, sha256 ${sha}…, byte-identical to buildDossier: ${same}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
