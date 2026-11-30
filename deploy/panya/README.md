# Panya local runtime (ImgBed)

Panya runs as a small Express bridge on the laptop. Media is stored in a
self-hosted **CloudFlare ImgBed** container using its local R2 channel. The
public site is served by Vercel, and `panya-api.hostaka.fun` points at the
laptop through a Cloudflare named tunnel.

## Services

| Unit | Purpose |
| --- | --- |
| `panya-imgbed.service` | ImgBed container on `127.0.0.1:7658` with local R2 data |
| `panya-bridge.service` | Express bridge on `127.0.0.1:3100` |
| `panya-tunnel.service` | Cloudflare named tunnel `panya` |

The old Telegram Drive watchdog (`panya-watchdog.timer`) is only for the legacy
`PANYA_STORAGE=telegram-drive` fallback. Do not enable it for ImgBed.

## Install

```bash
mkdir -p ~/.config/systemd/user ~/repos/panya-imgbed-data
install -m 644 deploy/panya/panya-imgbed.service ~/.config/systemd/user/
install -m 644 deploy/panya/panya-bridge.service ~/.config/systemd/user/
install -m 644 deploy/panya/panya-tunnel.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now panya-imgbed.service panya-bridge.service panya-tunnel.service
```

The ImgBed data directory is `~/repos/panya-imgbed-data`; it holds
`database.sqlite` and the local R2 files. Back it up if the gallery matters.

## ImgBed settings

- Keep the container bound to `127.0.0.1` only; Panya proxies it publicly.
- Enable **Public Browse** so `/api/public/list` works.
- Use the `cfr2` upload channel (local R2 in Docker mode).
- Optional: enable an upload `authCode` and set `PANYA_IMGBED_AUTH_CODE`.
- To switch to Telegram/R2/S3 later, change the ImgBed channel and set
  `PANYA_IMGBED_UPLOAD_CHANNEL` accordingly. Panya's UI/API do not change.

## Logs

```bash
journalctl --user -u panya-imgbed.service -f
journalctl --user -u panya-bridge.service -f
journalctl --user -u panya-tunnel.service -f
```
