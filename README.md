# lizziestream

A tiny private file browser + video player. Drop folders of videos into `media/` on your machine (or Cloudflare R2); she opens a password-gated site and browses them in a Finder-style column view.

## Quick start (Docker)

```bash
cp .env.example .env
# set PIN=... (and TORRENT_PASS if you want)

docker compose up -d --build
```

Open http://localhost:3000 and enter the PIN from `.env`.

Put videos here (local mode):

```text
media/
  filmi/
  Serije/
    Neaka serija/
      S01E01.mp4
  animejeki/
```

The site mirrors that tree. No library scan, no metadata — just folders and files.

## Cloudflare R2 (free 10 GB) + torrent → bucket workflow

Target flow:

```text
torrents/watch/*.torrent
       ↓
Transmission downloads → media/animejeki/*.mkv
       ↓
lizziestream remuxes H.264 → *.mp4 (stream copy)
       ↓
auto-uploads MP4 (+ .vtt subs) → R2 bucket
       ↓
site lists/streams MP4 natively (no HLS wait)
```

### One-time R2 setup

1. Cloudflare dashboard → **R2** → create bucket `lizziestream`
2. **Manage R2 API Tokens** → create token (Object Read & Write on that bucket)
3. Put Account ID + Access Key ID + Secret in `.env`:

```env
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET=lizziestream
```

4. Restart the app. Logs should show `media backend: Cloudflare R2` and `[r2-sync] watching …`.

Free tier is **10 GB storage / month**. Past that, storage just starts billing — no code change.

### Day to day

1. Drop a `.torrent` into `torrents/watch/` (or add a magnet in Transmission at http://localhost:9091)
2. Wait for the download to finish under `media/animejeki/`
3. App remuxes H.264 MKV → MP4, then uploads the MP4 to R2 (`[remux]` / `[r2-sync]` in the logs)
4. Refresh the site — it appears under **animejeki** (native MP4 play)

Optional in `.env`:
- `R2_DELETE_LOCAL=true` — delete the local file after a successful upload (saves disk; stop seeding in Transmission first if you care)
- `REMUX_TO_MP4=false` — skip remux and upload MKV as-is (HLS on play)
- `REMUX_DELETE_SOURCE=true` — delete the local MKV after remux (only if you’re done seeding)
- Non-H.264 MKV still uploads as MKV and plays via HLS

Leave `R2_*` blank to use only local `media/` (no bucket).

## Torrents only (no R2)

Transmission still works without R2 — completed files stay in `media/` and show on the local-backed site.

1. Start stack: `docker compose up -d --build`
2. Drop a `.torrent` into `torrents/watch/`
3. Wait for it to finish (Web UI: http://localhost:9091 — login **`lizzie` / `lizzie`**)
4. Refresh lizziestream

Incomplete downloads stay in `torrents/incomplete/`. Magnets: paste in the Transmission Web UI.

## Share with Cloudflare Tunnel

See [cloudflared/README.md](cloudflared/README.md). Short version:

1. Create a tunnel in Cloudflare Zero Trust
2. Point a hostname at service `app:3000`
3. Put `TUNNEL_TOKEN=...` in `.env`
4. Run:

```bash
docker compose --profile tunnel up -d --build
```

## Without Docker

```bash
cp .env.example .env
npm install
PASSWORD=secret MEDIA_ROOT=./media npm start
```

For torrents without Docker, install [Transmission](https://transmissionbt.com/) locally, set its watch folder to `torrents/watch` and download folder to `media/animejeki`.

## Playback notes

- Native (best seeking): `.mp4`, `.webm`, `.m4v`
- Auto-converted via ffmpeg → **HLS** (works in Safari): `.mkv`, `.mov`, `.avi`, …
- Subtitles: embedded softsubs + sidecar `.srt` / `.vtt` / `.ass` next to the video
- Player extras: speed, ±10s, fullscreen, keyboard shortcuts
- Local runs need ffmpeg (`brew install ffmpeg`). Docker image already includes it.
- First play of a big HEVC/x265 file can take ~10–30s while the first segments encode.
- On Apple Silicon, encoding uses `h264_videotoolbox` when available.

## Stack

- Node + Express (directory listing + video streaming)
- Optional Cloudflare R2 media backend
- Static minimal UI (column browser + Aqua-style player)
- Docker Compose: app + Transmission (+ optional `cloudflared`)
