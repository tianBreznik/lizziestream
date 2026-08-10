const fs = require("fs");
const path = require("path");

const VIDEO_EXTS = new Set([".mp4", ".m4v", ".webm", ".mov", ".ogg", ".ogv", ".mkv"]);

function isVideo(filePath) {
  return VIDEO_EXTS.has(path.extname(filePath).toLowerCase());
}

function isInsideMedia(root, absolute) {
  const resolvedRoot = path.resolve(root) + path.sep;
  const resolved = path.resolve(absolute);
  return resolved === path.resolve(root) || resolved.startsWith(resolvedRoot);
}

function resolveMediaPath(root, relPath) {
  const cleaned = String(relPath || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== "." && part !== "..")
    .join(path.sep);
  const absolute = path.resolve(root, cleaned);
  if (!isInsideMedia(root, absolute)) {
    throw new Error("path escapes media root");
  }
  return absolute;
}

function listDirectory(root, relPath) {
  const absolute = resolveMediaPath(root, relPath);
  if (!fs.existsSync(absolute)) {
    throw new Error("not found");
  }
  const stat = fs.statSync(absolute);
  if (!stat.isDirectory()) {
    throw new Error("not a directory");
  }

  const names = fs.readdirSync(absolute);
  const entries = names
    .filter((name) => !name.startsWith("."))
    .map((name) => {
      const full = path.join(absolute, name);
      let entryStat;
      try {
        entryStat = fs.statSync(full);
      } catch {
        return null;
      }
      const relative = path.posix.join(
        String(relPath || "")
          .replace(/\\/g, "/")
          .replace(/^\/+|\/+$/g, ""),
        name
      );
      if (entryStat.isDirectory()) {
        return {
          name,
          path: relative === name ? name : relative.replace(/^\//, ""),
          type: "dir",
        };
      }
      if (entryStat.isFile() && isVideo(full)) {
        return {
          name,
          path: relative === name ? name : relative.replace(/^\//, ""),
          type: "video",
          size: entryStat.size,
        };
      }
      return null;
    })
    .filter(Boolean);

  const stemsWithMp4 = new Set(
    entries
      .filter((e) => e.type === "video" && /\.mp4$/i.test(e.name))
      .map((e) => e.name.replace(/\.mp4$/i, "").toLowerCase())
  );
  const filtered = entries.filter((e) => {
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

module.exports = {
  listDirectory,
  resolveMediaPath,
  isVideo,
  isInsideMedia,
  VIDEO_EXTS,
};
