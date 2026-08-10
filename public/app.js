const browser = document.getElementById("browser");
const playerPane = document.getElementById("player-pane");
const player = document.getElementById("player");
const nowPlaying = document.getElementById("now-playing");
const subSelect = document.getElementById("sub-select");
const speedSelect = document.getElementById("speed-select");
const seek = document.getElementById("seek");
const volume = document.getElementById("volume");
const btnBack = document.getElementById("btn-back");
const btnFwd = document.getElementById("btn-fwd");
const btnPlay = document.getElementById("btn-play");
const playIcon = document.getElementById("play-icon");
const btnFullscreen = document.getElementById("btn-fullscreen");
const btnClose = document.getElementById("btn-close");
const subtitleOverlay = document.getElementById("subtitle-overlay");

/** @type {{ path: string, entries: Array<{name:string,path:string,type:string}> }[]} */
let columns = [];
/** @type {(string|null)[]} */
let selected = [];

const REMUX_EXTS = new Set(["mkv", "mov", "avi", "ts", "m2ts", "wmv", "flv"]);
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const SEEK_MAX = 1000;
let seekDragging = false;

/** @type {ReturnType<typeof setInterval> | null} */
let hlsPoll = null;
let hlsKey = null;
let hlsPlaylist = null;
let hlsSegments = 0;

/** @type {string | null} */
let currentPath = null;
/** @type {Array<{id:string,label:string}>} */
let subtitleTracks = [];
/** @type {string} */
let activeSubId = "";
/** @type {Array<{start:number,end:number,text:string}>} */
let subtitleCues = [];

async function fetchList(relPath) {
  const url = `/api/list?path=${encodeURIComponent(relPath || "")}`;
  const res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("unauthorized");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `failed to list (${res.status})`);
  }
  return res.json();
}

const FOLDER_EMOJI = {
  filmi: "/icons/emoticons/movie-camera.gif",
  Serije: "/icons/emoticons/cd.gif",
  animejeki: "/icons/emoticons/crazy.gif",
};

function iconFor(type) {
  const img = document.createElement("img");
  img.className = "icon";
  img.src = type === "dir" ? "/icons/folder.gif" : "/icons/video.gif";
  img.alt = "";
  img.width = 20;
  img.height = 20;
  img.draggable = false;
  return img;
}

function folderEmoji(name) {
  const src = FOLDER_EMOJI[name];
  if (!src) return null;
  const img = document.createElement("img");
  img.className = "folder-emoji";
  img.src = src;
  img.alt = "";
  img.width = 15;
  img.height = 15;
  img.draggable = false;
  return img;
}

function render() {
  browser.innerHTML = "";
  columns.forEach((column, colIndex) => {
    const col = document.createElement("div");
    col.className = "column";
    col.dataset.depth = String(colIndex);

    if (column.entries.length) {
      const ul = document.createElement("ul");
      column.entries.forEach((entry) => {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "item";
        if (selected[colIndex] === entry.path) btn.classList.add("selected");
        btn.appendChild(iconFor(entry.type));
        const name = document.createElement("span");
        name.className = "item-name";
        name.textContent = entry.name;
        btn.appendChild(name);
        if (entry.type === "dir") {
          const emoji = folderEmoji(entry.name);
          if (emoji) btn.appendChild(emoji);
        }
        btn.addEventListener("click", () => onSelect(colIndex, entry));
        li.appendChild(btn);
        ul.appendChild(li);
      });
      col.appendChild(ul);
    }

    browser.appendChild(col);
  });

  const last = browser.lastElementChild;
  if (last) last.scrollIntoView({ inline: "end", block: "nearest", behavior: "smooth" });
}

async function onSelect(colIndex, entry) {
  selected = selected.slice(0, colIndex);
  selected[colIndex] = entry.path;
  columns = columns.slice(0, colIndex + 1);

  if (entry.type === "dir") {
    hidePlayer();
    const data = await fetchList(entry.path);
    columns.push({ path: entry.path, entries: data.entries });
    selected = selected.slice(0, colIndex + 1);
    render();
    return;
  }

  render();
  await playVideo(entry);
}

function stopHlsPoll() {
  if (hlsPoll) clearInterval(hlsPoll);
  hlsPoll = null;
  hlsKey = null;
  hlsPlaylist = null;
  hlsSegments = 0;
}

function parseVttTimestamp(ts) {
  const m = String(ts)
    .trim()
    .match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) return NaN;
  const h = Number(m[1] || 0);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const ms = Number((m[4] || "0").padEnd(3, "0"));
  return h * 3600 + min * 60 + sec + ms / 1000;
}

