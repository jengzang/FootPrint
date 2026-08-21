import csv
import time
from dataclasses import dataclass
from pathlib import Path

from shapely import STRtree
from shapely.errors import GEOSException
from shapely.geometry import MultiPolygon, Point, Polygon

from .config import AREA_CITY_GEO, DB_PATH
from .db import get_conn


@dataclass
class AreaCityIndex:
    tree: STRtree
    polygons: list
    attrs: list[tuple[str | None, str | None, str | None, None]]

    def resolve(self, lon: float, lat: float):
        pt = Point(lon, lat)
        try:
            candidates = self.tree.query(pt, predicate="intersects")
        except GEOSException:
            return (None, None, None, None)
        for idx in candidates:
            try:
                if self.polygons[idx].contains(pt) or self.polygons[idx].touches(pt):
                    return self.attrs[idx]
            except GEOSException:
                continue
        return (None, None, None, None)


_index_cache: dict[str, AreaCityIndex] = {}


def _parse_ring(text: str):
    coords = []
    for item in text.split(","):
        item = item.strip()
        if not item:
            continue
        parts = item.split()
        if len(parts) != 2:
            return None
        coords.append((float(parts[0]), float(parts[1])))
    if len(coords) < 4:
        return None
    if coords[0] != coords[-1]:
        coords.append(coords[0])
    return coords


def _parse_polygon(text: str):
    if not text or text == "EMPTY":
        return None
    polygons = []
    for part in text.split(";"):
        rings = [r.strip() for r in part.split("~") if r.strip()]
        if not rings:
            continue
        shell = _parse_ring(rings[0])
        if not shell:
            continue
        holes = []
        for ring in rings[1:]:
            hole = _parse_ring(ring)
            if hole:
                holes.append(hole)
        try:
            poly = Polygon(shell=shell, holes=holes or None)
        except (ValueError, GEOSException):
            continue
        if not poly.is_empty and poly.is_valid:
            polygons.append(poly)
    if not polygons:
        return None
    if len(polygons) == 1:
        return polygons[0]
    return MultiPolygon(polygons)


def _parse_ext_path(ext_path: str):
    parts = [p for p in (ext_path or "").split(" ") if p]
    province = parts[0] if len(parts) >= 1 else None
    city = parts[1] if len(parts) >= 2 else None
    county = parts[2] if len(parts) >= 3 else None
    return province, city, county, None


def load_area_city_geo(geo_path: Path | str = AREA_CITY_GEO) -> AreaCityIndex:
    geo_path = Path(geo_path)
    cache_key = str(geo_path.resolve())
    if cache_key in _index_cache:
        return _index_cache[cache_key]

    polygons = []
    attrs = []
    skipped = 0
    t0 = time.time()
    with geo_path.open(newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        required = {"deep", "ext_path", "polygon"}
        missing = required - set(reader.fieldnames or [])
        if missing:
            raise ValueError(f"{geo_path.name} missing required columns: {', '.join(sorted(missing))}")
        for row in reader:
            if str(row.get("deep", "")).strip() != "2":
                continue
            geom = _parse_polygon((row.get("polygon") or "").strip())
            if geom is None:
                skipped += 1
                continue
            polygons.append(geom)
            attrs.append(_parse_ext_path(row.get("ext_path", "")))

    index = AreaCityIndex(tree=STRtree(polygons), polygons=polygons, attrs=attrs)
    _index_cache[cache_key] = index
    print(
        f"  track_location: loaded {len(polygons)} county polygons "
        f"from {geo_path} (skipped={skipped}, {time.time() - t0:.1f}s)"
    )
    return index


def _batch_resolve_and_insert(conn, points, index: AreaCityIndex):
    batch = []
    total = 0
    null_count = 0
    t0 = time.time()
    for pt_id, lon, lat in points:
        if lon is None or lat is None:
            result = (pt_id, None, None, None, None)
            null_count += 1
        else:
            province, city, county, town = index.resolve(lon, lat)
            result = (pt_id, province, city, county, town)
            if province is None:
                null_count += 1
        batch.append(result)
        if len(batch) >= 10000:
            conn.executemany(
                """
                INSERT OR REPLACE INTO track_location (id, province, city, county, town)
                VALUES (?,?,?,?,?)
                """,
                batch,
            )
            total += len(batch)
            batch = []
            print(f"  track_location: {total} points resolved...")

    if batch:
        conn.executemany(
            """
            INSERT OR REPLACE INTO track_location (id, province, city, county, town)
            VALUES (?,?,?,?,?)
            """,
            batch,
        )
        total += len(batch)
    conn.commit()
    print(f"  track_location: done, {total} resolved, {null_count} unmatched ({time.time() - t0:.1f}s)")
    return total


def compute_location_for_new_tracks(
    db_path: Path | str = DB_PATH,
    geo_path: Path | str = AREA_CITY_GEO,
) -> int:
    geo_path = Path(geo_path)
    if not geo_path.exists():
        print(f"  track_location: {geo_path} not found, skip county lookup")
        return 0

    conn = get_conn(db_path)
    rows = conn.execute(
        """
        SELECT t.id, t.longitude, t.latitude
        FROM tracks t
        LEFT JOIN track_location tl ON t.id = tl.id
        WHERE tl.id IS NULL
        """
    ).fetchall()
    if not rows:
        conn.close()
        print("  track_location: all points already resolved, skipping")
        return 0

    points = [(r["id"], r["longitude"], r["latitude"]) for r in rows]
    print(f"  track_location: {len(points)} new points to resolve")
    index = load_area_city_geo(geo_path)
    total = _batch_resolve_and_insert(conn, points, index)
    conn.close()
    return total
