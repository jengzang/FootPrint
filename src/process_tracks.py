import csv
import math
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import DB_PATH, UPDATE_DIR
from .db import get_conn, init_db
from .process_track_location import compute_location_for_new_tracks

EARTH_RADIUS = 6371000
CST = timezone(timedelta(hours=8))
REQUIRED_COLUMNS = {"dataTime", "longitude", "latitude"}


def haversine(lat1, lon1, lat2, lon2):
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = (
        math.sin(dlat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(dlon / 2) ** 2
    )
    return EARTH_RADIUS * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def ts_to_visually(ts: int) -> str:
    dt = datetime.fromtimestamp(ts, tz=CST)
    return dt.strftime("%Y/%m/%d %H:%M:%S") + ".000"


def _to_float(row, key, default=0.0):
    value = row.get(key, "")
    if value in ("", None):
        return default
    return float(value)


def _to_int(row, key, default=0):
    value = row.get(key, "")
    if value in ("", None):
        return default
    return int(float(value))


def scan_csv_files(update_dir: Path | str = UPDATE_DIR):
    update_dir = Path(update_dir)
    if not update_dir.exists():
        return []

    files = []
    for fname in os.listdir(update_dir):
        lower_name = fname.lower()
        if not lower_name.startswith("backupdata") or not lower_name.endswith(".csv"):
            continue
        fpath = update_dir / fname
        timestamps = []
        with fpath.open(newline="", encoding="utf-8-sig") as f:
            reader = csv.DictReader(f)
            missing = REQUIRED_COLUMNS - set(reader.fieldnames or [])
            if missing:
                raise ValueError(f"{fname} missing required columns: {', '.join(sorted(missing))}")
            for row in reader:
                ts_raw = row.get("dataTime", "")
                if ts_raw:
                    timestamps.append(int(float(ts_raw)))
        if timestamps:
            files.append((fpath, fname, min(timestamps), max(timestamps)))
    files.sort(key=lambda x: x[3])
    return files


def import_updates(
    db_path: Path | str = DB_PATH,
    update_dir: Path | str = UPDATE_DIR,
    geo_path=None,
) -> int:
    init_db(db_path)
    csv_files = scan_csv_files(update_dir)
    if not csv_files:
        print(f"No backUpData*.csv files found in {update_dir}")
        return 0

    conn = get_conn(db_path)
    total_imported = 0
    for fpath, fname, min_ts, max_ts in csv_files:
        current_max = conn.execute("SELECT MAX(data_time) FROM tracks").fetchone()[0] or 0
        rows = []
        with fpath.open(newline="", encoding="utf-8-sig") as f:
            reader = csv.DictReader(f)
            missing = REQUIRED_COLUMNS - set(reader.fieldnames or [])
            if missing:
                raise ValueError(f"{fname} missing required columns: {', '.join(sorted(missing))}")
            for row in reader:
                ts = int(float(row["dataTime"]))
                if ts <= current_max:
                    continue
                if _to_int(row, "stepType", 0) == 1:
                    continue
                rows.append(row)

        if not rows:
            print(f"[{fname}] 0 new rows")
            continue

        rows.sort(key=lambda r: int(float(r["dataTime"])))
        last = conn.execute(
            "SELECT latitude, longitude FROM tracks ORDER BY data_time DESC, id DESC LIMIT 1"
        ).fetchone()
        prev_lat = last["latitude"] if last else None
        prev_lon = last["longitude"] if last else None

        batch = []
        for row in rows:
            ts = int(float(row["dataTime"]))
            lat = float(row["latitude"])
            lon = float(row["longitude"])
            dist_to_prev = haversine(prev_lat, prev_lon, lat, lon) if prev_lat is not None else 0.0
            batch.append(
                (
                    ts,
                    lon,
                    lat,
                    _to_float(row, "heading"),
                    _to_float(row, "accuracy"),
                    _to_float(row, "speed"),
                    _to_float(row, "distance"),
                    dist_to_prev,
                    _to_int(row, "isBackForeground"),
                    _to_float(row, "altitude"),
                    ts_to_visually(ts),
                )
            )
            prev_lat, prev_lon = lat, lon

        conn.executemany(
            """
            INSERT INTO tracks
              (data_time, longitude, latitude, heading, accuracy, speed, distance,
               distance_to_prev, is_back_foreground, altitude, time_visually)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)
            """,
            batch,
        )
        conn.commit()
        total_imported += len(batch)
        print(
            f"[{fname}] {len(batch)} rows imported "
            f"({datetime.fromtimestamp(min_ts, tz=CST).date()} to {datetime.fromtimestamp(max_ts, tz=CST).date()})"
        )

    conn.close()
    if geo_path:
        compute_location_for_new_tracks(db_path=db_path, geo_path=geo_path)
    else:
        compute_location_for_new_tracks(db_path=db_path)
    print(f"Done. {total_imported} new track rows imported.")
    return total_imported


if __name__ == "__main__":
    import_updates()
