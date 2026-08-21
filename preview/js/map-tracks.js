/**
 * 轨迹图层：Canvas 直接渲染（圆点 + 箭头），绕过 MapLibre 渲染管线。
 *
 * 之前：641K GeoJSON Feature → source.setData() → MapLibre parse → GPU upload → circle layer
 * 现在：allRows 数组 → filter → Canvas fillRect/stroke → 一帧完成
 */

// Row format: [lng, lat, heading, speed, distance, accuracy, altitude, data_time, time_visually, province, city, county, town]
const R = { LNG:0, LAT:1, HDG:2, SPD:3, DIST:4, ACC:5, ALT:6, DT:7, TV:8, PROV:9, CITY:10, CNTY:11, TOWN:12 };

let map;
let allRows = [];
let dataBounds = { speedMax: 300, distMaxM: 1000000 };
let canvas, ctx;
let drawRaf = 0;
let drawDirty = false;
let currentFilters = {
  timeFrom: null, timeTo: null,
  speedMin: null, speedMax: null,
  distMin: null, distMax: null,
  month: null,
  mode: "dot",
};

// ── visual constants ───────────────────────────────────────

// ── config (mutable by panel) ──────────────────────────────

const cfg = {
  dotSize: 3,
  dotColor: "#3b82f6",
  dotAlpha: 0.6,
  arrowLen: 14,
  arrowWidth: 2,
  headLen: 5,
  arrowColor: "#2563eb",
  headColor: "#3b82f6",
  arrowAlpha: 0.72,
  heatRadius: 50,
  heatIntensity: 0.5,
  heatTheme: "blue-red",
  heatMetric: "count",
  heatGridSize: 0.02,
  blockCellSize: 0.5,
  blockMetric: "count",
  blockLowColor: "#3b82f6",
  blockHighColor: "#ef4444",
  blockAlpha: 0.7,
  blockLabels: true,
  blockMinFilter: 0, // 0–100%, percentage of metric range as minimum threshold
  sampleGap: 5,
  sampleLevel: 3,
};

let blockCache = null;
let blockVisibleCells = [];
let blockPopupChart = null;
let popupCell = null;
let popupMetric = "cnt";

// ── zoom sampling table ───────────────────────────────────
// level 1=极速 2=流畅 3=均衡 4=精细 5=超细 6=全量
const SAMPLE_TABLE = {
  1: [50, 20, 8, 4, 2],
  2: [30, 12, 6, 3, 1],
  3: [18, 8,  4, 2, 1],
  4: [10, 5,  3, 1, 1],
  5: [6,  3,  2, 1, 1],
  6: [2,  1,  1, 1, 1],
};

// ── init ───────────────────────────────────────────────────

export function initTracks(_map) {
  map = _map;
  log("初始化图层...");
  initCanvas();
  bindFilterPanel();
  bindConfigPanel();
  bindResetView();
  map.on("move", () => { hideBlockPopup(); scheduleDraw(); });
  map.on("zoom", scheduleDraw);

  // block mode click → popup (use map event, not canvas, so zoom/pan work)
  map.on("click", (e) => {
    if (currentFilters.mode !== "block" || !blockCache || blockCache._building) return;
    const cs = cfg.blockCellSize;
    const li = Math.floor(e.lngLat.lng / cs);
    const lai = Math.floor(e.lngLat.lat / cs);
    const vc = blockVisibleCells.find(v => v.key === `${li},${lai}`);
    if (vc) showBlockPopup(vc, e.point.x + map.getContainer().getBoundingClientRect().left, e.point.y + map.getContainer().getBoundingClientRect().top);
    else hideBlockPopup();
  });

  document.getElementById("blockPopupClose").addEventListener("click", hideBlockPopup);

  loadAllTracks();

  // Reload on settings change
  window.addEventListener("settings-changed", () => {
    log("设置已变更，重新加载数据...");
    loadAllTracks();
  });
}

// ── canvas setup ───────────────────────────────────────────

function initCanvas() {
  const container = map.getContainer();
  canvas = document.createElement("canvas");
  canvas.id = "track-canvas";
  Object.assign(canvas.style, {
    position:"absolute", top:"0", left:"0", width:"100%", height:"100%",
    pointerEvents:"none", zIndex:"5",
  });
  container.appendChild(canvas);
  ctx = canvas.getContext("2d");
  syncCanvasSize();
  new ResizeObserver(syncCanvasSize).observe(container);
}

function syncCanvasSize() {
  const { width, height } = map.getContainer().getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.width = width + "px";
  canvas.style.height = height + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawDirty = true;
}

// ── scheduling ─────────────────────────────────────────────

function scheduleDraw() {
  drawDirty = true;
  cancelAnimationFrame(drawRaf);
  drawRaf = requestAnimationFrame(render);
}

// ── main render ────────────────────────────────────────────

function getStep(z) {
  const t = SAMPLE_TABLE[cfg.sampleLevel];
  if (z < 8) return t[0];
  if (z < 10) return t[1];
  if (z < 12) return t[2];
  if (z < 14) return t[3];
  return t[4];
}

function render() {
  drawDirty = false;
  drawRaf = 0;


  const filtered = applyFilterTo(allRows);
  const isArrow = currentFilters.mode === "arrow";

  const w = canvas.width / (window.devicePixelRatio || 1);
  const h = canvas.height / (window.devicePixelRatio || 1);
  ctx.clearRect(0, 0, w, h);

  const z = map.getZoom();
  const step = getStep(z);

  let drawn;
  if (currentFilters.mode === "heat") {
    drawn = drawHeatmap(filtered, 1, w, h); // heatmap uses all points, no zoom sampling
  } else if (currentFilters.mode === "block") {
    drawn = drawBlocks(filtered, w, h);
  } else if (isArrow) {
    drawn = drawArrows(filtered, step, w, h);
  } else {
    drawn = drawDots(filtered, step, w, h);
  }

  const label = { dot: "点", arrow: "箭头", heat: "热力", block: "区块" }[currentFilters.mode];
  if (currentFilters.mode === "block") {
    if (blockCache && !blockCache._building) {
      log(`${drawn.toLocaleString()} 格 @ ${cfg.blockCellSize.toFixed(3)}°`);
    }
  } else if (currentFilters.mode === "heat") {
    const mlabel = { count: "点密度", duration: "停留时长", days: "日数" }[cfg.heatMetric] || "热力";
    log(`${drawn.toLocaleString()} ${mlabel} (全量)`);
  } else {
    log(`${drawn.toLocaleString()} ${label} (1/${step}, ≤${cfg.sampleGap}px @ z${z.toFixed(1)})`);
  }
}

// ── dot rendering ──────────────────────────────────────────

