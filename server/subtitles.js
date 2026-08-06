const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");

const SUB_EXTS = new Set([".vtt", ".srt", ".ass", ".ssa", ".sub"]);
const CACHE_ROOT = path.resolve(
  process.env.SUBTITLE_CACHE || path.join(os.tmpdir(), "lizziestream-subs")
);

function ensureCache() {
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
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
    proc.stdout.on("data", (c) => {
      out += c;
    });
    proc.stderr.on("data", (c) => {
      err += c;
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error(err.trim() || `ffprobe ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function labelForStream(stream, index) {
  const tags = stream.tags || {};
  const lang = tags.language || tags.LANGUAGE || "";
  const title = tags.title || tags.TITLE || "";
  const parts = [];
  if (lang && lang !== "und") parts.push(lang);
  if (title) parts.push(title);
  if (!parts.length) parts.push(`track ${index + 1}`);
  if (stream.codec_name) parts.push(`(${stream.codec_name})`);
  return parts.join(" — ");
}

function findSidecarSubs(videoPath) {
  const dir = path.dirname(videoPath);
  const base = path.basename(videoPath, path.extname(videoPath));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }

  return names
    .filter((name) => {
      const ext = path.extname(name).toLowerCase();
      if (!SUB_EXTS.has(ext)) return false;
      const stem = path.basename(name, ext);
      return stem === base || stem.startsWith(`${base}.`);
    })
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
    .map((name, i) => {
      const ext = path.extname(name).toLowerCase();
      const stem = path.basename(name, ext);
      let label = "sidecar";
      if (stem.startsWith(`${base}.`)) {
        label = stem.slice(base.length + 1) || ext.slice(1);
      } else {
        label = ext.slice(1);
      }
      return {
        id: `file:${name}`,
        kind: "file",
        name,
        label: `${label} (${ext.slice(1)})`,
        path: path.join(dir, name),
        index: i,
      };
    });
}

async function listSubtitles(videoPath) {
  const sidecars = findSidecarSubs(videoPath);
  let embedded = [];
  try {
    const probe = await runFfprobe(videoPath);
    embedded = (probe.streams || [])
      .filter((s) => s.codec_type === "subtitle")
      .map((stream, i) => ({
        id: `emb:${stream.index}`,
        kind: "embedded",
        streamIndex: stream.index,
        codec: stream.codec_name,
        label: labelForStream(stream, i),
      }));
  } catch {
    /* no ffprobe / unreadable — still return sidecars */
  }
  return [...sidecars, ...embedded];
}

function cacheKey(parts) {
  return crypto.createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 20);
}

function srtToVtt(srt) {
  let body = srt.replace(/\r+/g, "").trim();
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1);
  body = body.replace(/(\d+:\d+:\d+),(\d+)/g, "$1.$2");
  return `WEBVTT\n\n${body}\n`;
}

function extractWithFfmpeg(args, outFile) {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    ff.stderr.on("data", (c) => {
      err += c;
    });
    ff.on("error", reject);
    ff.on("close", (code) => {
      if (code !== 0 || !fs.existsSync(outFile) || fs.statSync(outFile).size === 0) {
        reject(new Error(err.trim() || `ffmpeg subtitle extract failed (${code})`));
        return;
      }
      resolve(outFile);
    });
  });
}

async function materializeVtt(videoPath, track) {
  ensureCache();
  const stat = fs.statSync(videoPath);
  const key = cacheKey([
    videoPath,
    String(stat.mtimeMs),
    String(stat.size),
    track.id,
  ]);
  const outFile = path.join(CACHE_ROOT, `${key}.vtt`);
  if (fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
    return outFile;
  }

  if (track.kind === "file") {
    const ext = path.extname(track.path).toLowerCase();
    if (ext === ".vtt") {
      fs.copyFileSync(track.path, outFile);
      return outFile;
    }
    if (ext === ".srt") {
      const text = fs.readFileSync(track.path, "utf8");
      fs.writeFileSync(outFile, srtToVtt(text));
      return outFile;
    }
    await extractWithFfmpeg(
      ["-hide_banner", "-loglevel", "error", "-y", "-i", track.path, outFile],
      outFile
    );
    return outFile;
  }

  // embedded
  await extractWithFfmpeg(
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      videoPath,
      "-map",
      `0:${track.streamIndex}`,
      outFile,
    ],
    outFile
  );
  return outFile;
}

module.exports = {
  listSubtitles,
  materializeVtt,
  findSidecarSubs,
};
