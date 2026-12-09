# Panya media privacy — encrypted links + private scope

## What changed

- **Opaque media URLs.** New uploads return `/media/<token>/file.<ext>` where
  `token` is AES-256-GCM(`{i: <real ImgBed id>, s: "public"|"private", e: <exp>}`).
  The client never receives the storage id, so it cannot build the direct
  ImgBed URL.
- **Private scope.** Uploads accept a `scope` form field (`public` default,
  `private` for chat/group messages). Private media is sent with
  `Cache-Control: private, no-store` and cannot be fetched through the legacy
  `/media/<real-id>/<name>` form once its row is `scope=private` (403).
- **Legacy URLs.** Public legacy URLs keep working. Private legacy URLs return
  `403 MEDIA_PRIVATE`.
- **Public listing stays off.** `/panya/api/items` requires `X-Panya-Key`
  (`ITEMS_TOKEN`); ImgBed public browse is disabled.

## Worker secrets

| Secret | Purpose | Stored locally |
| --- | --- | --- |
| `MEDIA_SECRET` | 32 random bytes, base64url; encrypts media tokens | `.panya-media-secret` (gitignored) |
| `ITEMS_TOKEN` | protects `/items` and `/admin/*` | `.panya-admin-token` (gitignored) |

`MEDIA_SECRET` must be backed up. Rotating it invalidates every token URL.

## Admin endpoints (header `X-Panya-Key: <ITEMS_TOKEN>`)

- `POST /panya/api/admin/link` `{ id, name?, scope?, exp? }` → `{ mediaPath, token }`
- `POST /panya/api/admin/scope` `{ items: [{ id, scope }] }` → `{ updated }`
- `GET  /panya/api/admin/file?id=<id>[&full=1]` → row / existence
- `POST /panya/api/admin/rekey` `{ id, scope? }` → copies the D1/ImgBed record
  under a fresh id, blocks the old metadata row, deletes the old storage row,
  returns `{ id: <new-id>, mediaPath, token }`.

`rekey` is what actually invalidates a leaked link: the old id stops resolving
at the storage layer (`/file/<old-id>` → 404), even if someone extracts it.

## Migrating existing chat media

The platform DB (Hostaka/Orbithub, Turso) is required. The script is
`deploy/panya/migrate-private-media.js`.

```bash
export TURSO_DATABASE_URL='libsql://...'
export TURSO_AUTH_TOKEN='...'
export PANYA_ADMIN_KEY='<ITEMS_TOKEN>'   # or keep .panya-admin-token

# 1) inspect (writes nothing)
node deploy/panya/migrate-private-media.js

# 2) apply (re-keys chat-only media, rewrites message URLs, blocks old ids)
node deploy/panya/migrate-private-media.js --apply

# Safer alternative: tokenize + scope=private without re-keying (reversible,
# but the raw ImgBed id remains valid if someone already knows it):
node deploy/panya/migrate-private-media.js --apply --no-rekey

# Re-key one specific leaked id (or full media URL) even if its message was
# deleted. Do not use this if a live message still points at that id; the
# message would 403 until it is rewritten.
node deploy/panya/migrate-private-media.js --apply --ids=<real-id-or-url>
```

The script falls back to `curl -4` automatically when Node's `fetch` cannot
reach the Turso endpoint (a broken IPv6 route is common on Linux).

The script scans `messages` + `group_messages` (override with
`--tables=...`), skips ids that are also used by posts/stories/avatars, and
writes `panya-migrate-backup-<ts>.json` (0600) with the old message rows and
storage rows before changing anything.

## Client-side scope

Chat uploads must send `scope=private`:

- `hostaka/public/upload-bridge.js` forwards `options.scope`.
- `hostaka/public/chat.js` and `hostaka/public/group.js` pass
  `{ scope: 'private' }` for message media.
- Public posts/stories/avatars keep the default `public`.

These web files are edited locally; deploy the Hostaka web app to activate
them. The Android app can also send `scope=private` on chat uploads when it is
next built.