function hexToRGBA(hex, alpha) {
  const r = parseInt(hex.slice(1,3), 16);
  const g = parseInt(hex.slice(3,5), 16);
  const b = parseInt(hex.slice(5,7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function drawDots(rows, step, w, h) {
  ctx.fillStyle = hexToRGBA(cfg.dotColor, cfg.dotAlpha);
  const r = cfg.dotSize / 2;
  const d = cfg.dotSize;
  const maxGap = cfg.sampleGap;

  let px = -1e9, py = -1e9, pi = -step;
  let drawn = 0;

  for (let i = 0; i < rows.length; i += step) {
    const row = rows[i];
    const pt = map.project([row[R.LNG], row[R.LAT]]);
    if (pt.x < -d || pt.x > w + d || pt.y < -d || pt.y > h + d) continue;

    if (pi >= 0) {
      const dx = pt.x - px, dy = pt.y - py;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > maxGap && i - pi > 1) {
        const segs = Math.ceil(dist / maxGap);
        const sub = Math.max(1, Math.floor((i - pi) / segs));
        for (let j = pi + sub; j < i; j += sub) {
          const mr = rows[j];
          const mp = map.project([mr[R.LNG], mr[R.LAT]]);
          if (mp.x < -d || mp.x > w + d || mp.y < -d || mp.y > h + d) continue;
          ctx.fillRect(mp.x - r, mp.y - r, d, d);
          drawn++;
        }
      }
    }

    ctx.fillRect(pt.x - r, pt.y - r, d, d);
    px = pt.x; py = pt.y; pi = i;
    drawn++;
  }
  return drawn;
}

// ── arrow rendering ────────────────────────────────────────

function drawArrows(rows, step, w, h) {
  const aLen = cfg.arrowLen;
  const hLen = cfg.headLen;
  const maxGap = cfg.sampleGap;

  // Collect draw points with gap-aware sampling (single project per point)
  const drawPts = [];
  let px = -1e9, py = -1e9, pi = -step;

  for (let i = 0; i < rows.length; i += step) {
    const r = rows[i];
    const pt = map.project([r[R.LNG], r[R.LAT]]);
    if (pt.x < -60 || pt.x > w + 60 || pt.y < -60 || pt.y > h + 60) continue;

    if (pi >= 0) {
      const dx = pt.x - px, dy = pt.y - py;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > maxGap && i - pi > 1) {
        const segs = Math.ceil(dist / maxGap);
        const sub = Math.max(1, Math.floor((i - pi) / segs));
        for (let j = pi + sub; j < i; j += sub) {
          const mr = rows[j];
          const mp = map.project([mr[R.LNG], mr[R.LAT]]);
          if (mp.x < -60 || mp.x > w + 60 || mp.y < -60 || mp.y > h + 60) continue;
          drawPts.push({ x: mp.x, y: mp.y, hRad: mr[R.HDG] * Math.PI / 180 });
        }
      }
    }

    drawPts.push({ x: pt.x, y: pt.y, hRad: r[R.HDG] * Math.PI / 180 });
    px = pt.x; py = pt.y; pi = i;
  }

  // Pass 1: lines
  ctx.strokeStyle = hexToRGBA(cfg.arrowColor, cfg.arrowAlpha);
  ctx.lineWidth = cfg.arrowWidth;
  ctx.lineCap = "round";
  ctx.beginPath();
  for (const p of drawPts) {
    const ux = Math.sin(p.hRad);
    const uy = -Math.cos(p.hRad);
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + ux * aLen, p.y + uy * aLen);
  }
  ctx.stroke();

  // Pass 2: arrowheads
  ctx.fillStyle = hexToRGBA(cfg.headColor, cfg.arrowAlpha + 0.1);
  ctx.beginPath();
  for (const p of drawPts) {
    const ux = Math.sin(p.hRad);
    const uy = -Math.cos(p.hRad);
    const px_ = Math.cos(p.hRad);
    const py_ = Math.sin(p.hRad);

    const tipX = p.x + ux * aLen;
    const tipY = p.y + uy * aLen;
    const bx = tipX - ux * hLen;
    const by = tipY - uy * hLen;
    const hs = hLen * 0.4;

    ctx.moveTo(tipX, tipY);
    ctx.lineTo(bx + px_ * hs, by + py_ * hs);
    ctx.lineTo(bx - px_ * hs, by - py_ * hs);
    ctx.closePath();
  }
  ctx.fill();

  return drawPts.length;
}

// ── heatmap (KDE via 2D histogram + Gaussian blur) ──────────
// Algorithm: bin points → separable Gaussian blur → log compress → intensity-scaled color map
// Gradient themes: configurable multi-stop color ramps for density visualization

const HEAT_THEMES = {
  "blue-red": [
    [0.00, 0,0,0,0],
    [0.08, 0,0,200,0.18],
    [0.16, 0,50,255,0.30],
    [0.25, 0,150,255,0.42],
    [0.35, 0,220,220,0.52],
    [0.45, 0,240,150,0.60],
    [0.55, 80,255,80,0.67],
    [0.65, 200,255,0,0.74],
    [0.75, 255,220,0,0.80],
    [0.85, 255,140,0,0.86],
    [0.93, 255,40,0,0.91],
    [1.00, 160,0,0,0.95],
  ],
  "green-red": [
    [0.00, 0,0,0,0],
    [0.10, 0,80,0,0.20],
    [0.25, 0,180,0,0.38],
    [0.40, 80,230,0,0.52],
    [0.55, 200,255,0,0.64],
    [0.70, 255,220,0,0.76],
    [0.85, 255,120,0,0.86],
    [1.00, 180,0,0,0.95],
  ],
  "purple-orange": [
    [0.00, 0,0,0,0],
    [0.10, 60,0,80,0.22],
    [0.25, 120,0,160,0.38],
    [0.40, 180,40,180,0.52],
    [0.55, 220,80,140,0.64],
    [0.70, 255,120,80,0.76],
    [0.85, 255,180,40,0.86],
    [1.00, 255,140,0,0.95],
  ],
  "cool": [
    [0.00, 0,0,0,0],
    [0.08, 0,20,80,0.22],
    [0.20, 0,60,160,0.38],
    [0.35, 0,120,220,0.52],
    [0.50, 0,180,240,0.64],
    [0.65, 40,210,250,0.74],
    [0.80, 120,230,255,0.84],
    [1.00, 200,245,255,0.95],
  ],
};

let heatLUT = null;
let heatLUTTheme = null;

function buildHeatLUT(stops) {
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let lo = stops[0], hi = stops[stops.length - 1];
    for (let s = 0; s < stops.length - 1; s++) {
      if (t >= stops[s][0] && t <= stops[s + 1][0]) { lo = stops[s]; hi = stops[s + 1]; break; }
    }
    const f = (t - lo[0]) / (hi[0] - lo[0] || 0.001);
    lut[i * 4]     = Math.round(lo[1] + (hi[1] - lo[1]) * f);
    lut[i * 4 + 1] = Math.round(lo[2] + (hi[2] - lo[2]) * f);
    lut[i * 4 + 2] = Math.round(lo[3] + (hi[3] - lo[3]) * f);
    lut[i * 4 + 3] = Math.round((lo[4] + (hi[4] - lo[4]) * f) * 255);
  }
  heatLUT = lut;
  heatLUTTheme = cfg.heatTheme;
}

function getHeatLUT() {
  if (!heatLUT || heatLUTTheme !== cfg.heatTheme) {
    buildHeatLUT(HEAT_THEMES[cfg.heatTheme] || HEAT_THEMES["blue-red"]);
  }
  return heatLUT;
}

function drawHeatmap(rows, step, w, h) {
  const cellPx = 1;
  const gw = Math.ceil(w / cellPx);
  const gh = Math.ceil(h / cellPx);
  const gs = gw * gh;
  const metric = cfg.heatMetric;

  // ── Step 1: 2D histogram ──
  const hist = new Float32Array(gs);
  if (metric === "count") {
    for (let i = 0; i < rows.length; i += step) {
      const pt = map.project([rows[i][R.LNG], rows[i][R.LAT]]);
      if (pt.x < 0 || pt.x > w || pt.y < 0 || pt.y > h) continue;
      const cx = Math.floor(pt.x / cellPx);
      const cy = Math.floor(pt.y / cellPx);
      if (cx >= 0 && cx < gw && cy >= 0 && cy < gh) {
        hist[cy * gw + cx]++;
      }
    }
  } else if (metric === "duration") {
    // Per-point stay-weight: each point's weight = dt to next point if keepDuration() holds.
    // Produces a dense histogram identical in structure to point-density mode.
    let pdt = null, plat = null, plng = null;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      let wgt = 0;
      if (pdt !== null && r[R.DT] != null) {
        const dt = r[R.DT] - pdt;
        if (dt > 0 && (dt < DURATION_GAP_SEC || haversineM(plat, plng, r[R.LAT], r[R.LNG]) <= DURATION_MAX_DIST)) {
          wgt = dt;
        }
      }
      pdt = r[R.DT]; plat = r[R.LAT]; plng = r[R.LNG];
      if (wgt <= 0) continue;
      const pt = map.project([r[R.LNG], r[R.LAT]]);
      if (pt.x < 0 || pt.x > w || pt.y < 0 || pt.y > h) continue;
      const cx = Math.floor(pt.x / cellPx);
      const cy = Math.floor(pt.y / cellPx);
      if (cx >= 0 && cx < gw && cy >= 0 && cy < gh) {
        hist[cy * gw + cx] += wgt;
      }
    }
  } else {
    // Days: grid-based, fill each cell's screen rectangle so adjacent cells have no gaps
    const grid = buildHeatGrid(rows);
    const cs = cfg.heatGridSize;
    for (const [li, col] of grid) {
      for (const [lai, cell] of col) {
        const wgt = cell.days.size;
        if (wgt <= 0) continue;
        const minLng = li * cs, maxLng = minLng + cs;
        const minLat = lai * cs, maxLat = minLat + cs;
        const tl = map.project([minLng, maxLat]);
        const br = map.project([maxLng, minLat]);
        const sx = Math.max(0, Math.floor(tl.x / cellPx));
        const sy = Math.max(0, Math.floor(tl.y / cellPx));
        const ex = Math.min(gw - 1, Math.floor(br.x / cellPx));
        const ey = Math.min(gh - 1, Math.floor(br.y / cellPx));
        for (let y = sy; y <= ey; y++) {
          const ro = y * gw;
          for (let x = sx; x <= ex; x++) {
            hist[ro + x] += wgt;
          }
        }
      }
    }
  }

  // ── Step 2: separable Gaussian blur ──
  const sigma = cfg.heatRadius / cellPx / 3;
  const kr = Math.max(1, Math.ceil(sigma * 3));
  const ksize = kr * 2 + 1;
  const kernel = new Float32Array(ksize);
  let ksum = 0;
  for (let i = -kr; i <= kr; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + kr] = v;
    ksum += v;
  }
  for (let i = 0; i < ksize; i++) kernel[i] /= ksum;

  // Horizontal pass
  const tmp = new Float32Array(gs);
  for (let y = 0; y < gh; y++) {
    const ro = y * gw;
    for (let x = 0; x < gw; x++) {
      let v = 0;
      for (let k = -kr; k <= kr; k++) {
        const sx = x + k;
        if (sx >= 0 && sx < gw) v += hist[ro + sx] * kernel[k + kr];
      }
      tmp[ro + x] = v;
    }
  }

  // Vertical pass → write back to hist as log-density
  let maxLog = 0;
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      let v = 0;
      for (let k = -kr; k <= kr; k++) {
        const sy = y + k;
        if (sy >= 0 && sy < gh) v += tmp[sy * gw + x] * kernel[k + kr];
      }
      const ld = v > 0 ? Math.log1p(v) : 0;
      hist[y * gw + x] = ld;
      if (ld > maxLog) maxLog = ld;
    }
  }

  if (maxLog === 0) return 0;

  // ── Step 3: intensity-scaled color ramp → ImageData ──
  const intensityMul = cfg.heatIntensity * 4;
  const lut = getHeatLUT();
  const img = new ImageData(gw, gh);
  const pix = img.data;

  let drawn = 0;
  for (let i = 0; i < gs; i++) {
    const ld = hist[i];
    const pi = i * 4;
    if (ld <= 0) continue;
    const t = Math.min(ld / maxLog * intensityMul, 1);
    if (t < 0.005) continue;

    const li = Math.min(Math.floor(t * 255), 255) * 4;
    pix[pi]     = lut[li];
    pix[pi + 1] = lut[li + 1];
    pix[pi + 2] = lut[li + 2];
    pix[pi + 3] = lut[li + 3];
    drawn++;
  }

  // Composite via offscreen canvas
  const off = document.createElement("canvas");
  off.width = gw;
  off.height = gh;
  off.getContext("2d").putImageData(img, 0, 0);
  ctx.drawImage(off, 0, 0, gw, gh, 0, 0, w, h);

  return drawn;
}

