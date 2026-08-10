const express = require("express");
const cookieParser = require("cookie-parser");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { listDirectory, resolveMediaPath, isVideo, isInsideMedia } = require("./media");
const { r2Enabled, createR2Store } = require("./r2");
const { startR2Sync } = require("./r2-sync");
const {
  needsRemux,
  ensureHlsSession,
  resolveHlsFile,
  buildSeekablePlaylist,
  getHlsStatus,
  CACHE_ROOT,
} = require("./transcode");
const { listSubtitles, materializeVtt } = require("./subtitles");

loadEnvFile(path.join(__dirname, "..", ".env"));

const PORT = Number(process.env.PORT) || 3000;
const MEDIA_ROOT = path.resolve(process.env.MEDIA_ROOT || path.join(__dirname, "..", "media"));
const USE_R2 = r2Enabled();
const r2 = USE_R2 ? createR2Store() : null;
const PIN = process.env.PIN || "";
const PASSWORD = process.env.PASSWORD || "changeme";
const SECRET = PIN || PASSWORD;
const AUTH_COOKIE = "lizzie_auth";
const TOKEN = crypto.createHmac("sha256", "lizziestream").update(SECRET).digest("hex");
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const PIN_LENGTH = /^\d{4,8}$/.test(SECRET) ? SECRET.length : 4;

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(cookieParser());

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    // Don't clobber host-injected vars (Railway PORT, etc.)
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function wantsSecureCookies(req) {
  if (process.env.SECURE_COOKIES === "true") return true;
  if (process.env.SECURE_COOKIES === "false") return false;
  return Boolean(req.secure || req.get("x-forwarded-proto") === "https");
}

function isAuthed(req) {
  return req.cookies[AUTH_COOKIE] === TOKEN;
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  if (req.path.startsWith("/api/")) {
    return res.status(401).json({ error: "unauthorized" });
  }
  return res.redirect("/login");
}

function sendLogin(res, { error = false, status = 200 } = {}) {
  let html = fs.readFileSync(path.join(PUBLIC_DIR, "login.html"), "utf8");
  html = html.replace('data-pin-length="4"', `data-pin-length="${PIN_LENGTH}"`);
  if (error) {
    html = html.replace(
      '<p class="login-error" id="login-error" hidden>napačen pin 🥺</p>',
      '<p class="login-error" id="login-error">napačen pin 🥺</p>'
    );
  }
  res.status(status).type("html").send(html);
}

app.get("/login", (req, res) => {
  if (isAuthed(req)) return res.redirect("/");
  sendLogin(res);
});

app.post("/login", (req, res) => {
  const password = String(req.body.password || "");
  if (password !== SECRET) {
    return sendLogin(res, { error: true, status: 401 });
  }
  res.cookie(AUTH_COOKIE, TOKEN, {
    httpOnly: true,
    sameSite: "lax",
    secure: wantsSecureCookies(req),
    maxAge: 1000 * 60 * 60 * 24 * 30,
  });
  res.redirect("/");
});

app.post("/logout", (req, res) => {
  res.clearCookie(AUTH_COOKIE);
  res.redirect("/login");
});

app.get("/api/animegifs", (req, res) => {
  try {
    const dir = path.join(PUBLIC_DIR, "icons", "animegifs");
    if (!fs.existsSync(dir)) return res.json([]);
    const files = fs
      .readdirSync(dir)
      .filter((name) => {
        if (!/\.gif$/i.test(name)) return false;
        try {
          return fs.statSync(path.join(dir, name)).size > 0;
        } catch {
          return false;
        }
      })
      .sort();
    res.json(files);
  } catch (err) {
    res.status(500).json({ error: err.message || "failed" });
  }
});

app.use(express.static(PUBLIC_DIR, { index: false }));

app.get("/api/list", requireAuth, async (req, res) => {
  try {
    const rel = String(req.query.path || "");
    const entries = USE_R2
      ? await r2.listDirectory(rel)
      : listDirectory(MEDIA_ROOT, rel);
    res.json({ path: rel, entries });
  } catch (err) {
    console.error("[list]", err && err.name, err && err.message);
    res.status(400).json({
      error: err.message || "bad path",
      code: err.name || err.code || undefined,
    });
  }
});

