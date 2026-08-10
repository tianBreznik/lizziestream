const { spawn, execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");

const REMUX_EXTS = new Set([".mkv", ".mov", ".m2ts", ".ts"]);
const TEXT_SUB_CODECS = new Set([
  "subrip",
  "srt",
  "ass",
  "ssa",
  "webvtt",
  "mov_text",
  "text",
]);

/** @type {string | null} */
let videoEncoder = null;

function remuxEnabled() {
  return process.env.REMUX_TO_MP4 !== "false";
}

function deleteSourceEnabled() {
  return process.env.REMUX_DELETE_SOURCE === "true";
}

function isRemuxSource(filePath) {
  return REMUX_EXTS.has(path.extname(filePath).toLowerCase());
}

function mp4SiblingPath(filePath) {
  const ext = path.extname(filePath);
  return filePath.slice(0, -ext.length) + ".mp4";
}

function mp4SiblingRel(relPath) {
  const ext = path.extname(relPath);
  return relPath.slice(0, -ext.length) + ".mp4";
}

function detectVideoEncoder() {
  if (videoEncoder) return videoEncoder;
  try {
    const help = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
    });
    videoEncoder = help.includes("h264_videotoolbox")
      ? "h264_videotoolbox"
      : "libx264";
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
    proc.on("error", reject);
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

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    proc.stderr.on("data", (chunk) => {
      err += chunk.toString();
      if (err.length > 8000) err = err.slice(-4000);
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `ffmpeg exited ${code}`));
    });
  });
}

function planRemux(probe) {
  const streams = probe.streams || [];
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  if (!video) return { ok: false, reason: "no video stream" };

  const vcodec = String(video.codec_name || "").toLowerCase();
  const copyVideo = vcodec === "h264";
  const acodec = audio ? String(audio.codec_name || "").toLowerCase() : null;
  const copyAudio = !audio || acodec === "aac";

  return {
    ok: true,
    copyVideo,
    vcodec,
    videoIndex: video.index,
    audioIndex: audio ? audio.index : null,
    copyAudio,
    subtitleStreams: streams.filter(
      (s) =>
        s.codec_type === "subtitle" &&
        TEXT_SUB_CODECS.has(String(s.codec_name || "").toLowerCase())
    ),
  };
}

async function extractTextSubs(inputPath, outputBase, subtitleStreams) {
  const written = [];
  const usedSuffixes = new Set();
  for (let i = 0; i < subtitleStreams.length; i++) {
    const stream = subtitleStreams[i];
    const tags = stream.tags || {};
    const lang = String(tags.language || tags.LANGUAGE || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    let suffix = lang || String(i + 1);
    if (usedSuffixes.has(suffix)) suffix = `${suffix}-${i + 1}`;
    usedSuffixes.add(suffix);
    const outPath = `${outputBase}.${suffix}.vtt`;
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
      written.push(outPath);
      continue;
    }
    const tmp = `${outPath}.partial.vtt`;
    try {
      await runFfmpeg([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        inputPath,
        "-map",
        `0:${stream.index}`,
        "-f",
        "webvtt",
        tmp,
      ]);
      fs.renameSync(tmp, outPath);
      written.push(outPath);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      console.warn(
        `[remux] subtitle extract failed for ${path.basename(inputPath)} #${stream.index}:`,
        err.message || err
      );
    }
  }
  return written;
}

/**
 * Produce a Safari-friendly MP4: stream-copy H.264, otherwise re-encode to H.264.
 * Returns skipped when an MP4 sibling already exists.
 */
async function remuxToMp4(inputPath) {
  if (!isRemuxSource(inputPath)) {
    return { skipped: true, reason: "not a remux source" };
  }

  const outPath = mp4SiblingPath(inputPath);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
    return { skipped: true, reason: "mp4 already exists", outPath };
  }

  const probe = await runFfprobe(inputPath);
  const plan = planRemux(probe);
  if (!plan.ok) {
    return { skipped: true, reason: plan.reason };
  }

  // Keep a real .mp4 suffix so ffmpeg picks the mp4 muxer.
  const tmpPath = `${outPath}.partial.mp4`;
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    inputPath,
    "-map",
    `0:${plan.videoIndex}`,
  ];
  if (plan.audioIndex != null) {
    args.push("-map", `0:${plan.audioIndex}`);
  }

  if (plan.copyVideo) {
    args.push("-c:v", "copy");
  } else {
    const encoder = detectVideoEncoder();
    // Prefer hardware encode, but fall back to libx264 for 10-bit HEVC / VT failures.
    if (encoder === "h264_videotoolbox") {
      args.push(
        "-c:v",
        "h264_videotoolbox",
        "-b:v",
        "5M",
        "-allow_sw",
        "1",
        "-pix_fmt",
        "yuv420p"
      );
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
    args.push("-tag:v", "avc1");
  }

  if (plan.audioIndex != null) {
    if (plan.copyAudio) args.push("-c:a", "copy");
    else args.push("-c:a", "aac", "-ac", "2", "-b:a", "192k");
  } else {
    args.push("-an");
  }
  args.push("-sn", "-movflags", "+faststart", tmpPath);

  const mode = plan.copyVideo
    ? plan.copyAudio
      ? "copy"
      : "audio→aac"
    : `video ${plan.vcodec}→h264` + (plan.copyAudio ? "" : ", audio→aac");
  console.log(
    `[remux] ${path.basename(inputPath)} → ${path.basename(outPath)} (${mode})`
  );
  try {
    await runFfmpeg(args);
  } catch (err) {
    if (plan.copyVideo || !args.includes("h264_videotoolbox")) throw err;
    console.warn(
      `[remux] videotoolbox failed, falling back to libx264:`,
      err.message || err
    );
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    const fallback = args.map((a) => a);
    const vi = fallback.indexOf("h264_videotoolbox");
    // Replace videotoolbox block: encoder + -b:v 5M -allow_sw 1
    fallback.splice(vi, 1, "libx264");
    const bi = fallback.indexOf("-b:v");
    if (bi !== -1) fallback.splice(bi, 2); // -b:v 5M
    const ai = fallback.indexOf("-allow_sw");
    if (ai !== -1) fallback.splice(ai, 2); // -allow_sw 1
    const pi = fallback.indexOf("-pix_fmt");
    if (pi === -1) {
      fallback.splice(fallback.indexOf("-tag:v"), 0, "-pix_fmt", "yuv420p");
    }
    const insertAt = fallback.indexOf("libx264") + 1;
    fallback.splice(insertAt, 0, "-preset", "veryfast", "-crf", "22");
    await runFfmpeg(fallback);
  }
  fs.renameSync(tmpPath, outPath);

  const outputBase = outPath.slice(0, -path.extname(outPath).length);
  const subs = await extractTextSubs(inputPath, outputBase, plan.subtitleStreams);

  if (deleteSourceEnabled()) {
    try {
      fs.unlinkSync(inputPath);
      console.log(`[remux] deleted source ${path.basename(inputPath)}`);
    } catch (err) {
      console.warn(`[remux] could not delete source:`, err.message || err);
    }
  }

  return {
    skipped: false,
    outPath,
    deletedSource: deleteSourceEnabled(),
    subtitles: subs,
    reencoded: !plan.copyVideo,
  };
}

module.exports = {
  remuxEnabled,
  deleteSourceEnabled,
  isRemuxSource,
  mp4SiblingPath,
  mp4SiblingRel,
  remuxToMp4,
  planRemux,
  runFfprobe,
};
