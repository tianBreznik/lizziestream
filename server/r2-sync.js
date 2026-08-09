const fs = require("fs");
const path = require("path");
const { isVideo } = require("./media");
const {
  remuxEnabled,
  isRemuxSource,
  mp4SiblingRel,
  remuxToMp4,
} = require("./remux");

/**
 * Watch local media/ for finished videos:
 * 1) Remux browser-safe MKV/MOV → MP4 (stream copy)
 * 2) Upload MP4 (+ sidecar .vtt) to R2
 * 3) Skip uploading the source MKV when an MP4 sibling exists
 */
function startR2Sync({ mediaRoot, r2 }) {
  const intervalMs = Math.max(5_000, Number(process.env.R2_SYNC_INTERVAL_MS) || 15_000);
  const deleteLocal = process.env.R2_DELETE_LOCAL === "true";
  const doRemux = remuxEnabled();
  /** @type {Map<string, { size: number, stable: number }>} */
  const seen = new Map();
  /** @type {Set<string>} */
  const busy = new Set();
  let running = false;

  function walkVideos(dir, baseRel = "") {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return out;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const full = path.join(dir, name);
      const rel = baseRel ? `${baseRel}/${name}` : name;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        out.push(...walkVideos(full, rel));
      } else if (stat.isFile() && isVideo(full) && stat.size > 0) {
        out.push({ full, rel: rel.replace(/\\/g, "/"), size: stat.size });
      }
    }
    return out;
  }

  function walkVtts(dir, baseRel = "") {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return out;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const full = path.join(dir, name);
      const rel = baseRel ? `${baseRel}/${name}` : name;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        out.push(...walkVtts(full, rel));
      } else if (stat.isFile() && name.toLowerCase().endsWith(".vtt") && stat.size > 0) {
        out.push({ full, rel: rel.replace(/\\/g, "/"), size: stat.size });
      }
    }
    return out;
  }

  function isStable(file) {
    const prev = seen.get(file.rel);
    if (!prev || prev.size !== file.size) {
      seen.set(file.rel, { size: file.size, stable: 1 });
      return false;
    }
    if (prev.stable < 2) {
      seen.set(file.rel, { size: file.size, stable: prev.stable + 1 });
      return false;
    }
    return true;
  }

  async function remuxStableSources(files) {
    if (!doRemux) return;
    for (const file of files) {
      if (!isRemuxSource(file.full)) continue;
      if (busy.has(file.rel)) continue;
      if (!isStable(file)) continue;

      const mp4Rel = mp4SiblingRel(file.rel);
      const mp4Full = path.join(mediaRoot, ...mp4Rel.split("/"));
      if (fs.existsSync(mp4Full) && fs.statSync(mp4Full).size > 0) continue;

      busy.add(file.rel);
      try {
        const result = await remuxToMp4(file.full);
        if (result.skipped) {
          if (result.reason && result.reason !== "mp4 already exists") {
            console.log(`[remux] skip ${file.rel}: ${result.reason}`);
          }
        } else {
          console.log(`[remux] ready ${mp4Rel}`);
        }
      } catch (err) {
        console.error(`[remux] failed ${file.rel}:`, err.message || err);
      } finally {
        busy.delete(file.rel);
      }
    }
  }

  async function uploadOne(file, { contentLabel } = {}) {
    if (busy.has(file.rel)) return;
    if (!isStable(file)) return;

    try {
      if (await r2.hasObjectWithSize(file.rel, file.size)) {
        return;
      }
    } catch (err) {
      console.error(`[r2-sync] head failed for ${file.rel}:`, err.message || err);
      return;
    }

    busy.add(file.rel);
    console.log(
      `[r2-sync] uploading ${file.rel} (${(file.size / 1e6).toFixed(1)} MB)${
        contentLabel ? ` ${contentLabel}` : ""
      }…`
    );
    try {
      await r2.uploadFile(file.full, file.rel);
      console.log(`[r2-sync] uploaded ${file.rel}`);
      if (deleteLocal) {
        try {
          fs.unlinkSync(file.full);
          console.log(`[r2-sync] deleted local ${file.rel}`);
        } catch (err) {
          console.error(`[r2-sync] could not delete local ${file.rel}:`, err.message || err);
        }
      }
    } catch (err) {
      console.error(`[r2-sync] upload failed for ${file.rel}:`, err.message || err);
    } finally {
      busy.delete(file.rel);
    }
  }

  async function syncOnce() {
    if (running) return;
    running = true;
    try {
      const videos = walkVideos(mediaRoot);
      await remuxStableSources(videos);

      const afterRemux = walkVideos(mediaRoot);
      for (const file of afterRemux) {
        if (isRemuxSource(file.full)) {
          const mp4Rel = mp4SiblingRel(file.rel);
          const mp4Full = path.join(mediaRoot, ...mp4Rel.split("/"));
          if (fs.existsSync(mp4Full) && fs.statSync(mp4Full).size > 0) {
            // Prefer MP4 on R2; drop any old MKV object with the same stem.
            try {
              if (await r2.objectExists(file.rel)) {
                await r2.deleteObject(file.rel);
                console.log(`[r2-sync] removed superseded ${file.rel} from R2`);
              }
            } catch (err) {
              console.error(
                `[r2-sync] could not remove ${file.rel} from R2:`,
                err.message || err
              );
            }
            continue;
          }
        }
        await uploadOne(file);
      }

      for (const file of walkVtts(mediaRoot)) {
        await uploadOne(file, { contentLabel: "(subs)" });
      }
    } finally {
      running = false;
    }
  }

  console.log(
    `[r2-sync] watching ${mediaRoot} → R2 every ${intervalMs / 1000}s` +
      (doRemux ? " (remux→mp4 on)" : "") +
      (deleteLocal ? " (delete local after upload)" : "")
  );
  syncOnce().catch((err) => console.error("[r2-sync]", err.message || err));
  const timer = setInterval(() => {
    syncOnce().catch((err) => console.error("[r2-sync]", err.message || err));
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();

  return { syncOnce };
}

module.exports = { startR2Sync };
