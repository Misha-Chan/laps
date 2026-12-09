'use strict';

// ============================================================
//  Panya — standalone public bridge.
//
//  This is the process you expose through a tunnel. It serves ONLY
//  the Panya page and its API; it does not expose the LAPS proxy or
//  any other part of the main site. It can proxy to a local ImgBed
//  container (default) or the legacy Telegram Drive REST API.
//
//  Start it with:
//    node --env-file=.env.panya panya-standalone.js
// ============================================================

const express = require('express');
const path = require('path');
const { createPanya } = require('./panya');

const app = express();
const panya = createPanya({
  storage: process.env.PANYA_STORAGE,
  imgbedUrl: process.env.PANYA_IMGBED_URL,
  imgbedUploadChannel: process.env.PANYA_IMGBED_UPLOAD_CHANNEL,
  imgbedAuthCode: process.env.PANYA_IMGBED_AUTH_CODE,
  imgbedFolder: process.env.PANYA_IMGBED_FOLDER,
  apiUrl: process.env.PANYA_TELEGRAM_API_URL,
  apiKey: process.env.PANYA_TELEGRAM_API_KEY,
  folderId: process.env.PANYA_TELEGRAM_FOLDER_ID,
  folderName: process.env.PANYA_TELEGRAM_FOLDER_NAME,
  publicApiBase: process.env.PANYA_PUBLIC_API_BASE,
  itemsToken: process.env.PANYA_ITEMS_TOKEN,
  dataDir: process.env.PANYA_DATA_DIR,
  maxUploadMb: process.env.PANYA_MAX_UPLOAD_MB,
  maxItems: process.env.PANYA_MAX_ITEMS,
  uploadsPerHour: process.env.PANYA_UPLOADS_PER_HOUR,
  listPerMinute: process.env.PANYA_LIST_PER_MINUTE,
  mediaPerMinute: process.env.PANYA_MEDIA_PER_MINUTE,
  allowedOrigins: process.env.PANYA_ALLOWED_ORIGINS,
});

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
});

app.get('/panya/config', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(panya.config());
});

app.use('/panya/api', panya.router);

app.get(/^\/panya$/, (req, res) => res.redirect(301, '/panya/'));

// The Panya shell references the shared LAPS stylesheet. Serve that one
// file explicitly so the standalone bridge is visually complete too.
app.get('/shell.css', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, 'public', 'shell.css'));
});

app.use(
  '/panya',
  express.static(path.join(__dirname, 'public', 'panya'), {
    index: 'index.html',
    maxAge: '1h',
  })
);

app.use('/panya', (req, res) => res.status(404).send('Panya page not found'));

app.use((req, res) => res.status(404).send('Panya bridge'));

const PORT = Number(process.env.PANYA_PORT) || 3100;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`✅ Panya bridge running on port ${PORT}`);
    const config = panya.config();
    console.log(
      config.configured
        ? `✅ Panya storage configured: ${config.storage}`
        : `ℹ️  Panya storage not configured (${config.storage})`
    );
  });
}

module.exports = app;
