(function () {
  // --- Locker dial ---
  const form = document.getElementById("pin-form");
  const machine = document.getElementById("pin-machine");
  const dots = document.getElementById("pin-dots");
  const hidden = document.getElementById("pin-value");
  const errorEl = document.getElementById("login-error");
  const dial = document.getElementById("locker-dial");
  const dialFace = document.getElementById("locker-dial-face");
  const currentEl = document.getElementById("locker-current");
  const setBtn = document.getElementById("locker-set");
  const dragHandle = document.getElementById("pin-drag");

  if (form && machine && dots && hidden && dial && dialFace && currentEl && setBtn) {
    const maxLen = Math.max(4, Math.min(8, Number(form.dataset.pinLength) || 4));
    const STEP = 36; // 10 digits around the dial
    let pin = "";
    let rotation = 0; // degrees
    let spinning = false;
    let spinMoved = false;
    let lastAngle = 0;

    // Dense tick ring like a real dial: 40 ticks, numbers every 4 (= digits 0–9)
    const TICKS = 40;
    for (let i = 0; i < TICKS; i++) {
      const tick = document.createElement("div");
      const deg = i * (360 / TICKS);
      const isNumber = i % 4 === 0;
      const isMajor = i % 2 === 0;
      tick.className =
        "locker-tick" + (isMajor ? " is-major" : "") + (isNumber ? " is-number" : "");
      tick.style.transform = `rotate(${deg}deg)`;
      if (isNumber) {
        const label = document.createElement("span");
        label.textContent = String(i / 4);
        tick.appendChild(label);
      }
      dialFace.appendChild(tick);
    }

    function currentDigit() {
      // Marker is at top; digit 0 starts at top when rotation = 0
      const n = Math.round((-rotation / STEP) % 10);
      return (n + 10) % 10;
    }

    function applyRotation() {
      dialFace.style.transform = `rotate(${rotation}deg)`;
      currentEl.textContent = String(currentDigit());
    }

    function renderDots() {
      dots.innerHTML = "";
      for (let i = 0; i < maxLen; i++) {
        const slot = document.createElement("span");
        slot.className = "pin-slot" + (i < pin.length ? " is-filled" : "");
        slot.textContent = i < pin.length ? pin[i] : "_";
        dots.appendChild(slot);
      }
      hidden.value = pin;
    }

    function shake() {
      machine.classList.remove("is-shake");
      void machine.offsetWidth;
      machine.classList.add("is-shake");
      pin = "";
      renderDots();
    }

    function setDigit() {
      if (errorEl) errorEl.hidden = true;
      if (pin.length >= maxLen) return;
      pin += String(currentDigit());
      renderDots();
      if (pin.length === maxLen) {
        setTimeout(() => form.submit(), 160);
      }
    }

    function angleAt(e) {
      const rect = dial.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      return (Math.atan2(e.clientY - cy, e.clientX - cx) * 180) / Math.PI;
    }

    dial.addEventListener("pointerdown", (e) => {
      spinning = true;
      spinMoved = false;
      dial.classList.add("is-spinning");
      lastAngle = angleAt(e);
      try {
        dial.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      e.preventDefault();
      e.stopPropagation();
    });

    dial.addEventListener("pointermove", (e) => {
      if (!spinning) return;
      const ang = angleAt(e);
      let delta = ang - lastAngle;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      if (Math.abs(delta) > 0.4) spinMoved = true;
      rotation += delta;
      lastAngle = ang;
      applyRotation();
      e.preventDefault();
      e.stopPropagation();
    });

    function endSpin(e) {
      if (!spinning) return;
      spinning = false;
      dial.classList.remove("is-spinning");
      // Snap to nearest digit
      rotation = Math.round(rotation / STEP) * STEP;
      applyRotation();
      try {
        dial.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      e.stopPropagation();
    }

    dial.addEventListener("pointerup", endSpin);
    dial.addEventListener("pointercancel", endSpin);

    setBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      setDigit();
    });

    document.addEventListener("keydown", (e) => {
      if (e.key >= "0" && e.key <= "9") {
        e.preventDefault();
        const target = Number(e.key);
        const cur = currentDigit();
        let diff = target - cur;
        if (diff > 5) diff -= 10;
        if (diff < -5) diff += 10;
        rotation -= diff * STEP;
        applyRotation();
        setDigit();
      } else if (e.key === "Backspace") {
        e.preventDefault();
        pin = pin.slice(0, -1);
        renderDots();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (pin.length >= 4) form.submit();
        else setDigit();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        rotation += STEP;
        applyRotation();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        rotation -= STEP;
        applyRotation();
      }
    });

    if (errorEl && !errorEl.hidden) shake();
    renderDots();
    applyRotation();

    // Move the whole lock (drag handle / body chrome — not the dial or knob)
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;

    function clamp(n, min, max) {
      return Math.min(max, Math.max(min, n));
    }

    function onPointerDown(e) {
      if (e.target.closest("#locker-dial") || e.target.closest("#locker-set")) return;
      dragging = true;
      form.classList.add("is-dragging");
      const rect = form.getBoundingClientRect();
      form.style.right = "auto";
      form.style.left = rect.left + "px";
      form.style.top = rect.top + "px";
      startX = e.clientX;
      startY = e.clientY;
      originLeft = rect.left;
      originTop = rect.top;
      try {
        machine.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      e.preventDefault();
    }

    function onPointerMove(e) {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      form.style.left =
        clamp(originLeft + dx, 8, window.innerWidth - form.offsetWidth - 8) + "px";
      form.style.top =
        clamp(originTop + dy, 8, window.innerHeight - form.offsetHeight - 8) + "px";
    }

    function onPointerUp(e) {
      if (!dragging) return;
      dragging = false;
      form.classList.remove("is-dragging");
      try {
        machine.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }

    const moveTargets = [dragHandle, machine].filter(Boolean);
    moveTargets.forEach((el) => {
      el.addEventListener("pointerdown", onPointerDown);
    });
    machine.addEventListener("pointermove", onPointerMove);
    machine.addEventListener("pointerup", onPointerUp);
    machine.addEventListener("pointercancel", onPointerUp);
  }

  // --- Anime GIF scatter ---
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
    const w = Math.min(280, vw * 0.5);
    const h = Math.min(420, vh * 0.72);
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
      // Keep clear of top-right lock dock
      const blocked = [
        centerSafeZone(vw, vh),
        { x: vw - 180, y: 0, w: 180, h: 220 },
      ];
      const placed = [];
      const picks = shuffle(files);

      for (const name of picks) {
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
          break;
        }
      }
    })
    .catch(() => {});
})();
