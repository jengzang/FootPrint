/**
 * 排行榜页面：从 /api/stats 拉取，渲染到 #rankingsContent
 */

let statsData = null;
let currentPeriod = "daily";
let currentLevel = "province";
let mlMonth = "";
let mlLevel = "province";
let rendered = false;

// Re-fetch stats when settings change (only if rankings page is active)
window.addEventListener("settings-changed", () => {
  const page = document.getElementById("pageRankings");
  if (page && page.classList.contains("active")) {
    initDashboard();
  }
});

function fmtDur(sec) {
  if (sec < 60) return Math.round(sec) + "s";
  if (sec < 3600) return (sec / 60).toFixed(1) + "m";
  if (sec < 86400) return (sec / 3600).toFixed(1) + "h";
  if (sec < 604800) return (sec / 86400).toFixed(1) + "d";
  return (sec / 604800).toFixed(1) + "w";
}

function fmtVal(v) {
  const metric = window._rankMetric || "count";
  if (metric === "duration") return fmtDur(v);
  return v.toLocaleString();
}

export async function initDashboard() {
  await fetchStats();
  rendered = true;
}

async function fetchStats() {
  const el = document.getElementById("rankingsContent");
  el.innerHTML = `
    <div class="skel-bar skeleton"></div>
    <div class="r-grid-2">
      <div class="skel-panel skeleton"></div>
      <div class="skel-panel skeleton"></div>
    </div>`;
  const metric = window._rankMetric || "count";
  const minDayDur = window._rankMinDayDur || 0;
  const url = window._buildStatsURL ? window._buildStatsURL(metric, minDayDur > 0 ? minDayDur * 60 : 0) : ("/api/stats?metric=" + metric + (minDayDur > 0 ? "&min_day_dur=" + (minDayDur * 60) : ""));
  try {
    const resp = await fetch(url);
    if (!resp.ok) { el.innerHTML = '<div class="loading">加载失败</div>'; return; }
    statsData = await resp.json();
    renderAll();
  } catch (e) {
    el.innerHTML = '<div class="loading">加载失败</div>';
  }
}

