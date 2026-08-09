const { spawn, execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");

const NATIVE_EXTS = new Set([".mp4", ".m4v", ".webm", ".ogg", ".ogv"]);
const REMUX_EXTS = new Set([".mkv", ".mov", ".avi", ".ts", ".m2ts", ".wmv", ".flv"]);
const SEGMENT_DURATION = 4;

const CACHE_ROOT = path.resolve(
  process.env.TRANSCODE_CACHE || path.join(os.tmpdir(), "lizziestream-hls")
);

/** @type {Map<string, { proc: import('child_process').ChildProcess, dir: string, filePath: string }>} */
const sessions = new Map();

let videoEncoder = null;

function needsRemux(filePath) {
  return REMUX_EXTS.has(path.extname(filePath).toLowerCase());
}

function isNativePlayable(filePath) {
  return NATIVE_EXTS.has(path.extname(filePath).toLowerCase());
}

function ensureCacheRoot() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
}

function cacheKeyFor(filePath) {
  const stat = fs.statSync(filePath);
  return crypto
    .createHash("sha1")
    .update(`${filePath}|${stat.size}|${stat.mtimeMs}`)
    .digest("hex")
    .slice(0, 16);
}

function donePath(dir) {
  return path.join(dir, ".done");
}

function isDone(dir) {
  return fs.existsSync(donePath(dir));
}

function markDone(dir) {
  try {
    fs.writeFileSync(donePath(dir), String(Date.now()));
  } catch {
    /* ignore */
  }
}

function detectVideoEncoder() {
  if (videoEncoder) return videoEncoder;
  try {
    const help = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
    });
    if (help.includes("h264_videotoolbox")) {
      videoEncoder = "h264_videotoolbox";
    } else {
      videoEncoder = "libx264";
    }
  } catch {
    videoEncoder = "libx264";
  }
  return videoEncoder;
}

function runFfprobe(filePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_streams", filePath],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => {
      out += chunk;
    });
    proc.stderr.on("data", (chunk) => {
      err += chunk;
    });
    proc.on("error", (e) => reject(e));
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(err.trim() || `ffprobe exited ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function buildHlsArgs(filePath, outDir, probe, resumeSec = 0) {
  const streams = probe.streams || [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const encoder = detectVideoEncoder();
  const playlist = path.join(outDir, "index.m3u8");
  const segmentPattern = path.join(outDir, "seg%05d.ts");

  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  if (resumeSec > 0) {
    args.push("-ss", String(resumeSec));
  }
  args.push("-i", filePath);

  if (video) args.push("-map", `0:${video.index}`);
  if (audio) args.push("-map", `0:${audio.index}`);

  if (video) {
    const codec = String(video.codec_name || "").toLowerCase();
    if (codec === "h264") {
      // Remux into MPEG-TS for HLS — no re-encode.
      args.push("-c:v", "copy", "-bsf:v", "h264_mp4toannexb");
    } else if (encoder === "h264_videotoolbox") {
      args.push("-c:v", "h264_videotoolbox", "-b:v", "5M", "-allow_sw", "1");
    } else {
      args.push(
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "22",
        "-pix_fmt",
        "yuv420p"
      );
    }
  }

  if (audio) {
    const codec = String(audio.codec_name || "").toLowerCase();
    if (codec === "aac") {
      args.push("-c:a", "copy");
    } else {
      args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k");
    }
  } else {
    args.push("-an");
  }

  const hlsFlags =
    resumeSec > 0
      ? "independent_segments+append_list+omit_endlist"
      : "independent_segments+omit_endlist";

  // ffmpeg keeps an internal growing playlist; we rewrite it as VOD when serving
  // so Safari shows a normal scrubber instead of live/broadcast mode.
  args.push(
    "-sn",
    "-f",
    "hls",
    "-hls_time",
    String(SEGMENT_DURATION),
    "-hls_list_size",
    "0",
    "-hls_flags",
    hlsFlags,
    "-hls_segment_filename",
    segmentPattern,
    playlist
  );

  if (resumeSec > 0) {
    const nextIndex = Math.floor(resumeSec / SEGMENT_DURATION);
    args.splice(args.indexOf("-hls_flags"), 0, "-start_number", String(nextIndex));
  }

  return args;
}

function parseFfmpegPlaylist(playlistPath) {
  if (!fs.existsSync(playlistPath)) return [];
  const text = fs.readFileSync(playlistPath, "utf8");
  const lines = text.split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith("#EXTINF:")) continue;
    const duration = parseFloat(line.slice(8));
    const name = lines[i + 1];
    if (!name || name.startsWith("#")) continue;
    entries.push({
      name: name.trim(),
      duration: Number.isFinite(duration) ? duration : SEGMENT_DURATION,
    });
  }
  return entries;
}

function sessionActive(key) {
  const existing = sessions.get(key);
  return Boolean(existing && existing.proc && !existing.proc.killed);
}

function buildSeekablePlaylist(dir, key) {
  let entries = parseFfmpegPlaylist(path.join(dir, "index.m3u8"));

  // While encoding, drop the last segment — it may still be open/incomplete.
  if (sessionActive(key) && entries.length > 1) {
    entries = entries.slice(0, -1);
  }

  if (!entries.length) {
    const segs = fs
      .readdirSync(dir)
      .filter((name) => /^seg\d+\.ts$/.test(name))
      .sort();
    const usable = sessionActive(key) && segs.length > 1 ? segs.slice(0, -1) : segs;
    entries = usable.map((name) => ({ name, duration: SEGMENT_DURATION }));
  }

  const target = Math.max(
    1,
    Math.ceil(Math.max(SEGMENT_DURATION, ...entries.map((e) => e.duration)))
  );

  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${target}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];

  for (const entry of entries) {
    lines.push(`#EXTINF:${entry.duration.toFixed(3)},`);
    lines.push(entry.name);
  }

  lines.push("#EXT-X-ENDLIST");
  lines.push("");
  return {
    body: lines.join("\n"),
    segments: entries.length,
    done: isDone(dir) && !sessionActive(key),
  };
}

