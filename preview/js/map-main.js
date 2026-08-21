import { mapStyleConfig, mapStyle } from "./map-source.js";

let map;

export function startMap() {
  const firstKey = Object.keys(mapStyleConfig)[0];

  map = new maplibregl.Map({
    container: "map",
    style: mapStyle(firstKey),
    center: [116.4074, 39.9042],
    zoom: 10
  });
  map.addControl(new maplibregl.NavigationControl(), "top-left");

  // 填充底图下拉框
  const select = document.getElementById("styleSelect");
  Object.entries(mapStyleConfig).forEach(([key, label]) => {
    const opt = document.createElement("option");
    opt.value = key;
    opt.textContent = label;
    select.appendChild(opt);
  });
  select.value = firstKey;
  select.addEventListener("change", () => changeMapStyle(select.value));

  // zoom level display
  const zoomEl = document.getElementById("zoomLevel");
  map.on("zoom", () => { zoomEl.textContent = "z" + map.getZoom().toFixed(1); });

  return map;
}

export function changeMapStyle(name) {
  map.setStyle(mapStyle(name));
}
