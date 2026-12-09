// Panya API on Cloudflare Workers.
//
// The gallery payload lives in CloudFlare ImgBed (Telegram channel storage).
// D1 only keeps the small Panya metadata record (original name + caption).

const MEDIA_TYPES = {
  'image/jpeg': { ext: 'jpg', kind: 'image' },
  'image/png': { ext: 'png', kind: 'image' },
  'image/gif': { ext: 'gif', kind: 'image' },
  'image/webp': { ext: 'webp', kind: 'image' },
  'image/avif': { ext: 'avif', kind: 'image' },
  'image/bmp': { ext: 'bmp', kind: 'image' },
  'image/tiff': { ext: 'tiff', kind: 'image' },
  'image/heic': { ext: 'heic', kind: 'image' },
  'image/heif': { ext: 'heif', kind: 'image' },
  'image/x-icon': { ext: 'ico', kind: 'image' },
  'image/vnd.microsoft.icon': { ext: 'ico', kind: 'image' },
  'video/mp4': { ext: 'mp4', kind: 'video' },
  'video/webm': { ext: 'webm', kind: 'video' },
  'video/quicktime': { ext: 'mov', kind: 'video' },
  'video/ogg': { ext: 'ogv', kind: 'video' },
  'video/x-matroska': { ext: 'mkv', kind: 'video' },
  'video/x-msvideo': { ext: 'avi', kind: 'video' },
  'video/3gpp': { ext: '3gp', kind: 'video' },
  'video/3gpp2': { ext: '3g2', kind: 'video' },
  'video/x-m4v': { ext: 'm4v', kind: 'video' },
  'video/mpeg': { ext: 'mpeg', kind: 'video' },
  'video/x-flv': { ext: 'flv', kind: 'video' },
};

const EXT_TYPES = {};
for (const [mime, info] of Object.entries(MEDIA_TYPES)) {
  EXT_TYPES[info.ext] = { mime, kind: info.kind };
}
EXT_TYPES.jpeg = EXT_TYPES.jpg;
EXT_TYPES.m4v = EXT_TYPES.mp4;

const EXT_ALIASES = { jpeg: 'jpg', m4v: 'mp4', tif: 'tiff', mpg: 'mpeg' };

const buckets = new Map();

function hitLimit(key, max, windowMs) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= windowMs) {
    bucket = { start: now, count: 0 };
    buckets.set(key, bucket);
  }
  bucket.count += 1;

  if (buckets.size > 5000) {
    for (const [bucketKey, value] of buckets) {
      if (now - value.start >= windowMs) buckets.delete(bucketKey);
    }
  }

  return bucket.count > max;
}

function clientKey(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

function normalizeBase(value) {
  const text = String(value || '').trim();
  return text ? text.replace(/\/+$/, '') : '';
}

function resolveMediaType(originalName, mime) {
  const cleanMime = String(mime || '')
    .toLowerCase()
    .split(';')[0]
    .trim();

  if (MEDIA_TYPES[cleanMime]) {
    return { mime: cleanMime, ...MEDIA_TYPES[cleanMime] };
  }

  const rawExt = String(originalName || '').split('.').pop().toLowerCase();
  const ext = EXT_ALIASES[rawExt] || rawExt;
  const fromExt = EXT_TYPES[ext];
  if (fromExt) {
    return { mime: fromExt.mime, ext, kind: fromExt.kind };
  }

  return null;
}

function safeOriginalName(value) {
  const name = String(value || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return name.slice(0, 200) || 'media';
}

function sanitizeCaption(value) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/<[^>]*>/g, '')
    .trim()
    .slice(0, 500);
}

function imgbedNameFromId(id) {
  const text = String(id || '');
  const underscore = text.indexOf('_');
  return underscore >= 0 ? text.slice(underscore + 1) : text;
}

function parseMetadata(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value;
}

function normalizeDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function corsHeaders(env, request) {
  const allowed = String(env.ALLOWED_ORIGINS || '*').trim();
  let origin = '*';

  if (allowed !== '*') {
    const requestOrigin = request.headers.get('Origin') || '';
    const list = allowed.split(',').map((item) => item.trim()).filter(Boolean);
    origin = list.includes(requestOrigin) ? requestOrigin : 'null';
  }

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range, X-Panya-Key, Authorization',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(data, status, env, request, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(env, request),
      ...extraHeaders,
    },
  });
}

