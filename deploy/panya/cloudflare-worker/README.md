# Panya API — Cloudflare Worker

Panya's public gallery API, running without a local PC.

- Media bytes: CloudFlare ImgBed (Telegram channel storage).
- Captions / original names: Cloudflare D1 (`panya_items`).
- Frontend: existing `public/panya/` page; it reads `apiBase` from `/panya/config`.

## Bindings

| Name | Type | Value |
| --- | --- | --- |
| `PANYA_DB` | D1 | `panya-imgbed` (`87f6fbb8-f772-48a2-bcfc-eb448ff01f9d`) |
| `IMGBED_BASE` | var | `https://panya-imgbed.pages.dev` |
| `IMGBED_UPLOAD_CHANNEL` | var | `telegram` |
| `MAX_UPLOAD_MB` | var | `95` |
| `UPLOAD_LIMIT_PER_HOUR` | var | `120` uploads per IP per hour (defaults to 20 if unset) |
| `ALLOWED_ORIGINS` | var | `*` (or comma-separated origins) |
| `IMGBED_AUTH_CODE` | secret (optional) | only if ImgBed user auth is enabled |

The Worker does not need the Telegram bot token. ImgBed holds that secret and
performs the Telegram upload/read.

## Deploy

```bash
cd deploy/panya/cloudflare-worker
npx wrangler d1 execute panya-imgbed --remote --file schema.sql
npx wrangler deploy
```

After the first deploy, set `PUBLIC_API_BASE` to the Worker URL + `/panya/api`
if the Worker is not served from the same origin as the page:

```bash
npx wrangler deploy --var PUBLIC_API_BASE:https://panya-api.example.workers.dev/panya/api
```

## Verify

```bash
curl https://panya-api.<account>.workers.dev/panya/api/items
curl -I https://panya-api.<account>.workers.dev/panya/api/media/<id>/<name>
curl -H 'Range: bytes=0-1023' -o /tmp/chunk \
  https://panya-api.<account>.workers.dev/panya/api/media/<id>/<name>
```