function renderAll() {
  if ((window._rankMetric || "geo") === "geo") { renderGeo(); return; }
  destroyGeoMaps(); // geo tab not active, clean up mini maps

  const el = document.getElementById("rankingsContent");
  const r = statsData.rankings;
  const monthly = statsData.monthly || [];
  const locs = r.locations || {};

  const metric = window._rankMetric || "count";
  const unitLabelMap = { count: "点数", days: "日数", duration: "停留时长", geo: "地理" };
  const unitLabel = unitLabelMap[metric] || "点数";

  // default mlMonth to latest month
  if (!mlMonth && monthly.length > 0) {
    mlMonth = monthly[monthly.length - 1].month;
  }

  let html = "";

  // ---------- stats bar ----------
  const totalDays = r.total_days || 0;
  const allTotal = r.all_total || 0;
  const dayPairs = r.day_pairs || {};
  const durTotals = r.duration_totals || {};

  const levelLabels = { province: "省级", city: "市级", county: "区县级", town: "乡镇级" };
  const levelOrder = ["province", "city", "county", "town"];
  const shortLevelLabels = { province: "省", city: "市", county: "县", town: "镇" };

  let statsCards = "";
  if (metric === "days") {
    // day duration filter control
    const minDur = window._rankMinDayDur || 0;
    statsCards += `<div class="stat-card" style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-width:160px;">
      <div style="font-size:12px;color:var(--muted);">单日最少停留</div>
      <input type="range" id="rankingsMinDayDur" min="0" max="300" value="${minDur}" step="10" style="width:100%;margin:2px 0;">
      <div style="font-size:13px;font-weight:600;color:var(--accent);" id="rankingsMinDayDurVal">${minDur > 0 ? '>= ' + minDur + ' 分钟' : '不限'}</div>
    </div>`;
  }
  if (metric === "duration") {
    levelOrder.forEach(lv => {
      const v = durTotals[lv] || 0;
      const avg = totalDays > 0 ? Math.round(v / totalDays) : 0;
      statsCards += `<div class="stat-card"><div class="num">${fmtDur(v)}</div><div class="label">${shortLevelLabels[lv]}停留</div><div class="sub">日均 ${fmtDur(avg)}</div></div>`;
    });
  } else if (metric === "days") {
    levelOrder.forEach(lv => {
      const v = dayPairs[lv] || 0;
      const avg = totalDays > 0 ? (v / totalDays).toFixed(1) : 0;
      statsCards += `<div class="stat-card"><div class="num">${v.toLocaleString()}</div><div class="label">${shortLevelLabels[lv]}日次</div><div class="sub">日均 ${avg}</div></div>`;
    });
  } else {
    // count — overview cards
    const avg = totalDays > 0 ? Math.round(allTotal / totalDays) : 0;
    statsCards += `<div class="stat-card"><div class="num">${allTotal.toLocaleString()}</div><div class="label">总轨迹点</div></div>`;
    statsCards += `<div class="stat-card"><div class="num">${avg.toLocaleString()}</div><div class="label">日均点数</div></div>`;
    statsCards += `<div class="stat-card"><div class="num">${totalDays.toLocaleString()} 天</div><div class="label">总天数</div></div>`;
    statsCards += `<div class="stat-card"><div class="num">${monthly.length} 月</div><div class="label">覆盖月份</div></div>`;
  }

  html += `<div class="stats-bar ${metric === 'count' ? 'stats-bar-4' : ''}">${statsCards}</div>`;

  // ---------- track rank + monthly chart ----------
  let rankRows = "";

  if (metric === "duration") {
    const list = (r.continuous_stays || {})[currentLevel] || [];
    list.forEach((item, i) => {
      rankRows += `<tr>
        <td><span class="rank-num${i<3?' top3':''}">${i+1}</span></td>
        <td>${item.name}</td>
        <td class="rank-count">${fmtDur(item.duration)}</td>
        <td>${item.days}天</td>
        <td class="rank-count">${item.start} ~ ${item.end}</td>
      </tr>`;
    });
    let levelBtns = "";
    levelOrder.forEach(lv => {
      levelBtns += `<button class="period-btn ${currentLevel===lv?'active':''}" data-lv="${lv}">${shortLevelLabels[lv]}</button>`;
    });
    html += `<div class="r-grid-2">
      <div class="panel">
        <h2>最长连续停留 Top 50</h2>
        <div class="period-row">${levelBtns}</div>
        <div class="scroll-table"><table class="rank-table time-col"><thead><tr><th>#</th><th>地名</th><th>停留时长</th><th>天数</th><th>起止时间</th></tr></thead><tbody>${rankRows}</tbody></table></div>
      </div>
      <div class="panel">
        <h2>逐月${unitLabel}</h2>
        <div class="chart-wrap" id="monthlyChart"></div>
      </div>
    </div>`;
  } else if (metric === "days") {
    const list = (r.continuous_days || {})[currentLevel] || [];
    list.forEach((item, i) => {
      rankRows += `<tr>
        <td><span class="rank-num${i<3?' top3':''}">${i+1}</span></td>
        <td>${item.name}</td>
        <td class="rank-count">${item.days}天</td>
        <td class="rank-count">${item.start} ~ ${item.end}</td>
      </tr>`;
    });
    let levelBtns = "";
    levelOrder.forEach(lv => {
      levelBtns += `<button class="period-btn ${currentLevel===lv?'active':''}" data-lv="${lv}">${shortLevelLabels[lv]}</button>`;
    });
    html += `<div class="r-grid-2">
      <div class="panel">
        <h2>最长连续日数 Top 50</h2>
        <div class="period-row">${levelBtns}</div>
        <div class="scroll-table"><table class="rank-table time-col"><thead><tr><th>#</th><th>地名</th><th>天数</th><th>起止日期</th></tr></thead><tbody>${rankRows}</tbody></table></div>
      </div>
      <div class="panel">
        <h2>逐月${unitLabel}</h2>
        <div class="chart-wrap" id="monthlyChart"></div>
      </div>
    </div>`;
  } else {
    const list = r[currentPeriod] || [];
    const periodLabel = currentPeriod === "daily" ? "日" : currentPeriod === "weekly" ? "周" : "月";
    list.forEach((item, i) => {
      rankRows += `<tr>
        <td><span class="rank-num${i<3?' top3':''}">${i+1}</span></td>
        <td>${item.key}</td>
        <td class="rank-count">${fmtVal(item.count)}</td>
      </tr>`;
    });
    html += `<div class="r-grid-2">
      <div class="panel">
        <h2>${unitLabel}排行 Top 50</h2>
        <div class="period-row">
          <button class="period-btn ${currentPeriod==='daily'?'active':''}" data-p="daily">日榜</button>
          <button class="period-btn ${currentPeriod==='weekly'?'active':''}" data-p="weekly">周榜</button>
          <button class="period-btn ${currentPeriod==='monthly'?'active':''}" data-p="monthly">月榜</button>
        </div>
        <div class="scroll-table"><table class="rank-table"><thead><tr><th>#</th><th>${periodLabel}期</th><th>${unitLabel}</th></tr></thead><tbody>${rankRows}</tbody></table></div>
      </div>
      <div class="panel">
        <h2>逐月${unitLabel}</h2>
        <div class="chart-wrap" id="monthlyChart"></div>
      </div>
    </div>`;
  }

  // ---------- location ranks ----------
  const locLabels = { province: "省级", city: "市级", county: "区县级", town: "乡镇级" };
  html += `<div class="r-grid-2">`;
  for (const [key, label] of Object.entries(locLabels)) {
    html += renderLocTable(`${label}排行 Top 50`, locs[key] || []);
  }
  html += `</div>`;

  // ---------- 逐月分地区排行 ----------
  html += renderMonthlyLocation(monthly);


  el.innerHTML = html;

  // bind day duration slider in rankings
  const rdSl = document.getElementById("rankingsMinDayDur");
  const rdVal = document.getElementById("rankingsMinDayDurVal");
  if (rdSl && rdVal) {
    rdSl.addEventListener("input", () => {
      const v = Number(rdSl.value);
      window._rankMinDayDur = v;
      rdVal.textContent = v > 0 ? `>= ${v} 分钟` : "不限";
      fetchStats();
    });
  }

  // bind period / level buttons
  el.querySelectorAll(".period-btn[data-p]").forEach(btn => {
    btn.addEventListener("click", () => {
      currentPeriod = btn.dataset.p;
      renderAll();
    });
  });
  el.querySelectorAll(".period-btn[data-lv]").forEach(btn => {
    btn.addEventListener("click", () => {
      currentLevel = btn.dataset.lv;
      renderAll();
    });
  });

  // ECharts: monthly totals
  setTimeout(() => {
    const chartDom = document.getElementById("monthlyChart");
    if (!chartDom) return;
    const chart = echarts.init(chartDom, null, { backgroundColor: "transparent" });
    chart.setOption({
      grid: { top: 10, right: 10, bottom: 50, left: 55 },
      xAxis: {
        type: "category", data: monthly.map(m => m.month),
        axisLabel: { color: "#94a3b8", fontSize: 11, rotate: 45 },
        axisLine: { lineStyle: { color: "rgba(255,255,255,0.1)" } },
      },
      yAxis: {
        type: "value",
        axisLabel: { color: "#94a3b8", fontSize: 11, formatter: metric === "duration" ? v => fmtDur(v) : v => v >= 10000 ? `${(v/10000).toFixed(0)}万` : v },
        splitLine: { lineStyle: { color: "rgba(255,255,255,0.06)" } },
      },
      series: [{
        type: "bar", data: monthly.map(m => m.total),
        itemStyle: { color: new echarts.graphic.LinearGradient(0,0,0,1,[{offset:0,color:"#60a5fa"},{offset:1,color:"#3b82f6"}]), borderRadius: [4,4,0,0] },
        emphasis: { itemStyle: { color: "#93c5fd" } },
      }],
      tooltip: {
        trigger: "axis", backgroundColor: "rgba(15,23,42,0.94)", borderColor: "rgba(255,255,255,0.1)",
        textStyle: { color: "#e5e7eb", fontSize: 12 },
        formatter: p => `${p[0].axisValue}<br/>${unitLabel}: <b>${fmtVal(p[0].value)}</b>`,
      },
    });
    window.addEventListener("resize", () => chart.resize());
  }, 0);

  // ECharts: monthly location
  setTimeout(() => renderMLChart(), 50);

  // bind ml selectors
  bindMLSelectors();
}

