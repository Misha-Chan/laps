'use strict';

// ============================================================
//  Panya — public gallery with a pluggable media backend.
//
//  Default: CloudFlare ImgBed (self-hosted / Cloudflare ImgBed).
//  Legacy: Telegram Drive's local REST API (PANYA_STORAGE=telegram-drive).
//
//  The bridge keeps captions/original names in a small local manifest
//  and proxies uploads, listing, and media through the selected backend.
// ============================================================

const express = require('express');
const multer = require('multer');
const FormData = require('form-data');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { pipeline } = require('stream/promises');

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

const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function normalizeUrl(value) {
  const base = String(value || '').trim();
  return base ? base.replace(/\/+$/, '') : '';
}

function normalizePublicApiBase(value) {
  const base = String(value || '').trim();
  return base ? base.replace(/\/+$/, '') : '';
}

function resolveMediaType(originalName, mime) {
  const cleanMime = String(mime || '')
    .toLowerCase()
    .split(';')[0]
    .trim();

  if (MEDIA_TYPES[cleanMime]) {
    return { mime: cleanMime, ...MEDIA_TYPES[cleanMime] };
  }

  const rawExt = path.extname(String(originalName || '')).slice(1).toLowerCase();
  const ext = EXT_ALIASES[rawExt] || rawExt;
  const fromExt = EXT_TYPES[ext];
  if (fromExt) {
    return { mime: fromExt.mime, ext, kind: fromExt.kind };
  }

  return null;
}

function safeOriginalName(value) {
  const name = path.basename(String(value || ''))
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

function normalizeApiDate(value) {
  const text = String(value || '').trim();
  if (!text) return new Date(0).toISOString();

  const match = text.match(
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:\s*UTC)?$/
  );
  if (match) return `${match[1]}T${match[2]}Z`;

  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function makeItem(file, meta = {}) {
  const type = resolveMediaType(file.name, file.mime_type);
  if (!type) return null;

  const name = String(file.name || 'media');
  return {
    id: String(file.id),
    name: meta.originalName || name,
    caption: meta.caption || '',
    mime: type.mime,
    kind: type.kind,
    size: Number(meta.size || file.size || 0),
    uploadedAt: meta.uploadedAt || normalizeApiDate(file.created_at),
    mediaPath: `/media/${encodeURIComponent(String(file.id))}/${encodeURIComponent(name)}`,
  };
}

function clientKey(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim();
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function createLimiter({ windowMs, max, prefix }) {
  const buckets = new Map();

  return (req, res, next) => {
    const key = `${prefix}:${clientKey(req)}`;
    const now = Date.now();
    let bucket = buckets.get(key);

    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - bucket.count)));

    if (bucket.count > max) {
      return res.status(429).json({
        error: 'طلبات كثيرة، حاول بعد قليل.',
        code: 'RATE_LIMITED',
      });
    }

    if (buckets.size > 20000) {
      for (const [bucketKey, value] of buckets) {
        if (now - value.start >= windowMs) buckets.delete(bucketKey);
      }
    }

    next();
  };
}