// ── block (grid) rendering ─────────────────────────────────

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const DURATION_GAP_SEC = 21600; // 6h
const DURATION_MAX_DIST = 2000;  // 2km

function blockCacheKey() {
  const f = currentFilters;
  return [f.month, f.timeFrom, f.timeTo, f.speedMin, f.speedMax, f.distMin, f.distMax, cfg.blockCellSize, window._minDayDur || 0].join("|");
}

// grid stored as Map<lngIdx, Map<latIdx, cell>> for fast spatial lookup
function buildBlockGrid(rows) {
  const cs = cfg.blockCellSize;
  const grid = new Map(); // lngIdx → Map<latIdx, cell

  const idx = (v) => Math.floor(v / cs);
  const minDayDurSec = (window._minDayDur || 0) * 60;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const li = idx(r[R.LNG]), lai = idx(r[R.LAT]);
    let col = grid.get(li);
    if (!col) { col = new Map(); grid.set(li, col); }
    let cell = col.get(lai);
    if (!cell) {
      cell = {
        count: 0, duration: 0, days: new Set(), dayDurs: {},
        lngIdx: li, latIdx: lai,
        provMap: new Map(), cityMap: new Map(), cntyMap: new Map(), townMap: new Map(),
      };
      col.set(lai, cell);
    }
    cell.count++;
    const ds = r[R.TV] ? r[R.TV].substring(0, 10) : "";
    if (ds) { cell.days.add(ds); cell.dayDurs[ds] = (cell.dayDurs[ds] || 0); }
    const incLoc = (m, loc) => {
      if (!loc) return;
      let v = m.get(loc);
      if (!v) { v = { cnt: 0, days: new Set(), dayDurs: {}, duration: 0 }; m.set(loc, v); }
      v.cnt++;
      if (ds) { v.days.add(ds); v.dayDurs[ds] = (v.dayDurs[ds] || 0); }
    };
    incLoc(cell.provMap, r[R.PROV]);
    incLoc(cell.cityMap, r[R.CITY]);
    incLoc(cell.cntyMap, r[R.CNTY]);
    incLoc(cell.townMap, r[R.TOWN]);
  }

  // second pass: duration (consecutive same-cell pairs),
  // accumulate per-day durations
  let pli = null, plai = null, pdt = null, plat = null, plng = null;
  const addLocDur = (cell, r, dt, ds) => {
    for (const [getLoc, map] of [[r => r[R.PROV], cell.provMap], [r => r[R.CITY], cell.cityMap],
      [r => r[R.CNTY], cell.cntyMap], [r => r[R.TOWN], cell.townMap]]) {
      const loc = getLoc(r);
      if (!loc) continue;
      const v = map.get(loc);
      if (v) { v.duration += dt; if (ds) v.dayDurs[ds] = (v.dayDurs[ds] || 0) + dt; }
    }
  };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const li = idx(r[R.LNG]), lai = idx(r[R.LAT]);
    const ds = r[R.TV] ? r[R.TV].substring(0, 10) : "";
    if (pli !== null && li === pli && lai === plai && r[R.DT] != null && pdt != null) {
      const dt = r[R.DT] - pdt;
      if (dt > 0 && (dt < DURATION_GAP_SEC || haversineM(plat, plng, r[R.LAT], r[R.LNG]) <= DURATION_MAX_DIST)) {
        const col = grid.get(li);
        if (col) {
          const cell = col.get(lai);
          if (cell) {
            cell.duration += dt;
            if (ds) cell.dayDurs[ds] = (cell.dayDurs[ds] || 0) + dt;
            addLocDur(cell, r, dt, ds);
          }
        }
      }
    }
    pli = li; plai = lai; pdt = r[R.DT]; plat = r[R.LAT]; plng = r[R.LNG];
  }

  // filter days by min duration threshold
  if (minDayDurSec > 0) {
    const filterDays = (obj) => {
      if (!obj.dayDurs) return;
      obj.days = new Set(Object.entries(obj.dayDurs).filter(([,d]) => d >= minDayDurSec).map(([d]) => d));
    };
    for (const col of grid.values()) {
      for (const cell of col.values()) {
        filterDays(cell);
        for (const m of [cell.provMap, cell.cityMap, cell.cntyMap, cell.townMap]) {
          for (const v of m.values()) filterDays(v);
        }
      }
    }
  }

  return grid;
}

// ── lightweight grid for heatmap weighting ──────────────────
// Cell-independent duration: dt attributed to the first point's cell,
// so fine grids don't fragment stays across cell boundaries.

function buildHeatGrid(rows) {
  const cs = cfg.heatGridSize;
  const grid = new Map(); // lngIdx → Map<latIdx, { count, duration, days: Set, dayDurs: {} }>
  const idx = (v) => Math.floor(v / cs);
  const minDayDurSec = (window._minDayDur || 0) * 60;

  // first pass: count + collect dates per cell
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const li = idx(r[R.LNG]), lai = idx(r[R.LAT]);
    let col = grid.get(li);
    if (!col) { col = new Map(); grid.set(li, col); }
    let cell = col.get(lai);
    if (!cell) {
      cell = { count: 0, duration: 0, days: new Set(), dayDurs: {} };
      col.set(lai, cell);
    }
    cell.count++;
    const ds = r[R.TV] ? r[R.TV].substring(0, 10) : "";
    if (ds) { cell.days.add(ds); cell.dayDurs[ds] = (cell.dayDurs[ds] || 0); }
  }

  // second pass: duration — consecutive points passing keepDuration(),
  // dt goes to the *first* point's cell (cell-independent)
  let pdt = null, plat = null, plng = null, pli = null, plai = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const li = idx(r[R.LNG]), lai = idx(r[R.LAT]);
    if (pli !== null && r[R.DT] != null && pdt != null) {
      const dt = r[R.DT] - pdt;
      if (dt > 0 && (dt < DURATION_GAP_SEC || haversineM(plat, plng, r[R.LAT], r[R.LNG]) <= DURATION_MAX_DIST)) {
        const col = grid.get(pli);
        if (col) {
          const cell = col.get(plai);
          if (cell) {
            cell.duration += dt;
            const ds = r[R.TV] ? r[R.TV].substring(0, 10) : "";
            if (ds) cell.dayDurs[ds] = (cell.dayDurs[ds] || 0) + dt;
          }
        }
      }
    }
    pli = li; plai = lai; pdt = r[R.DT]; plat = r[R.LAT]; plng = r[R.LNG];
  }

  // filter days by min duration threshold
  if (minDayDurSec > 0) {
    for (const col of grid.values()) {
      for (const cell of col.values()) {
        if (!cell.dayDurs) continue;
        cell.days = new Set(Object.entries(cell.dayDurs).filter(([,d]) => d >= minDayDurSec).map(([d]) => d));
      }
    }
  }

  return grid;
}

