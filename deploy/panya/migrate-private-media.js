#!/usr/bin/env node
/**
 * Panya → private chat media migration.
 *
 * Scans the platform Turso database for Panya media URLs stored in chat
 * tables (`messages`, `group_messages` by default), then:
 *   1. re-keys each chat-only file under a fresh ImgBed/D1 id,
 *   2. rewrites the stored URL to the encrypted worker path,
 *   3. blocks the old /media/<real-id> URL.
 *
 * The old id stops resolving at the storage layer, so a leaked link is dead
 * even if someone extracts the id from it.
 *
 * Safety:
 *   - dry-run by default (nothing is written),
 *   - files shared with posts/stories/avatars are skipped (not re-keyed),
 *   - a backup JSON (message rows + old storage rows) is written on --apply,
 *   - requires the worker admin key (ITEMS_TOKEN) and Turso credentials.
 *
 * Usage:
 *   TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... \
 *   PANYA_ADMIN_KEY=... node deploy/panya/migrate-private-media.js
 *
 *   ... --apply              # actually re-key + rewrite
 *   ... --no-rekey           # only tokenize + scope=private (reversible)
 *   ... --tables=messages,group_messages
 *   ... --limit=20           # inspect/process only the first 20 rows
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
const CHAT_TABLES = (() => {
  const m = process.argv.find((a) => a.startsWith('--tables='));
  const list = m ? m.slice('--tables='.length).split(',') : ['messages', 'group_messages'];
  return new Set(list.map((s) => s.trim()).filter(Boolean));
})();

// Explicit ids (or full media URLs) to re-key even when no chat row references
// them anymore. Useful for a specific leaked link whose message was deleted.
const FORCED_IDS = (() => {
  const m = process.argv.find((a) => a.startsWith('--ids='));
  if (!m) return [];
  return m.slice('--ids='.length).split(',').map((raw) => {
    const value = raw.trim();
    const match = value.match(/\/media\/([^/?#\s"'<>]+)\//);
    return match ? match[1] : value;
  }).filter(Boolean);
})();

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
  console.error('✖ يجب ضبط TURSO_DATABASE_URL و TURSO_AUTH_TOKEN (بيانات قاعدة منصة Hostaka/Orbithub).');
  console.error('  مثال: TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... node deploy/panya/migrate-private-media.js');
  process.exit(1);
}
if (!ADMIN_KEY) {
  console.error('✖ مفتاح إدارة الـ Worker غير موجود. اضبط PANYA_ADMIN_KEY أو ضع ITEMS_TOKEN في .panya-admin-token.');
  process.exit(1);
}

// ---------------------------------------------------------------- Turso HTTP

function arg(value) {
  if (value === null || value === undefined) return { type: 'null' };
  if (typeof value === 'number' && Number.isInteger(value)) {
    return { type: 'integer', value: String(value) };
  }
  return { type: 'text', value: String(value) };
}

function stmt(sql, args) {
  const s = { sql };
  if (args && args.length) s.args = args.map(arg);
  return { type: 'execute', stmt: s };
}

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

async function pipeline(requests) {
  const body = JSON.stringify({ requests: [...requests, { type: 'close' }] });
  let text;

  try {
    const res = await fetch(`${DB_URL}/v2/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${DB_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    text = await res.text();
    if (!res.ok) throw new Error(`Turso HTTP ${res.status}: ${text.slice(0, 300)}`);
  } catch (error) {
    // Some Linux setups have a broken IPv6 route to the Turso endpoint while
    // curl happily falls back to IPv4. Retry through curl in that case.
    if (/^Turso HTTP /.test(String(error.message))) throw error;
    try {
      text = execFileSync('curl', [
        '-4', '-sS', '--max-time', '90', '-X', 'POST',
        `${DB_URL}/v2/pipeline`,
        '-H', `Authorization: Bearer ${DB_TOKEN}`,
        '-H', 'Content-Type: application/json',
        '--data-binary', '@-',
      ], {
        input: body,
        maxBuffer: 64 * 1024 * 1024,
      }).toString();
    } catch (curlError) {
      throw new Error(`تعذّر الاتصال بـ Turso: ${error.message} / ${curlError.message}`);
    }
  }

  let data;
  try { data = JSON.parse(text); } catch {
    throw new Error(`Turso رد غير صالح: ${String(text).slice(0, 300)}`);
  }
  const out = [];
  for (const r of data.results || []) {
    if (r.type === 'error') {
      throw new Error(`Turso: ${(r.error && r.error.message) || 'unknown error'}`);
    }
    if (r.type === 'ok' && r.response && r.response.type === 'execute') {
      out.push(decodeResult(r.response.result));
    }
  }
  return out;
}

async function query(sql, args) {
  const [rows] = await pipeline([stmt(sql, args)]);
  return rows || [];
}

async function updateRows(updates) {
  if (!updates.length) return;
  const payload = updates.map((u) => stmt(
    `UPDATE "${u.table}" SET "${u.column}" = ? WHERE rowid = ?`,
    [u.value, u.rowid]
  ));
  await pipeline(payload);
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

function looksLikePanya(value) {
  return /panya/i.test(value) || /^\s*\/media\//.test(value) || /["']\/media\//.test(value);
}

function looksLikeToken(seg) {
  // AES-GCM tokens are long base64url strings and contain no dot.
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

// ---------------------------------------------------------------------- main

(async () => {
  console.log(`Panya migration — ${APPLY ? 'APPLY' : 'DRY RUN'}${REKEY ? ' (re-key)' : ' (tokenize only)'}`);
  console.log(`API: ${API}`);
  console.log(`Turso: ${DB_URL.replace(/^https:\/\//, '')}`);

  const tables = (await query(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  )).map((r) => r.name);

  const refs = [];          // one per (table,column,rowid) that has a media URL
  const idTables = new Map(); // media id -> Set(table)
  const scanned = [];

  for (const table of tables) {
    let columns = [];
    try {
      columns = await query(`PRAGMA table_info("${table}")`);
    } catch (e) {
      console.warn(`  ! تعذّر قراءة أعمدة ${table}: ${e.message}`);
      continue;
    }
    const textCols = columns
      .filter((c) => !/INT|REAL|FLOA|DOUB|BLOB|BOOL/i.test(String(c.type || '')))
      .map((c) => c.name);
    if (!textCols.length) continue;

    let found = 0;
    for (const column of textCols) {
      let rows;
      try {
        rows = await query(
          `SELECT rowid AS _rid, "${column}" AS _val FROM "${table}" WHERE "${column}" LIKE ?`,
          ['%/media/%']
        );
      } catch (e) {
        console.warn(`  ! ${table}.${column}: ${e.message}`);
        continue;
      }
      for (const row of rows) {
        const raw = String(row._val || '').replace(/\\\//g, '/');
        if (!raw || !looksLikePanya(raw)) continue;

        const matches = [];
        for (const m of raw.matchAll(MEDIA_RE)) {
          const id = m[1];
          const name = m[2];
          if (!id || looksLikeToken(id)) continue;
          matches.push({ path: m[0], id, name });
        }
        if (!matches.length) continue;

        const record = { table, column, rowid: row._rid, value: raw, matches };
        refs.push(record);
        for (const match of matches) {
          if (!idTables.has(match.id)) idTables.set(match.id, new Set());
          idTables.get(match.id).add(table);
        }
        found += 1;
      }
    }
    if (found) scanned.push(`${table}:${found}`);
  }

  const chatRefs = refs.filter((r) => CHAT_TABLES.has(r.table));
  const chatIds = new Set();
  for (const r of chatRefs) for (const m of r.matches) chatIds.add(m.id);

  const eligible = [];
  const shared = [];
  for (const id of chatIds) {
    const owners = idTables.get(id) || new Set();
    const outside = [...owners].some((t) => !CHAT_TABLES.has(t));
    if (outside) shared.push(id);
    else eligible.push(id);
  }
  eligible.sort();
  shared.sort();

  // Re-key explicitly requested ids only when no public/other table uses them.
  const forced = [];
  for (const id of FORCED_IDS) {
    if (eligible.includes(id) || shared.includes(id)) continue;
    const owners = idTables.get(id) || new Set();
    if ([...owners].some((t) => !CHAT_TABLES.has(t))) {
      shared.push(id);
      continue;
    }
    forced.push(id);
  }

  const limitedRows = LIMIT ? chatRefs.slice(0, LIMIT) : chatRefs;
  const limitedIds = new Set();
  for (const r of limitedRows) for (const m of r.matches) limitedIds.add(m.id);

  console.log('');
  console.log(`جداول فيها وسائط: ${scanned.join(', ') || '(لا شيء)'}`);
  console.log(`صفوف محادثات فيها وسائط: ${chatRefs.length}${LIMIT ? ` (سيُعالج ${limitedRows.length})` : ''}`);
  console.log(`معرّفات فريدة في المحادثات: ${chatIds.size}`);
  console.log(`مؤهّلة (محادثات فقط): ${eligible.filter((id) => limitedIds.has(id)).length}`);
  console.log(`مشتركة مع منشورات/ملفات أخرى (تُترك كما هي): ${shared.length}`);
  if (forced.length) console.log(`معرّفات محددة بالطلب: ${forced.length}`);
  if (eligible.length) {
    console.log('  أمثلة:', eligible.filter((id) => limitedIds.has(id)).slice(0, 8).map(clip).join(', '));
  }
  if (shared.length) {
    console.log('  مشتركة (أمثلة):', shared.slice(0, 8).map(clip).join(', '));
  }

  if (!APPLY) {
    console.log('');
    console.log('وضع المعاينة فقط. أعد التشغيل مع --apply للتنفيذ.');
    console.log('  --no-rekey  لإبقاء المعرّف (تعطيل الرابط القديم فقط، دون حذف/إعادة تسمية).');
    return;
  }

  const backup = {
    createdAt: new Date().toISOString(),
    api: API,
    mode: REKEY ? 'rekey' : 'tokenize',
    rekeyed: {},
    rows: [],
  };

  const idMap = new Map(); // oldId -> { newId, mediaPath }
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
      oldValue: row.value,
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
    let attempt = 0;
    for (;;) {
      try {
        await updateRows(chunk);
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

  // Tokenize-only: lock the old ids after the URLs were rewritten.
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
  if (shared.length) {
    console.log(`تُرك ${shared.length} معرّفًا مشتركًا مع منشورات/ملفات عامة دون تغيير.`);
  }
})().catch((e) => {
  console.error('✖ فشل الترحيل:', e && e.message ? e.message : e);
  process.exit(1);
});
