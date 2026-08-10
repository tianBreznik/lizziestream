const path = require("path");
const fs = require("fs");
const {
  S3Client,
  ListObjectsV2Command,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  PutBucketCorsCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { Upload } = require("@aws-sdk/lib-storage");
const { NodeHttpHandler } = require("@smithy/node-http-handler");
const { VIDEO_EXTS, isVideo } = require("./media");

function r2Enabled() {
  return Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET
  );
}

function createR2Client() {
  const accountId = process.env.R2_ACCOUNT_ID;
  return new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
    maxAttempts: 2,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: 10_000,
      // Large multipart uploads (multi‑GB MP4s) need long per-request budgets.
      requestTimeout: 15 * 60_000,
    }),
  });
}

function normalizeKey(relPath) {
  return String(relPath || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
}

function contentTypeForKey(key) {
  const ext = path.extname(key).toLowerCase();
  const map = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogg": "video/ogg",
    ".ogv": "video/ogg",
    ".mkv": "video/x-matroska",
    ".vtt": "text/vtt; charset=utf-8",
  };
  return map[ext] || "application/octet-stream";
}

function createR2Store() {
  const client = createR2Client();
  const bucket = process.env.R2_BUCKET;
  const cacheRoot = path.resolve(
    process.env.R2_CACHE_DIR || path.join(__dirname, "..", ".cache", "r2")
  );
  fs.mkdirSync(cacheRoot, { recursive: true });

  async function listDirectory(relPath) {
    const prefix = normalizeKey(relPath);
    const delimited = prefix ? `${prefix}/` : "";
    const out = [];
    let token;

    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: delimited,
          Delimiter: "/",
          ContinuationToken: token,
        })
      );

      for (const p of res.CommonPrefixes || []) {
        const full = String(p.Prefix || "").replace(/\/$/, "");
        const name = full.slice(delimited.length);
        if (!name || name.startsWith(".")) continue;
        out.push({ name, path: full, type: "dir" });
      }

      for (const obj of res.Contents || []) {
        const key = obj.Key || "";
        if (!key || key.endsWith("/")) continue;
        const name = key.slice(delimited.length);
        if (!name || name.includes("/") || name.startsWith(".")) continue;
        if (!isVideo(key)) continue;
        out.push({
          name,
          path: key,
          type: "video",
          size: obj.Size || 0,
        });
      }

      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);

    // Prefer MP4 over same-stem MKV/MOV (those need live HLS on the server).
    const stemsWithMp4 = new Set(
      out
        .filter((e) => e.type === "video" && /\.mp4$/i.test(e.name))
        .map((e) => e.name.replace(/\.mp4$/i, "").toLowerCase())
    );
    const filtered = out.filter((e) => {
      if (e.type !== "video") return true;
      if (!/\.(mkv|mov|m2ts|ts)$/i.test(e.name)) return true;
      const stem = e.name.replace(/\.[^.]+$/, "").toLowerCase();
      return !stemsWithMp4.has(stem);
    });

    filtered.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    return filtered;
  }

  async function headObject(relPath) {
    const key = normalizeKey(relPath);
    if (!key) throw new Error("not found");
    try {
      const res = await client.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: key,
        })
      );
      return {
        key,
        size: Number(res.ContentLength) || 0,
        contentType: res.ContentType || contentTypeForKey(key),
      };
    } catch (err) {
      if (err && (err.name === "NotFound" || err.$metadata?.httpStatusCode === 404)) {
        const notFound = new Error("not found");
        notFound.code = "ENOENT";
        throw notFound;
      }
      throw err;
    }
  }

  async function streamObject(relPath, { start, end } = {}) {
    const key = normalizeKey(relPath);
    const range =
      start != null && end != null
        ? `bytes=${start}-${end}`
        : start != null
          ? `bytes=${start}-`
          : undefined;

    const res = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: range,
      })
    );
    return {
      body: res.Body,
      contentLength: Number(res.ContentLength) || undefined,
      contentType: res.ContentType || contentTypeForKey(key),
      contentRange: res.ContentRange,
    };
  }

  async function ensureLocalCopy(relPath) {
    const key = normalizeKey(relPath);
    const mediaRoot = path.resolve(
      process.env.MEDIA_ROOT || path.join(__dirname, "..", "media")
    );
    const localMediaPath = path.join(mediaRoot, ...key.split("/"));

    // Prefer the Transmission/download copy when it matches R2 (skip re-download).
    if (fs.existsSync(localMediaPath)) {
      try {
        const remote = await headObject(key);
        const stat = fs.statSync(localMediaPath);
        if (stat.isFile() && stat.size === remote.size && stat.size > 0) {
          return localMediaPath;
        }
      } catch {
        const stat = fs.statSync(localMediaPath);
        if (stat.isFile() && stat.size > 0) return localMediaPath;
      }
    }

    const localPath = path.join(cacheRoot, key);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });

    let remote;
    try {
      remote = await headObject(key);
    } catch (err) {
      throw err;
    }

    if (fs.existsSync(localPath)) {
      const stat = fs.statSync(localPath);
      if (stat.size === remote.size && stat.size > 0) {
        return localPath;
      }
    }

    const { body } = await streamObject(key);
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(localPath);
      body.pipe(out);
      body.on("error", reject);
      out.on("error", reject);
      out.on("finish", resolve);
    });
    return localPath;
  }

  async function uploadFile(localPath, relPath) {
    const key = normalizeKey(relPath);
    if (!key) throw new Error("empty key");
    const upload = new Upload({
      client,
      params: {
        Bucket: bucket,
        Key: key,
        Body: fs.createReadStream(localPath),
        ContentType: contentTypeForKey(key),
      },
      queueSize: 3,
      partSize: 16 * 1024 * 1024,
    });
    await upload.done();
    return key;
  }

  async function hasObjectWithSize(relPath, size) {
    try {
      const head = await headObject(relPath);
      return head.size === size;
    } catch (err) {
      if (err && err.code === "ENOENT") return false;
      throw err;
    }
  }

  async function deleteObject(relPath) {
    const key = normalizeKey(relPath);
    if (!key) return;
    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      })
    );
  }

  async function objectExists(relPath) {
    try {
      await headObject(relPath);
      return true;
    } catch (err) {
      if (err && err.code === "ENOENT") return false;
      throw err;
    }
  }

  /** List sibling .vtt objects in R2 (no video download). */
  async function listSidecarVtts(relPath) {
    const key = normalizeKey(relPath);
    const dirKey = key.includes("/") ? key.slice(0, key.lastIndexOf("/") + 1) : "";
    const base = path.basename(key, path.extname(key));
    let token;
    const out = [];

    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: `${dirKey}${base}.`,
          ContinuationToken: token,
        })
      );
      for (const obj of res.Contents || []) {
        const k = obj.Key || "";
        if (!k.toLowerCase().endsWith(".vtt")) continue;
        const name = path.basename(k);
        if (!name.startsWith(`${base}.`)) continue;
        out.push({
          key: k,
          name,
          size: Number(obj.Size) || 0,
        });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);

    out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return out;
  }

  /** Download sibling .vtt files from R2 next to a cached/local video copy. */
  async function ensureSidecarSubs(relPath, localVideoPath) {
    const sidecars = await listSidecarVtts(relPath);
    const localDir = path.dirname(localVideoPath);
    const found = [];

    for (const side of sidecars) {
      const dest = path.join(localDir, side.name);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
        found.push(dest);
        continue;
      }
      const { body } = await streamObject(side.key);
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(dest);
        body.pipe(out);
        body.on("error", reject);
        out.on("error", reject);
        out.on("finish", resolve);
      });
      found.push(dest);
    }

    return found;
  }

  async function getPresignedGetUrl(relPath, expiresInSec = 6 * 60 * 60) {
    const key = normalizeKey(relPath);
    if (!key) throw new Error("empty key");
    return getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ResponseContentType: contentTypeForKey(key),
      }),
      { expiresIn: expiresInSec }
    );
  }

  /** Allow browsers on our domains to play/fetch presigned objects. */
  async function ensureBrowserCors() {
    const origins = String(process.env.R2_CORS_ORIGINS || "*")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await client.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: origins.length ? origins : ["*"],
              AllowedMethods: ["GET", "HEAD"],
              AllowedHeaders: ["*"],
              ExposeHeaders: [
                "Accept-Ranges",
                "Content-Range",
                "Content-Length",
                "Content-Type",
                "ETag",
              ],
              MaxAgeSeconds: 86400,
            },
          ],
        },
      })
    );
  }

  return {
    listDirectory,
    headObject,
    streamObject,
    ensureLocalCopy,
    uploadFile,
    hasObjectWithSize,
    deleteObject,
    objectExists,
    listSidecarVtts,
    ensureSidecarSubs,
    getPresignedGetUrl,
    ensureBrowserCors,
    isVideoKey(relPath) {
      return VIDEO_EXTS.has(path.extname(normalizeKey(relPath)).toLowerCase());
    },
    contentTypeForKey,
    bucket,
  };
}

module.exports = {
  r2Enabled,
  createR2Store,
  normalizeKey,
};
