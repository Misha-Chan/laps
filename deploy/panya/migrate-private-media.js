#!/usr/bin/env node
/**
 * Panya → private chat media migration.
 *
 * Re-keys Panya media used in chat messages, rewrites the stored URL to the
 * encrypted worker path, and blocks the old /media/<real-id> URL.
 *
 * Safety:
 *   - dry-run by default (nothing is written),
 *   - only `messages.image` and `group_messages.image` are treated as private,
 *   - ids that also appear in posts/stories/avatars/wiki pages are skipped,
 *   - a backup JSON is written on --apply,
 *   - requires TURSO_DATABASE_URL + TURSO_AUTH_TOKEN + the worker admin key.
 *
 * Usage:
 *   TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... \
 *   PANYA_ADMIN_KEY=... node deploy/panya/migrate-private-media.js
 *
 *   ... --apply                 # re-key + rewrite
 *   ... --no-rekey              # tokenize + scope=private only (reversible)
 *   ... --ids=<id-or-url>       # also process a specific leaked id
 *   ... --limit=1               # process only the first chat row (smoke test)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const API = (process.env.PANYA_API || 'https://panya-api.panya-hostaka.workers.dev/panya/api')
  .replace(/\/+$/, '');
const APPLY = process.argv.includes('--apply');
const REKEY = !process.argv.includes('--no-rekey');
const LIMIT = (() => {
  const m = process.argv.find((a) => a.startsWith('--limit='));
  return m ? Math.max(1, Number(m.slice('--limit='.length)) || 0) : 0;
})();

function idFromInput(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/\/media\/([^/?#\s"'<>]+)\//);
  if (m) {
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }
  s = s.split(/[?#]/)[0].replace(/^\/+|\/+$/g, '');
  if (s.includes('/')) s = s.split('/').filter(Boolean).pop() || s;
  try { return decodeURIComponent(s); } catch { return s; }
}

const FORCED_IDS = (() => {
  const out = [];
  for (const arg of process.argv) {
    if (!arg.startsWith('--ids=')) continue;
    for (const raw of arg.slice('--ids='.length).split(',')) {
      const id = idFromInput(raw);
      if (id) out.push(id);
    }
  }
  return [...new Set(out)];
})();

// Only these columns are private message media. from_avatar / avatars are
// public profile data and must never be re-keyed as chat media.
const CHAT_MEDIA_COLUMNS = [
  ['messages', 'image'],
  ['group_messages', 'image'],
];

// Every column that can hold a Panya media id. Used to detect ids that are
// shared with public content (posts, stories, avatars, wiki pages, ...).
const MEDIA_COLUMNS = [
  ...CHAT_MEDIA_COLUMNS,
  ['group_messages', 'from_avatar'],
  ['records', 'image'], ['records', 'video'], ['records', 'user_avatar'], ['records', 'content'],
  ['stories', 'media'],
  ['users', 'avatar'], ['users', 'cover'],
  ['groups', 'avatar'],
  ['pages', 'avatar'], ['pages', 'cover'],
  ['apps', 'icon'], ['apps', 'screenshots'],
  ['articles', 'image'], ['articles', 'content'],
  ['news_posts', 'image'], ['news_posts', 'body'],
  ['wiki_posts', 'image'], ['wiki_posts', 'body'],
  ['notifications', 'actor_avatar'],
  ['record_comments', 'avatar'],
  ['messages', 'content'], ['group_messages', 'content'], ['shizi_messages', 'content'],
];

const CHAT_COLUMN_SET = new Set(CHAT_MEDIA_COLUMNS.map(([t, c]) => `${t}.${c}`));

function readAdminKey() {
  if (process.env.PANYA_ADMIN_KEY) return process.env.PANYA_ADMIN_KEY.trim();
  const file = path.resolve(__dirname, '../../.panya-admin-token');
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/^\s*ITEMS_TOKEN\s*=\s*(.+)\s*$/m);
    if (m) return m[1].trim();
  } catch {
    // fall through
  }
  return '';
}

const ADMIN_KEY = readAdminKey();
const DB_URL = String(process.env.TURSO_DATABASE_URL || '')
  .trim()
  .replace(/^libsql:/, 'https:')
  .replace(/\/+$/, '');
const DB_TOKEN = String(process.env.TURSO_AUTH_TOKEN || '').trim();

if (!DB_URL || !DB_TOKEN) {
  console.error('✖ يجب ضبط TURSO_DATABASE_URL و TURSO_AUTH_TOKEN (قاعدة منصة Hostaka/Orbithub).');
  process.exit(1);
}
if (!ADMIN_KEY) {
  console.error('✖ مفتاح إدارة الـ Worker غير موجود. اضبط PANYA_ADMIN_KEY أو ضع ITEMS_TOKEN في .panya-admin-token.');
  process.exit(1);
}

// ---------------------------------------------------------------- Turso HTTP

function cellValue(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer' || cell.type === 'float') return Number(cell.value);
  return cell.value;
}

function decodeResult(result) {
  const cols = (result.cols || []).map((c) => c.name);
  return (result.rows || []).map((row) => {
    const out = {};
    row.forEach((cell, i) => { out[cols[i]] = cellValue(cell); });
    return out;
  });
}

function parseResults(data, labels) {
  const results = data.results || [];
  return labels.map((label, i) => {
    const res = results[i];
    const resp = (res && res.response) || {};
    if (!res || res.type !== 'ok' || resp.type !== 'execute' || !resp.result) {
      const message = (res && res.error && res.error.message)
        || (resp.error && resp.error.message)
        || 'query failed';
      return { label, error: message, rows: [] };
    }
    return { label, error: '', rows: decodeResult(resp.result) };
  });
}

async function runPipeline(sqls, labels) {
  const body = JSON.stringify({
    requests: [...sqls.map((sql) => ({ type: 'execute', stmt: { sql } })), { type: 'close' }],
  });
  let text;

  try {
    // curl -4 is deliberate: some Linux hosts have a broken IPv6 route to the
    // Turso endpoint, while Node's fetch has no happy-eyeballs fallback.
    text = execFileSync('curl', [
      '-4', '-sS', '--max-time', '120', '-X', 'POST',
      `${DB_URL}/v2/pipeline`,
      '-H', `Authorization: Bearer ${DB_TOKEN}`,
      '-H', 'Content-Type: application/json',
      '--data-binary', '@-',
    ], { input: body, maxBuffer: 128 * 1024 * 1024 }).toString();
  } catch (curlError) {
    try {
      const res = await fetch(`${DB_URL}/v2/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${DB_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(30000),
      });
      text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    } catch (fetchError) {
      throw new Error(`تعذّر الاتصال بـ Turso: ${curlError.message} / ${fetchError.message}`);
    }
  }

  let data;
  try { data = JSON.parse(text); } catch {
    throw new Error(`Turso رد غير صالح: ${String(text).slice(0, 300)}`);
  }
  return parseResults(data, labels);
}

// -------------------------------------------------------------- Worker admin

async function adminGet(id, full) {
  const url = `${API}/admin/file?id=${encodeURIComponent(id)}${full ? '&full=1' : ''}`;
  const res = await fetch(url, { headers: { 'X-Panya-Key': ADMIN_KEY } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`admin/file ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function adminPost(name, body) {
  const res = await fetch(`${API}/admin/${name}`, {
    method: 'POST',
    headers: {
      'X-Panya-Key': ADMIN_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`admin/${name} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return res.json();
}

// ------------------------------------------------------------------- helpers

const MEDIA_RE = /\/media\/([^/?#\s"'<>]+)\/([^/?#\s"'<>]+)/g;

function looksLikeToken(seg) {
  return seg.length >= 80 && !seg.includes('.');
}

function extOf(id, fallbackName) {
  const one = String(id).match(/\.([A-Za-z0-9]+)$/);
  if (one) return one[1].toLowerCase();
  const two = String(fallbackName || '').match(/\.([A-Za-z0-9]+)$/);
  return two ? two[1].toLowerCase() : 'bin';
}

function clip(id) {
  const s = String(id);
  return s.length > 44 ? `${s.slice(0, 18)}…${s.slice(-10)}` : s;
}

function isContentColumn(label) {
  return /\.(content|body)$/.test(label);
}

// ---------------------------------------------------------------------- main

(async () => {
  console.log(`Panya migration — ${APPLY ? 'APPLY' : 'DRY RUN'}${REKEY ? ' (re-key)' : ' (tokenize only)'}`);
  console.log(`API: ${API}`);
  console.log(`Turso: ${DB_URL.replace(/^https:\/\//, '')}`);

  const labels = MEDIA_COLUMNS.map(([t, c]) => `${t}.${c}`);
  const sqls = MEDIA_COLUMNS.map(([t, c]) =>
    `SELECT rowid AS _rid, "${c}" AS _val FROM "${t}" WHERE "${c}" LIKE '%/media/%'`
  );

  console.log('فحص أعمدة الوسائط…');
  const results = await runPipeline(sqls, labels);

  const refs = [];
  const idRefs = new Map(); // id -> Set("table.column")
  const perColumn = new Map();

  for (const result of results) {
    if (result.error) {
      console.warn(`  ! ${result.label}: ${result.error.slice(0, 100)}`);
      continue;
    }
    const [table, column] = result.label.split('.');
    const content = isContentColumn(result.label);
    let found = 0;

    for (const row of result.rows) {
      const raw = String(row._val || '').replace(/\\\//g, '/');
      if (!raw) continue;
      if (content && !/panya/i.test(raw)) continue;

      const matches = [];
      for (const m of raw.matchAll(MEDIA_RE)) {
        const id = m[1];
        const name = m[2];
        if (!id || looksLikeToken(id)) continue;
        matches.push({ path: m[0], id, name });
      }
      if (!matches.length) continue;

      refs.push({ table, column, rowid: row._rid, value: raw, matches });
      for (const match of matches) {
        if (!idRefs.has(match.id)) idRefs.set(match.id, new Set());
        idRefs.get(match.id).add(`${table}.${column}`);
      }
      found += 1;
    }
    if (found) perColumn.set(result.label, found);
  }

  const chatRefs = refs.filter((r) => CHAT_COLUMN_SET.has(`${r.table}.${r.column}`));
  const chatIds = new Set();
  for (const r of chatRefs) for (const m of r.matches) chatIds.add(m.id);

  const eligible = [];
  const shared = [];
  for (const id of chatIds) {
    const where = idRefs.get(id) || new Set();
    const outside = [...where].filter((col) => !CHAT_COLUMN_SET.has(col));
    if (outside.length) shared.push({ id, outside });
    else eligible.push(id);
  }
  eligible.sort();

  const forced = [];
  for (const id of FORCED_IDS) {
    if (eligible.includes(id)) continue;
    if (shared.some((s) => s.id === id)) continue;
    const where = idRefs.get(id);
    if (!where) { forced.push(id); continue; }
    const outside = [...where].filter((col) => !CHAT_COLUMN_SET.has(col));
    if (outside.length) {
      shared.push({ id, outside });
      continue;
    }
    forced.push(id);
  }

  const limitedRows = LIMIT ? chatRefs.slice(0, LIMIT) : chatRefs;
  const limitedIds = new Set();
  for (const r of limitedRows) for (const m of r.matches) limitedIds.add(m.id);

  console.log('');
  console.log(`أعمدة فيها وسائط: ${[...perColumn.entries()].map(([k, v]) => `${k}:${v}`).join(', ') || '(لا شيء)'}`);
  console.log(`صفوف محادثات فيها وسائط: ${chatRefs.length}${LIMIT ? ` (سيُعالج ${limitedRows.length})` : ''}`);
  console.log(`معرّفات المحادثات: ${chatIds.size}`);
  console.log(`مؤهّلة (محادثات فقط): ${eligible.filter((id) => limitedIds.has(id)).length}`);
  console.log(`مشتركة مع محتوى عام (تُترك): ${shared.length}`);
  if (eligible.length) {
    console.log('  مؤهّلة:', eligible.filter((id) => limitedIds.has(id)).slice(0, 12).map(clip).join(', '));
  }
  if (shared.length) {
    for (const s of shared.slice(0, 8)) {
      console.log(`  مشترك ${clip(s.id)} عبر: ${s.outside.join(', ')}`);
    }
  }
  if (forced.length) console.log(`  معرّفات محددة بالطلب: ${forced.length}`);

  if (!APPLY) {
    console.log('');
    console.log('وضع المعاينة فقط. أعد التشغيل مع --apply للتنفيذ.');
    console.log('  --no-rekey  تعطيل الرابط القديم فقط دون إعادة ترميز.');
    return;
  }

  const backup = {
    createdAt: new Date().toISOString(),
    api: API,
    mode: REKEY ? 'rekey' : 'tokenize',
    rekeyed: {},
    rows: [],
  };

  const idMap = new Map();
  const failed = [];
  const uniqueIds = [...new Set([
    ...eligible.filter((id) => limitedIds.has(id)),
    ...forced,
  ])];

  console.log('');
  console.log(`معالجة ${uniqueIds.length} معرّف…`);

  for (let i = 0; i < uniqueIds.length; i += 1) {
    const id = uniqueIds[i];
    try {
      const info = await adminGet(id, true);
      if (!info || !info.row) {
        failed.push({ id, reason: 'not-in-storage' });
        continue;
      }
      backup.rekeyed[id] = { oldRow: info.row };

      if (REKEY) {
        const out = await adminPost('rekey', { id, scope: 'private' });
        if (!out || !out.id || !out.mediaPath) throw new Error('rekey response incomplete');
        idMap.set(id, { newId: out.id, mediaPath: out.mediaPath });
        backup.rekeyed[id].newId = out.id;
        backup.rekeyed[id].mediaPath = out.mediaPath;
      } else {
        const name = `file.${extOf(id)}`;
        const out = await adminPost('link', { id, name, scope: 'private' });
        if (!out || !out.mediaPath) throw new Error('link response incomplete');
        idMap.set(id, { newId: id, mediaPath: out.mediaPath });
        backup.rekeyed[id].mediaPath = out.mediaPath;
      }
    } catch (e) {
      failed.push({ id, reason: e.message });
    }
    if ((i + 1) % 25 === 0 || i + 1 === uniqueIds.length) {
      console.log(`  … ${i + 1}/${uniqueIds.length}`);
    }
  }

  const updates = [];
  for (const row of limitedRows) {
    let changed = false;
    const next = String(row.value).replace(MEDIA_RE, (whole, seg1) => {
      const mapped = idMap.get(seg1);
      if (!mapped) return whole;
      changed = true;
      return mapped.mediaPath;
    });
    if (!changed) continue;
    updates.push({
      table: row.table,
      column: row.column,
      rowid: row.rowid,
      value: next,
    });
    backup.rows.push({
      table: row.table,
      column: row.column,
      rowid: row.rowid,
      oldValue: row.value,
      newValue: next,
    });
  }

  console.log(`تحديث ${updates.length} صفًا في قاعدة المنصة…`);
  for (let i = 0; i < updates.length; i += 50) {
    const chunk = updates.slice(i, i + 50);
    const sqls = chunk.map((u) => `UPDATE "${u.table}" SET "${u.column}" = '${String(u.value).replace(/'/g, "''")}' WHERE rowid = ${Number(u.rowid)}`);
    let attempt = 0;
    for (;;) {
      try {
        const res = await runPipeline(sqls, chunk.map((u) => `${u.table}.${u.column}`));
        const errors = res.filter((r) => r.error);
        if (errors.length) throw new Error(errors[0].error);
        break;
      } catch (e) {
        attempt += 1;
        if (attempt >= 3) {
          console.error(`  ✖ فشل تحديث ${chunk.length} صف: ${e.message}`);
          break;
        }
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }

  if (!REKEY) {
    const ids = uniqueIds.filter((id) => idMap.has(id));
    for (let i = 0; i < ids.length; i += 200) {
      try {
        await adminPost('scope', {
          items: ids.slice(i, i + 200).map((id) => ({ id, scope: 'private' })),
        });
      } catch (e) {
        console.error(`  ✖ فشل تثبيت النطاق: ${e.message}`);
      }
    }
  }

  const backupFile = path.resolve(process.cwd(), `panya-migrate-backup-${Date.now()}.json`);
  try {
    fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2), { mode: 0o600 });
    console.log(`نسخة احتياطية: ${backupFile}`);
  } catch (e) {
    console.warn(`تعذّر حفظ النسخة الاحتياطية: ${e.message}`);
  }

  console.log('');
  console.log(`تم: ${idMap.size} معرّفًا، ${updates.length} صفًا.`);
  if (failed.length) {
    console.log(`تعذّر ${failed.length} معرّفًا (بقي كما هو):`);
    for (const f of failed.slice(0, 12)) console.log(`  - ${clip(f.id)}: ${f.reason}`);
  }
})().catch((e) => {
  console.error('✖ فشل الترحيل:', e && e.message ? e.message : e);
  process.exit(1);
});