let blockBuildId = 0;

function getBlockCache(rows) {
  const ck = blockCacheKey();
  if (blockCache && blockCache.cacheKey === ck) return blockCache;
  // Cache miss — defer heavy build so loading indicator can render
  if (!blockCache || !blockCache._building) {
    const loader = document.getElementById("mapLoading");
    const text = loader.querySelector(".loading-text");
    text.textContent = `计算区块 (${rows.length.toLocaleString()} 点)...`;
    loader.classList.remove("hidden");
    const bid = ++blockBuildId;
    const b = { _building: true, _bid: bid };
    blockCache = b;
    setTimeout(() => {
      if (blockCache._bid !== bid) return; // stale, a newer build was triggered
      const grid = buildBlockGrid(rows);
      // precompute min/max per metric for fast color scaling
      const mins = {}, maxs = {};
      for (const m of ["count", "duration", "days"]) {
        let minV = Infinity, maxV = -Infinity;
        for (const col of grid.values()) {
          for (const cell of col.values()) {
            const v = m === "count" ? cell.count : m === "duration" ? cell.duration : cell.days.size;
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }
        }
        mins[m] = minV; maxs[m] = maxV;
      }
      blockCache = { grid, cellSize: cfg.blockCellSize, cacheKey: blockCacheKey(), mins, maxs };
      loader.classList.add("hidden");
      scheduleDraw();
    }, 20);
  }
  return null; // not ready yet
}

function lerpColor(c1, c2, t) {
  const tc = Math.max(0, Math.min(1, t));
  // boost contrast: log-like curve stretches low values, compresses high
  const tb = Math.pow(tc, 0.55);

  // Convert hex → HSL, interpolate in HSL for perceptually uniform gradient
  const hexToHsl = (hex) => {
    let r = parseInt(hex.slice(1, 3), 16) / 255;
    let g = parseInt(hex.slice(3, 5), 16) / 255;
    let b = parseInt(hex.slice(5, 7), 16) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
      else if (max === g) h = ((b - r) / d + 2) / 6;
      else h = ((r - g) / d + 4) / 6;
    }
    return [h, s, l];
  };

  const hslToHex = (h, s, l) => {
    const hueToRgb = (p, q, t) => { if (t < 0) t += 1; if (t > 1) t -= 1; if (t < 1/6) return p+(q-p)*6*t; if (t < 1/2) return q; if (t < 2/3) return p+(q-p)*(2/3-t)*6; return p; };
    if (s === 0) { const v = Math.round(l*255); return ((1<<24)+(v<<16)+(v<<8)+v).toString(16).slice(1); }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const rh = Math.round(hueToRgb(p, q, h + 1/3) * 255);
    const gh = Math.round(hueToRgb(p, q, h) * 255);
    const bh = Math.round(hueToRgb(p, q, h - 1/3) * 255);
    return ((1<<24)+(rh<<16)+(gh<<8)+bh).toString(16).slice(1);
  };

  const [h1, s1, l1] = hexToHsl(c1);
  const [h2, s2, l2] = hexToHsl(c2);

  // Take the "long way" around the hue circle for more colorful transitions
  let dh = h2 - h1;
  if (Math.abs(dh) <= 0.5) { /* short way (≤180°), use as-is */ }
  else if (dh > 0.5) dh = dh - 1; // go backwards (long way through full spectrum)
  else dh = dh + 1;               // go forwards (long way through full spectrum)

  const h = (h1 + dh * tb + 1) % 1;
  const s = s1 + (s2 - s1) * tb;
  const l = l1 + (l2 - l1) * tb;

  return `rgba(${parseInt(hslToHex(h, s, l).slice(0, 2), 16)},${parseInt(hslToHex(h, s, l).slice(2, 4), 16)},${parseInt(hslToHex(h, s, l).slice(4, 6), 16)},${cfg.blockAlpha})`;
}

function formatDuration(sec) {
  if (sec < 60) return Math.round(sec) + "s";
  if (sec < 3600) return (sec / 60).toFixed(1) + "m";
  if (sec < 86400) return (sec / 3600).toFixed(1) + "h";
  if (sec < 604800) return (sec / 86400).toFixed(1) + "d";
  return (sec / 604800).toFixed(1) + "w";
}