// ── geo tab ──────────────────────────────────────────────

let _geoMonth = "";
let _geoMaps = {};
let _bandDetailData = null;
let _bandDetailLevel = "province";
let _bandMap = null;

function destroyGeoMaps() {
  Object.values(_geoMaps).forEach(m => m.remove());
  _geoMaps = {};
  if (_bandMap) { _bandMap.remove(); _bandMap = null; }
}

function renderGeo() {
  const el = document.getElementById("rankingsContent");
  const d = statsData;
  const cov = d.coverages || {};
  const ext = d.extremes || {};
  const alt = d.altitude_extremes || {};
  const me = d.monthly_extremes || [];
  const latBands = d.lat_bands || [];
  const lngBands = d.lng_bands || [];

  let html = "";

  // ---------- stats bar: 4 coverage cards ----------
  html += `<div class="stats-bar stats-bar-4">`;
  html += `<div class="stat-card"><div class="num">${(cov.province||"-").toLocaleString()}</div><div class="label">覆盖省份</div></div>`;
  html += `<div class="stat-card"><div class="num">${(cov.city||"-").toLocaleString()}</div><div class="label">覆盖城市</div></div>`;
  html += `<div class="stat-card"><div class="num">${(cov.county||"-").toLocaleString()}</div><div class="label">覆盖区县</div></div>`;
  html += `<div class="stat-card"><div class="num">${(cov.town||"-").toLocaleString()}</div><div class="label">覆盖乡镇</div></div>`;
  html += `</div>`;

  // ---------- extreme points: directional + altitude ----------
  const dirCards = [
    { key: "northernmost", label: "最北", cls: "n" },
    { key: "southernmost", label: "最南", cls: "s" },
    { key: "easternmost", label: "最东", cls: "e" },
    { key: "westernmost", label: "最西", cls: "w" },
  ];
  let extHtml = "";
  const fmtTime = tv => tv ? tv.replace(/\.\d+$/, "").slice(0, 16) : "";

  dirCards.forEach(c => {
    const e = ext[c.key] || {};
    const place = [e.province, e.city, e.county, e.town].filter(Boolean).join(" · ");
    const t = fmtTime(e.time_visually);
    extHtml += `<div class="extreme-card">
      <div class="extreme-label ${c.cls}">${c.label}</div>
      <div class="extreme-coords">${(e.lat||0).toFixed(6)}, ${(e.lng||0).toFixed(6)}</div>
      <div class="extreme-place">${place || "-"}</div>
      ${t ? `<div class="extreme-time">${t}</div>` : ""}
    </div>`;
  });
  ["highest", "lowest"].forEach(k => {
    const a = alt[k] || {};
    const label = k === "highest" ? "最高" : "最低";
    const cls = k === "highest" ? "hi" : "lo";
    const place = [a.province, a.city, a.county, a.town].filter(Boolean).join(" · ");
    const t = fmtTime(a.time_visually);
    extHtml += `<div class="extreme-card ${cls}">
      <div class="extreme-label ${cls}">${label}</div>
      <div class="extreme-coords">${a.altitude != null ? a.altitude.toFixed(0) : "-"} m</div>
      <div class="extreme-place">${place || "-"}</div>
      ${t ? `<div class="extreme-time">${t}</div>` : ""}
    </div>`;
  });
  html += `<div class="panel"><h2>极值点</h2><div class="geo-extreme-row">
    <div class="extreme-cards extreme-cards-3">${extHtml}</div>
    <div id="geoGlobalMap" class="geo-mini-map"></div>
  </div></div>`;

  // ---------- monthly extremes ----------
  const months = [...new Set(me.map(r => r.month))].sort().reverse();
  if (!_geoMonth && months.length > 0) _geoMonth = months[0];

  html += `<div class="panel"><h2>逐月极值点</h2>`;
  html += `<div class="ml-controls"><select id="geoMonthSelect" class="ml-month-select">`;
  months.forEach(m => {
    html += `<option value="${m}" ${m === _geoMonth ? "selected" : ""}>${m}</option>`;
  });
  html += `</select></div>`;

  // 6 point cards for selected month
  const monthPoints = me.filter(r => r.month === _geoMonth);
  const pointDirs = [
    { key: "northernmost", label: "最北", cls: "n" },
    { key: "southernmost", label: "最南", cls: "s" },
    { key: "easternmost", label: "最东", cls: "e" },
    { key: "westernmost", label: "最西", cls: "w" },
    { key: "highest", label: "最高", cls: "hi" },
    { key: "lowest", label: "最低", cls: "lo" },
  ];
  // 3x2 cards + map side by side
  html += `<div class="geo-extreme-row">
    <div class="extreme-cards extreme-cards-3">`;
  pointDirs.forEach(pd => {
    const r = monthPoints.find(x => x.dir === pd.key);
    if (r) {
      const place = [r.province, r.city, r.county, r.town].filter(Boolean).join(" · ");
      const altText = r.altitude != null ? `<br><span style="color:var(--muted);font-size:11px;">${r.altitude.toFixed(0)} m</span>` : "";
      const t = r.time_visually ? r.time_visually.replace(/\.\d+$/, "").slice(0, 16) : "";
      html += `<div class="extreme-card ${pd.cls}">
        <div class="extreme-label ${pd.cls}">${pd.label}</div>
        <div class="extreme-coords">${r.lat.toFixed(6)}, ${r.lng.toFixed(6)}${altText}</div>
        <div class="extreme-place">${place || "-"}</div>
        ${t ? `<div class="extreme-time">${t}</div>` : ""}
      </div>`;
    } else {
      html += `<div class="extreme-card ${pd.cls}">
        <div class="extreme-label ${pd.cls}">${pd.label}</div>
        <div class="extreme-coords">-</div>
        <div class="extreme-place">-</div>
      </div>`;
    }
  });
  html += `</div>`;

  // mini map for monthly
  html += `<div id="geoMonthMap" class="geo-mini-map"></div>`;
  html += `</div></div>`;

  // ---------- lat/lng band rankings ----------
  html += `<div class="geo-bands-grid">`;
  html += renderBandTable("纬度带排行", "lat", latBands);
  html += renderBandTable("经度带排行", "lng", lngBands);
  html += `</div>`;

  // ---------- band detail panel ----------
  html += `<div class="panel hidden" id="bandDetailPanel">
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <h2 id="bandDetailTitle">经纬度带详情</h2>
      <button id="bandDetailClose" style="background:none;border:none;color:var(--muted);cursor:pointer;font-size:18px;">&times;</button>
    </div>
    <div class="stats-bar stats-bar-3" id="bandDetailStats"></div>
    <div class="period-row" id="bandDetailTabs"></div>
    <div class="geo-extreme-row" style="margin-top:8px;">
      <div class="chart-wrap" id="bandDetailChart" style="flex:1;height:300px;"></div>
      <div id="bandDetailMap" class="geo-mini-map" style="flex:1;"></div>
    </div>
    <div class="scroll-table" id="bandDetailTable" style="margin-top:8px;"></div>
  </div>`;

  el.innerHTML = html;

  // bind band table clicks
  bindBandTableClicks();

  // bind month selector
  const ms = document.getElementById("geoMonthSelect");
  if (ms) {
    ms.addEventListener("change", () => {
      _geoMonth = ms.value;
      renderGeo();
    });
  }

  // global extremes for maps
  const globalPoints = [
    { lat: ext.northernmost?.lat, lng: ext.northernmost?.lng, dir: "northernmost" },
    { lat: ext.southernmost?.lat, lng: ext.southernmost?.lng, dir: "southernmost" },
    { lat: ext.easternmost?.lat, lng: ext.easternmost?.lng, dir: "easternmost" },
    { lat: ext.westernmost?.lat, lng: ext.westernmost?.lng, dir: "westernmost" },
    { lat: alt.highest?.lat, lng: alt.highest?.lng, dir: "highest" },
    { lat: alt.lowest?.lat, lng: alt.lowest?.lng, dir: "lowest" },
  ].filter(p => p.lat && p.lng);

  setTimeout(() => {
    initGeoMiniMap("geoGlobalMap", globalPoints);
    initGeoMiniMap("geoMonthMap", monthPoints);
  }, 50);
}

