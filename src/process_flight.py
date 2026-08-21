import csv
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import DB_PATH, RAW_FLIGHT
from .db import get_conn, init_db

CST = timezone(timedelta(hours=8))
FLIGHT_RE = re.compile(r"Variflight_([A-Z0-9]+)_(\d{8})")
REQUIRED_COLUMNS = {"Time", "Longitude", "Latitude", "Height", "Anum"}


def ts_to_visually(ts: int) -> str:
    dt = datetime.fromtimestamp(ts, tz=CST)
    return dt.strftime("%Y/%m/%d %H:%M:%S") + ".000"


def parse_filename(fname: str):
    match = FLIGHT_RE.search(fname)
    if not match:
        return None, None
    code = match.group(1)
    date_str = match.group(2)
    return code, f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}"


def load_flight_routes(flight_dir: Path | str = RAW_FLIGHT):
    routes_csv = Path(flight_dir) / "flight_routes.csv"
    routes = {}
    if not routes_csv.exists():
        return routes
    with routes_csv.open(newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        for row in reader:
            code = (row.get("flight_number") or "").strip()
            if not code:
                continue
            routes[code] = {
                "airline": (row.get("airline") or "").strip(),
                "dep_city": (row.get("departure_city") or "").strip(),
                "arr_city": (row.get("arrival_city") or "").strip(),
                "sched_dep": (row.get("sched_dep_time") or "").strip(),
                "sched_arr": (row.get("sched_arr_time") or "").strip(),
            }
    return routes


def import_flight(db_path: Path | str = DB_PATH, flight_dir: Path | str = RAW_FLIGHT) -> int:
    flight_dir = Path(flight_dir)
    if not flight_dir.exists():
        print(f"flight directory not found, skipped: {flight_dir}")
        return 0

    init_db(db_path)
    csv_files = sorted(
        f for f in os.listdir(flight_dir)
        if f.endswith(".csv") and not f.startswith(".") and f != "flight_routes.csv"
    )
    routes = load_flight_routes(flight_dir)

    conn = get_conn(db_path)
    conn.execute("DELETE FROM flight")
    total = 0
    for fname in csv_files:
        code, flight_date = parse_filename(fname)
        if not code:
            print(f"SKIP {fname}: expected Variflight_<flight>_<YYYYMMDD>.csv")
            continue

        fpath = flight_dir / fname
        coords = []
        aircraft = None
        start_ts = None
        end_ts = None
        with fpath.open(newline="", encoding="utf-8-sig") as f:
            reader = csv.DictReader(f)
            missing = REQUIRED_COLUMNS - set(reader.fieldnames or [])
            if missing:
                raise ValueError(f"{fname} missing required columns: {', '.join(sorted(missing))}")
            for row in reader:
                ts = int(float(row["Time"]))
                lon = float(row["Longitude"])
                lat = float(row["Latitude"])
                alt = row["Height"]
                coords.append(f"{lon},{lat},{alt},{ts}")
                aircraft = aircraft or row["Anum"]
                start_ts = ts if start_ts is None or ts < start_ts else start_ts
                end_ts = ts if end_ts is None or ts > end_ts else end_ts

        if not coords:
            continue
        route = routes.get(code, {})
        conn.execute(
            """
            INSERT INTO flight
              (flight_number, aircraft_reg, airline, flight_date, departure_city, arrival_city,
               sched_dep_time, sched_arr_time, start_time, end_time, start_time_visually,
               end_time_visually, coordinates, point_count)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                code,
                aircraft,
                route.get("airline", ""),
                flight_date,
                route.get("dep_city", ""),
                route.get("arr_city", ""),
                route.get("sched_dep", ""),
                route.get("sched_arr", ""),
                start_ts,
                end_ts,
                ts_to_visually(start_ts),
                ts_to_visually(end_ts),
                ";".join(coords),
                len(coords),
            ),
        )
        total += 1

    conn.commit()
    conn.close()
    print(f"flight: {total} flights imported")
    return total


if __name__ == "__main__":
    import_flight()
