const browser = document.getElementById("browser");
const playerPane = document.getElementById("player-pane");
const player = document.getElementById("player");
const nowPlaying = document.getElementById("now-playing");
const playerHint = document.getElementById("player-hint");
const subSelect = document.getElementById("sub-select");
const speedSelect = document.getElementById("speed-select");
const btnBack = document.getElementById("btn-back");
const btnFwd = document.getElementById("btn-fwd");
const btnFullscreen = document.getElementById("btn-fullscreen");
const btnClose = document.getElementById("btn-close");

/** @type {{ path: string, entries: Array<{name:string,path:string,type:string}> }[]} */
let columns = [];
/** @type {(string|null)[]} */
let selected = [];

const REMUX_EXTS = new Set(["mkv", "mov", "avi", "ts", "m2ts", "wmv", "flv"]);
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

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

async function fetchList(relPath) {
  const url = `/api/list?path=${encodeURIComponent(relPath || "")}`;
  const res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("unauthorized");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || "failed to list");
  }
  return res.json();
}

const FOLDER_EMOJI = {
  Filmi: "/icons/emoticons/movie-camera.gif",
  Serije: "/icons/emoticons/cd.gif",
  Ostalo: "/icons/emoticons/crazy.gif",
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

function clearTextTracks() {
  const tracks = [...player.querySelectorAll("track")];
  for (const track of tracks) track.remove();
  const list = player.textTracks;
  for (let i = 0; i < list.length; i++) {
    list[i].mode = "disabled";
  }
}

function hidePlayer() {
  stopHlsPoll();
  clearTextTracks();
  currentPath = null;
  subtitleTracks = [];
  activeSubId = "";
  subSelect.innerHTML = '<option value="">off</option>';
  player.pause();
  player.removeAttribute("src");
  player.load();
  player.playbackRate = 1;
  speedSelect.value = "1";
  playerPane.classList.add("is-empty");
  nowPlaying.textContent = "";
  playerHint.hidden = true;
}

function showPlayer() {
  playerPane.classList.remove("is-empty");
}

function setHint(text) {
  if (!text) {
    playerHint.hidden = true;
    playerHint.textContent = "";
    return;
  }
  playerHint.hidden = false;
  playerHint.textContent = text;
}

function populateSubSelect(tracks) {
  subtitleTracks = tracks;
  subSelect.innerHTML = "";
  const off = document.createElement("option");
  off.value = "";
  off.textContent = tracks.length ? "off" : "none found";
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
  clearTextTracks();
  if (!id || !currentPath) return;

  const trackEl = document.createElement("track");
  trackEl.kind = "subtitles";
  trackEl.label = subtitleTracks.find((t) => t.id === id)?.label || "subtitles";
  trackEl.srclang = "en";
  trackEl.default = true;
  trackEl.src = `/api/subtitles/vtt?path=${encodeURIComponent(currentPath)}&id=${encodeURIComponent(id)}`;
  player.appendChild(trackEl);

  const enable = () => {
    const list = player.textTracks;
    for (let i = 0; i < list.length; i++) {
      list[i].mode = i === list.length - 1 ? "showing" : "disabled";
    }
  };
  trackEl.addEventListener("load", enable);
  // Safari sometimes needs a tick after append
  setTimeout(enable, 100);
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
        setHint("pretvoril — lahko skačeš po videu 🥺");
        if (hlsPoll) clearInterval(hlsPoll);
        hlsPoll = null;
        return;
      }
      const mins = Math.round(status.duration / 60);
      setHint(
        mins < 1
          ? "fejst hitim in se trudim 🥺🥺🥺 malo se..."
          : `pretvoril ${mins} minut, fejst hitim in se trudim 🥺🥺🥺 malo se...`
      );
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
  clearTextTracks();
  populateSubSelect([]);
  player.playbackRate = Number(speedSelect.value) || 1;

  const subsPromise = loadSubtitlesFor(entry.path);

  if (!remux) {
    setHint("");
    player.src = `/api/stream?path=${encodeURIComponent(entry.path)}`;
    player.play().catch(() => {});
    await subsPromise;
    return;
  }

  setHint("fejst hitim in se trudim 🥺🥺🥺 malo se...");
  try {
    const res = await fetch(`/api/hls/start?path=${encodeURIComponent(entry.path)}`, {
      credentials: "same-origin",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "conversion failed");

    hlsKey = body.key;
    hlsPlaylist = body.playlist;
    hlsSegments = body.segments || 0;

    if (body.done) {
      setHint("pretvoril — lahko skačeš po videu 🥺");
    } else {
      const mins = Math.round(((body.segments || 0) * 4) / 60);
      setHint(
        mins < 1
          ? "fejst hitim in se trudim 🥺🥺🥺 malo se..."
          : `pretvoril ${mins} minut, fejst hitim in se trudim 🥺🥺🥺 malo se...`
      );
      startHlsPoll(body.key, body.playlist, body.segments || 0);
    }

    await loadPlaylist(`${body.playlist}?v=${hlsSegments}`);
    await subsPromise;
  } catch (err) {
    setHint(err.message || "conversion failed");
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
btnClose.addEventListener("click", () => hidePlayer());
btnFullscreen.addEventListener("click", () => {
  if (document.fullscreenElement) {
    document.exitFullscreen?.();
  } else {
    (player.requestFullscreen || player.webkitEnterFullscreen)?.call(player);
  }
});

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
      if (player.paused) player.play().catch(() => {});
      else player.pause();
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
      btnFullscreen.click();
      break;
    default:
      break;
  }
});

player.addEventListener("error", () => {
  if (!playerPane.classList.contains("is-empty") && player.src) {
    setHint("playback failed — try refreshing, or convert the file to mp4.");
  }
});

async function boot() {
  const root = await fetchList("");
  columns = [{ path: "", entries: root.entries }];
  selected = [];
  render();
}

boot().catch((err) => {
  browser.innerHTML = `<div class="empty">${err.message}</div>`;
});