function initGeoMiniMap(containerId, points) {
  // remove old map for this container
  if (_geoMaps[containerId]) { _geoMaps[containerId].remove(); delete _geoMaps[containerId]; }

  const el = document.getElementById(containerId);
  if (!el) return;

  const validPoints = (points || []).filter(p => p.lat && p.lng);
  if (validPoints.length === 0) return;

  const lats = validPoints.map(p => p.lat);
  const lngs = validPoints.map(p => p.lng);
  const bounds = new maplibregl.LngLatBounds(
    [Math.min(...lngs), Math.min(...lats)],
    [Math.max(...lngs), Math.max(...lats)]
  );

  const map = new maplibregl.Map({
    container: containerId,
    style: {
      version: 8,
      glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
      sources: {
        "raster-tiles": {
          type: "raster",
          tiles: ["https://t0.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=9a516b0f2a8179bb68f73172cff4bd22"],
          tileSize: 256
        }
      },
      layers: [{ id: "simple-tiles", type: "raster", source: "raster-tiles" }]
    },
    bounds: bounds,
    fitBoundsOptions: { padding: 30 },
    attributionControl: false
  });
  _geoMaps[containerId] = map;

  map.on("load", () => {
    const dirColors = {
      northernmost: "#ef4444",
      southernmost: "#3b82f6",
      easternmost: "#f59e0b",
      westernmost: "#8b5cf6",
      highest: "#10b981",
      lowest: "#6366f1"
    };
    const dirLabels = {
      northernmost: "N", southernmost: "S", easternmost: "E",
      westernmost: "W", highest: "▲", lowest: "▼"
    };
    validPoints.forEach(p => {
      const color = dirColors[p.dir] || "#94a3b8";
      const label = dirLabels[p.dir] || "●";
      const el = document.createElement("div");
      el.style.cssText = `background:${color};color:#fff;width:22px;height:22px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,0.3);`;
      el.textContent = label;
      new maplibregl.Marker({ element: el }).setLngLat([p.lng, p.lat]).addTo(map);
    });
  });
}

