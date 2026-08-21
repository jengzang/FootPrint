import csv
import sqlite3
import tempfile
import unittest
from pathlib import Path

from src.db import init_db
from src.process_track_location import compute_location_for_new_tracks, load_area_city_geo
from src.process_tracks import import_updates


def write_area_city_geo(path: Path):
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(
            f,
            fieldnames=["id", "pid", "deep", "name", "ext_path", "geo", "polygon"],
        )
        writer.writeheader()
        writer.writerow(
            {
                "id": "440304",
                "pid": "440300",
                "deep": "2",
                "name": "福田区",
                "ext_path": "广东省 深圳市 福田区",
                "geo": "114.05 22.55",
                "polygon": "114.0 22.5,114.1 22.5,114.1 22.6,114.0 22.6,114.0 22.5",
            }
        )


class TrackLocationTest(unittest.TestCase):
    def test_load_area_city_geo_keeps_county_level_and_sets_town_empty(self):
        with tempfile.TemporaryDirectory() as tmp:
            geo_path = Path(tmp) / "ok_geo.csv"
            write_area_city_geo(geo_path)

            index = load_area_city_geo(geo_path)
            result = index.resolve(114.05, 22.55)

            self.assertEqual(result, ("广东省", "深圳市", "福田区", None))

    def test_import_updates_computes_county_location_when_geo_file_exists(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "MyData.db"
            update_dir = root / "data" / "update"
            geo_path = root / "data" / "geo" / "ok_geo.csv"
            update_dir.mkdir(parents=True)
            geo_path.parent.mkdir(parents=True)
            write_area_city_geo(geo_path)
            with (update_dir / "backupdata-demo.csv").open("w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, fieldnames=["dataTime", "longitude", "latitude"])
                writer.writeheader()
                writer.writerow({"dataTime": "1700000000", "longitude": "114.05", "latitude": "22.55"})

            init_db(db_path)
            imported = import_updates(db_path=db_path, update_dir=update_dir, geo_path=geo_path)

            self.assertEqual(imported, 1)
            conn = sqlite3.connect(db_path)
            row = conn.execute("SELECT province, city, county, town FROM track_location").fetchone()
            conn.close()
            self.assertEqual(row, ("广东省", "深圳市", "福田区", None))

    def test_compute_location_skips_when_geo_file_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "MyData.db"
            init_db(db_path)
            conn = sqlite3.connect(db_path)
            conn.execute(
                "INSERT INTO tracks (data_time, longitude, latitude, time_visually) VALUES (?,?,?,?)",
                (1700000000, 114.05, 22.55, "2023/11/15 06:13:20.000"),
            )
            conn.commit()
            conn.close()

            inserted = compute_location_for_new_tracks(db_path=db_path, geo_path=root / "missing.csv")

            self.assertEqual(inserted, 0)


if __name__ == "__main__":
    unittest.main()