app.get("/api/stream", requireAuth, async (req, res) => {
  try {
    const rel = String(req.query.path || "");

    if (USE_R2) {
      if (!r2.isVideoKey(rel)) {
        return res.status(400).json({ error: "not a video" });
      }
      if (needsRemux(rel)) {
        return res.status(400).json({
          error: "this format needs HLS — use /api/hls/start",
        });
      }

      // Stream from R2 in the browser — don't proxy GB through Railway.
      const url = await r2.getPresignedGetUrl(rel);
      res.set("Cache-Control", "private, no-store");
      return res.redirect(302, url);
    }
    const absolute = resolveMediaPath(MEDIA_ROOT, rel);
    if (!isInsideMedia(MEDIA_ROOT, absolute) || !fs.existsSync(absolute)) {
      return res.status(404).json({ error: "not found" });
    }
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || !isVideo(absolute)) {
      return res.status(400).json({ error: "not a video" });
    }

    if (needsRemux(absolute)) {
      return res.status(400).json({
        error: "this format needs HLS — use /api/hls/start",
      });
    }

    const fileSize = stat.size;
    const range = req.headers.range;
    const contentType = contentTypeFor(absolute);

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) return res.status(416).end();
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : Math.min(start + 10 ** 7 - 1, fileSize - 1);
      if (start >= fileSize || end >= fileSize || start > end) {
        res.status(416);
        res.set("Content-Range", `bytes */${fileSize}`);
        return res.end();
      }
      res.status(206);
      res.set({
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": contentType,
      });
      fs.createReadStream(absolute, { start, end }).pipe(res);
      return;
    }

    res.set({
      "Content-Length": fileSize,
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
    });
    fs.createReadStream(absolute).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      const status = err && err.code === "ENOENT" ? 404 : 400;
      res.status(status).json({ error: err.message || "bad path" });
    }
  }
});

app.get("/api/hls/start", requireAuth, async (req, res) => {
  try {
    const rel = String(req.query.path || "");
    let absolute;

    if (USE_R2) {
      if (!r2.isVideoKey(rel)) {
        return res.status(400).json({ error: "not a video" });
      }
      absolute = await r2.ensureLocalCopy(rel);
    } else {
      absolute = resolveMediaPath(MEDIA_ROOT, rel);
      if (!isInsideMedia(MEDIA_ROOT, absolute) || !fs.existsSync(absolute)) {
        return res.status(404).json({ error: "not found" });
      }
      const stat = fs.statSync(absolute);
      if (!stat.isFile() || !isVideo(absolute)) {
        return res.status(400).json({ error: "not a video" });
      }
    }

    const session = await ensureHlsSession(absolute);
    const status = getHlsStatus(session.key);
    res.json({
      key: session.key,
      playlist: `/api/hls/${session.key}/index.m3u8`,
      segments: status.segments,
      done: status.done,
    });
  } catch (err) {
    const missing = err && err.code === "ENOENT";
    res.status(missing ? 404 : 500).json({
      error: missing
        ? err.message === "not found"
          ? "not found"
          : "ffmpeg is not installed — brew install ffmpeg, or run via Docker"
        : err.message || "hls start failed",
    });
  }
});

app.get("/api/hls/:key/status", requireAuth, (req, res) => {
  try {
    res.json(getHlsStatus(req.params.key));
  } catch (err) {
    res.status(404).json({ error: err.message || "not found" });
  }
});

app.get("/api/hls/:key/:file", requireAuth, (req, res) => {
  try {
    const { key, file } = req.params;
    if (file === "index.m3u8") {
      resolveHlsFile(key, "index.m3u8");
      const dir = path.join(CACHE_ROOT, key);
      const built = buildSeekablePlaylist(dir, key);
      if (!built.segments) {
        return res.status(404).json({ error: "not ready" });
      }
      res.set({
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "no-cache",
      });
      return res.send(built.body);
    }

    const absolute = resolveHlsFile(key, file);
    if (!fs.existsSync(absolute)) {
      return res.status(404).json({ error: "not found" });
    }
    const ext = path.extname(absolute).toLowerCase();
    const type =
      ext === ".m3u8"
        ? "application/vnd.apple.mpegurl"
        : ext === ".ts"
          ? "video/mp2t"
          : "application/octet-stream";
    res.set({
      "Content-Type": type,
      "Cache-Control": ext === ".m3u8" ? "no-cache" : "public, max-age=3600",
    });
    fs.createReadStream(absolute).pipe(res);
  } catch (err) {
    res.status(400).json({ error: err.message || "bad path" });
  }
});