function renderBandTable(title, dir, bands) {
  const top = bands.slice(0, 20);
  const suffix = dir === "lat" ? "°N" : "°E";
  const rows = top.map((b, i) => `<tr class="band-row" data-dir="${dir}" data-band="${b.band}" style="cursor:pointer">
    <td><span class="rank-num${i<3?' top3':''}">${i+1}</span></td>
    <td>${b.band}${suffix}</td>
    <td class="rank-count">${(b.count||0).toLocaleString()}</td>
    <td class="rank-count">${(b.days||0).toLocaleString()} 天</td>
    <td class="rank-count">${fmtDur(b.duration||0)}</td>
  </tr>`).join("");

  return `<div class="panel band-table-panel">
    <h2>${title} Top 20</h2>
    <div class="scroll-table"><table class="rank-table"><thead><tr><th>#</th><th>带</th><th>点数</th><th>日数</th><th>停留时长</th></tr></thead><tbody>${rows}</tbody></table></div>
  </div>`;
}

// ── band detail (lat/lng click-to-drill) ──────────────────

function bindBandTableClicks() {
  document.querySelectorAll(".band-row").forEach(row => {
    row.addEventListener("click", () => {
      const dir = row.dataset.dir;
      const band = parseInt(row.dataset.band);
      // Toggle off if same band clicked
      if (_bandDetailData && _bandDetailData.band === band && _bandDetailData.type === dir) {
        hideBandDetail();
        return;
      }
      // Highlight
      document.querySelectorAll(".band-row").forEach(r => r.style.background = "");
      row.style.background = "rgba(59,130,246,0.15)";
      fetchBandDetail(dir, band);
    });
  });
}

