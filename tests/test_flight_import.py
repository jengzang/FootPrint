import csv
import sqlite3
import tempfile
import unittest
from pathlib import Path

from src.db import init_db
from src.process_flight import import_flight


class FlightImportTest(unittest.TestCase):
    def test_import_flight_loads_variflight_track_and_optional_route_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "MyData.db"
            flight_dir = root / "data" / "raw" / "flight"
            flight_dir.mkdir(parents=True)

            with (flight_dir / "flight_routes.csv").open("w", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(
                    f,
                    fieldnames=[
                        "flight_number",
                        "airline",
                        "departure_city",
                        "arrival_city",
                        "sched_dep_time",
                        "sched_arr_time",
                    ],
                )
                writer.writeheader()
                writer.writerow(
                    {
                        "flight_number": "CA1615",
                        "airline": "Air China",
                        "departure_city": "Beijing",
                        "arrival_city": "Guangzhou",
                        "sched_dep_time": "08:00",
                        "sched_arr_time": "11:20",
                    }
                )

            with (flight_dir / "Variflight_CA1615_20250104.csv").open(
                "w", newline="", encoding="utf-8"
            ) as f:
                writer = csv.DictWriter(
                    f,
                    fieldnames=["Time", "Longitude", "Latitude", "Height", "Anum"],
                )
                writer.writeheader()
                writer.writerow(
                    {
                        "Time": "1735948800",
                        "Longitude": "116.40",
                        "Latitude": "39.90",
                        "Height": "1200",
                        "Anum": "B-1234",
                    }
                )
                writer.writerow(
                    {
                        "Time": "1735952400",
                        "Longitude": "113.30",
                        "Latitude": "23.10",
                        "Height": "9000",
                        "Anum": "B-1234",
                    }
                )

            init_db(db_path)
            imported = import_flight(db_path=db_path, flight_dir=flight_dir)

            self.assertEqual(imported, 1)
            conn = sqlite3.connect(db_path)
            row = conn.execute(
                """
                SELECT flight_number, aircraft_reg, airline, flight_date,
                       departure_city, arrival_city, sched_dep_time, sched_arr_time,
                       start_time, end_time, start_time_visually, end_time_visually,
                       coordinates, point_count
                FROM flight
                """
            ).fetchone()
            conn.close()
            self.assertEqual(
                row,
                (
                    "CA1615",
                    "B-1234",
                    "Air China",
                    "2025-01-04",
                    "Beijing",
                    "Guangzhou",
                    "08:00",
                    "11:20",
                    1735948800,
                    1735952400,
                    "2025/01/04 08:00:00.000",
                    "2025/01/04 09:00:00.000",
                    "116.4,39.9,1200,1735948800;113.3,23.1,9000,1735952400",
                    2,
                ),
            )


if __name__ == "__main__":
    unittest.main()
