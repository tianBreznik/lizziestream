(function () {
  const host = document.getElementById("login-anime");
  if (!host) return;

  const GAP = 10;
  const MARGIN = 8;
  const MAX_ATTEMPTS = 160;

  function rand(min, max) {
    return min + Math.random() * (max - min);
  }

  function shuffle(list) {
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = arr[i];
      arr[i] = arr[j];
      arr[j] = t;
    }
    return arr;
  }

  function overlaps(a, b, gap) {
    return !(
      a.x + a.w + gap <= b.x ||
      b.x + b.w + gap <= a.x ||
      a.y + a.h + gap <= b.y ||
      b.y + b.h + gap <= a.y
    );
  }

  function centerSafeZone(vw, vh) {
    const w = Math.min(300, vw * 0.36);
    const h = Math.min(260, vh * 0.36);
    return {
      x: (vw - w) / 2,
      y: (vh - h) / 2,
      w,
      h,
    };
  }

  function findSpot(w, h, placed, blocked) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (w + MARGIN * 2 > vw || h + MARGIN * 2 > vh) return null;

    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const x = rand(MARGIN, vw - w - MARGIN);
      const y = rand(MARGIN, vh - h - MARGIN);
      const rect = { x, y, w, h };
      let hit = false;
      for (const other of blocked) {
        if (overlaps(rect, other, GAP)) {
          hit = true;
          break;
        }
      }
      if (hit) continue;
      for (const other of placed) {
        if (overlaps(rect, other, GAP)) {
          hit = true;
          break;
        }
      }
      if (!hit) return rect;
    }
    return null;
  }

  function loadGif(name, maxWidth) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const naturalW = img.naturalWidth || maxWidth;
        const naturalH = img.naturalHeight || maxWidth;
        const width = Math.min(maxWidth, naturalW || maxWidth);
        const height = Math.max(1, width * (naturalH / Math.max(1, naturalW)));
        resolve({ img, width, height, name });
      };
      img.onerror = reject;
      img.src = "/icons/animegifs/" + encodeURIComponent(name);
    });
  }

  fetch("/api/animegifs")
    .then((res) => (res.ok ? res.json() : []))
    .then(async (files) => {
      if (!Array.isArray(files) || !files.length) return;

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const blocked = [centerSafeZone(vw, vh)];
      const placed = [];
      const count = files.length;
      const picks = shuffle(files).slice(0, count);

      for (const name of picks) {
        let placedOne = false;
        for (const maxWidth of [rand(40, 72), 48, 36, 28]) {
          let loaded;
          try {
            loaded = await loadGif(name, maxWidth);
          } catch {
            break;
          }

          const spot = findSpot(loaded.width, loaded.height, placed, blocked);
          if (!spot) continue;

          loaded.img.alt = "";
          loaded.img.draggable = false;
          loaded.img.style.left = spot.x + "px";
          loaded.img.style.top = spot.y + "px";
          loaded.img.style.width = loaded.width + "px";
          loaded.img.style.height = loaded.height + "px";
          loaded.img.style.transform = "rotate(" + rand(-12, 12) + "deg)";
          host.appendChild(loaded.img);
          placed.push(spot);
          placedOne = true;
          break;
        }
        void placedOne;
      }
    })
    .catch(() => {});
})();