async function fetchBandDetail(dir, band) {
  const panel = document.getElementById("bandDetailPanel");
  if (!panel) return;
  panel.classList.remove("hidden");
  document.getElementById("bandDetailTitle").textContent = `${dir === "lat" ? "纬度" : "经度"}带 ${band}° 详情`;
  document.getElementById("bandDetailStats").innerHTML = `<div class="stat-card"><div class="skel-bar skeleton" style="height:24px;"></div></div>`;
  document.getElementById("bandDetailChart").innerHTML = "";
  document.getElementById("bandDetailTable").innerHTML = "";

  const url = window._buildStatsURL ? (() => {
    const u = window._buildStatsURL("geo");
    const p = new URLSearchParams(u.split("?")[1]);
    p.set("type", dir);
    p.set("band", band);
    p.delete("metric");
    p.delete("min_day_dur");
    return "/api/band_detail?" + p.toString();
  })() : `/api/band_detail?type=${dir}&band=${band}&exclude=none`;
  try {
    const resp = await fetch(url);
    if (!resp.ok) { hideBandDetail(); return; }
    _bandDetailData = await resp.json();
    _bandDetailLevel = "province";
    renderBandDetailPanel();
  } catch (e) {
    hideBandDetail();
  }
}

function renderBandDetailPanel() {
  const d = _bandDetailData;
  if (!d) return;

  // Stats
  document.getElementById("bandDetailStats").innerHTML =
    `<div class="stat-card"><div class="num">${d.count.toLocaleString()}</div><div class="label">总点数</div></div>
     <div class="stat-card"><div class="num">${d.days.toLocaleString()} 天</div><div class="label">出现日数</div></div>
     <div class="stat-card"><div class="num">${fmtDur(d.duration)}</div><div class="label">停留时长</div></div>`;

  // Level tabs
  const levels = ["province", "city", "county", "town"];
  const labels = ["省", "市", "县", "镇"];
  document.getElementById("bandDetailTabs").innerHTML = levels.map((lv, i) =>
    `<button class="period-btn ${_bandDetailLevel === lv ? "active" : ""}" data-blv="${lv}">${labels[i]}</button>`
  ).join("");

  // Chart
  renderBandDetailChart();

  // Table
  renderBandDetailTable();

  // Mini map
  renderBandDetailMap();

  // Bind level tabs
  document.getElementById("bandDetailTabs").querySelectorAll(".period-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      _bandDetailLevel = btn.dataset.blv;
      document.getElementById("bandDetailTabs").querySelectorAll(".period-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      renderBandDetailChart();
      renderBandDetailTable();
    });
  });

  // Bind close
  document.getElementById("bandDetailClose").addEventListener("click", hideBandDetail);
}