/** Parse WebVTT into cues for the overlay (Safari blocks native tracks on cross-origin video). */
function parseVtt(text) {
  const normalized = String(text)
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const blocks = normalized.split(/\n\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (!lines.length) continue;
    const head = lines[0];
    if (
      head.startsWith("WEBVTT") ||
      head.startsWith("NOTE") ||
      head.startsWith("STYLE") ||
      head.startsWith("REGION")
    ) {
      continue;
    }
    let i = 0;
    if (!lines[0].includes("-->") && lines.length > 1 && lines[1].includes("-->")) {
      i = 1;
    }
    const timing = lines[i];
    if (!timing || !timing.includes("-->")) continue;
    const [startRaw, endPart] = timing.split("-->");
    const endRaw = String(endPart || "")
      .trim()
      .split(/\s+/)[0];
    const start = parseVttTimestamp(String(startRaw || "").trim());
    const end = parseVttTimestamp(endRaw);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const cueText = lines
      .slice(i + 1)
      .join("\n")
      .replace(/<\/?[^>]+>/g, "")
      .trim();
    if (!cueText) continue;
    cues.push({ start, end, text: cueText });
  }
  return cues;
}

function clearSubtitles() {
  subtitleCues = [];
  if (subtitleOverlay) {
    subtitleOverlay.hidden = true;
    subtitleOverlay.textContent = "";
  }
  for (const track of player.querySelectorAll("track")) track.remove();
}

function syncSubtitleOverlay() {
  if (!subtitleOverlay) return;
  if (!subtitleCues.length) {
    subtitleOverlay.hidden = true;
    subtitleOverlay.textContent = "";
    return;
  }
  const t = player.currentTime;
  const parts = [];
  for (const cue of subtitleCues) {
    if (t >= cue.start && t < cue.end) parts.push(cue.text);
  }
  if (parts.length) {
    subtitleOverlay.textContent = parts.join("\n");
    subtitleOverlay.hidden = false;
  } else {
    subtitleOverlay.textContent = "";
    subtitleOverlay.hidden = true;
  }
}

function hidePlayer() {
  stopHlsPoll();
  clearSubtitles();
  currentPath = null;
  subtitleTracks = [];
  activeSubId = "";
  subSelect.innerHTML = '<option value="">izklop</option>';
  player.pause();
  player.removeAttribute("src");
  player.load();
  player.playbackRate = 1;
  speedSelect.value = "1";
  seek.value = "0";
  paintSeek(0);
  playerPane.classList.add("is-empty");
  nowPlaying.textContent = "";
  syncPlayButton();
}

function showPlayer() {
  playerPane.classList.remove("is-empty");
  syncPlayButton();
}

function syncPlayButton() {
  const paused = player.paused || !player.src;
  btnPlay.classList.toggle("is-paused", paused);
  playIcon.textContent = paused ? "▶" : "❚❚";
  btnPlay.title = paused ? "Predvajaj" : "Pavza";
  btnPlay.setAttribute("aria-label", paused ? "Predvajaj" : "Pavza");
}

function syncSeekBar() {
  if (seekDragging) return;
  const dur = player.duration;
  if (!Number.isFinite(dur) || dur <= 0) {
    seek.value = "0";
    paintSeek(0);
    return;
  }
  const ratio = player.currentTime / dur;
  seek.value = String(Math.round(ratio * SEEK_MAX));
  paintSeek(ratio);
}

function paintSeek(ratio) {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  seek.style.background = `linear-gradient(90deg, #6ec8f0 0%, #3aa8e0 ${pct}%, #d0d0d0 ${pct}%, #e8e8e8 100%)`;
}

function seekFromBar() {
  const dur = player.duration;
  if (!Number.isFinite(dur) || dur <= 0) return;
  const ratio = Number(seek.value) / SEEK_MAX;
  player.currentTime = ratio * dur;
  paintSeek(ratio);
}

function togglePlay() {
  if (playerPane.classList.contains("is-empty")) return;
  if (player.paused) player.play().catch(() => {});
  else player.pause();
}

function toggleFullscreen() {
  const stage = player.closest(".wmp-stage") || player;
  if (document.fullscreenElement) {
    document.exitFullscreen?.();
  } else if (stage.requestFullscreen) {
    stage.requestFullscreen();
  } else {
    player.webkitEnterFullscreen?.();
  }
}

