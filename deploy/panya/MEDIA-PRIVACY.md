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

The script uses `curl -4` for Turso by default because Node's `fetch` can hang
on Linux hosts with a broken IPv6 route; it falls back to `fetch` only if
`curl` is unavailable.

It scans a curated set of media columns (chat images plus posts, stories,
avatars, pages, apps, articles, news and wiki pages), treats only
`messages.image` and `group_messages.image` as private chat media, skips ids
that are also used by public content, and writes
`panya-migrate-backup-<ts>.json` (0600) with the old message rows and storage
rows before changing anything. `group_messages.from_avatar` and other avatar
columns are public and are never re-keyed as chat media.

A media id that appears in `wiki_posts.image` is a public wiki cover, not chat
media. `--ids` reports it as shared and skips it; invalidating that URL means
editing the wiki post cover (or deleting the post), not running the chat
migration.

If a Turso token was ever pasted into a screenshot or chat, rotate it after
the migration and delete the local env file.

### 2026-12-10 migration result

- Production platform DB: 14 chat images re-keyed — 5 in `messages.image`,
  9 in `group_messages.image`; 0 shared with public content.
- All 14 rows now store `/media/<token>/file.<ext>` URLs; old `/media/<id>/...`
  URLs return `403 MEDIA_PRIVATE`, and the old D1 rows return `404`.
- New token URLs return `200` with `Cache-Control: private, no-store`.
- `group_messages.from_avatar`, avatars, posts, stories, apps, articles and
  wiki covers were left untouched and still return `200`.
- The example leaked id `1796571431149_panya-mxc08n48-48ea62903aa7.png` is the
  cover of public wiki post `6`; it was intentionally left public. To kill that
  exact URL, edit/re-key the wiki cover or remove the post separately.

## Client-side scope

Chat uploads must send `scope=private`:

- `hostaka/public/upload-bridge.js` forwards `options.scope`.
- `hostaka/public/chat.js` and `hostaka/public/group.js` pass
  `{ scope: 'private' }` for message media.
- Public posts/stories/avatars keep the default `public`.

These web files are edited locally; deploy the Hostaka web app to activate
them. The Android app can also send `scope=private` on chat uploads when it is
next built.