function renderBandDetailChart() {
  const d = _bandDetailData;
  const list = (d.locations[_bandDetailLevel] || []).slice(0, 10);
  const chartDom = document.getElementById("bandDetailChart");
  if (!chartDom) return;
  let chart = echarts.getInstanceByDom(chartDom);
  if (chart) chart.dispose();
  chart = echarts.init(chartDom, null, { backgroundColor: "transparent" });

  const labels = list.map(x => x.name).reverse();
  const values = list.map(x => x.count).reverse();

  chart.setOption({
    grid: { top: 4, right: 10, bottom: 24, left: 100 },
    xAxis: {
      type: "value",
      axisLabel: { color: "#94a3b8", fontSize: 11, formatter: v => v >= 10000 ? `${(v/10000).toFixed(0)}万` : v },
      splitLine: { lineStyle: { color: "rgba(255,255,255,0.06)" } },
    },
    yAxis: {
      type: "category", data: labels,
      axisLabel: { color: "#94a3b8", fontSize: 11 },
      axisLine: { lineStyle: { color: "rgba(255,255,255,0.1)" } },
      inverse: true,
    },
    series: [{
      type: "bar", data: values,
      itemStyle: {
        color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [{ offset: 0, color: "#3b82f6" }, { offset: 1, color: "#60a5fa" }]),
        borderRadius: [0, 4, 4, 0],
      },
      barMaxWidth: 16,
      label: { show: true, position: "right", fontSize: 10, color: "#e5e7eb" },
    }],
    tooltip: {
      trigger: "axis", backgroundColor: "rgba(15,23,42,0.94)", borderColor: "rgba(255,255,255,0.1)",
      textStyle: { color: "#e5e7eb", fontSize: 12 },
      formatter: p => `${p[0].name}<br/>点数: <b>${p[0].value.toLocaleString()}</b>`,
    },
  });
}

