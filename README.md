# lizziestream

A tiny private file browser + video player. Drop folders of videos into `media/` on your machine; she opens a password-gated site and browses them in a Finder-style column view.

## Quick start (Docker)

```bash
cp .env.example .env
# set PASSWORD=something-secret

docker compose up -d --build
```

Open http://localhost:3000 and enter the PIN from `.env` (`PIN=...`).

Put videos here:

```text
media/
  Filmi/
  Serije/
    Neaka serija/
      S01E01.mp4
  Ostalo/
```

The site mirrors that tree. No library scan, no metadata — just folders and files.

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
- Static minimal UI (white background, column browser)
- Docker Compose (+ optional `cloudflared` service)