function errorJson(message, status, code, env, request) {
  return json({ error: message, code: code || 'PANYA_ERROR' }, status, env, request);
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function imgbedError(response, body) {
  const detail = body && (body.error || body.message);
  const message = typeof detail === 'string'
    ? detail
    : detail && detail.message
      ? detail.message
      : `ImgBed returned ${response.status}`;
  const error = new Error(message);
  error.status = response.status === 404 ? 404 : 502;
  error.code = response.status === 404 ? 'NOT_FOUND' : 'STORAGE_ERROR';
  return error;
}

function imgbedIdFromSrc(src, base) {
  try {
    const pathname = new URL(String(src), base).pathname;
    const marker = '/file/';
    const index = pathname.indexOf(marker);
    const raw = index >= 0
      ? pathname.slice(index + marker.length)
      : pathname.split('/').filter(Boolean).pop();
    return raw ? decodeURIComponent(raw) : '';
  } catch {
    return '';
  }
}

function makeItem(file, meta) {
  const id = String(file.name || file.id || '');
  if (!id) return null;

  const metadata = parseMetadata(file.metadata);
  const originalName = meta?.original_name || imgbedNameFromId(id);
  const name = safeOriginalName(originalName);
  const type = resolveMediaType(name, meta?.mime || metadata.FileType || '');
  if (!type) return null;

  const sizeFromMeta = Number(meta?.size);
  const sizeFromBytes = Number(metadata.FileSizeBytes);
  const sizeFromMb = Number(metadata.FileSize) * 1024 * 1024;
  const size = Number.isFinite(sizeFromMeta) && sizeFromMeta > 0
    ? sizeFromMeta
    : Number.isFinite(sizeFromBytes) && sizeFromBytes > 0
      ? sizeFromBytes
      : Number.isFinite(sizeFromMb) && sizeFromMb > 0
        ? Math.round(sizeFromMb)
        : 0;

  const timestamp = Number(metadata.TimeStamp);
  const uploadedAt = meta?.uploaded_at
    || (Number.isFinite(timestamp) && timestamp > 0
      ? new Date(timestamp).toISOString()
      : new Date(0).toISOString());

  return {
    id,
    name,
    caption: meta?.caption || '',
    mime: type.mime,
    kind: type.kind,
    size,
    uploadedAt,
    mediaPath: `/media/${encodeURIComponent(id)}/${encodeURIComponent(name)}`,
  };
}

async function listItems(env, request) {
  const base = normalizeBase(env.IMGBED_BASE);
  const maxItems = Math.max(1, Math.min(Number(env.MAX_ITEMS) || 500, 5000));

  if (!base || !env.PANYA_DB) {
    return errorJson(
      'تخزين Panya غير مهيأ على Cloudflare.',
      503,
      'PANYA_NOT_CONFIGURED',
      env,
      request
    );
  }

  // Read ImgBed's own index directly. Its public list endpoint uses a
  // per-colo 24h cache, which can hide a fresh upload from a different colo.
  const rows = await env.PANYA_DB.prepare(
    'SELECT f.id, f.metadata, p.original_name, p.caption, p.mime, p.kind, p.size, p.uploaded_at ' +
    'FROM files f LEFT JOIN panya_items p ON p.id = f.id ' +
    "WHERE (f.id LIKE '%\\_panya-%' ESCAPE '\\' OR f.file_name LIKE 'panya-%') " +
    'ORDER BY f.timestamp DESC LIMIT ?'
  ).bind(maxItems).all();

  const items = (rows.results || [])
    .map((row) => makeItem(
      { name: row.id, metadata: parseMetadata(row.metadata) },
      row
    ))
    .filter(Boolean)
    .sort((a, b) => {
      const left = new Date(b.uploadedAt).getTime() || 0;
      const right = new Date(a.uploadedAt).getTime() || 0;
      return left - right;
    });

  return json({
    service: 'Panya',
    items,
    count: items.length,
    configured: true,
  }, 200, env, request);
}

async function uploadItem(request, env) {
  const base = normalizeBase(env.IMGBED_BASE);
  if (!base || !env.PANYA_DB) {
    return errorJson(
      'تخزين Panya غير مهيأ على Cloudflare.',
      503,
      'PANYA_NOT_CONFIGURED',
      env,
      request
    );
  }

  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return errorJson('ارفع الملف بصيغة multipart/form-data.', 400, 'INVALID_REQUEST', env, request);
  }

  let form;
  try {
    form = await request.formData();
  } catch {
    return errorJson('تعذّر قراءة الملف المرفوع.', 400, 'UPLOAD_ERROR', env, request);
  }

  const file = form.get('file');
  if (!file || typeof file === 'string' || typeof file.size !== 'number') {
    return errorJson('اختر صورة أو فيديو أولاً.', 400, 'FILE_REQUIRED', env, request);
  }

  const maxUploadMb = Math.max(1, Math.min(Number(env.MAX_UPLOAD_MB) || 95, 2000));
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  if (file.size > maxUploadBytes) {
    return errorJson(
      `حجم الملف أكبر من الحد المسموح (${maxUploadMb}MB).`,
      413,
      'FILE_TOO_LARGE',
      env,
      request
    );
  }

  const type = resolveMediaType(file.name, file.type);
  if (!type) {
    return errorJson('نوع الملف غير مدعوم. ارفع صورة أو فيديو.', 415, 'UNSUPPORTED_MEDIA_TYPE', env, request);
  }

  const caption = sanitizeCaption(form.get('caption'));
  // public: posts, stories, avatars. private: chat / group messages.
  // Clients choose the scope; the returned token enforces access either way.
  const scope = String(form.get('scope') || '').trim().toLowerCase() === 'private'
    ? 'private'
    : 'public';
  const id = `${Date.now().toString(36)}-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const remoteName = `panya-${id}.${type.ext}`;

  const uploadForm = new FormData();
  uploadForm.append('file', new File([file], remoteName, { type: type.mime }));

  const query = new URLSearchParams({
    uploadChannel: env.IMGBED_UPLOAD_CHANNEL || 'telegram',
    returnFormat: 'full',
    serverCompress: 'false',
  });
  if (env.IMGBED_FOLDER) query.set('uploadFolder', env.IMGBED_FOLDER);
  if (env.IMGBED_AUTH_CODE) query.set('authCode', env.IMGBED_AUTH_CODE);

  const response = await fetch(`${base}/upload?${query.toString()}`, {
    method: 'POST',
    body: uploadForm,
  });
  const body = await readJson(response);
  if (!response.ok) {
    const error = imgbedError(response, body);
    return errorJson('تعذّر رفع الملف إلى التخزين.', 502, error.code, env, request);
  }

  const entry = Array.isArray(body) ? body[0] : body;
  const src = entry && (entry.src || entry.url);
  const remoteId = src ? imgbedIdFromSrc(src, base) : '';
  if (!remoteId) {
    return errorJson('لم يُرجع التخزين معرّف الملف.', 502, 'STORAGE_ERROR', env, request);
  }

  const uploadedAt = new Date().toISOString();
  const originalName = safeOriginalName(file.name);
  let warning = null;

  try {
    await env.PANYA_DB.prepare(
      'INSERT INTO panya_items (id, original_name, caption, mime, kind, size, uploaded_at, scope) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(remoteId, originalName, caption, type.mime, type.kind, file.size, uploadedAt, scope).run();
  } catch (error) {
    warning = 'تم رفع الملف، لكن تعذّر حفظ الوصف.';
    console.error('Panya D1 insert failed:', error.message);
  }

  // The real ImgBed id never leaves the server: the path carries an encrypted
  // token, so a client cannot derive the direct storage URL.
  const token = await encodeMediaToken(env, { i: remoteId, s: scope, e: 0 });

  return json({
    service: 'Panya',
    item: {
      id: token,
      name: originalName,
      caption,
      mime: type.mime,
      kind: type.kind,
      size: file.size,
      uploadedAt,
      scope,
      // Use a neutral name: exposing the storage filename would leak the
      // ImgBed id even though the path segment itself is encrypted.
      mediaPath: mediaTokenPath(token, `file.${type.ext}`),
    },
    warning,
  }, 201, env, request);
}

async function mediaItem(request, env, ref, name) {
  const base = normalizeBase(env.IMGBED_BASE);
  if (!base) {
    return errorJson('تخزين Panya غير مهيأ على Cloudflare.', 503, 'PANYA_NOT_CONFIGURED', env, request);
  }

  let id = String(ref || '');
  let scope = 'public';
  let expiresAt = 0;
  let tokenValid = false;

  const decoded = await decodeMediaToken(env, ref);
  if (decoded) {
    id = String(decoded.i || '');
    scope = decoded.s === 'private' ? 'private' : 'public';
    expiresAt = Number(decoded.e) || 0;
    tokenValid = true;
  } else {
    // Legacy URL (/media/<real-id>/<name>) — check the stored scope.
    scope = await getFileScope(env, id);
  }

  if (scope === 'private') {
    if (!tokenValid) {
      return errorJson('الملف خاص.', 403, 'MEDIA_PRIVATE', env, request);
    }
    if (expiresAt && expiresAt < Math.floor(Date.now() / 1000)) {
      return errorJson('انتهت صلاحية الرابط.', 403, 'MEDIA_EXPIRED', env, request);
    }
  }

  if (!id || id.length > 300 || id.includes('/') || id.includes('\\')) {
    return errorJson('الملف غير موجود.', 404, 'NOT_FOUND', env, request);
  }

  const type = resolveMediaType(name, '');
  if (!type) {
    return errorJson('الملف غير موجود.', 404, 'NOT_FOUND', env, request);
  }

  const isHead = request.method === 'HEAD';
  const headers = {};
  if (!isHead) {
    const range = request.headers.get('Range');
    const ifRange = request.headers.get('If-Range');
    if (range) headers.Range = range;
    if (ifRange) headers['If-Range'] = ifRange;
  }

  const response = await fetch(`${base}/file/${encodeURIComponent(id)}`, {
    method: 'GET',
    headers,
    redirect: 'follow',
  });

  if (![200, 206].includes(response.status)) {
    const body = await readJson(response);
    const error = imgbedError(response, body);
    return errorJson(
      error.status === 404 ? 'الملف غير موجود.' : 'تعذّر جلب الملف من التخزين.',
      error.status,
      error.code,
      env,
      request
    );
  }

  const out = new Headers(corsHeaders(env, request));
  out.set('Content-Type', type.mime);
  out.set('X-Content-Type-Options', 'nosniff');
  out.set('Accept-Ranges', 'bytes');
  out.set(
    'Content-Disposition',
    `inline; filename="${name.replace(/[^a-zA-Z0-9._-]/g, '_')}"`
  );

  for (const key of [
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
    'cache-control',
  ]) {
    const value = response.headers.get(key);
    if (value) out.set(key, value);
  }

  if (!out.has('Cache-Control')) {
    out.set('Cache-Control', 'public, max-age=86400');
  }

  // Private chat media must never be stored by shared/proxy caches: a leaked
  // URL must stop working the moment it is revoked, not after a cache TTL.
  if (scope === 'private') {
    out.set('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
    out.set('Pragma', 'no-cache');
    out.delete('etag');
    out.delete('last-modified');
  }

  if (!out.has('Content-Length') && env.PANYA_DB) {
    try {
      const row = await env.PANYA_DB.prepare(
        'SELECT size FROM panya_items WHERE id = ?'
      ).bind(id).first();
      const size = Number(row && row.size);
      if (size > 0) out.set('Content-Length', String(size));
    } catch {
      // Content-Length is optional; range responses still expose the total.
    }
  }

  if (isHead) {
    await response.body?.cancel();
    return new Response(null, { status: 200, headers: out });
  }

  return new Response(response.body, { status: response.status, headers: out });
}

function configFor(request, env) {
  const origin = new URL(request.url).origin;
  const apiBase = normalizeBase(env.PUBLIC_API_BASE || `${origin}/panya/api`);
  const maxUploadMb = Math.max(1, Math.min(Number(env.MAX_UPLOAD_MB) || 95, 2000));

  return {
    service: 'Panya',
    storage: 'ImgBed (CloudFlare ImgBed)',
    storageMode: 'imgbed',
    apiBase,
    configured: Boolean(env.IMGBED_BASE && env.PANYA_DB),
    maxUploadMb,
    maxUploadBytes: maxUploadMb * 1024 * 1024,
  };
}

// ============================================================
// Media tokens — hide the real ImgBed id behind AES-256-GCM.
// URL: /media/<token>/<name>. The client never sees the storage id,
// so it cannot derive the direct ImgBed URL. Private tokens can
// also carry an expiry (`e`, epoch seconds).
// ============================================================
function b64uEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < arr.length; i += 1) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(text) {
  const s = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

let mediaKeyCache = null;

async function getMediaKey(env) {
  if (mediaKeyCache) return mediaKeyCache;
  const raw = b64uDecode(String(env.MEDIA_SECRET || ''));
  if (raw.length !== 32) {
    throw new Error('MEDIA_SECRET must be 32 raw bytes (base64url)');
  }
  mediaKeyCache = await crypto.subtle.importKey(
    'raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']
  );
  return mediaKeyCache;
}

async function encodeMediaToken(env, payload) {
  const key = await getMediaKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  const merged = new Uint8Array(iv.length + ct.length);
  merged.set(iv, 0);
  merged.set(ct, iv.length);
  return b64uEncode(merged);
}

async function decodeMediaToken(env, token) {
  try {
    const key = await getMediaKey(env);
    const raw = b64uDecode(token);
    if (raw.length <= 12) return null;
    const iv = raw.slice(0, 12);
    const ct = raw.slice(12);
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    const parsed = JSON.parse(new TextDecoder().decode(data));
    return parsed && typeof parsed.i === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function mediaTokenPath(token, name) {
  return `/media/${token}/${encodeURIComponent(name)}`;
}

// Scope lookup for legacy URLs (/media/<real-id>/<name>). Cached for 60s.
const scopeCache = new Map();

async function getFileScope(env, id) {
  const hit = scopeCache.get(id);
  if (hit && Date.now() - hit.at < 60000) return hit.scope;

  let scope = 'public';
  try {
    const row = await env.PANYA_DB.prepare(
      'SELECT scope FROM panya_items WHERE id = ?'
    ).bind(id).first();
    if (row && row.scope === 'private') scope = 'private';
  } catch {
    // If the column/table is unavailable, fall back to public.
  }

  if (scopeCache.size > 5000) scopeCache.clear();
  scopeCache.set(id, { scope, at: Date.now() });
  return scope;
}

function adminAuthorized(request, env, url) {
  const expected = String(env.ITEMS_TOKEN || '').trim();
  const provided = String(
    request.headers.get('X-Panya-Key') || url.searchParams.get('key') || ''
  ).trim();
  return Boolean(expected && provided && provided === expected);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    try {
      if (path === '/panya/config' || path === '/panya/api/config') {
        return json(configFor(request, env), 200, env, request);
      }

      // Admin-only endpoints used by the one-time migration. Protected by the
      // same ITEMS_TOKEN secret (X-Panya-Key header or ?key=).
      if (path === '/panya/api/admin/link' || path === '/admin/link') {
        if (!adminAuthorized(request, env, url)) {
          return errorJson('غير مصرح.', 403, 'FORBIDDEN', env, request);
        }
        if (request.method !== 'POST') {
          return errorJson('Method not allowed.', 405, 'METHOD_NOT_ALLOWED', env, request);
        }
        let body = {};
        try { body = await request.json(); } catch { body = {}; }
        const rawId = String(body.id || '').trim();
        if (!rawId || rawId.length > 300 || rawId.includes('/') || rawId.includes('\\')) {
          return errorJson('معرّف غير صالح.', 400, 'INVALID_ID', env, request);
        }
        const scope = String(body.scope || 'public').toLowerCase() === 'private'
          ? 'private'
          : 'public';
        const exp = Math.max(0, Math.floor(Number(body.exp) || 0));
        const name = String(body.name || rawId).replace(/[\/\\]/g, '_');
        const token = await encodeMediaToken(env, { i: rawId, s: scope, e: exp });
        return json({ mediaPath: mediaTokenPath(token, name), token }, 200, env, request);
      }

      if (path === '/panya/api/admin/scope' || path === '/admin/scope') {
        if (!adminAuthorized(request, env, url)) {
          return errorJson('غير مصرح.', 403, 'FORBIDDEN', env, request);
        }
        if (request.method !== 'POST') {
          return errorJson('Method not allowed.', 405, 'METHOD_NOT_ALLOWED', env, request);
        }
        let body = {};
        try { body = await request.json(); } catch { body = {}; }
        const list = Array.isArray(body.items) ? body.items : [];
        if (!list.length) {
          return errorJson('قائمة فارغة.', 400, 'EMPTY', env, request);
        }
        let updated = 0;
        const now = new Date().toISOString();
        for (const entry of list.slice(0, 500)) {
          const id = String((entry && entry.id) || '').trim();
          if (!id || id.length > 300 || id.includes('/') || id.includes('\\')) continue;
          const scope = String(entry.scope || 'public').toLowerCase() === 'private'
            ? 'private'
            : 'public';
          try {
            const res = await env.PANYA_DB.prepare(
              'UPDATE panya_items SET scope = ? WHERE id = ?'
            ).bind(scope, id).run();
            let changes = Number(res && res.meta && res.meta.changes) || 0;
            if (!changes) {
              await env.PANYA_DB.prepare(
                'INSERT INTO panya_items (id, original_name, caption, mime, kind, size, uploaded_at, scope) ' +
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
              ).bind(id, '', '', 'application/octet-stream', 'file', 0, now, scope).run();
              changes = 1;
            }
            updated += changes;
            scopeCache.delete(id);
          } catch {
            // Skip malformed entries; keep processing the batch.
          }
        }
        return json({ updated }, 200, env, request);
      }

      // Inspect one storage record (used by the migration to verify an id and
      // to back up the row before re-keying).
      if (path === '/panya/api/admin/file' || path === '/admin/file') {
        if (!adminAuthorized(request, env, url)) {
          return errorJson('غير مصرح.', 403, 'FORBIDDEN', env, request);
        }
        const id = String(url.searchParams.get('id') || '').trim();
        if (!id || id.length > 300 || id.includes('/') || id.includes('\\')) {
          return errorJson('معرّف غير صالح.', 400, 'INVALID_ID', env, request);
        }
        const row = await env.PANYA_DB.prepare(
          'SELECT * FROM files WHERE id = ?'
        ).bind(id).first();
        if (!row) {
          return errorJson('الملف غير موجود.', 404, 'NOT_FOUND', env, request);
        }
        if (url.searchParams.get('full') === '1') {
          return json({ row }, 200, env, request);
        }
        return json({
          exists: true,
          id: row.id,
          mime: row.file_type,
          size: row.file_size,
          listType: row.list_type,
        }, 200, env, request);
      }

      // Re-key an existing file: copy the ImgBed/D1 record under a fresh id,
      // delete the old record, and return a brand-new opaque token. This is
      // what actually invalidates leaked links: the old id stops resolving.
      if (path === '/panya/api/admin/rekey' || path === '/admin/rekey') {
        if (!adminAuthorized(request, env, url)) {
          return errorJson('غير مصرح.', 403, 'FORBIDDEN', env, request);
        }
        if (request.method !== 'POST') {
          return errorJson('Method not allowed.', 405, 'METHOD_NOT_ALLOWED', env, request);
        }
        let body = {};
        try { body = await request.json(); } catch { body = {}; }
        const oldId = String(body.id || '').trim();
        if (!oldId || oldId.length > 300 || oldId.includes('/') || oldId.includes('\\')) {
          return errorJson('معرّف غير صالح.', 400, 'INVALID_ID', env, request);
        }
        const scope = String(body.scope || 'private').toLowerCase() === 'public'
          ? 'public'
          : 'private';

        const row = await env.PANYA_DB.prepare(
          'SELECT * FROM files WHERE id = ?'
        ).bind(oldId).first();
        if (!row) {
          return errorJson('الملف غير موجود.', 404, 'NOT_FOUND', env, request);
        }

        const extMatch = oldId.match(/\.([A-Za-z0-9]+)$/);
        const ext = extMatch ? extMatch[1].toLowerCase() : 'bin';
        const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
        const newName = `panya-${Date.now().toString(36)}-${rand}.${ext}`;
        const newId = `${Date.now()}_${newName}`;

        let metadata = {};
        try { metadata = JSON.parse(row.metadata || '{}') || {}; } catch { metadata = {}; }
        metadata.FileName = newName;
        metadata.TimeStamp = Date.now();

        const cols = [
          'id', 'value', 'metadata', 'file_name', 'file_type', 'file_size',
          'upload_ip', 'upload_address', 'list_type', 'timestamp', 'label',
          'directory', 'channel', 'channel_name', 'tg_file_id', 'tg_chat_id',
          'tg_bot_token', 'is_chunked', 'tags', 'created_at', 'updated_at',
        ];
        const placeholders = cols.map(() => '?').join(', ');
        const insertFile = env.PANYA_DB.prepare(
          `INSERT INTO files (${cols.join(', ')}) VALUES (${placeholders})`
        ).bind(
          newId, row.value, JSON.stringify(metadata), newName, row.file_type,
          row.file_size, row.upload_ip, row.upload_address, row.list_type,
          row.timestamp, row.label, row.directory, row.channel, row.channel_name,
          row.tg_file_id, row.tg_chat_id, row.tg_bot_token, row.is_chunked,
          row.tags, row.created_at, row.updated_at
        );

        const item = await env.PANYA_DB.prepare(
          'SELECT original_name, caption, mime, kind, size, uploaded_at ' +
          'FROM panya_items WHERE id = ?'
        ).bind(oldId).first();
        const uploadedAt = (item && item.uploaded_at) || new Date().toISOString();
        const insertItem = env.PANYA_DB.prepare(
          'INSERT INTO panya_items (id, original_name, caption, mime, kind, size, uploaded_at, scope) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(
          newId,
          (item && item.original_name) || '',
          (item && item.caption) || '',
          (item && item.mime) || row.file_type || 'application/octet-stream',
          (item && item.kind) || 'file',
          (item && item.size) || 0,
          uploadedAt,
          scope
        );

        // Keep the old metadata row private so the legacy worker URL reports
        // 403 immediately, then delete the storage row so the direct ImgBed
        // URL (/file/<old-id>) becomes a 404.
        const lockOld = env.PANYA_DB.prepare(
          'UPDATE panya_items SET scope = ? WHERE id = ?'
        ).bind('private', oldId);
        const deleteOld = env.PANYA_DB.prepare(
          'DELETE FROM files WHERE id = ?'
        ).bind(oldId);

        await env.PANYA_DB.batch([insertFile, insertItem, lockOld, deleteOld]);
        scopeCache.delete(oldId);
        scopeCache.delete(newId);

        const token = await encodeMediaToken(env, { i: newId, s: scope, e: 0 });
        const name = `file.${ext}`;
        return json(
          { id: newId, mediaPath: mediaTokenPath(token, name), token },
          200, env, request
        );
      }

      if (path === '/panya/api/items' || path === '/items') {
        // لا تُعرض قائمة الملفات للعامة إطلاقًا. كان هذا المسار يكشف كل
        // وسائط المنصة (بما فيها المحادثات الخاصة). الوصول الإداري فقط
        // عبر ترويسة X-Panya-Key أو ?key= المطابقة لـ ITEMS_TOKEN.
        const expected = String(env.ITEMS_TOKEN || '').trim();
        const provided = String(
          request.headers.get('X-Panya-Key') || url.searchParams.get('key') || ''
        ).trim();
        if (!expected || !provided || provided !== expected) {
          return errorJson('قائمة الوسائط غير متاحة.', 403, 'ITEMS_DISABLED', env, request);
        }
        if (hitLimit(`list:${clientKey(request)}`, 120, 60 * 1000)) {
          return errorJson('طلبات كثيرة، حاول بعد قليل.', 429, 'RATE_LIMITED', env, request);
        }
        return await listItems(env, request);
      }

      if (path === '/panya/api/upload' || path === '/upload') {
        if (request.method !== 'POST') {
          return errorJson('Method not allowed.', 405, 'METHOD_NOT_ALLOWED', env, request);
        }
        const uploadsPerHour = Math.max(
          1,
          Math.min(Number(env.UPLOAD_LIMIT_PER_HOUR) || 20, 1000)
        );
        if (hitLimit(`upload:${clientKey(request)}`, uploadsPerHour, 60 * 60 * 1000)) {
          return errorJson('طلبات كثيرة، حاول بعد قليل.', 429, 'RATE_LIMITED', env, request);
        }
        return await uploadItem(request, env);
      }

      const mediaMatch = path.match(/^\/(?:panya\/api\/)?media\/([^/]+)\/([^/]+)$/);
      if (mediaMatch) {
        if (hitLimit(`media:${clientKey(request)}`, 600, 60 * 1000)) {
          return errorJson('طلبات كثيرة، حاول بعد قليل.', 429, 'RATE_LIMITED', env, request);
        }
        const id = decodeURIComponent(mediaMatch[1]);
        const name = decodeURIComponent(mediaMatch[2]);
        return await mediaItem(request, env, id, name);
      }

      if (path === '/' || path === '/panya' || path === '/panya/api') {
        return json(configFor(request, env), 200, env, request);
      }

      return errorJson('Not found.', 404, 'NOT_FOUND', env, request);
    } catch (error) {
      console.error('Panya Worker error:', error && error.message ? error.message : error);
      return errorJson(
        error.status === 404 ? 'الملف غير موجود.' : 'تعذّر الوصول إلى تخزين Panya.',
        error.status || 502,
        error.code || 'STORAGE_ERROR',
        env,
        request
      );
    }
  },
};