function renderBandDetailTable() {
  const d = _bandDetailData;
  const list = d.locations[_bandDetailLevel] || [];
  const rows = list.slice(0, 50).map((item, i) => `<tr>
    <td><span class="rank-num${i<3?' top3':''}">${i+1}</span></td>
    <td>${item.name}</td>
    <td class="rank-count">${(item.count||0).toLocaleString()}</td>
    <td class="rank-count">${(item.days||0).toLocaleString()} 天</td>
    <td class="rank-count">${fmtDur(item.duration||0)}</td>
  </tr>`).join("");
  document.getElementById("bandDetailTable").innerHTML = `<table class="rank-table">
    <thead><tr><th>#</th><th>名称</th><th>点数</th><th>日数</th><th>停留时长</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderBandDetailMap() {
  const d = _bandDetailData;
  const el = document.getElementById("bandDetailMap");
  if (!el) return;
  el.innerHTML = "";
  if (_bandMap) { _bandMap.remove(); _bandMap = null; }

  const pts = d.points || [];
  if (pts.length === 0) return;

  const lats = pts.map(p => p.lat);
  const lngs = pts.map(p => p.lng);
  const bounds = new maplibregl.LngLatBounds(
    [Math.min(...lngs), Math.min(...lats)],
    [Math.max(...lngs), Math.max(...lats)]
  );

  _bandMap = new maplibregl.Map({
    container: "bandDetailMap",
    style: {
      version: 8,
      glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
      sources: {
        "raster-tiles": {
          type: "raster",
          tiles: ["https://t0.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=9a516b0f2a8179bb68f73172cff4bd22"],
          tileSize: 256
        }
      },
      layers: [{ id: "simple-tiles", type: "raster", source: "raster-tiles" }]
    },
    bounds: bounds,
    fitBoundsOptions: { padding: 20 },
    attributionControl: false
  });

  _bandMap.on("load", () => {
    // Add dot markers for sampled points
    const geojson = {
      type: "FeatureCollection",
      features: pts.map(p => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [p.lng, p.lat] },
        properties: { tv: p.tv || "" }
      }))
    };
    _bandMap.addSource("band-points", { type: "geojson", data: geojson });
    _bandMap.addLayer({
      id: "band-points-circle",
      type: "circle",
      source: "band-points",
      paint: {
        "circle-radius": 3,
        "circle-color": "#3b82f6",
        "circle-opacity": 0.6,
        "circle-stroke-color": "#fff",
        "circle-stroke-width": 0.5
      }
    });
  });
}

function hideBandDetail() {
  _bandDetailData = null;
  const panel = document.getElementById("bandDetailPanel");
  if (panel) panel.classList.add("hidden");
  if (_bandMap) { _bandMap.remove(); _bandMap = null; }
  document.querySelectorAll(".band-row").forEach(r => r.style.background = "");
}

// ── monthly location breakdown ────────────────────────────

function renderMonthlyLocation(months) {
  const monthOpts = months.map(m => `<option value="${m.month}" ${m.month===mlMonth?'selected':''}>${m.month}</option>`).join("");
  const levels = ["province","city","county","town"];
  const levelLabels = ["省","市","县","镇"];

  let levelBtns = "";
  levels.forEach((lv, i) => {
    levelBtns += `<button class="period-btn ${mlLevel===lv?'active':''}" data-ml="${lv}">${levelLabels[i]}</button>`;
  });

  return `<div class="panel">
    <h2>逐月分地区排行</h2>
    <div class="ml-controls">
      <select id="mlMonthSelect" class="ml-month-select">${monthOpts}</select>
      <div class="period-row" style="margin:0" id="mlLevelBtns">${levelBtns}</div>
    </div>
    <div class="chart-wrap" id="mlChart" style="height:320px"></div>
    <div class="scroll-table" id="mlTable"></div>
  </div>`;
}

function bindMLSelectors() {
  const ms = document.getElementById("mlMonthSelect");
  if (ms) {
    ms.addEventListener("change", () => {
      mlMonth = ms.value;
      renderMLChart();
      renderMLTable();
    });
  }

  const lb = document.getElementById("mlLevelBtns");
  if (lb) {
    lb.querySelectorAll(".period-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        mlLevel = btn.dataset.ml;
        lb.querySelectorAll(".period-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        renderMLChart();
        renderMLTable();
      });
    });
  }
}

function getMLData() {
  const all = (statsData.monthly_locations || {})[mlLevel] || [];
  return all.filter(d => d.month === mlMonth).sort((a,b) => b.count - a.count);
}

function renderMLChart() {
  const chartDom = document.getElementById("mlChart");
  if (!chartDom) return;
  const ulabel = { count: "点数", days: "日数", duration: "停留时长" }[window._rankMetric || "count"] || "点数";
  const data = getMLData().slice(0, 12); // top 12 for chart readability

  const chart = echarts.init(chartDom, null, { backgroundColor: "transparent" });
  chart.setOption({
    grid: { top: 10, right: 10, bottom: 30, left: 100 },
    xAxis: {
      type: "value",
      axisLabel: { color: "#94a3b8", fontSize: 11, formatter: v => v >= 10000 ? `${(v/10000).toFixed(0)}万` : v },
      splitLine: { lineStyle: { color: "rgba(255,255,255,0.06)" } },
    },
    yAxis: {
      type: "category", data: data.map(d => d.name).reverse(),
      axisLabel: { color: "#94a3b8", fontSize: 11 },
      axisLine: { lineStyle: { color: "rgba(255,255,255,0.1)" } },
      inverse: true,
    },
    series: [{
      type: "bar", data: data.map(d => d.count).reverse(),
      itemStyle: {
        color: new echarts.graphic.LinearGradient(0,0,1,0,[{offset:0,color:"#3b82f6"},{offset:1,color:"#60a5fa"}]),
        borderRadius: [0,4,4,0],
      },
    }],
    tooltip: {
      trigger: "axis", backgroundColor: "rgba(15,23,42,0.94)", borderColor: "rgba(255,255,255,0.1)",
      textStyle: { color: "#e5e7eb", fontSize: 12 },
      formatter: p => `${p[0].name}<br/>${ulabel}: <b>${fmtVal(p[0].value)}</b>`,
    },
  });
  window.addEventListener("resize", () => chart.resize());

  renderMLTable();
}

function renderMLTable() {
  const el = document.getElementById("mlTable");
  if (!el) return;
  const data = getMLData();
  let rows = "";
  data.forEach((d, i) => {
    rows += `<tr>
      <td><span class="rank-num${i<3?' top3':''}">${i+1}</span></td>
      <td>${d.name}</td>
      <td class="rank-count">${fmtVal(d.count)}</td>
    </tr>`;
  });
  const ulabel = { count: "点数", days: "日数", duration: "停留时长" }[window._rankMetric || "count"] || "点数";
  el.innerHTML = `<table class="rank-table">
    <thead><tr><th>#</th><th>名称</th><th>${ulabel}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// ── helpers ───────────────────────────────────────────────

function renderLocTable(title, list) {
  const metric = window._rankMetric || "count";
  const ulabel = { count: "点数", days: "日数", duration: "停留时长" }[metric] || "点数";
  let rows = "";
  list.forEach((item, i) => {
    rows += `<tr>
      <td><span class="rank-num${i<3?' top3':''}">${i+1}</span></td>
      <td>${item.name}</td>
      <td class="rank-count">${fmtVal(item.count)}</td>
    </tr>`;
  });
  return `<div class="panel">
    <h2>${title}</h2>
    <div class="scroll-table"><table class="rank-table"><thead><tr><th>#</th><th>名称</th><th>${ulabel}</th></tr></thead><tbody>${rows}</tbody></table></div>
  </div>`;
}
