(() => {
  "use strict";

  const DATA = window.PORTRAIT_DATA;
  if (!DATA || !Array.isArray(DATA.cells) || !Array.isArray(DATA.palette)) {
    console.error("Full-colour portrait data missing.");
    return;
  }

  // Region identifiers matching tools/build_portrait_data.py
  const R_HAIR = 1;
  const R_FACE = 2;
  const R_EYE_L = 3;
  const R_EYE_R = 4;
  const R_BODY = 5;
  const R_BG = 6;

  const COLS = DATA.cols;
  const ROWS = DATA.rows;
  const SRC_W = DATA.srcW;
  const SRC_H = DATA.srcH;
  const CELL_W = SRC_W / COLS;
  const CELL_H = SRC_H / ROWS;
  const RAMP = DATA.ramp;
  const RAMP_LEN = RAMP.length;

  const FALL_GLYPHS = [".", ":", ",", ";", "-", "~", "+", "*", "!", "?"];
  const LID_SKIN_RAMP = [4, 6, 7, 8, 9, 12, 13, 14, 15];

  const FACE_CX = DATA.faceCenter[0] * SRC_W;
  const FACE_CY = DATA.faceCenter[1] * SRC_H;
  const EYE_MID_X = ((DATA.eyes.left.cx + DATA.eyes.right.cx) * 0.5) * SRC_W;
  const EYE_MID_Y = ((DATA.eyes.left.cy + DATA.eyes.right.cy) * 0.5) * SRC_H;

  const BOUNDS = DATA.bounds || { minX: 0.0, maxX: 1.0, minY: 0.0, maxY: 1.0 };
  const ACTIVE_X0 = BOUNDS.minX * SRC_W;
  const ACTIVE_X1 = BOUNDS.maxX * SRC_W;
  const ACTIVE_W = ACTIVE_X1 - ACTIVE_X0;
  const ACTIVE_CX = (ACTIVE_X0 + ACTIVE_X1) * 0.5;

  // Timeline constants (seconds)
  const PHASE1_END = 5.0;  // 0.0s - 5.0s: top-to-bottom progressive reveal
  const REVEAL_END = 7.0;  // 5.0s - 7.0s: 2s full portrait reveal hold
  const ZOOM_END = 10.4;   // 7.0s - 10.4s: smooth cinematic zoom toward face

  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const canvas = document.getElementById("wallpaper");
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });

  // Lightweight 1/4-resolution offscreen bloom canvas using portrait's own colours
  const glowCanvas = document.createElement("canvas");
  const glowCtx = glowCanvas.getContext("2d", { alpha: true });

  // Build natural photo RGB palette strings & subtle brightness-shifted highlight variant
  const RAW_PALETTE = DATA.palette;
  const COLOR_COUNT = RAW_PALETTE.length;
  const PALETTE = new Array(COLOR_COUNT);
  const PALETTE_GLOW = new Array(COLOR_COUNT);

  for (let i = 0; i < COLOR_COUNT; i += 1) {
    const [r, g, b] = RAW_PALETTE[i];
    PALETTE[i] = `rgb(${r},${g},${b})`;
    PALETTE_GLOW[i] = `rgba(${r},${g},${b},0.88)`;
  }

  const EYE_COLOR = DATA.eyeColorIdx || {
    lidShades: [0, 0, 0, 0],
    lash: 0,
    iris: 0,
    pupil: 0,
    sclera: 0,
    catchlight: 0
  };

  // Pick a warm soft ambient dust color from the portrait's brighter neutral tones
  let DUST_COLOR_IDX = 0;
  let bestDustScore = -1;
  for (let i = 0; i < COLOR_COUNT; i += 1) {
    const [r, g, b] = RAW_PALETTE[i];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const spread = Math.max(r, g, b) - Math.min(r, g, b);
    const score = (lum >= 120 && lum <= 195 ? 200 : 0) - spread;
    if (score > bestDustScore) {
      bestDustScore = score;
      DUST_COLOR_IDX = i;
    }
  }

  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function smootherstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  // =========================================================================
  // CELL STORAGE (TypedArrays for zero-GC 60fps rendering)
  // =========================================================================
  const rawCells = DATA.cells;
  const N = rawCells.length;

  const baseX = new Float32Array(N);
  const baseY = new Float32Array(N);
  const baseIdx = new Uint8Array(N);
  const baseLum = new Uint8Array(N);
  const regionArr = new Uint8Array(N);
  const hairWeight = new Float32Array(N);
  const hairStrand = new Uint8Array(N);
  const hairZone = new Uint8Array(N);
  const eyeU = new Float32Array(N);
  const eyeV = new Float32Array(N);
  const baseColorIdx = new Uint16Array(N);

  const seedA = new Float32Array(N);
  const seedB = new Float32Array(N);
  const seedC = new Float32Array(N);

  const spawnTime = new Float32Array(N);
  const lockTime = new Float32Array(N);
  const fallStartY = new Float32Array(N);
  const fallDriftX = new Float32Array(N);
  const floatHold = new Float32Array(N);

  const curOffX = new Float32Array(N);
  const curOffY = new Float32Array(N);
  const curVelX = new Float32Array(N);
  const curVelY = new Float32Array(N);

  const hairEdgeIndices = [];

  for (let i = 0; i < N; i += 1) {
    const cell = rawCells[i];
    const col = cell[0];
    const row = cell[1];
    const idx = cell[2];
    const lum = cell[3];
    const reg = cell[4];
    const hw = cell[5] / 100;
    const hs = cell[6];
    const hz = cell[7];
    const uOrEdge = cell[8];
    const vInt = cell[9];
    const cIdx = cell[10] || 0;

    baseX[i] = (col + 0.5) * CELL_W;
    baseY[i] = (row + 0.5) * CELL_H;
    baseIdx[i] = idx;
    baseLum[i] = lum;
    regionArr[i] = reg;
    hairWeight[i] = hw;
    hairStrand[i] = hs;
    hairZone[i] = hz;
    baseColorIdx[i] = cIdx;

    if (reg === R_EYE_L || reg === R_EYE_R) {
      eyeU[i] = uOrEdge / 100;
      eyeV[i] = vInt / 100;
    } else if (reg === R_HAIR && uOrEdge === 1) {
      hairEdgeIndices.push(i);
    }

    const r1 = hash01(i * 1.13 + row * 7.3 + col * 3.1);
    const r2 = hash01(i * 2.71 + col * 11.9 + row * 1.7);
    const r3 = hash01(i * 4.37 + row * 5.9 + col * 13.3);
    seedA[i] = r1;
    seedB[i] = r2;
    seedC[i] = r3;

    // Top-to-bottom progressive reveal across 0.0s - 5.0s
    const rowFrac = row / (ROWS - 1);
    const colWave = Math.sin(col * 0.075 + row * 0.04) * 0.14 + (r1 - 0.5) * 0.24;
    const targetT = 0.58 + rowFrac * 4.05 + colWave;
    const fallDur = 0.58 + r2 * 0.68;

    lockTime[i] = clamp(targetT, 0.35, PHASE1_END - 0.06);
    spawnTime[i] = Math.max(0.02, lockTime[i] - fallDur);
    fallStartY[i] = -(115 + r3 * 225 + (1 - rowFrac) * 55);
    fallDriftX[i] = (r1 - 0.5) * 56;
    floatHold[i] = r3 > 0.76 ? 0.14 + (r3 - 0.76) * 0.72 : 0;
  }

  // Per-color draw buckets (batches characters cleanly by extracted photo RGB)
  const bucketChar = Array.from({ length: COLOR_COUNT }, () => new Uint8Array(N));
  const bucketX = Array.from({ length: COLOR_COUNT }, () => new Float32Array(N));
  const bucketY = Array.from({ length: COLOR_COUNT }, () => new Float32Array(N));
  const bucketCnt = new Int32Array(COLOR_COUNT);

  // Per-color glow buckets for color-matched bloom
  const glowBucketChar = Array.from({ length: COLOR_COUNT }, () => new Uint8Array(N));
  const glowBucketX = Array.from({ length: COLOR_COUNT }, () => new Float32Array(N));
  const glowBucketY = Array.from({ length: COLOR_COUNT }, () => new Float32Array(N));
  const glowBucketCnt = new Int32Array(COLOR_COUNT);

  // =========================================================================
  // 1. CAMERA & RESPONSIVE FRAMING
  // =========================================================================
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  const camera = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    baseScale: 1,
    baseOffsetX: 0,
    baseOffsetY: 0,
    zoomProgress: 0,

    resize() {
      vw = window.innerWidth;
      vh = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      canvas.style.width = `${vw}px`;
      canvas.style.height = `${vh}px`;

      glowCanvas.width = Math.max(1, Math.round(vw * 0.28));
      glowCanvas.height = Math.max(1, Math.round(vh * 0.28));

      const isMobile = vw < 640;
      const fitW = (isMobile ? vw * 0.96 : vw * 0.92) / ACTIVE_W;
      const fitH = (isMobile ? vh * 0.84 : vh * 0.94) / SRC_H;
      this.baseScale = Math.min(fitW, fitH);

      this.baseOffsetX = vw * 0.5 - ACTIVE_CX * this.baseScale;
      this.baseOffsetY = (vh - SRC_H * this.baseScale) * 0.5;
    },

    update(elapsed) {
      if (prefersReducedMotion) {
        this.zoomProgress = 1;
        this.scale = this.baseScale * 1.45;
        this.offsetX = vw * 0.5 - FACE_CX * this.scale;
        this.offsetY = vh * 0.49 - FACE_CY * this.scale;
        return;
      }

      const zp = smootherstep(REVEAL_END, ZOOM_END, elapsed);
      this.zoomProgress = zp;

      const isMobile = vw < 640;
      const desiredCloseHeight = isMobile ? 390 : 410;
      const desiredCloseWidth = isMobile ? 430 : 540;
      const closeScale = Math.min(vh / desiredCloseHeight, vw / desiredCloseWidth);
      const targetScale = Math.max(this.baseScale * 1.25, Math.min(this.baseScale * 1.95, closeScale));

      const postZoom = smoothstep(ZOOM_END, ZOOM_END + 2.5, elapsed);
      const breathZoom = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.34) * 0.018);
      const breathPanX = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.23) * 3.8);
      const breathPanY = postZoom * (Math.cos((elapsed - ZOOM_END) * 0.29) * 2.6);

      const focusX = FACE_CX - (isMobile ? 4 : 26) + breathPanX;
      const focusY = FACE_CY + 4 + breathPanY;

      const curScale = this.baseScale + (targetScale - this.baseScale) * zp;
      const finalScale = curScale * (1 + breathZoom);

      const closeOffsetX = vw * 0.5 - focusX * finalScale;
      const closeOffsetY = vh * 0.49 - focusY * finalScale;

      this.scale = finalScale;
      this.offsetX = this.baseOffsetX + (closeOffsetX - this.baseOffsetX) * zp;
      this.offsetY = this.baseOffsetY + (closeOffsetY - this.baseOffsetY) * zp;
    },

    screenToPortraitX(sx) {
      return (sx - this.offsetX) / this.scale;
    },

    screenToPortraitY(sy) {
      return (sy - this.offsetY) / this.scale;
    }
  };

  // =========================================================================
  // 2. FALLING AMBIENT DIGITAL DUST (Phase 1 Materialization)
  // =========================================================================
  const INTRO_PARTICLES = 125;
  const introP = Array.from({ length: INTRO_PARTICLES }, (_, k) => ({
    x: ACTIVE_X0 + hash01(k * 9.1) * ACTIVE_W,
    y: -hash01(k * 5.7) * 380,
    speed: 90 + hash01(k * 3.3) * 155,
    swayAmp: 3 + hash01(k * 7.9) * 8,
    swayFreq: 1.2 + hash01(k * 2.1) * 1.8,
    phase: hash01(k * 13.7) * Math.PI * 2,
    glyphIdx: 1 + Math.floor(hash01(k * 17.3) * 5)
  }));

  // =========================================================================
  // 3. STRAY DRIFTING HIJAB / HAIR CHARACTERS (preserving natural hair colors)
  // =========================================================================
  const STRAY_COUNT = 42;
  const strayParticles = [];
  if (hairEdgeIndices.length > 0) {
    for (let k = 0; k < STRAY_COUNT; k += 1) {
      const homeIdx = hairEdgeIndices[Math.floor(hash01(k * 11.7 + 3.1) * hairEdgeIndices.length)];
      strayParticles.push({
        homeIdx,
        phase: hash01(k * 6.3 + 1.9) * 14.0,
        period: 4.8 + hash01(k * 8.9) * 4.4,
        driftX: (baseX[homeIdx] < 740 ? -1 : 1) * (12 + hash01(k * 4.7) * 28),
        driftY: -5 + hash01(k * 15.1) * 26,
        curlFreq: 1.4 + hash01(k * 3.9) * 1.6,
        glyphIdx: 1 + Math.floor(hash01(k * 19.3) * 5)
      });
    }
  }

  function computeWindState(t) {
    const gust =
      0.72 +
      0.28 * Math.sin(t * 0.41) +
      0.18 * Math.sin(t * 0.73 + 1.4) +
      0.12 * Math.cos(t * 0.19 - 0.8);
    const crossDraft = Math.sin(t * 0.33 + 0.6) * 0.55 + Math.cos(t * 0.58) * 0.3;
    return { gust, crossDraft };
  }

  // =========================================================================
  // 4. INDEPENDENT LIVING FULL-COLOUR ASCII EYES (BLINKING + GAZE TRACKING)
  // =========================================================================
  const eyeSystem = {
    blink: 0,
    blinkState: "idle",
    blinkTimer: 0,
    nextBlinkIn: 6.25,
    doubleBlinkPending: false,
    forcedBlink: null,

    gazeX: 0,
    gazeY: 0,
    targetGazeX: 0,
    targetGazeY: 0,
    idleSaccadeTimer: 2.2,
    idleTargetX: 0,
    idleTargetY: 0,
    shimmerPulse: 0,

    update(dt, elapsed, cursor) {
      if (prefersReducedMotion) {
        this.blink = 0;
        this.gazeX = 0;
        this.gazeY = 0;
        this.shimmerPulse = 0.5;
        return;
      }

      if (this.forcedBlink !== null) {
        this.blink = this.forcedBlink;
      } else if (elapsed > 5.4) {
        if (this.blinkState === "idle") {
          this.nextBlinkIn -= dt;
          if (this.nextBlinkIn <= 0) {
            this.blinkState = "closing";
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === "closing") {
          const closeDur = 0.082;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / closeDur, 0, 1);
          this.blink = p * p * (2.2 - 1.2 * p);
          if (p >= 1) {
            this.blink = 1;
            this.blinkState = "hold";
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === "hold") {
          const holdDur = 0.036;
          this.blinkTimer += dt;
          this.blink = 1;
          if (this.blinkTimer >= holdDur) {
            this.blinkState = "opening";
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === "opening") {
          const openDur = 0.148;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / openDur, 0, 1);
          const inv = 1 - p;
          this.blink = inv * inv * inv;
          if (p >= 1) {
            this.blink = 0;
            this.blinkState = "idle";
            if (this.doubleBlinkPending) {
              this.doubleBlinkPending = false;
              this.nextBlinkIn = 0.2 + Math.random() * 0.11;
            } else {
              this.nextBlinkIn = 2.8 + Math.random() * 3.5;
              this.doubleBlinkPending = Math.random() < 0.17;
            }
          }
        }
      }

      this.idleSaccadeTimer -= dt;
      if (this.idleSaccadeTimer <= 0) {
        this.idleSaccadeTimer = 2.2 + Math.random() * 3.4;
        this.idleTargetX = (Math.random() - 0.5) * 0.18;
        this.idleTargetY = (Math.random() - 0.5) * 0.08;
      }

      const cursorActiveWeight = cursor.active ? clamp(1 - cursor.idleTime / 4.2, 0, 1) : 0;
      if (cursorActiveWeight > 0.02 && elapsed > 5.4) {
        const dx = cursor.px - EYE_MID_X;
        const dy = cursor.py - EYE_MID_Y;
        const cx = Math.atan(dx / 150) * (2 / Math.PI) * 0.25;
        const cy = Math.atan(dy / 130) * (2 / Math.PI) * 0.15;
        this.targetGazeX = cx * cursorActiveWeight + this.idleTargetX * (1 - cursorActiveWeight);
        this.targetGazeY = cy * cursorActiveWeight + this.idleTargetY * (1 - cursorActiveWeight);
      } else {
        this.targetGazeX = this.idleTargetX;
        this.targetGazeY = this.idleTargetY;
      }

      const lerpRate = 1 - Math.exp(-dt * 5.6);
      this.gazeX += (this.targetGazeX - this.gazeX) * lerpRate;
      this.gazeY += (this.targetGazeY - this.gazeY) * lerpRate;

      this.shimmerPulse = 0.5 + 0.5 * Math.sin(elapsed * 2.15) * Math.cos(elapsed * 0.87 + 0.5);
    },

    evaluateEyeCell(i, origLum, origColorIdx) {
      const u = eyeU[i];
      const v = eyeV[i];
      const b = this.blink;

      const lidTop = -1.06 + b * 1.76;
      const lidBot = 1.06 - b * 0.18;

      const dome = Math.cos(u * 1.25) * 34 + Math.sin((v + 0.55) * 1.25) * 24;
      const creaseShadow = smoothstep(-0.35, -1.0, v) * 36;
      const microTex = (seedA[i] - 0.5) * 14;
      const lidSkinLum = clamp(152 + dome - creaseShadow + microTex, 68, 210);

      // Map dome luminance to sampled warm eyelid skin shades
      const lidIdx = clamp(Math.floor(((lidSkinLum - 68) / 142) * 3.99), 0, 3);
      const lidColorIdx = EYE_COLOR.lidShades[lidIdx];

      if (v < lidTop - 0.19) {
        return { lum: lidSkinLum, shimmer: 0, isLidSkin: true, colorIdx: lidColorIdx };
      }

      if (b > 0.05 && v <= lidTop + 0.18) {
        const edgeDist = Math.abs(v - lidTop) / 0.185;
        const lashLum = 18 + edgeDist * edgeDist * 40;
        return { lum: lashLum, shimmer: 0, isLidSkin: false, colorIdx: EYE_COLOR.lash };
      }

      if (b > 0.18 && v > lidBot) {
        return {
          lum: clamp(lidSkinLum * 0.9, 58, 185),
          shimmer: 0,
          isLidSkin: true,
          colorIdx: EYE_COLOR.lidShades[Math.max(0, lidIdx - 1)]
        };
      }

      // Open eye region: preserve exact sampled photo color & smoothly shift iris/catchlight
      let lum = origLum;
      let cIdx = origColorIdx;
      const gx = this.gazeX;
      const gy = this.gazeY;

      const restU = -0.02;
      const restV = -0.04;
      const irisRU = 0.42;
      const irisRV = 0.66;

      const dRest = Math.hypot((u - restU) / irisRU, (v - restV) / irisRV);
      const dNew = Math.hypot((u - (restU + gx)) / irisRU, (v - (restV + gy)) / irisRV);

      const mRest = 1 - smoothstep(0.52, 1.14, dRest);
      const mNew = 1 - smoothstep(0.52, 1.14, dNew);

      const deltaIris = mNew - mRest;
      lum -= deltaIris * 116;

      if (deltaIris > 0.24) {
        cIdx = dNew < 0.44 ? EYE_COLOR.pupil : EYE_COLOR.iris;
      } else if (deltaIris < -0.22) {
        lum = Math.max(lum, 152 + -deltaIris * 45);
        cIdx = EYE_COLOR.sclera;
      }

      // Subtle warm catchlight shifting smoothly with her iris
      const catchU = restU + gx - 0.14;
      const catchV = restV + gy + 0.22;
      const dCatch = Math.hypot((u - catchU) / 0.24, (v - catchV) / 0.35);
      const catchAmt = (1 - smoothstep(0.0, 1.0, dCatch)) * (1 - b);

      const shimmerStrength = catchAmt * (0.72 + 0.28 * this.shimmerPulse);
      lum += catchAmt * (58 + 24 * this.shimmerPulse);
      if (catchAmt > 0.46) {
        cIdx = EYE_COLOR.catchlight;
      }

      if (b > 0.05) {
        const shadowNearLid = 1 - smoothstep(0.18, 0.56, v - lidTop);
        lum *= 1 - shadowNearLid * 0.35 * b;
      }

      return { lum: clamp(lum, 14, 255), shimmer: shimmerStrength, isLidSkin: false, colorIdx: cIdx };
    }
  };

  // =========================================================================
  // 5. INTERACTIVE CURSOR DISPLACEMENT & RIPPLES
  // =========================================================================
  const MAX_RIPPLES = 8;
  const ripples = [];

  const cursor = {
    sx: -9999,
    sy: -9999,
    px: -9999,
    py: -9999,
    prevPx: -9999,
    prevPy: -9999,
    vx: 0,
    vy: 0,
    speed: 0,
    active: false,
    idleTime: 10,
    rippleCooldown: 0,

    onMove(clientX, clientY) {
      this.sx = clientX;
      this.sy = clientY;
      this.active = true;
      this.idleTime = 0;
    },

    onLeave() {
      this.active = false;
      this.vx = 0;
      this.vy = 0;
      this.speed = 0;
    },

    update(dt) {
      this.idleTime += dt;
      this.rippleCooldown = Math.max(0, this.rippleCooldown - dt);

      if (this.active) {
        const newPx = camera.screenToPortraitX(this.sx);
        const newPy = camera.screenToPortraitY(this.sy);
        if (this.prevPx < -5000) {
          this.prevPx = newPx;
          this.prevPy = newPy;
        }
        const rawVx = (newPx - this.prevPx) / Math.max(dt, 0.008);
        const rawVy = (newPy - this.prevPy) / Math.max(dt, 0.008);
        const damp = 1 - Math.exp(-dt * 12);
        this.vx += (clamp(rawVx, -900, 900) - this.vx) * damp;
        this.vy += (clamp(rawVy, -900, 900) - this.vy) * damp;
        this.speed = Math.hypot(this.vx, this.vy);
        this.px = newPx;
        this.py = newPy;
        this.prevPx = newPx;
        this.prevPy = newPy;

        if (!prefersReducedMotion && this.speed > 55 && this.rippleCooldown <= 0) {
          if (ripples.length >= MAX_RIPPLES) ripples.shift();
          ripples.push({
            x: newPx,
            y: newPy,
            radius: 10,
            maxRadius: 95 + Math.min(85, this.speed * 0.14),
            strength: Math.min(1.0, 0.35 + this.speed / 480),
            age: 0,
            life: 0.95
          });
          this.rippleCooldown = 0.11;
        }
      } else {
        const decay = Math.exp(-dt * 7);
        this.vx *= decay;
        this.vy *= decay;
        this.speed *= decay;
        this.prevPx = -9999;
        this.prevPy = -9999;
      }

      for (let r = ripples.length - 1; r >= 0; r -= 1) {
        const rp = ripples[r];
        rp.age += dt;
        const p = rp.age / rp.life;
        if (p >= 1) {
          ripples.splice(r, 1);
        } else {
          rp.radius = 10 + (rp.maxRadius - 10) * (1 - (1 - p) * (1 - p));
        }
      }
    }
  };

  window.addEventListener("pointermove", (e) => cursor.onMove(e.clientX, e.clientY), { passive: true });
  window.addEventListener(
    "pointerdown",
    (e) => {
      cursor.onMove(e.clientX, e.clientY);
      if (prefersReducedMotion) return;
      if (ripples.length >= MAX_RIPPLES) ripples.shift();
      ripples.push({
        x: camera.screenToPortraitX(e.clientX),
        y: camera.screenToPortraitY(e.clientY),
        radius: 8,
        maxRadius: 155,
        strength: 1.0,
        age: 0,
        life: 1.1
      });
    },
    { passive: true }
  );
  window.addEventListener("pointerleave", () => cursor.onLeave(), { passive: true });
  window.addEventListener("blur", () => cursor.onLeave(), { passive: true });

  // =========================================================================
  // MAIN SIMULATION & RENDER LOOP
  // =========================================================================
  camera.resize();
  window.addEventListener("resize", () => camera.resize());

  let startTime = performance.now();
  let lastTime = startTime;
  let manualElapsed = null;

  function renderFrame(now) {
    const rawDt = (now - lastTime) * 0.001;
    const dt = clamp(rawDt, 0.001, 0.05);
    lastTime = now;

    const elapsed = prefersReducedMotion
      ? ZOOM_END + 1
      : manualElapsed !== null
        ? manualElapsed
        : (now - startTime) * 0.001;

    camera.update(elapsed);
    cursor.update(dt);
    eyeSystem.update(dt, elapsed, cursor);

    const wind = computeWindState(elapsed);
    const hairFlowStrength = prefersReducedMotion ? 0 : smoothstep(0.6, 5.4, elapsed);
    const liveRamp = prefersReducedMotion ? 0 : smoothstep(3.8, 6.2, elapsed);
    const breathPhase = elapsed * 1.15;
    const bodyBreathY = Math.sin(breathPhase) * 0.72 * liveRamp;
    const faceBreathY = Math.sin(breathPhase - 0.55) * 0.28 * liveRamp;
    const faceBreathX = Math.sin(elapsed * 0.42) * 0.16 * liveRamp;

    bucketCnt.fill(0);
    glowBucketCnt.fill(0);

    const scale = camera.scale;
    const offX = camera.offsetX;
    const offY = camera.offsetY;
    const interactRamp = prefersReducedMotion ? 0 : smoothstep(2.5, 5.2, elapsed);
    const curRadius = 96;
    const curRadiusSq = curRadius * curRadius;
    const springK = 28.0;
    const damping = Math.exp(-dt * 7.8);

    for (let i = 0; i < N; i += 1) {
      const tSpawn = spawnTime[i];
      if (!prefersReducedMotion && elapsed < tSpawn) continue;

      const reg = regionArr[i];
      const bx = baseX[i];
      const by = baseY[i];
      const tLock = lockTime[i];

      let px = bx;
      let py = by;
      let lum = baseLum[i];
      let charIdx = baseIdx[i];
      let cIdx = baseColorIdx[i];
      let extraGlow = 0;

      // Phase 1: Progressive top-to-bottom materialization
      if (!prefersReducedMotion && elapsed < tLock) {
        const dur = tLock - tSpawn;
        const p = clamp((elapsed - tSpawn) / dur, 0, 1);
        const hold = floatHold[i];
        let matAlpha = 1.0;

        if (hold > 0 && p > 1 - hold) {
          const hp = (p - (1 - hold)) / hold;
          const hoverEase = 1 - smootherstep(0, 1, hp);
          px += Math.sin(elapsed * 9.5 + seedA[i] * 20) * 3.8 * hoverEase;
          py += Math.cos(elapsed * 7.5 + seedB[i] * 20) * 3.2 * hoverEase - 5.5 * hoverEase;
          matAlpha = 0.72 + 0.28 * hp;
        } else {
          const fp = hold > 0 ? p / (1 - hold) : p;
          const inv = 1 - fp;
          const fallEase = inv * inv * inv;
          py += fallStartY[i] * fallEase;
          px += fallDriftX[i] * fallEase + Math.sin(fp * Math.PI * 2 + seedA[i] * 6.28) * 5.0 * inv;
          matAlpha = smoothstep(0.0, 0.22, fp) * (0.45 + 0.55 * fp);
        }

        if (p < 0.82) {
          const gStep = Math.floor(elapsed * 14 + seedB[i] * 10) % FALL_GLYPHS.length;
          charIdx = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(2, charIdx))));
        }
        lum = lum * matAlpha;
      } else if (!prefersReducedMotion) {
        const sinceLock = elapsed - tLock;
        if (sinceLock < 0.42) {
          const gleam = 1 - sinceLock / 0.42;
          const g2 = gleam * gleam;
          extraGlow += g2 * 0.45;
        }
      }

      // Layer 1: Flowing ASCII hijab/hair
      if (reg === R_HAIR) {
        const hw = hairWeight[i] * hairFlowStrength;
        const hs = hairStrand[i];
        const hz = hairZone[i];
        const strandPhase = hs * 0.78 + seedA[i] * 0.35;

        let waveX = 0;
        let waveY = 0;
        let waveCrest = 0;

        if (hz === 0) {
          const w1 = Math.sin(by * 0.022 - elapsed * 1.45 + strandPhase);
          waveX = w1 * 3.2 * hw * wind.gust;
          waveY = Math.cos(by * 0.022 - elapsed * 1.45 + strandPhase) * 1.1 * hw;
          waveCrest = w1;
        } else if (hz === 1) {
          const w1 = Math.sin(by * 0.0175 - elapsed * 1.85 + strandPhase);
          const w2 = Math.sin(by * 0.036 - elapsed * 2.95 + strandPhase * 1.65);
          const w3 = Math.sin(by * 0.0105 - elapsed * 1.02 + hs * 0.42);
          waveX = (w1 * 7.8 + w2 * 2.8 + w3 * 4.4 * wind.gust + wind.crossDraft * 2.4) * hw;
          waveY = (Math.cos(by * 0.0175 - elapsed * 1.85 + strandPhase) * 2.0 + w2 * 0.8) * hw;
          waveCrest = 0.65 * w1 + 0.35 * w2;
        } else if (hz === 2) {
          const w1 = Math.sin(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9);
          const w2 = Math.sin(by * 0.039 - elapsed * 2.68 + strandPhase * 1.4);
          waveX = (w1 * 5.8 + w2 * 2.2 + wind.crossDraft * 2.0) * hw * wind.gust;
          waveY = Math.cos(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9) * 1.8 * hw;
          waveCrest = 0.65 * w1 + 0.35 * w2;
        } else {
          const w1 = Math.sin(by * 0.025 - elapsed * 2.18 + strandPhase * 1.25 + 0.9);
          const w2 = Math.cos(by * 0.045 - elapsed * 3.15 + seedB[i] * 6.28);
          waveX = (w1 * 5.2 + w2 * 2.0) * hw * wind.gust;
          waveY = Math.cos(by * 0.025 - elapsed * 2.18 + strandPhase) * 1.8 * hw;
          waveCrest = 0.6 * w1 + 0.4 * w2;
        }

        px += waveX;
        py += waveY;

        if ((prefersReducedMotion || elapsed >= tLock) && charIdx > 0 && !prefersReducedMotion) {
          charIdx = clamp(charIdx + Math.round(waveCrest * 1.15 * hw), 1, RAMP_LEN - 1);
          if (waveCrest > 0.65 && lum > 65) {
            extraGlow += (waveCrest - 0.65) * 0.36 * hw;
          }
        }
      } else if (reg === R_EYE_L || reg === R_EYE_R) {
        // Layer 2: Living full-colour ASCII eyes
        px += faceBreathX;
        py += faceBreathY;
        if (prefersReducedMotion || elapsed >= tLock) {
          const res = eyeSystem.evaluateEyeCell(i, lum, cIdx);
          lum = res.lum;
          cIdx = res.colorIdx;
          if (lum < 14) {
            charIdx = 0;
          } else if (res.isLidSkin) {
            const lidStep = clamp(
              Math.floor(((lum - 48) / 172) * (LID_SKIN_RAMP.length - 1)),
              0,
              LID_SKIN_RAMP.length - 1
            );
            charIdx = LID_SKIN_RAMP[lidStep];
          } else {
            charIdx = clamp(Math.floor(Math.pow(lum / 255, 0.92) * (RAMP_LEN - 1)), 1, RAMP_LEN - 1);
          }
          extraGlow += res.shimmer * 0.72;
        }
      } else if (reg === R_FACE) {
        // Layer 3: Subtle face breathing
        px += faceBreathX;
        py += faceBreathY;
      } else if (reg === R_BODY) {
        py += bodyBreathY;
      }

      // Layer 4: Subtle organic ASCII shimmer (preserves real RGB hues)
      if (!prefersReducedMotion && elapsed >= tLock && charIdx > 0 && reg !== R_EYE_L && reg !== R_EYE_R) {
        const flicker = Math.sin(elapsed * (1.8 + seedA[i] * 2.9) + seedB[i] * 62.8);
        if (seedC[i] > 0.88 && lum > 115 && flicker > 0.82) {
          charIdx = clamp(charIdx + (seedA[i] > 0.5 ? 1 : -1), 1, RAMP_LEN - 1);
        }
      }

      // Layer 5: Interactive cursor repulsion & concentric ripple waves
      let forceX = 0;
      let forceY = 0;
      let rippleGlint = 0;

      if (interactRamp > 0.01 && elapsed >= tLock) {
        const resp =
          reg === R_HAIR
            ? 1.55
            : reg === R_EYE_L || reg === R_EYE_R
              ? 0.2
              : reg === R_FACE
                ? 0.42
                : reg === R_BG
                  ? 0.35
                  : 0.88;

        if (cursor.active) {
          const dx = px - cursor.px;
          const dy = py - cursor.py;
          const d2 = dx * dx + dy * dy;
          if (d2 < curRadiusSq && d2 > 0.001) {
            const dist = Math.sqrt(d2);
            const falloff = 1 - dist / curRadius;
            const smoothF = falloff * falloff * (3 - 2 * falloff);
            const nx = dx / dist;
            const ny = dy / dist;

            const push = 290 * smoothF * resp * interactRamp;
            forceX += nx * push - ny * push * 0.16;
            forceY += ny * push + nx * push * 0.16;

            if (reg === R_HAIR && cursor.speed > 12) {
              const drag = smoothF * 0.48 * hairWeight[i] * interactRamp;
              forceX += cursor.vx * drag;
              forceY += cursor.vy * drag;
            }
            rippleGlint += smoothF * 0.42 * resp;
          }
        }

        for (let r = 0; r < ripples.length; r += 1) {
          const rp = ripples[r];
          const dx = px - rp.x;
          const dy = py - rp.y;
          const dist = Math.hypot(dx, dy);
          const band = Math.abs(dist - rp.radius);
          if (band < 26 && dist > 1) {
            const wave = Math.cos((band / 26) * Math.PI * 0.5);
            const env = (1 - rp.age / rp.life) * rp.strength * wave * wave;
            const nx = dx / dist;
            const ny = dy / dist;
            const rPush = 230 * env * resp * interactRamp;
            forceX += nx * rPush;
            forceY += ny * rPush;
            rippleGlint += env * 0.55;
          }
        }
      }

      let vx = (curVelX[i] + (forceX - curOffX[i] * springK) * dt) * damping;
      let vy = (curVelY[i] + (forceY - curOffY[i] * springK) * dt) * damping;
      let ox = curOffX[i] + vx * dt;
      let oy = curOffY[i] + vy * dt;

      const maxDisp =
        reg === R_HAIR
          ? 30
          : reg === R_FACE || reg === R_EYE_L || reg === R_EYE_R
            ? 7.5
            : reg === R_BG
              ? 11
              : 18;
      const dMag = Math.hypot(ox, oy);
      if (dMag > maxDisp) {
        const s = maxDisp / dMag;
        ox *= s;
        oy *= s;
      }

      curVelX[i] = vx;
      curVelY[i] = vy;
      curOffX[i] = ox;
      curOffY[i] = oy;

      px += ox;
      py += oy;

      if (rippleGlint > 0.08 && charIdx > 0) {
        extraGlow += Math.min(0.45, rippleGlint);
      }

      if (charIdx <= 0 || lum < 12) continue;

      const sx = offX + px * scale;
      const sy = offY + py * scale;
      if (sx < -24 || sx > vw + 24 || sy < -24 || sy > vh + 24) continue;

      const pos = bucketCnt[cIdx]++;
      bucketChar[cIdx][pos] = charIdx;
      bucketX[cIdx][pos] = sx;
      bucketY[cIdx][pos] = sy;

      // Color-matched subtle glow on skin highlights, eyes, and bright accents
      if ((lum > 142 && reg !== R_BG) || extraGlow > 0.16) {
        const gPos = glowBucketCnt[cIdx]++;
        glowBucketChar[cIdx][gPos] = charIdx;
        glowBucketX[cIdx][gPos] = sx;
        glowBucketY[cIdx][gPos] = sy;
      }
    }

    // Falling Phase 1 digital dust
    if (!prefersReducedMotion && elapsed < PHASE1_END + 0.35) {
      const dustFade = smoothstep(0.0, 0.45, elapsed) * (1 - smoothstep(PHASE1_END - 0.9, PHASE1_END + 0.2, elapsed));
      const frontierY = clamp((elapsed / (PHASE1_END - 0.25)) * SRC_H, 0, SRC_H);
      for (let k = 0; k < INTRO_PARTICLES; k += 1) {
        const p = introP[k];
        const py = ((p.y + elapsed * p.speed) % (SRC_H + 140)) - 70;
        const distAhead = py - frontierY;
        if (distAhead > 110 || py < -30) continue;
        const localFade = dustFade * (1 - smoothstep(15, 110, distAhead));
        if (localFade < 0.15) continue;

        const px = p.x + Math.sin(elapsed * p.swayFreq + p.phase) * p.swayAmp;
        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        const pos = bucketCnt[DUST_COLOR_IDX]++;
        bucketChar[DUST_COLOR_IDX][pos] = p.glyphIdx;
        bucketX[DUST_COLOR_IDX][pos] = sx;
        bucketY[DUST_COLOR_IDX][pos] = sy;
      }
    }

    // Stray drifting hijab/hair characters using their actual sampled hair colors
    if (!prefersReducedMotion && elapsed > 3.2 && strayParticles.length > 0) {
      for (let k = 0; k < strayParticles.length; k += 1) {
        const sp = strayParticles[k];
        const hi = sp.homeIdx;
        if (elapsed < lockTime[hi]) continue;

        const cycle = ((elapsed + sp.phase) % sp.period) / sp.period;
        if (cycle > 0.68) continue;
        const p = cycle / 0.68;
        const arc = Math.sin(p * Math.PI);
        const arcSmooth = arc * arc;

        const px =
          baseX[hi] +
          sp.driftX * arcSmooth * wind.gust +
          Math.sin(p * Math.PI * 2 * sp.curlFreq + sp.phase) * 5.0 * arc;
        const py =
          baseY[hi] +
          sp.driftY * arcSmooth +
          Math.cos(p * Math.PI * 2 + sp.phase) * 4.0 * arc;

        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        const cIdx = baseColorIdx[hi];
        const pos = bucketCnt[cIdx]++;
        bucketChar[cIdx][pos] = sp.glyphIdx;
        bucketX[cIdx][pos] = sx;
        bucketY[cIdx][pos] = sy;
      }
    }

    // Pass 1: Pure #000000 background + full-colour crisp ASCII characters
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, vw, vh);

    const fontSize = Math.max(5.5, CELL_H * scale * 1.13);
    ctx.font = `500 ${fontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", "Liberation Mono", "Courier New", monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (let b = 0; b < COLOR_COUNT; b += 1) {
      const cnt = bucketCnt[b];
      if (cnt === 0) continue;
      ctx.fillStyle = PALETTE[b];
      const chars = bucketChar[b];
      const xs = bucketX[b];
      const ys = bucketY[b];
      for (let j = 0; j < cnt; j += 1) {
        ctx.fillText(RAMP[chars[j]], xs[j], ys[j]);
      }
    }

    // Pass 2: Subtle color-matched bloom matching the portrait's own RGB colours
    const gw = glowCanvas.width;
    const gh = glowCanvas.height;
    const gsx = gw / vw;
    const gsy = gh / vh;

    glowCtx.clearRect(0, 0, gw, gh);
    const gFontSize = Math.max(2.5, fontSize * gsy * 1.18);
    glowCtx.font = `600 ${gFontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", monospace`;
    glowCtx.textAlign = "center";
    glowCtx.textBaseline = "middle";

    let hasGlow = false;
    for (let b = 0; b < COLOR_COUNT; b += 1) {
      const cnt = glowBucketCnt[b];
      if (cnt === 0) continue;
      hasGlow = true;
      glowCtx.fillStyle = PALETTE_GLOW[b];
      const chars = glowBucketChar[b];
      const xs = glowBucketX[b];
      const ys = glowBucketY[b];
      for (let j = 0; j < cnt; j += 1) {
        glowCtx.fillText(RAMP[chars[j]], xs[j] * gsx, ys[j] * gsy);
      }
    }

    if (hasGlow) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = 0.26;
      if ("filter" in ctx) {
        ctx.filter = "blur(3.5px)";
      }
      ctx.drawImage(glowCanvas, 0, 0, vw, vh);
      ctx.restore();
    }

    window.requestAnimationFrame(renderFrame);
  }

  // Non-intrusive verification hook
  window.__WALLPAPER__ = {
    setElapsed(t) {
      manualElapsed = t;
    },
    clearElapsed() {
      manualElapsed = null;
      startTime = performance.now();
    },
    setBlink(b) {
      eyeSystem.forcedBlink = b;
    },
    setCursor(x, y) {
      cursor.onMove(x, y);
    },
    clearCursor() {
      cursor.onLeave();
    },
    getStats() {
      return {
        cells: N,
        colors: COLOR_COUNT,
        scale: camera.scale,
        zoomProgress: camera.zoomProgress,
        blink: eyeSystem.blink,
        gazeX: eyeSystem.gazeX,
        gazeY: eyeSystem.gazeY
      };
    }
  };

  window.requestAnimationFrame(renderFrame);
})();