function drawBlocks(rows, w, h) {
  const cache = getBlockCache(rows);
  if (!cache) return 0; // still building
  const grid = cache.grid;
  const cs = cfg.blockCellSize;
  const metric = cfg.blockMetric;

  const minVal = cache.mins[metric], maxVal = cache.maxs[metric];
  if (minVal === Infinity) return 0;

  const range = maxVal - minVal || 1;
  // power curve: fine-grained control at low end, slider 50% → ~18% effective threshold
  const effPct = Math.pow(cfg.blockMinFilter / 100, 3.5);
  const threshold = minVal + range * effPct;
  const visRange = maxVal - threshold || 1; // recalc color range against visible cells only
  const bounds = map.getBounds();
  const sw = bounds.getSouthWest(), ne = bounds.getNorthEast();

  // visible index ranges — only iterate cells in this window
  const liMin = Math.floor(sw.lng / cs);
  const liMax = Math.floor(ne.lng / cs);
  const laiMin = Math.floor(sw.lat / cs);
  const laiMax = Math.floor(ne.lat / cs);

  blockVisibleCells = [];
  let drawn = 0;

  for (const [li, col] of grid) {
    if (li < liMin || li > liMax) continue;
    for (const [lai, cell] of col) {
      if (lai < laiMin || lai > laiMax) continue;

      const minLng = li * cs, maxLng = minLng + cs;
      const minLat = lai * cs, maxLat = minLat + cs;

      const tl = map.project([minLng, maxLat]);
      const br = map.project([maxLng, minLat]);
      const sw_ = br.x - tl.x, sh = br.y - tl.y;
      if (sw_ < 0.5 || sh < 0.5) continue;

      const v = metric === "count" ? cell.count : metric === "duration" ? cell.duration : cell.days.size;
      if (v < threshold) continue;
      const t = (v - threshold) / visRange; // color redistributed across visible cells
      ctx.fillStyle = lerpColor(cfg.blockLowColor, cfg.blockHighColor, t);
      const inset = 1;
      ctx.fillRect(tl.x + inset, tl.y + inset, sw_ - inset * 2, sh - inset * 2);

      if (cfg.blockLabels && sw_ > 30 && sh > 14) {
        ctx.fillStyle = "#fff";
        ctx.font = `${Math.min(12, Math.max(8, Math.min(sw_, sh) * 0.35))}px -apple-system, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(metric === "duration" ? formatDuration(v) : v.toLocaleString(), tl.x + sw_ / 2, tl.y + sh / 2);
      }

      blockVisibleCells.push({ key: `${li},${lai}`, cell, bounds: { minLng, maxLng, minLat, maxLat }, screenRect: { x: tl.x, y: tl.y, w: sw_, h: sh } });
      drawn++;
    }
  }
  return drawn;
}

// ── filtering (pure, returns new array) ────────────────────

function applyFilterTo(rows) {
  const f = currentFilters;
  let result = rows;

  if (f.month) {
    result = result.filter(r => r[R.TV] && r[R.TV].substring(0, 7) === f.month);
  }
  if (f.timeFrom != null) {
    const ts = new Date(f.timeFrom).getTime() / 1000;
    result = result.filter(r => r[R.DT] >= ts);
  }
  if (f.timeTo != null) {
    const ts = new Date(f.timeTo).getTime() / 1000;
    result = result.filter(r => r[R.DT] < ts);
  }
  if (f.speedMin != null) {
    const v = parseFloat(f.speedMin) / 3.6;
    result = result.filter(r => r[R.SPD] >= v);
  }
  if (f.speedMax != null) {
    const v = parseFloat(f.speedMax) / 3.6;
    result = result.filter(r => r[R.SPD] <= v);
  }
  if (f.distMin != null) {
    result = result.filter(r => r[R.DIST] >= parseFloat(f.distMin));
  }
  if (f.distMax != null) {
    result = result.filter(r => r[R.DIST] <= parseFloat(f.distMax));
  }
  return result;
}

// ── data loading ───────────────────────────────────────────

async function loadAllTracks() {
  log("加载中...");
  showMapLoading(true);
  blockCache = null;

  let t0, resp, json;
  try {
    t0 = performance.now();
    resp = await fetch(window._buildTrackURL ? window._buildTrackURL() : "/api/tracks?compact=1");
    if (!resp.ok) { log(`HTTP ${resp.status}`); return; }
    const tFetch = performance.now();
    json = await resp.json();
    const tParse = performance.now();
    allRows = json.rows;
    calcDataBounds();
    populateMonths();
    log(`${allRows.length.toLocaleString()} 点 · 下载${((tFetch-t0)/1000).toFixed(1)}s 解析${((tParse-tFetch)/1000).toFixed(1)}s`);
    showMapLoading(false);
  } catch (e) {
    log("加载失败: " + e.message);
    showMapLoading(false);
    return;
  }

  scheduleDraw();
  if (allRows.length > 0) {
    map.fitBounds(getBounds(allRows), { padding: 40, maxZoom: 14, duration: 0 });
  }
}

// ── bounds ─────────────────────────────────────────────────

function getBounds(rows) {
  let minLng = Infinity, maxLng = -Infinity;
  let minLat = Infinity, maxLat = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r[R.LNG] < minLng) minLng = r[R.LNG];
    if (r[R.LNG] > maxLng) maxLng = r[R.LNG];
    if (r[R.LAT] < minLat) minLat = r[R.LAT];
    if (r[R.LAT] > maxLat) maxLat = r[R.LAT];
  }
  return [[minLng, minLat], [maxLng, maxLat]];
}

function bindResetView() {
  document.getElementById("resetViewBtn").addEventListener("click", () => {
    if (allRows.length === 0) return;
    const filtered = applyFilterTo(allRows);
    if (filtered.length > 0) map.fitBounds(getBounds(filtered), { padding: 40, maxZoom: 14, duration: 800 });
  });
}

// ── helpers ────────────────────────────────────────────────

function log(msg) {
  const el = document.getElementById("filterStatus");
  if (el) el.textContent = msg;
}

function showMapLoading(show) {
  const el = document.getElementById("mapLoading");
  if (el) el.classList.toggle("hidden", !show);
}

function calcDataBounds() {
  let spdMax = 0, distMax = 0;
  // Use a sorted copy to find a reasonable distance cap (exclude GPS-gap outliers)
  const dists = new Float32Array(allRows.length);
  for (let i = 0; i < allRows.length; i++) {
    const spd = allRows[i][R.SPD] * 3.6;
    if (spd > spdMax) spdMax = spd;
    dists[i] = allRows[i][R.DIST];
  }
  dists.sort((a, b) => a - b);
  // p99.5 — ignore the top 0.5% (GPS gaps spanning hundreds of km)
  const p995 = dists[Math.floor(dists.length * 0.995)];
  dataBounds.speedMax = Math.ceil(spdMax / 10) * 10 + 10;
  dataBounds.distMaxM = Math.ceil(p995 / 100) * 100 + 100;

  const spdMaxEl = document.getElementById("filterSpeedMax");
  const distMaxEl = document.getElementById("filterDistMax");
  if (spdMaxEl) {
    spdMaxEl.max = dataBounds.speedMax;
    spdMaxEl.value = dataBounds.speedMax;
    document.getElementById("filterSpeedMaxVal").textContent = dataBounds.speedMax;
  }
  if (distMaxEl) {
    distMaxEl.max = dataBounds.distMaxM;
    distMaxEl.value = dataBounds.distMaxM;
    distMaxEl.step = 5;
    document.getElementById("filterDistMaxVal").textContent = dataBounds.distMaxM.toLocaleString() + " m";
  }
}

function populateMonths() {
  const sel = document.getElementById("filterMonth");
  if (!sel) return;
  const months = [...new Set(allRows.map(r => r[R.TV] && r[R.TV].substring(0, 7)).filter(Boolean))].sort();
  sel.innerHTML = '<option value="">全部</option>';
  months.forEach(m => {
    const opt = document.createElement("option");
    opt.value = m;
    opt.textContent = m;
    sel.appendChild(opt);
  });
}

// ── filter panel ui ────────────────────────────────────────

function bindFilterPanel() {
  document.getElementById("filterToggle").addEventListener("click", () => {
    const panel = document.getElementById("filterPanel");
    const cfgPanel = document.getElementById("configPanel");
    const hidden = panel.classList.toggle("hidden");
    if (!hidden) {
      cfgPanel.classList.add("hidden");
      document.getElementById("configToggle").textContent = "配置 ▸";
    }
    document.getElementById("filterToggle").textContent = hidden ? "筛选 ▾" : "筛选 ▴";
  });

  // ── month selector ──────────────────────────────────────
  const monthSel = document.getElementById("filterMonth");
  monthSel.addEventListener("change", () => {
    currentFilters.month = monthSel.value || null;
    scheduleDraw();
  });

  // ── date inputs (instant) ───────────────────────────────
  const timeFrom = document.getElementById("filterTimeFrom");
  const timeTo = document.getElementById("filterTimeTo");
  timeFrom.addEventListener("change", () => {
    currentFilters.timeFrom = timeFrom.value || null;
    scheduleDraw();
  });
  timeTo.addEventListener("change", () => {
    currentFilters.timeTo = timeTo.value || null;
    scheduleDraw();
  });

  // ── dual range: speed ───────────────────────────────────
  bindDualRange("filterSpeedMin", "filterSpeedMax", "filterSpeedMinVal", "filterSpeedMaxVal",
    (min, max) => {
      currentFilters.speedMin = min > 0 ? min / 3.6 : null;
      currentFilters.speedMax = max < dataBounds.speedMax ? max / 3.6 : null;
      scheduleDraw();
    });

  // ── dual range: distance ────────────────────────────────
  bindDualRange("filterDistMin", "filterDistMax", "filterDistMinVal", "filterDistMaxVal",
    (min, max) => {
      currentFilters.distMin = min > 0 ? min : null;
      currentFilters.distMax = max < dataBounds.distMaxM ? max : null;
      scheduleDraw();
    }, v => v.toLocaleString() + " m");

  // ── min day duration slider ─────────────────────────────
  const minDayDurEl = document.getElementById("filterMinDayDur");
  const minDayDurVal = document.getElementById("filterMinDayDurVal");
  if (minDayDurEl && minDayDurVal) {
    const updateDayDurLabel = (v) => {
      minDayDurVal.textContent = v > 0 ? `>= ${v} 分钟` : "不限";
    };
    updateDayDurLabel(Number(minDayDurEl.value));
    minDayDurEl.addEventListener("input", () => {
      const v = Number(minDayDurEl.value);
      window._minDayDur = v;
      updateDayDurLabel(v);
      blockCache = null;
      scheduleDraw();
    });
  }

  // ── mode buttons (now in header, always visible) ──────────
  document.querySelectorAll(".mode-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".mode-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      currentFilters.mode = btn.dataset.mode;
      window._currentMode = btn.dataset.mode;
      blockCache = null;
      toggleBlockCfg();
      scheduleDraw();
      // switch to map page if currently on rankings
      const mapPage = document.getElementById("pageMap");
      const rankingsPage = document.getElementById("pageRankings");
      if (!mapPage.classList.contains("active")) {
        document.querySelectorAll(".page").forEach(p => p.classList.remove("active"));
        mapPage.classList.add("active");
        document.querySelectorAll(".htab").forEach(b => b.classList.remove("active"));
        document.querySelector(".htab[data-page='map']")?.classList.add("active");
        document.querySelectorAll(".rank-mtab").forEach(b => b.classList.remove("active"));
        map.resize();
      }
    });
  });

  // ── export ──────────────────────────────────────────────
  document.getElementById("exportBtn").addEventListener("click", () => {
    if (!allRows || allRows.length === 0) return;
    const rows = applyFilterTo(allRows);
    if (rows.length === 0) { alert("当前筛选条件下无数据"); return; }
    const mode = currentFilters.mode;
    const label = { dot: "点", arrow: "箭头", heat: "热力", block: "区块" }[mode];
    const ts = new Date().toISOString().replace(/[:.]/g, "-").substring(0, 19);

    let data, sheetName, cols;

    if (mode === "heat") {
      // ── heat: binned grid density ──
      const step = 0.005; // ~500m grid
      const bins = new Map();
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const bx = Math.round(r[R.LNG] / step) * step;
        const by = Math.round(r[R.LAT] / step) * step;
        const k = `${bx.toFixed(5)},${by.toFixed(5)}`;
        bins.set(k, (bins.get(k) || 0) + 1);
      }
      data = [...bins.entries()].map(([k, cnt]) => {
        const [lng, lat] = k.split(",").map(Number);
        return { "经度": lng, "纬度": lat, "点数": cnt };
      }).sort((a, b) => b["点数"] - a["点数"]);
      sheetName = "热力网格";
      cols = [{wch:10},{wch:9},{wch:8}];

    } else if (mode === "block") {
      // ── block: aggregate grid cells ──
      data = [];
      if (blockCache && blockCache.grid) {
        const cs = cfg.blockCellSize;
        for (const col of blockCache.grid.values()) {
          for (const cell of col.values()) {
            const minLng = +(cell.lngIdx * cs).toFixed(6);
            const maxLng = +((cell.lngIdx + 1) * cs).toFixed(6);
            const minLat = +(cell.latIdx * cs).toFixed(6);
            const maxLat = +((cell.latIdx + 1) * cs).toFixed(6);
            data.push({
              "最小经度": minLng, "最大经度": maxLng,
              "最小纬度": minLat, "最大纬度": maxLat,
              "点数": cell.count,
              "停留时长": formatDuration(cell.duration),
              "停留秒": cell.duration,
              "日数": cell.days.size,
            });
          }
        }
      } else {
        // fallback: compute from rows
        const cs = cfg.blockCellSize;
        const grid = new Map();
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i];
          const li = Math.floor(r[R.LNG] / cs), lai = Math.floor(r[R.LAT] / cs);
          const k = `${li},${lai}`;
          if (!grid.has(k)) grid.set(k, { li, lai, cnt: 0 });
          grid.get(k).cnt++;
        }
        for (const v of grid.values()) {
          data.push({
            "最小经度": +(v.li * cs).toFixed(6), "最大经度": +((v.li + 1) * cs).toFixed(6),
            "最小纬度": +(v.lai * cs).toFixed(6), "最大纬度": +((v.lai + 1) * cs).toFixed(6),
            "点数": v.cnt, "停留时长": "", "停留秒": 0, "日数": "",
          });
        }
      }
      data.sort((a, b) => b["点数"] - a["点数"]);
      sheetName = "区块聚合";
      cols = [{wch:11},{wch:11},{wch:10},{wch:10},{wch:8},{wch:10},{wch:9},{wch:6}];

    } else {
      // ── dot / arrow: raw points ──
      data = rows.map(r => ({
        "经度": r[R.LNG],
        "纬度": r[R.LAT],
        "方向": r[R.HDG],
        "速度(km/h)": +(r[R.SPD] * 3.6).toFixed(1),
        "距离(m)": r[R.DIST],
        "精度": r[R.ACC],
        "海拔": r[R.ALT],
        "时间": r[R.TV] || "",
        "省": r[R.PROV] || "",
        "市": r[R.CITY] || "",
        "县": r[R.CNTY] || "",
        "镇": r[R.TOWN] || "",
      }));
      sheetName = "轨迹数据";
      cols = [
        {wch:10},{wch:9},{wch:6},{wch:10},{wch:9},{wch:6},{wch:8},
        {wch:20},{wch:10},{wch:12},{wch:12},{wch:12},
      ];
    }

    const ws = XLSX.utils.json_to_sheet(data);
    ws["!cols"] = cols;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    XLSX.writeFile(wb, `MyData_${label}_${data.length}条_${ts}.xlsx`);
  });

  // ── reset ───────────────────────────────────────────────
  document.getElementById("filterReset").addEventListener("click", () => {
    const db = dataBounds;
    monthSel.value = "";
    timeFrom.value = "2023-11-02T00:00:00";
    timeTo.value = todayStr();
    document.getElementById("filterSpeedMin").value = 0;
    document.getElementById("filterSpeedMax").value = db.speedMax;
    document.getElementById("filterSpeedMinVal").textContent = "0";
    document.getElementById("filterSpeedMaxVal").textContent = db.speedMax;
    document.getElementById("filterDistMin").value = 0;
    document.getElementById("filterDistMax").value = db.distMaxM;
    document.getElementById("filterDistMinVal").textContent = "0 m";
    document.getElementById("filterDistMaxVal").textContent = db.distMaxM.toLocaleString() + " m";
    minDayDurEl.value = 0; window._minDayDur = 0;
    minDayDurVal.textContent = "不限";
    currentFilters = {
      timeFrom: "2023-11-02T00:00:00", timeTo: todayStr(),
      speedMin: null, speedMax: null,
      distMin: null, distMax: null,
      month: null, mode: currentFilters.mode,
    };
    scheduleDraw();
    if (allRows.length > 0) {
      const filtered = applyFilterTo(allRows);
      if (filtered.length > 0) map.fitBounds(getBounds(filtered), { padding: 40, maxZoom: 14, duration: 400 });
    }
  });

  // ── set initial date defaults ───────────────────────────
  timeFrom.value = "2023-11-02T00:00:00";
  timeTo.value = todayStr();
  currentFilters.timeFrom = "2023-11-02T00:00:00";
  currentFilters.timeTo = todayStr();
}

function todayStr() {
  const utc8 = new Date(new Date().getTime() + 28800000);
  const pad = n => String(n).padStart(2, '0');
  return `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())}T${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}:00`;
}

// ── dual range slider helper ─────────────────────────────────

// ── inline edit helpers: click on value label to type a number ──
function makeEditable(valEl, sliderEl, scale, suffix, onCommit) {
  if (!valEl || sliderEl.type !== "range") return;
  valEl.style.cursor = "pointer";
  valEl.title = "点击输入数值";
  valEl.addEventListener("click", () => {
    if (valEl.querySelector("input")) return;
    const input = document.createElement("input");
    input.type = "number";
    input.value = parseFloat(sliderEl.value);
    input.min = parseFloat(sliderEl.min);
    input.max = parseFloat(sliderEl.max);
    input.step = parseFloat(sliderEl.step) || 1;
    Object.assign(input.style, {
      width: Math.max(40, String(sliderEl.value).length * 9 + 16) + "px",
      background: "rgba(255,255,255,0.08)", border: "1px solid var(--accent)",
      borderRadius: "4px", color: "#fff", fontSize: "12px", textAlign: "right",
      padding: "0 3px", fontVariantNumeric: "tabular-nums",
    });
    valEl.textContent = "";
    valEl.appendChild(input);
    input.focus();
    input.select();
    const commit = () => {
      const v = parseFloat(input.value);
      if (!isNaN(v) && v >= parseFloat(sliderEl.min) && v <= parseFloat(sliderEl.max)) {
        sliderEl.value = v;
        sliderEl.dispatchEvent(new Event("input", { bubbles: true }));
        if (onCommit) onCommit(v);
      }
      valEl.textContent = sliderEl.value + suffix;
    };
    input.addEventListener("blur", commit);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); if (e.key === "Escape") { valEl.textContent = sliderEl.value + suffix; } });
  });
}

function makeEditableFmt(valEl, sliderEl, fmtFn, onCommit) {
  if (!valEl || sliderEl.type !== "range") return;
  valEl.style.cursor = "pointer";
  valEl.title = "点击输入数值";
  valEl.addEventListener("click", () => {
    if (valEl.querySelector("input")) return;
    const input = document.createElement("input");
    input.type = "number";
    input.value = parseFloat(sliderEl.value);
    input.min = parseFloat(sliderEl.min);
    input.max = parseFloat(sliderEl.max);
    input.step = parseFloat(sliderEl.step) || 1;
    Object.assign(input.style, {
      width: Math.max(40, String(sliderEl.value).length * 9 + 16) + "px",
      background: "rgba(255,255,255,0.08)", border: "1px solid var(--accent)",
      borderRadius: "4px", color: "#fff", fontSize: "12px", textAlign: "right",
      padding: "0 3px", fontVariantNumeric: "tabular-nums",
    });
    valEl.textContent = "";
    valEl.appendChild(input);
    input.focus();
    input.select();
    const commit = () => {
      const v = parseFloat(input.value);
      if (!isNaN(v) && v >= parseFloat(sliderEl.min) && v <= parseFloat(sliderEl.max)) {
        sliderEl.value = v;
        sliderEl.dispatchEvent(new Event("input", { bubbles: true }));
        if (onCommit) onCommit(v);
      }
      valEl.textContent = fmtFn(parseFloat(sliderEl.value));
    };
    input.addEventListener("blur", commit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") { valEl.textContent = fmtFn(parseFloat(sliderEl.value)); }
    });
  });
}

function bindDualRange(minId, maxId, minValId, maxValId, onChange, fmt) {
  const minEl = document.getElementById(minId);
  const maxEl = document.getElementById(maxId);
  const minVal = document.getElementById(minValId);
  const maxVal = document.getElementById(maxValId);
  const f = fmt || (v => v);

  const update = () => {
    let lo = parseFloat(minEl.value);
    let hi = parseFloat(maxEl.value);
    if (lo > hi) [lo, hi] = [hi, lo];
    if (minVal) minVal.textContent = f(lo);
    if (maxVal) maxVal.textContent = f(hi);
    onChange(lo, hi);
  };

  const ensure = () => {
    if (parseFloat(minEl.value) > parseFloat(maxEl.value)) {
      minEl.value = maxEl.value;
    }
    update();
  };

  minEl.addEventListener("input", ensure);
  maxEl.addEventListener("input", () => {
    if (parseFloat(maxEl.value) < parseFloat(minEl.value)) {
      maxEl.value = minEl.value;
    }
    update();
  });

  // initial
  if (minVal) minVal.textContent = f(parseFloat(minEl.value));
  if (maxVal) maxVal.textContent = f(parseFloat(maxEl.value));

  // click-to-edit on dual-range value labels
  makeEditableFmt(minVal, minEl, v => f(v));
  makeEditableFmt(maxVal, maxEl, v => f(v));
}

// ── config panel ui ────────────────────────────────────────

function bindConfigPanel() {
  document.getElementById("configToggle").addEventListener("click", () => {
    const panel = document.getElementById("configPanel");
    const filterPanel = document.getElementById("filterPanel");
    const hidden = panel.classList.toggle("hidden");
    const btn = document.getElementById("configToggle");
    const fbtn = document.getElementById("filterToggle");
    if (!hidden) {
      filterPanel.classList.add("hidden");
      fbtn.textContent = "筛选 ▾";
      btn.textContent = "配置 ▾";
    } else {
      btn.textContent = "配置 ▸";
    }
  });

  // ── bind config panel controls ─────────────────────────────

  const sync = (id, cfgKey, scale, suffix) => {
    const el = document.getElementById(id);
    const valEl = document.getElementById(id + "Val") || document.getElementById(id + "Hex");
    const handler = () => {
      const raw = el.type === "range" ? parseFloat(el.value) : el.value;
      cfg[cfgKey] = el.type === "color" ? raw : raw / scale;
      if (valEl) valEl.textContent = el.type === "color" ? raw : raw + suffix;
      scheduleDraw();
    };
    el.addEventListener("input", handler);
    el.addEventListener("change", handler);
    if (valEl) valEl.textContent = el.type === "color" ? el.value : el.value + suffix;
    makeEditable(valEl, el, scale, suffix);
  };

  sync("cfgDotSize",    "dotSize",    1,  "px");
  sync("cfgDotColor",   "dotColor",   1,  "");
  sync("cfgDotAlpha",   "dotAlpha",   100,"%");
  sync("cfgArrowLen",   "arrowLen",   1,  "px");
  sync("cfgArrowWidth", "arrowWidth", 1,  "px");
  sync("cfgHeadLen",    "headLen",    1,  "px");
  sync("cfgArrowColor", "arrowColor", 1,  "");
  sync("cfgHeadColor",  "headColor",  1,  "");
  sync("cfgArrowAlpha", "arrowAlpha", 100,"%");
  sync("cfgHeatRadius",   "heatRadius",   1,  "px");
  sync("cfgHeatIntensity","heatIntensity",100,"%");

  // heat theme dropdown
  const htEl = document.getElementById("cfgHeatTheme");
  htEl.addEventListener("change", () => {
    cfg.heatTheme = htEl.value;
    heatLUT = null; // force LUT rebuild on next draw
    scheduleDraw();
  });

  // heat metric dropdown
  const hmEl = document.getElementById("cfgHeatMetric");
  hmEl.addEventListener("change", () => {
    cfg.heatMetric = hmEl.value;
    scheduleDraw();
  });

  // heat grid size slider
  sync("cfgHeatGridSize", "heatGridSize", 1000, "°");

  sync("cfgSampleGap",    "sampleGap",    1,  "px");

  // sampleLevel shows label text instead of raw number
  const LABELS = ["", "极速", "流畅", "均衡", "精细", "超细", "全量"];
  const slEl = document.getElementById("cfgSampleLevel");
  const slVal = document.getElementById("cfgSampleLevelVal");
  const slHandler = () => {
    cfg.sampleLevel = parseInt(slEl.value);
    slVal.textContent = LABELS[cfg.sampleLevel];
    scheduleDraw();
  };
  slEl.addEventListener("input", slHandler);
  slEl.addEventListener("change", slHandler);
  slVal.textContent = LABELS[cfg.sampleLevel];
  makeEditableFmt(slVal, slEl, v => LABELS[Math.round(v)] || v);

  // ── block config ─────────────────────────────────────────
  const syncBlock = (id, cfgKey, scale, suffix) => {
    const el = document.getElementById(id);
    const valEl = document.getElementById(id + "Val") || document.getElementById(id + "Hex");
    const handler = () => {
      const raw = el.type === "range" ? parseFloat(el.value) : (el.type === "checkbox" ? el.checked : el.value);
      cfg[cfgKey] = el.type === "checkbox" ? raw : (el.type === "color" ? raw : raw / scale);
      if (el.type !== "checkbox" && valEl) valEl.textContent = el.type === "color" ? raw : raw + suffix;
      if (cfgKey === "blockCellSize") blockCache = null;
      scheduleDraw();
    };
    if (el.type === "checkbox") {
      el.addEventListener("change", handler);
    } else {
      el.addEventListener("input", handler);
      el.addEventListener("change", handler);
    }
    if (el.type !== "checkbox" && valEl) valEl.textContent = el.type === "color" ? el.value : el.value + suffix;
    makeEditable(valEl, el, scale, suffix);
  };
  syncBlock("cfgBlockCellSize",  "blockCellSize",  1000, "°");
  syncBlock("cfgBlockLowColor",  "blockLowColor",  1,    "");
  syncBlock("cfgBlockHighColor", "blockHighColor", 1,    "");
  syncBlock("cfgBlockAlpha",     "blockAlpha",     100,  "%");
  syncBlock("cfgBlockLabels",    "blockLabels",    1,    "");

  const metricSel = document.getElementById("cfgBlockMetric");
  metricSel.addEventListener("change", () => {
    cfg.blockMetric = metricSel.value;
    updateBlockMinLabel();
    scheduleDraw();
  });

  // blockMinFilter: percentage slider → actual threshold based on current metric's data range
  const bmfEl = document.getElementById("cfgBlockMinFilter");
  const bmfVal = document.getElementById("cfgBlockMinFilterVal");
  const updateBlockMinLabel = () => {
    if (!blockCache || blockCache._building) {
      bmfVal.textContent = `≥ ${bmfEl.value}%`;
      return;
    }
    const m = cfg.blockMetric;
    const minV = blockCache.mins[m], maxV = blockCache.maxs[m];
    const rng = (maxV - minV) || 1;
    const thresh = minV + rng * Math.pow(cfg.blockMinFilter / 100, 3.5);
    if (m === "duration") bmfVal.textContent = `≥ ${formatDuration(thresh)}`;
    else if (m === "days") bmfVal.textContent = `≥ ${Math.round(thresh)} 天`;
    else bmfVal.textContent = `≥ ${Math.round(thresh).toLocaleString()} 点`;
  };
  bmfEl.addEventListener("input", () => {
    cfg.blockMinFilter = parseInt(bmfEl.value);
    updateBlockMinLabel();
    scheduleDraw();
  });
  bmfEl.addEventListener("change", () => {
    cfg.blockMinFilter = parseInt(bmfEl.value);
    updateBlockMinLabel();
    scheduleDraw();
  });
  updateBlockMinLabel();
  makeEditableFmt(bmfVal, bmfEl, v => updateBlockMinLabel() || bmfVal.textContent);

  toggleBlockCfg(); // set initial state
}

function toggleBlockCfg() {
  const m = currentFilters.mode;
  const show = (id, cond) => { const el = document.getElementById(id); if (el) el.style.display = cond ? "" : "none"; };
  show("cfgDotSection",    m === "dot");
  show("cfgArrowSection",  m === "arrow");
  show("cfgHeatSection",   m === "heat");
  show("cfgSampleSection", m === "dot" || m === "arrow");
  show("cfgBlockSection",  m === "block");
}

// ── block popup ────────────────────────────────────────────

function showBlockPopup(vc, clientX, clientY) {
  const popup = document.getElementById("blockPopup");
  const cell = vc.cell;
  const b = vc.bounds;

  document.getElementById("blockPopupHeader").textContent =
    `[${b.minLng.toFixed(4)}, ${b.minLat.toFixed(4)}] — [${b.maxLng.toFixed(4)}, ${b.maxLat.toFixed(4)}]`;

  const daysArr = [...cell.days].sort();
  document.getElementById("blockPopupStats").innerHTML =
    `<div class="bp-stat"><span class="bp-stat-val">${cell.count.toLocaleString()}</span><span class="bp-stat-label">总点数</span></div>
     <div class="bp-stat"><span class="bp-stat-val">${formatDuration(cell.duration)}</span><span class="bp-stat-label">停留时长</span></div>
     <div class="bp-stat"><span class="bp-stat-val">${cell.days.size}</span><span class="bp-stat-label">出现日数</span></div>`;

  // stored for metric-switch re-render
  popupCell = cell;

  const metricLabels = { cnt: "点数", days: "日数", duration: "停留时长", pts: "轨迹点" };

  // remove old tabs if any, then insert between stats and chart
  const oldTabs = document.querySelector(".bp-metric-tabs");
  if (oldTabs) oldTabs.remove();
  document.getElementById("blockPopupStats").insertAdjacentHTML("afterend",
    `<div class="bp-metric-tabs">
      ${Object.entries(metricLabels).map(([k, v]) =>
        `<button class="bp-mtab${popupMetric === k ? ' active' : ''}" data-m="${k}">${v}</button>`
      ).join("")}
    </div>`);

  document.querySelectorAll(".bp-mtab").forEach(btn => {
    btn.addEventListener("click", () => {
      popupMetric = btn.dataset.m;
      document.querySelectorAll(".bp-mtab").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      renderPopupChart();
    });
  });

  if (!blockPopupChart) {
    blockPopupChart = echarts.init(document.getElementById("blockPopupChart"));
  }

  function renderPopupChart() {
    // ── pts: scatter of all points in this cell ────────────
    if (popupMetric === "pts") {
      if (!cell._pts) {
        const rows = applyFilterTo(allRows);
        cell._pts = rows.filter(r =>
          r[R.LNG] >= b.minLng && r[R.LNG] < b.maxLng &&
          r[R.LAT] >= b.minLat && r[R.LAT] < b.maxLat
        );
      }
      const pts = cell._pts;
      const padLng = (b.maxLng - b.minLng) * 0.05 || 0.0001;
      const padLat = (b.maxLat - b.minLat) * 0.05 || 0.0001;
      blockPopupChart.setOption({
        tooltip: {
          trigger: "item",
          backgroundColor: "rgba(15,23,42,0.94)", borderColor: "rgba(255,255,255,0.1)",
          textStyle: { color: "#e5e7eb", fontSize: 12 },
          formatter: (p) => {
            const d = p.data;
            return `${d[2] || ""}<br/>${d[0].toFixed(6)}, ${d[1].toFixed(6)}`;
          },
        },
        grid: { left: 54, right: 20, top: 16, bottom: 32 },
        xAxis: {
          type: "value", name: "经度",
          min: b.minLng - padLng, max: b.maxLng + padLng,
          nameTextStyle: { fontSize: 9, color: "#94a3b8" },
          axisLabel: { fontSize: 9, color: "#94a3b8", formatter: v => v.toFixed(4) },
          splitLine: { lineStyle: { color: "rgba(255,255,255,0.06)" } },
        },
        yAxis: {
          type: "value", name: "纬度",
          min: b.minLat - padLat, max: b.maxLat + padLat,
          nameTextStyle: { fontSize: 9, color: "#94a3b8" },
          axisLabel: { fontSize: 9, color: "#94a3b8", formatter: v => v.toFixed(4) },
          splitLine: { lineStyle: { color: "rgba(255,255,255,0.06)" } },
        },
        series: [{
          type: "scatter",
          data: pts.map(r => [r[R.LNG], r[R.LAT], r[R.TV] || ""]),
          symbolSize: 5,
          itemStyle: { color: cfg.blockHighColor, opacity: 0.7 },
        }],
      }, true);
      return;
    }

    const topN = (map, n, field) => [...map.entries()]
      .map(([k, v]) => [k, field === "cnt" ? v.cnt : field === "duration" ? v.duration : v.days.size])
      .sort((a, b) => b[1] - a[1])
      .slice(0, n);

    const cats = [
      { name: "省份", data: topN(cell.provMap, 10, popupMetric) },
      { name: "城市", data: topN(cell.cityMap, 10, popupMetric) },
      { name: "区县", data: topN(cell.cntyMap, 10, popupMetric) },
      { name: "乡镇", data: topN(cell.townMap, 10, popupMetric) },
    ];
    const allVals = cats.flatMap(c => c.data.map(d => d[1]));
    const gMax = Math.max(1, ...allVals);
    const barLabel = metricLabels[popupMetric];

    blockPopupChart.setOption({
      tooltip: {
        trigger: "axis", axisPointer: { type: "shadow" },
        backgroundColor: "rgba(15,23,42,0.94)", borderColor: "rgba(255,255,255,0.1)",
        textStyle: { color: "#e5e7eb", fontSize: 12 },
        formatter: (p) => {
          const v = p[0].value;
          const label = popupMetric === "duration" ? formatDuration(v)
            : popupMetric === "days" ? v + " 天" : v.toLocaleString() + " 点";
          return `${p[0].name}<br/>${barLabel}: <b>${label}</b>`;
        },
      },
      grid: [
        { left: 72, right: 40, top: 4, height: 84 },
        { left: 72, right: 40, top: 108, height: 84 },
        { left: 72, right: 40, top: 212, height: 84 },
        { left: 72, right: 40, top: 316, height: 84 },
      ],
      xAxis: cats.map((c, i) => ({
        gridIndex: i, type: "value", max: gMax,
        axisLabel: { fontSize: 9, color: "#94a3b8" },
        splitLine: { lineStyle: { color: "rgba(255,255,255,0.06)" } },
        name: i === 0 ? barLabel : "",
        nameTextStyle: { fontSize: 10, color: "#94a3b8" },
      })),
      yAxis: cats.map((c, i) => ({
        gridIndex: i, type: "category",
        data: c.data.map(d => d[0]).reverse(),
        axisLabel: { fontSize: 10, color: "#e5e7eb" },
        axisLine: { show: false }, axisTick: { show: false },
      })),
      series: cats.map((c, i) => ({
        xAxisIndex: i, yAxisIndex: i, type: "bar",
        data: c.data.map(d => d[1]).reverse(),
        itemStyle: { color: cfg.blockHighColor, borderRadius: [0, 3, 3, 0] },
        barMaxWidth: 12,
        label: { show: true, position: "right", fontSize: 8, color: "#e5e7eb" },
      })),
    }, true);
  }

  // Position first (estimate size), then show, then render chart so ECharts has dimensions
  const pw = 420, ph = 500;
  const gap = 16;
  let px = clientX + gap;
  let py = clientY - ph / 2;
  if (px + pw > window.innerWidth - gap) px = Math.max(gap, clientX - pw - gap);
  if (px < gap) px = gap;
  if (py < gap) py = gap;
  if (py + ph > window.innerHeight - gap) py = Math.max(gap, window.innerHeight - ph - gap);
  popup.style.left = px + "px";
  popup.style.top = py + "px";

  popup.classList.remove("hidden");
  renderPopupChart();
}

function hideBlockPopup() {
  const popup = document.getElementById("blockPopup");
  if (!popup) return;
  popup.classList.add("hidden");
  popupCell = null;
  const tabs = document.querySelector(".bp-metric-tabs");
  if (tabs) tabs.remove();
}

window.addEventListener("resize", () => {
  if (blockPopupChart) blockPopupChart.resize();
});