app.get("/api/subtitles", requireAuth, async (req, res) => {
  try {
    const rel = String(req.query.path || "");
    if (USE_R2) {
      if (!r2.isVideoKey(rel)) {
        return res.status(400).json({ error: "not a video" });
      }
      const sidecars = await r2.listSidecarVtts(rel);
      const base = path.basename(rel, path.extname(rel));
      const tracks = sidecars.map((side, i) => {
        const stem = path.basename(side.name, path.extname(side.name));
        let label = "sidecar";
        if (stem.startsWith(`${base}.`)) {
          label = stem.slice(base.length + 1) || "vtt";
        }
        return {
          id: `file:${side.name}`,
          kind: "file",
          label: `${label} (vtt)`,
          codec: "webvtt",
          index: i,
        };
      });
      return res.json({ path: rel, tracks });
    }

    const absolute = resolveMediaPath(MEDIA_ROOT, rel);
    if (!isInsideMedia(MEDIA_ROOT, absolute) || !fs.existsSync(absolute)) {
      return res.status(404).json({ error: "not found" });
    }
    if (!fs.statSync(absolute).isFile() || !isVideo(absolute)) {
      return res.status(400).json({ error: "not a video" });
    }
    const tracks = await listSubtitles(absolute);
    res.json({
      path: rel,
      tracks: tracks.map(({ id, kind, label, codec }) => ({ id, kind, label, codec })),
    });
  } catch (err) {
    const status = err && err.code === "ENOENT" ? 404 : 500;
    res.status(status).json({ error: err.message || "subtitle list failed" });
  }
});

app.get("/api/subtitles/vtt", requireAuth, async (req, res) => {
  try {
    const rel = String(req.query.path || "");
    const id = String(req.query.id || "");

    if (USE_R2) {
      if (!r2.isVideoKey(rel)) {
        return res.status(400).json({ error: "not a video" });
      }
      if (!id.startsWith("file:")) {
        return res.status(400).json({ error: "embedded subs need a local copy" });
      }
      const name = id.slice("file:".length);
      if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
        return res.status(400).json({ error: "bad subtitle id" });
      }
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "";
      const key = `${dir}${name}`;
      const sidecars = await r2.listSidecarVtts(rel);
      if (!sidecars.some((s) => s.key === key || s.name === name)) {
        return res.status(404).json({ error: "track not found" });
      }
      const part = await r2.streamObject(key);
      res.set({
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "private, max-age=3600",
      });
      if (part.contentLength != null) res.set("Content-Length", String(part.contentLength));
      part.body.pipe(res);
      return;
    }

    const absolute = resolveMediaPath(MEDIA_ROOT, rel);
    if (!isInsideMedia(MEDIA_ROOT, absolute) || !fs.existsSync(absolute)) {
      return res.status(404).json({ error: "not found" });
    }
    if (!fs.statSync(absolute).isFile() || !isVideo(absolute)) {
      return res.status(400).json({ error: "not a video" });
    }
    const tracks = await listSubtitles(absolute);
    const track = tracks.find((t) => t.id === id);
    if (!track) return res.status(404).json({ error: "track not found" });

    const vttPath = await materializeVtt(absolute, track);
    res.set({
      "Content-Type": "text/vtt; charset=utf-8",
      "Cache-Control": "private, max-age=3600",
    });
    fs.createReadStream(vttPath).pipe(res);
  } catch (err) {
    const status = err && err.code === "ENOENT" ? 404 : 500;
    res.status(status).json({ error: err.message || "subtitle extract failed" });
  }
});

app.get("/", requireAuth, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogg": "video/ogg",
    ".ogv": "video/ogg",
    ".mkv": "video/x-matroska",
  };
  return map[ext] || "application/octet-stream";
}

if (!USE_R2 && !fs.existsSync(MEDIA_ROOT)) {
  fs.mkdirSync(MEDIA_ROOT, { recursive: true });
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`lizziestream listening on :${PORT}`);
  if (USE_R2) {
    console.log(`media backend: Cloudflare R2 (bucket ${r2.bucket})`);
    r2.ensureBrowserCors()
      .then(() => console.log("[r2] bucket CORS ready for browser playback"))
      .catch((err) =>
        console.error("[r2] could not set bucket CORS:", err.message || err)
      );
    startR2Sync({ mediaRoot: MEDIA_ROOT, r2 });
  } else {
    console.log(`media root: ${MEDIA_ROOT}`);
  }
});
