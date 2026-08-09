#!/usr/bin/with-contenv bash
# Ensure Transmission picks up the watch folder + download paths on every start.
# Runs via linuxserver /custom-cont-init.d before the daemon launches.

set -euo pipefail

SETTINGS=/config/settings.json

# Defaults are created by the image on first boot; wait briefly if needed.
for _ in $(seq 1 30); do
  if [[ -f "$SETTINGS" ]]; then
    break
  fi
  sleep 0.2
done

if [[ ! -f "$SETTINGS" ]]; then
  echo "[lizziestream] settings.json not ready yet; watch folder will use image defaults"
  exit 0
fi

python3 - <<'PY'
import json
from pathlib import Path

path = Path("/config/settings.json")
data = json.loads(path.read_text())
data["download-dir"] = "/downloads/complete/animejeki"
data["incomplete-dir"] = "/downloads/incomplete"
data["incomplete-dir-enabled"] = True
data["watch-dir"] = "/watch"
data["watch-dir-enabled"] = True
# Poll instead of inotify — Docker Desktop bind mounts on macOS don't
# deliver filesystem events into the Linux VM, so new .torrents were ignored
# until the daemon restarted.
data["watch-dir-force-generic"] = True
data["start-added-torrents"] = True
data["trash-original-torrent-files"] = False
# Allow WebUI from host / LAN without fighting rpc-whitelist
data["rpc-whitelist-enabled"] = False
data["rpc-host-whitelist-enabled"] = False
path.write_text(json.dumps(data, indent=2) + "\n")
print("[lizziestream] Transmission watch-dir enabled → /watch → /downloads/complete/animejeki")
PY
