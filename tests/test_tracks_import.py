import csv
import sqlite3
import unittest
from pathlib import Path

from src.db import init_db
from src.process_tracks import import_updates


def write_csv(path: Path, rows):
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(
            f,
            fieldnames=[
                "dataTime",
                "longitude",
                "latitude",
                "stepType",
                "heading",
                "accuracy",
                "speed",
                "distance",
                "isBackForeground",
                "altitude",
            ],
        )
        writer.writeheader()
        writer.writerows(rows)


class TracksImportTest(unittest.TestCase):
    def test_import_updates_accepts_backupdata_csv_and_skips_step_type_one(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "MyData.db"
            update_dir = root / "data" / "update"
            update_dir.mkdir(parents=True)
            write_csv(
                update_dir / "backUpData-demo.csv",
                [
                    {
                        "dataTime": "1700000000",
                        "longitude": "113.1",
                        "latitude": "23.1",
                        "stepType": "0",
                        "heading": "90",
                        "accuracy": "5",
                        "speed": "1.2",
                        "distance": "10",
                        "isBackForeground": "1",
                        "altitude": "20",
                    },
                    {
                        "dataTime": "1700000060",
                        "longitude": "113.2",
                        "latitude": "23.2",
                        "stepType": "1",
                        "heading": "90",
                        "accuracy": "5",
                        "speed": "1.2",
                        "distance": "10",
                        "isBackForeground": "1",
                        "altitude": "20",
                    },
                ],
            )

            init_db(db_path)
            imported = import_updates(db_path=db_path, update_dir=update_dir)

            self.assertEqual(imported, 1)
            conn = sqlite3.connect(db_path)
            rows = conn.execute(
                "SELECT data_time, longitude, latitude, distance_to_prev, time_visually FROM tracks"
            ).fetchall()
            conn.close()
            self.assertEqual(rows, [(1700000000, 113.1, 23.1, 0.0, "2023/11/15 06:13:20.000")])

    def test_import_updates_accepts_only_required_track_columns(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "MyData.db"
            update_dir = root / "data" / "update"
            update_dir.mkdir(parents=True)
            with (update_dir / "backUpData-required-only.csv").open("w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, fieldnames=["dataTime", "longitude", "latitude"])
                writer.writeheader()
                writer.writerow({"dataTime": "1700000000", "longitude": "113.1", "latitude": "23.1"})

            init_db(db_path)
            imported = import_updates(db_path=db_path, update_dir=update_dir)

            self.assertEqual(imported, 1)
            conn = sqlite3.connect(db_path)
            row = conn.execute(
                "SELECT heading, accuracy, speed, distance, is_back_foreground, altitude FROM tracks"
            ).fetchone()
            conn.close()
            self.assertEqual(row, (0.0, 0.0, 0.0, 0.0, 0, 0.0))


if __name__ == "__main__":
    unittest.main()