function playlistHasSegments(dir) {
  return parseFfmpegPlaylist(path.join(dir, "index.m3u8")).length > 0;
}

function waitForPlaylist(dir, timeoutMs = 90000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (playlistHasSegments(dir)) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error("timed out waiting for first video segment"));
        return;
      }
      setTimeout(tick, 250);
    };
    tick();
  });
}

async function ensureHlsSession(filePath) {
  ensureCacheRoot();
  const key = cacheKeyFor(filePath);
  const dir = path.join(CACHE_ROOT, key);
  const playlist = path.join(dir, "index.m3u8");

  const existing = sessions.get(key);
  if (existing && existing.proc && !existing.proc.killed) {
    if (!playlistHasSegments(dir)) await waitForPlaylist(dir);
    return { key, dir, playlist };
  }

  if (isDone(dir) && playlistHasSegments(dir)) {
    return { key, dir, playlist };
  }

  fs.mkdirSync(dir, { recursive: true });
  const probe = await runFfprobe(filePath);
  const existingEntries = parseFfmpegPlaylist(playlist);
  const resumeSec =
    existingEntries.length > 0 ? existingEntries.length * SEGMENT_DURATION : 0;

  const video = (probe.streams || []).find((s) => s.codec_type === "video");
  const mode =
    video && String(video.codec_name || "").toLowerCase() === "h264"
      ? "copy"
      : detectVideoEncoder();
  const args = buildHlsArgs(filePath, dir, probe, resumeSec);

  console.log(
    `[hls] starting ${path.basename(filePath)} → ${key} (${mode})${
      resumeSec ? ` resume@${resumeSec}s` : ""
    }`
  );

  const ff = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  ff.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 8000) stderr = stderr.slice(-4000);
  });
  ff.on("error", (err) => {
    console.error("[hls] ffmpeg spawn error", err.message);
  });
  ff.on("close", (code) => {
    sessions.delete(key);
    if (code === 0) {
      markDone(dir);
      console.log(`[hls] finished ${key}`);
    } else {
      console.error(`[hls] ffmpeg exited ${code}: ${stderr.trim()}`);
      try {
        fs.writeFileSync(path.join(dir, "error.txt"), stderr.trim() || `exit ${code}`);
      } catch {
        /* ignore */
      }
    }
  });

  sessions.set(key, { proc: ff, dir, filePath });

  try {
    if (!playlistHasSegments(dir)) await waitForPlaylist(dir);
  } catch (err) {
    if (!ff.killed) ff.kill("SIGKILL");
    sessions.delete(key);
    const detail = stderr.trim();
    throw new Error(detail || err.message);
  }

  return { key, dir, playlist };
}

function resolveHlsFile(key, name) {
  if (!/^[a-f0-9]{16}$/.test(key)) throw new Error("bad key");
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error("bad name");
  const dir = path.join(CACHE_ROOT, key);
  const absolute = path.resolve(dir, name);
  if (!absolute.startsWith(dir + path.sep) && absolute !== dir) {
    throw new Error("path escapes cache");
  }
  return absolute;
}

function getHlsStatus(key) {
  const dir = path.join(CACHE_ROOT, key);
  if (!fs.existsSync(dir)) throw new Error("not found");
  const built = buildSeekablePlaylist(dir, key);
  return {
    key,
    segments: built.segments,
    done: built.done,
    duration: built.segments * SEGMENT_DURATION,
  };
}

module.exports = {
  needsRemux,
  isNativePlayable,
  ensureHlsSession,
  resolveHlsFile,
  buildSeekablePlaylist,
  getHlsStatus,
  cacheKeyFor,
  CACHE_ROOT,
};
