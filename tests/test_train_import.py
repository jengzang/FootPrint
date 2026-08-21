import sqlite3
import tempfile
import unittest
from pathlib import Path

from openpyxl import Workbook

from src.db import init_db
from src.process_train import import_train


class TrainImportTest(unittest.TestCase):
    def test_import_train_requires_only_date_departure_and_arrival_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "MyData.db"
            train_path = root / "train.xlsx"
            wb = Workbook()
            ws = wb.active
            ws.title = "trips"
            ws.append(["日期", "出发时间", "到站时间", "出发地", "目的地", "车次"])
            ws.append(["2026-01-02", "08:30", "11:45", "广州", "长沙", "G1002"])
            wb.save(train_path)

            init_db(db_path)
            imported = import_train(db_path=db_path, train_path=train_path)

            self.assertEqual(imported, 1)
            conn = sqlite3.connect(db_path)
            row = conn.execute(
                "SELECT date, departure_time, arrival_time, departure_city, arrival_city, train_number FROM train"
            ).fetchone()
            conn.close()
            self.assertEqual(row, ("2026-01-02", "08:30", "11:45", "广州", "长沙", "G1002"))


if __name__ == "__main__":
    unittest.main()