function syncFullscreenButton() {
  const active = Boolean(document.fullscreenElement);
  btnFullscreen.classList.toggle("is-fullscreen", active);
  btnFullscreen.title = active ? "Exit fullscreen" : "Fullscreen";
  btnFullscreen.setAttribute("aria-label", active ? "Exit fullscreen" : "Fullscreen");
}

function populateSubSelect(tracks) {
  subtitleTracks = tracks;
  subSelect.innerHTML = "";
  const off = document.createElement("option");
  off.value = "";
  off.textContent = tracks.length ? "izklop" : "ni podnapisov";
  subSelect.appendChild(off);
  for (const track of tracks) {
    const opt = document.createElement("option");
    opt.value = track.id;
    opt.textContent = track.label;
    subSelect.appendChild(opt);
  }
  if (activeSubId && tracks.some((t) => t.id === activeSubId)) {
    subSelect.value = activeSubId;
  } else {
    activeSubId = "";
    subSelect.value = "";
  }
}

async function loadSubtitlesFor(path) {
  try {
    const res = await fetch(`/api/subtitles?path=${encodeURIComponent(path)}`, {
      credentials: "same-origin",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "subtitle list failed");
    populateSubSelect(body.tracks || []);
    if (activeSubId) await applySubtitle(activeSubId);
  } catch (err) {
    populateSubSelect([]);
    console.warn(err);
  }
}

async function applySubtitle(id) {
  activeSubId = id || "";
  clearSubtitles();
  if (!id || !currentPath) return;

  const res = await fetch(
    `/api/subtitles/vtt?path=${encodeURIComponent(currentPath)}&id=${encodeURIComponent(id)}`,
    { credentials: "same-origin" }
  );
  if (!res.ok) {
    console.warn("subtitle fetch failed", res.status);
    return;
  }
  const text = await res.text();
  subtitleCues = parseVtt(text);
  syncSubtitleOverlay();
}

function loadPlaylist(url, { resumeAt = null, autoplay = true } = {}) {
  return new Promise((resolve) => {
    const onMeta = async () => {
      if (resumeAt != null && Number.isFinite(resumeAt)) {
        try {
          player.currentTime = resumeAt;
        } catch {
          /* ignore */
        }
      }
      if (activeSubId) await applySubtitle(activeSubId);
      if (autoplay) player.play().catch(() => {});
      resolve();
    };
    player.addEventListener("loadedmetadata", onMeta, { once: true });
    player.src = url;
    player.load();
  });
}

function startHlsPoll(key, playlist, segments = 0) {
  if (hlsPoll) clearInterval(hlsPoll);
  hlsKey = key;
  hlsPlaylist = playlist;
  hlsSegments = segments;
  hlsPoll = setInterval(async () => {
    if (!hlsKey) return;
    try {
      const res = await fetch(`/api/hls/${hlsKey}/status`, { credentials: "same-origin" });
      if (!res.ok) return;
      const status = await res.json();
      if (status.segments > hlsSegments) {
        const resumeAt = player.currentTime || 0;
        const wasPaused = player.paused;
        hlsSegments = status.segments;
        await loadPlaylist(`${hlsPlaylist}?v=${hlsSegments}`, {
          resumeAt,
          autoplay: !wasPaused,
        });
      }
      if (status.done) {
        if (hlsPoll) clearInterval(hlsPoll);
        hlsPoll = null;
      }
    } catch {
      /* ignore transient errors */
    }
  }, 5000);
}

async function playVideo(entry) {
  const ext = entry.name.split(".").pop()?.toLowerCase() || "";
  const remux = REMUX_EXTS.has(ext);
  currentPath = entry.path;
  activeSubId = "";
  nowPlaying.textContent = entry.path;
  showPlayer();
  stopHlsPoll();
  clearSubtitles();
  populateSubSelect([]);
  player.playbackRate = Number(speedSelect.value) || 1;

  const subsPromise = loadSubtitlesFor(entry.path);

  if (!remux) {
    player.removeAttribute("crossorigin");
    player.src = `/api/stream?path=${encodeURIComponent(entry.path)}`;
    player.play().catch(() => {});
    await subsPromise;
    if (activeSubId) await applySubtitle(activeSubId);
    else if (subSelect.value) await applySubtitle(subSelect.value);
    return;
  }

  try {
    player.removeAttribute("crossorigin");
    const res = await fetch(`/api/hls/start?path=${encodeURIComponent(entry.path)}`, {
      credentials: "same-origin",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "conversion failed");

    hlsKey = body.key;
    hlsPlaylist = body.playlist;
    hlsSegments = body.segments || 0;

    if (!body.done) {
      startHlsPoll(body.key, body.playlist, body.segments || 0);
    }

    await loadPlaylist(`${body.playlist}?v=${hlsSegments}`);
    await subsPromise;
    if (activeSubId) await applySubtitle(activeSubId);
  } catch (err) {
    console.error(err.message || "conversion failed");
    player.removeAttribute("src");
    player.load();
  }
}

function seekBy(delta) {
  if (!Number.isFinite(player.duration) && !player.currentTime) return;
  player.currentTime = Math.max(0, (player.currentTime || 0) + delta);
}

function bumpSpeed(dir) {
  const current = Number(speedSelect.value) || 1;
  let idx = SPEEDS.indexOf(current);
  if (idx === -1) idx = SPEEDS.indexOf(1);
  idx = Math.min(SPEEDS.length - 1, Math.max(0, idx + dir));
  speedSelect.value = String(SPEEDS[idx]);
  player.playbackRate = SPEEDS[idx];
}

function cycleSubtitles() {
  const options = [...subSelect.options].map((o) => o.value);
  if (options.length <= 1) return;
  const idx = options.indexOf(subSelect.value);
  const next = options[(idx + 1) % options.length];
  subSelect.value = next;
  applySubtitle(next);
}

subSelect.addEventListener("change", () => {
  applySubtitle(subSelect.value);
});

speedSelect.addEventListener("change", () => {
  player.playbackRate = Number(speedSelect.value) || 1;
});

btnBack.addEventListener("click", () => seekBy(-10));
btnFwd.addEventListener("click", () => seekBy(10));
btnPlay.addEventListener("click", () => togglePlay());
btnFullscreen.addEventListener("click", () => toggleFullscreen());
btnClose.addEventListener("click", () => hidePlayer());
document.addEventListener("fullscreenchange", syncFullscreenButton);
syncFullscreenButton();

seek.addEventListener("pointerdown", () => {
  seekDragging = true;
});
seek.addEventListener("pointerup", () => {
  seekDragging = false;
  seekFromBar();
});
seek.addEventListener("input", () => {
  if (seekDragging) seekFromBar();
});
seek.addEventListener("change", () => {
  seekDragging = false;
  seekFromBar();
});

volume.addEventListener("input", () => {
  player.volume = Number(volume.value);
});

player.addEventListener("play", syncPlayButton);
player.addEventListener("pause", syncPlayButton);
player.addEventListener("ended", syncPlayButton);
player.addEventListener("timeupdate", () => {
  syncSeekBar();
  syncSubtitleOverlay();
});
player.addEventListener("seeked", syncSubtitleOverlay);
player.addEventListener("loadedmetadata", syncSeekBar);
player.addEventListener("durationchange", syncSeekBar);
player.addEventListener("click", () => togglePlay());

document.addEventListener("keydown", (e) => {
  if (playerPane.classList.contains("is-empty")) return;
  const tag = (e.target && e.target.tagName) || "";
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;

  switch (e.key) {
    case "Escape":
      e.preventDefault();
      hidePlayer();
      break;
    case " ":
      e.preventDefault();
      togglePlay();
      break;
    case "ArrowLeft":
      e.preventDefault();
      seekBy(e.shiftKey ? -30 : -10);
      break;
    case "ArrowRight":
      e.preventDefault();
      seekBy(e.shiftKey ? 30 : 10);
      break;
    case "[":
      e.preventDefault();
      bumpSpeed(-1);
      break;
    case "]":
      e.preventDefault();
      bumpSpeed(1);
      break;
    case "c":
    case "C":
      e.preventDefault();
      cycleSubtitles();
      break;
    case "f":
    case "F":
      e.preventDefault();
      toggleFullscreen();
      break;
    default:
      break;
  }
});

async function boot() {
  browser.innerHTML = `<div class="empty">nalagam…</div>`;
  const root = await fetchList("");
  columns = [{ path: "", entries: root.entries }];
  selected = [];
  player.volume = Number(volume.value);
  syncPlayButton();
  if (!root.entries?.length) {
    browser.innerHTML =
      `<div class="empty">prazno — preveri R2 spremenljivke na Railway (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET)</div>`;
    return;
  }
  render();
}

boot().catch((err) => {
  browser.innerHTML = `<div class="empty">napaka: ${err.message}</div>`;
});