function createPanya(options = {}) {
  const apiUrl = normalizeUrl(options.apiUrl) || 'http://127.0.0.1:8550/api/v1';
  const apiKey = String(options.apiKey || '').trim();
  const configuredFolderId = Number(options.folderId) || null;
  const folderName = String(options.folderName || 'Panya').trim() || 'Panya';
  const publicApiBase = normalizePublicApiBase(options.publicApiBase);

  // "imgbed" is the new default. The legacy Telegram Drive adapter stays
  // available with PANYA_STORAGE=telegram-drive so existing deployments can
  // roll back without changing code.
  const requestedStorage = String(options.storage || 'imgbed').trim().toLowerCase();
  const storageMode = requestedStorage === 'telegram-drive' || requestedStorage === 'telegram'
    ? 'telegram-drive'
    : 'imgbed';
  const imgbedUrl = normalizeUrl(options.imgbedUrl);
  const imgbedUploadChannel = String(options.imgbedUploadChannel || 'cfr2').trim() || 'cfr2';
  const imgbedAuthCode = String(options.imgbedAuthCode || '').trim();
  const imgbedFolder = String(options.imgbedFolder || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\.\./g, '')
    .replace(/^\/+|\/+$/g, '');

  const maxUploadMb = Math.max(
    1,
    Math.min(Number(options.maxUploadMb) || 95, 2000)
  );
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  const itemsToken = String(options.itemsToken || '').trim();
  const maxItems = Math.max(1, Math.min(Number(options.maxItems) || 500, 5000));
  const uploadsPerHour = Math.max(
    1,
    Number(options.uploadsPerHour) || 20
  );
  const listPerMinute = Math.max(1, Number(options.listPerMinute) || 120);
  const mediaPerMinute = Math.max(1, Number(options.mediaPerMinute) || 600);

  const configured = storageMode === 'imgbed'
    ? Boolean(imgbedUrl)
    : Boolean(apiUrl && apiKey && (configuredFolderId || folderName));

  // Vercel's bundle directory is read-only; keep local metadata in /tmp there.
  // The real bridge (local/standalone) still uses .panya-data next to the app.
  const defaultDataDir = process.env.VERCEL
    ? path.join(os.tmpdir(), 'panya-data')
    : path.join(__dirname, '.panya-data');
  const dataDir = path.resolve(String(options.dataDir || defaultDataDir));
  const manifestPath = path.join(dataDir, 'manifest.json');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch (error) {
    // Config-only deployments (Vercel) never touch the manifest.
    if (configured) throw error;
  }

  const allowedOrigins =
    String(options.allowedOrigins || '*').trim() === '*'
      ? '*'
      : String(options.allowedOrigins)
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean);

  const uploadDir = path.join(os.tmpdir(), 'panya-uploads');
  fs.mkdirSync(uploadDir, { recursive: true });

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, _file, cb) =>
      cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`),
  });

  const upload = multer({
    storage,
    limits: {
      fileSize: maxUploadBytes,
      files: 1,
      fields: 4,
      fieldSize: 2048,
    },
    fileFilter: (_req, file, cb) => {
      const type = resolveMediaType(file.originalname, file.mimetype);
      if (type) return cb(null, true);
      const error = new Error('نوع الملف غير مدعوم. ارفع صورة أو فيديو.');
      error.status = 415;
      error.code = 'UNSUPPORTED_MEDIA_TYPE';
      cb(error);
    },
  });

  function redact(message) {
    let text = String(message || '').split(apiUrl).join('<telegram-api>');
    if (imgbedUrl) text = text.split(imgbedUrl).join('<imgbed>');
    if (apiKey) text = text.split(apiKey).join('<api-key>');
    if (imgbedAuthCode) text = text.split(imgbedAuthCode).join('<imgbed-auth>');
    return text;
  }

  function requestUrl(targetUrl, requestOptions = {}, baseHeaders = {}) {
    const target = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
    const transport = target.protocol === 'https:' ? https : http;
    const headers = {
      ...baseHeaders,
      ...(requestOptions.headers || {}),
    };
    let bodyBuffer = null;

    if (requestOptions.body != null) {
      bodyBuffer = Buffer.isBuffer(requestOptions.body)
        ? requestOptions.body
        : Buffer.from(String(requestOptions.body));
      if (!headers['Content-Length'] && !headers['content-length']) {
        headers['Content-Length'] = String(bodyBuffer.length);
      }
    }

    return new Promise((resolve, reject) => {
      const req = transport.request(
        target,
        {
          method: requestOptions.method || 'GET',
          headers,
          timeout: requestOptions.timeout || 120000,
        },
        (res) => resolve(res)
      );

      req.on('timeout', () =>
        req.destroy(new Error(`Storage API request timed out (${target.host})`))
      );
      req.on('error', reject);

      if (requestOptions.bodyStream) {
        requestOptions.bodyStream.on('error', (error) => req.destroy(error));
        requestOptions.bodyStream.pipe(req);
        return;
      }

      req.end(bodyBuffer || undefined);
    });
  }

  function requestTelegram(pathname, requestOptions = {}) {
    return requestUrl(`${apiUrl}${pathname}`, requestOptions, {
      'X-API-Key': apiKey,
    });
  }

  function requestImgBed(pathname, requestOptions = {}) {
    const base = imgbedUrl.endsWith('/') ? imgbedUrl : `${imgbedUrl}/`;
    const target = new URL(String(pathname).replace(/^\/+/, ''), base);
    return requestUrl(target, requestOptions);
  }

  async function readBody(res, limit = 10 * 1024 * 1024) {
    const chunks = [];
    let total = 0;

    for await (const chunk of res) {
      total += chunk.length;
      if (total > limit) throw new Error('Storage API response is too large');
      chunks.push(chunk);
    }

    return Buffer.concat(chunks).toString('utf8');
  }

  async function readJson(res) {
    const text = await readBody(res);
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }

  function apiError(res, body) {
    const detail = body && body.error;
    const message =
      typeof detail === 'string'
        ? detail
        : detail && detail.message
          ? detail.message
          : `Telegram Drive API returned ${res.statusCode}`;
    const code =
      detail && typeof detail === 'object' && detail.code
        ? detail.code
        : 'TELEGRAM_API_ERROR';
    const error = new Error(message);
    error.code = code;
    error.status =
      res.statusCode === 404
        ? 404
        : res.statusCode === 503
          ? 503
          : 502;
    return error;
  }

  // ---- local metadata manifest --------------------------------

  let manifestCache = { at: 0, value: null };
  const MANIFEST_TTL = 5000;

  async function loadManifest(force = false) {
    if (
      !force &&
      manifestCache.value &&
      Date.now() - manifestCache.at < MANIFEST_TTL
    ) {
      return manifestCache.value;
    }

    try {
      const text = await fsp.readFile(manifestPath, 'utf8');
      const parsed = JSON.parse(text);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !parsed.items ||
        typeof parsed.items !== 'object' ||
        Array.isArray(parsed.items)
      ) {
        throw new Error('invalid manifest shape');
      }
      manifestCache = { at: Date.now(), value: parsed };
      return parsed;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const empty = { version: 1, items: {} };
        manifestCache = { at: Date.now(), value: empty };
        return empty;
      }
      if (error instanceof SyntaxError || error.message === 'invalid manifest shape') {
        const empty = { version: 1, items: {} };
        manifestCache = { at: Date.now(), value: empty };
        return empty;
      }
      throw error;
    }
  }

  async function saveManifest(manifest) {
    const temporary = `${manifestPath}.${process.pid}.tmp`;
    await fsp.writeFile(temporary, JSON.stringify(manifest), 'utf8');
    await fsp.rename(temporary, manifestPath);
    manifestCache = { at: Date.now(), value: manifest };
  }

  let manifestQueue = Promise.resolve();

  function withManifestLock(fn) {
    const run = manifestQueue.then(fn, fn);
    manifestQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  // ---- Telegram Drive API -------------------------------------

  let cachedFolderId = configuredFolderId;

  async function resolveFolderId() {
    if (cachedFolderId) return cachedFolderId;

    const res = await requestTelegram('/folders', { timeout: 60000 });
    const body = await readJson(res);
    if (res.statusCode !== 200) throw apiError(res, body);

    const folders = Array.isArray(body) ? body : [];
    const found = folders.find(
      (folder) =>
        String(folder.name || '').toLowerCase() === folderName.toLowerCase()
    );
    if (found && found.id) {
      cachedFolderId = Number(found.id);
      return cachedFolderId;
    }

    const createRes = await requestTelegram('/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: folderName }),
      timeout: 60000,
    });
    const created = await readJson(createRes);
    if (createRes.statusCode !== 200 || !created.id) {
      throw apiError(createRes, created);
    }
    cachedFolderId = Number(created.id);
    return cachedFolderId;
  }

  async function listFiles(folderId) {
    const files = [];
    const limit = 100;
    let page = 1;

    while (files.length < maxItems) {
      const query = new URLSearchParams({
        folder_id: String(folderId),
        limit: String(limit),
        page: String(page),
        sort: 'created_at',
        order: 'desc',
      });
      const res = await requestTelegram(`/files?${query.toString()}`, {
        timeout: 120000,
      });
      const body = await readJson(res);
      if (res.statusCode !== 200) throw apiError(res, body);

      const pageFiles = Array.isArray(body.data)
        ? body.data
        : Array.isArray(body.files)
          ? body.files
          : [];
      files.push(...pageFiles);

      if (!body.pagination || !body.pagination.has_next || pageFiles.length === 0) {
        break;
      }
      page += 1;
    }

    return files.slice(0, maxItems);
  }

  // ---- CloudFlare ImgBed backend ------------------------------

  function imgbedError(res, body) {
    const detail = body && (body.error || body.message);
    const message =
      typeof detail === 'string'
        ? detail
        : detail && detail.message
          ? detail.message
          : `ImgBed returned ${res.statusCode}`;
    const error = new Error(message);
    error.code = 'IMGBED_API_ERROR';
    error.status = res.statusCode === 404
      ? 404
      : res.statusCode === 403 || res.statusCode === 503
        ? 503
        : 502;
    error.publicMessage = error.status === 404
      ? 'الملف غير موجود.'
      : error.status === 503
        ? 'تخزين Panya غير متاح مؤقتاً. تأكد من أن ImgBed يعمل ومفعّل عليه Public Browse.'
        : 'تعذّر الوصول إلى ImgBed.';
    return error;
  }

  function imgbedIdFromSrc(src) {
    try {
      const pathname = new URL(String(src), imgbedUrl).pathname;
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

  function imgbedNameFromId(id) {
    const text = String(id || '');
    const underscore = text.indexOf('_');
    return underscore >= 0 ? text.slice(underscore + 1) : text;
  }

  function makeImgBedItem(file, meta = {}) {
    const id = String(file.name || file.id || '');
    if (!id) return null;

    const metadata = file.metadata || {};
    const name = safeOriginalName(meta.originalName || imgbedNameFromId(id));
    const type = resolveMediaType(name, meta.mime || metadata.FileType || '');
    if (!type) return null;

    const timestamp = Number(metadata.TimeStamp);
    const uploadedAt = meta.uploadedAt
      || (Number.isFinite(timestamp) && timestamp > 0
        ? new Date(timestamp).toISOString()
        : new Date(0).toISOString());

    return {
      id,
      name,
      caption: meta.caption || '',
      mime: type.mime,
      kind: type.kind,
      size: Number(meta.size || metadata.FileSizeBytes || 0) || 0,
      uploadedAt,
      mediaPath: `/media/${encodeURIComponent(id)}/${encodeURIComponent(name)}`,
    };
  }

  async function listImgBedFiles() {
    const query = new URLSearchParams({
      recursive: 'false',
      count: String(maxItems),
    });
    if (imgbedFolder) query.set('dir', imgbedFolder);

    const res = await requestImgBed(`/api/public/list?${query.toString()}`, {
      timeout: 120000,
    });
    const body = await readJson(res);
    if (res.statusCode !== 200) throw imgbedError(res, body);

    return Array.isArray(body.files) ? body.files.slice(0, maxItems) : [];
  }

  let listCache = { at: 0, items: [] };
  const LIST_TTL = 15000;

  async function getItems(force = false) {
    if (!force && listCache.items.length && Date.now() - listCache.at < LIST_TTL) {
      return listCache.items;
    }

    const manifest = await loadManifest();
    let files;
    if (storageMode === 'imgbed') {
      files = await listImgBedFiles();
    } else {
      files = await listFiles(await resolveFolderId());
    }

    const items = files
      .map((file) => {
        const id = storageMode === 'imgbed'
          ? String(file.name || file.id || '')
          : String(file.id);
        const meta = manifest.items[id] || {};
        return storageMode === 'imgbed'
          ? makeImgBedItem(file, meta)
          : makeItem(file, meta);
      })
      .filter(Boolean)
      .sort((a, b) => {
        const left = new Date(b.uploadedAt).getTime() || 0;
        const right = new Date(a.uploadedAt).getTime() || 0;
        return left - right;
      });

    listCache = { at: Date.now(), items };
    return items;
  }

  // ---- HTTP router --------------------------------------------

  const router = express.Router();

  router.use((req, res, next) => {
    const origin = req.headers.origin;
    let allowed = '*';

    if (allowedOrigins !== '*') {
      allowed = origin && allowedOrigins.includes(origin) ? origin : '';
    }

    if (allowed) res.setHeader('Access-Control-Allow-Origin', allowed);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Accept-Ranges'
    );
    res.setHeader('Access-Control-Max-Age', '86400');

    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  if (!configured) {
    router.use((_req, res) =>
      res.status(503).json({
        error: storageMode === 'imgbed'
          ? 'تخزين Panya غير مهيأ على هذا النشر. شغّل حاوية ImgBed وحدّد PANYA_IMGBED_URL.'
          : 'تخزين Panya غير مهيأ على هذا النشر. شغّل جسر Telegram Drive المحلي وحدّد PANYA_PUBLIC_API_BASE.',
        code: 'PANYA_NOT_CONFIGURED',
      })
    );
    return {
      router,
      config: () => ({
        service: 'Panya',
        storage: storageMode === 'imgbed'
          ? 'ImgBed (CloudFlare ImgBed)'
          : 'Telegram Drive (REST API)',
        storageMode,
        apiBase: publicApiBase,
        configured: Boolean(publicApiBase),
        maxUploadMb,
        maxUploadBytes,
      }),
    };
  }

  const uploadLimiter = createLimiter({
    windowMs: 60 * 60 * 1000,
    max: uploadsPerHour,
    prefix: 'upload',
  });
  const listLimiter = createLimiter({
    windowMs: 60 * 1000,
    max: listPerMinute,
    prefix: 'list',
  });
  const mediaLimiter = createLimiter({
    windowMs: 60 * 1000,
    max: mediaPerMinute,
    prefix: 'media',
  });

  router.get(
    '/items',
    listLimiter,
    asyncHandler(async (req, res) => {
      // لا تُعرض قائمة الملفات للعامة. الوصول الإداري فقط عبر
      // X-Panya-Key أو ?key= المطابق لـ PANYA_ITEMS_TOKEN.
      const provided = String(
        req.headers['x-panya-key'] || req.query.key || ''
      ).trim();
      if (!itemsToken || !provided || provided !== itemsToken) {
        return res.status(403).json({
          error: 'قائمة الوسائط غير متاحة.',
          code: 'ITEMS_DISABLED',
        });
      }

      const items = await getItems();
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        service: 'Panya',
        items,
        count: items.length,
        configured: true,
      });
    })
  );

  router.post(
    '/upload',
    uploadLimiter,
    upload.single('file'),
    asyncHandler(async (req, res) => {
      if (!req.file) {
        return res.status(400).json({
          error: 'اختر صورة أو فيديو أولاً.',
          code: 'FILE_REQUIRED',
        });
      }

      const type = resolveMediaType(req.file.originalname, req.file.mimetype);
      if (!type) {
        return res.status(415).json({
          error: 'نوع الملف غير مدعوم. ارفع صورة أو فيديو.',
          code: 'UNSUPPORTED_MEDIA_TYPE',
        });
      }

      const caption = sanitizeCaption(req.body && req.body.caption);
      const id = `${Date.now().toString(36)}-${crypto
        .randomBytes(4)
        .toString('hex')}`;
      const remoteName = `panya-${id}.${type.ext}`;

      try {
        const stat = await fsp.stat(req.file.path);
        let remoteId = '';
        let remoteFile = null;
        let uploadedAt = '';

        if (storageMode === 'imgbed') {
          const form = new FormData();
          form.append('file', fs.createReadStream(req.file.path), {
            filename: remoteName,
            contentType: type.mime,
            knownLength: stat.size,
          });

          const query = new URLSearchParams({
            uploadChannel: imgbedUploadChannel,
            returnFormat: 'full',
          });
          if (imgbedFolder) query.set('uploadFolder', imgbedFolder);
          if (imgbedAuthCode) query.set('authCode', imgbedAuthCode);

          const apiRes = await requestImgBed(`/upload?${query.toString()}`, {
            method: 'POST',
            headers: {
              ...form.getHeaders(),
              'Content-Length': String(form.getLengthSync()),
            },
            bodyStream: form,
            timeout: 10 * 60 * 1000,
          });
          const body = await readJson(apiRes);
          if (apiRes.statusCode !== 200) throw imgbedError(apiRes, body);

          const entry = Array.isArray(body) ? body[0] : body;
          const src = entry && entry.src;
          remoteId = src ? imgbedIdFromSrc(src) : '';
          if (!remoteId) throw new Error('ImgBed did not return a file URL');
          uploadedAt = new Date().toISOString();
        } else {
          const folderId = await resolveFolderId();
          const form = new FormData();
          form.append('file', fs.createReadStream(req.file.path), {
            filename: remoteName,
            contentType: type.mime,
            knownLength: stat.size,
          });
          form.append('folder_id', String(folderId));

          const headers = {
            ...form.getHeaders(),
            'X-API-Key': apiKey,
            'Content-Length': String(form.getLengthSync()),
          };

          const apiRes = await requestTelegram('/files', {
            method: 'POST',
            headers,
            bodyStream: form,
            timeout: 10 * 60 * 1000,
          });
          const body = await readJson(apiRes);
          if (apiRes.statusCode !== 200 || !body.id) {
            throw apiError(apiRes, body);
          }

          remoteId = String(body.id);
          remoteFile = body;
          uploadedAt = normalizeApiDate(body.created_at);
        }

        const meta = {
          caption,
          originalName: safeOriginalName(req.file.originalname),
          mime: type.mime,
          size: stat.size,
          uploadedAt,
        };

        let warning = null;
        try {
          await withManifestLock(async () => {
            const manifest = await loadManifest(true);
            manifest.items[remoteId] = meta;
            await saveManifest(manifest);
          });
        } catch (error) {
          warning = 'تم رفع الملف، لكن تعذّر حفظ الوصف.';
          console.error('Panya manifest update failed:', redact(error.message));
        }

        listCache = { at: 0, items: [] };

        const item = storageMode === 'imgbed'
          ? makeImgBedItem({
              name: remoteId,
              metadata: {
                FileType: type.mime,
                FileSizeBytes: stat.size,
                TimeStamp: new Date(uploadedAt).getTime(),
              },
            }, meta)
          : makeItem(remoteFile, meta);

        return res.status(201).json({
          service: 'Panya',
          item,
          warning,
        });
      } finally {
        await fsp.unlink(req.file.path).catch(() => {});
      }
    })
  );

  async function serveImgBedMedia(req, res) {
    const id = String(req.params.id || '');
    if (!id || id.length > 300 || id.includes('/') || id.includes('\\')) {
      return res.status(404).json({ error: 'الملف غير موجود.', code: 'NOT_FOUND' });
    }

    const name = String(req.params.name || '');
    const type = resolveMediaType(name, '');
    if (!type) {
      return res.status(404).json({ error: 'الملف غير موجود.', code: 'NOT_FOUND' });
    }

    const isHead = req.method === 'HEAD';
    const headers = {};
    // ImgBed supports Range on GET. For HEAD, use a full GET so we can return
    // the real Content-Length (its HEAD response reports 0 in Docker mode).
    if (!isHead && req.headers.range) headers.Range = req.headers.range;
    if (!isHead && req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];

    const upstream = await requestImgBed(`/file/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers,
      timeout: 10 * 60 * 1000,
    });

    if (![200, 206].includes(upstream.statusCode)) {
      const body = await readJson(upstream);
      const error = imgbedError(upstream, body);
      return res.status(error.status || 502).json({
        error:
          error.status === 404
            ? 'الملف غير موجود.'
            : 'تعذّر جلب الملف من ImgBed.',
        code: error.status === 404 ? 'NOT_FOUND' : (error.code || 'STORAGE_ERROR'),
      });
    }

    res.status(isHead ? 200 : upstream.statusCode);
    res.setHeader('Content-Type', type.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader(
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
      if (upstream.headers[key]) res.setHeader(key, upstream.headers[key]);
    }
    if (!res.getHeader('Cache-Control')) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }

    if (upstream.statusCode === 200 && !res.getHeader('Content-Length')) {
      try {
        const manifest = await loadManifest();
        const knownSize = Number(manifest.items[id] && manifest.items[id].size);
        if (knownSize > 0) res.setHeader('Content-Length', String(knownSize));
      } catch {
        // Size is optional; Range responses still expose the total.
      }
    }

    if (isHead) {
      upstream.resume();
      return res.end();
    }

    try {
      await pipeline(upstream, res);
    } catch (error) {
      if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        if (!res.headersSent) throw error;
        res.destroy();
      }
    }
  }

  async function serveMedia(req, res) {
    if (storageMode === 'imgbed') return serveImgBedMedia(req, res);

    const fileId = Number(req.params.id);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      return res.status(404).json({ error: 'الملف غير موجود.', code: 'NOT_FOUND' });
    }

    const name = String(req.params.name || '');
    const type = resolveMediaType(name, '');
    if (!type) {
      return res.status(404).json({ error: 'الملف غير موجود.', code: 'NOT_FOUND' });
    }

    const folderId = await resolveFolderId();
    const isHead = req.method === 'HEAD';
    const clientRange = req.headers.range;
    const headers = {};
    if (clientRange) headers.Range = clientRange;
    if (req.headers['if-range']) headers['If-Range'] = req.headers['if-range'];
    // Telegram Drive's Actix route is GET-only (HEAD returns 404), so probe
    // with a one-byte ranged GET when the client asked for HEAD without a
    // range. The 206 headers tell us the real total size.
    if (isHead && !clientRange) headers.Range = 'bytes=0-0';

    const downloadPath = `/files/${fileId}/download?folder_id=${encodeURIComponent(
      String(folderId)
    )}`;

    const upstream = await requestTelegram(downloadPath, {
      method: 'GET',
      headers,
      timeout: 10 * 60 * 1000,
    });

    if (![200, 206].includes(upstream.statusCode)) {
      const body = await readJson(upstream);
      const error = apiError(upstream, body);
      return res.status(error.status || 502).json({
        error:
          error.status === 404
            ? 'الملف غير موجود.'
            : 'تعذّر جلب الملف من Telegram Drive.',
        code: error.code || 'STORAGE_ERROR',
      });
    }

    const headProbe = isHead && !clientRange;
    res.status(headProbe ? 200 : upstream.statusCode);
    res.setHeader('Content-Type', type.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${name.replace(/[^a-zA-Z0-9._-]/g, '_')}"`
    );

    if (headProbe) {
      const totalMatch = String(upstream.headers['content-range'] || '').match(
        /\/\s*(\d+)\s*$/
      );
      if (totalMatch) {
        res.setHeader('Content-Length', totalMatch[1]);
      } else if (upstream.headers['content-length']) {
        res.setHeader('Content-Length', upstream.headers['content-length']);
      }
    } else {
      if (upstream.headers['content-length']) {
        res.setHeader('Content-Length', upstream.headers['content-length']);
      }
      if (upstream.headers['content-range']) {
        res.setHeader('Content-Range', upstream.headers['content-range']);
      }
    }

    if (upstream.headers['etag']) {
      res.setHeader('ETag', upstream.headers['etag']);
    }
    if (upstream.headers['last-modified']) {
      res.setHeader('Last-Modified', upstream.headers['last-modified']);
    }

    if (isHead) {
      upstream.resume();
      return res.end();
    }

    try {
      await pipeline(upstream, res);
    } catch (error) {
      if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        if (!res.headersSent) throw error;
        res.destroy();
      }
    }
  }

  router.get('/media/:id/:name', mediaLimiter, asyncHandler(serveMedia));
  router.head('/media/:id/:name', mediaLimiter, asyncHandler(serveMedia));

  router.use((error, _req, res, _next) => {
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          error: `حجم الملف أكبر من الحد المسموح (${maxUploadMb}MB).`,
          code: 'FILE_TOO_LARGE',
          maxUploadMb,
        });
      }
      return res.status(400).json({
        error: 'تعذّر قراءة الملف المرفوع.',
        code: error.code || 'UPLOAD_ERROR',
      });
    }

    if (error.status) {
      return res.status(error.status).json({
        error: error.publicMessage || error.message,
        code: error.code || 'PANYA_ERROR',
      });
    }

    console.error('Panya storage error:', redact(error.stack || error.message));
    res.status(502).json({
      error: storageMode === 'imgbed'
        ? 'تعذّر الوصول إلى ImgBed. تأكد من أن حاوية ImgBed تعمل وأن PANYA_IMGBED_URL صحيح.'
        : 'تعذّر الوصول إلى Telegram Drive. تأكد من أن التطبيق مفتوح وأن REST API مفعّل.',
      code: 'STORAGE_ERROR',
    });
  });

  return {
    router,
    config: () => ({
      service: 'Panya',
      storage: storageMode === 'imgbed'
        ? 'ImgBed (CloudFlare ImgBed)'
        : 'Telegram Drive (REST API)',
      storageMode,
      apiBase: publicApiBase,
      configured: true,
      maxUploadMb,
      maxUploadBytes,
    }),
  };
}

module.exports = { createPanya };
