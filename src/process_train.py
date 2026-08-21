from datetime import date, datetime, time
from pathlib import Path

import openpyxl

from .config import DB_PATH, RAW_TRAIN
from .db import get_conn, init_db

REQUIRED_COLUMNS = {"日期", "出发时间", "到站时间"}


def _text(value, default=""):
    if value is None:
        return default
    return str(value).strip()


def _date(value) -> str:
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, date):
        return value.strftime("%Y-%m-%d")
    text = _text(value)
    if not text:
        return ""
    return text[:10].replace("/", "-")


def _time(value) -> str:
    if isinstance(value, datetime):
        return value.strftime("%H:%M")
    if isinstance(value, time):
        return value.strftime("%H:%M")
    text = _text(value)
    if not text:
        return ""
    if len(text) >= 5:
        return text[:5]
    return text


def import_train(
    db_path: Path | str = DB_PATH,
    train_path: Path | str = RAW_TRAIN,
    sheet_name: str | None = None,
) -> int:
    train_path = Path(train_path)
    if not train_path.exists():
        print(f"train file not found, skipped: {train_path}")
        return 0

    init_db(db_path)
    wb = openpyxl.load_workbook(str(train_path), data_only=True)
    ws = wb[sheet_name] if sheet_name else wb.active
    headers = [cell.value for cell in next(ws.iter_rows(min_row=1, max_row=1))]
    col_map = {h: i for i, h in enumerate(headers) if h is not None}
    missing = REQUIRED_COLUMNS - set(col_map)
    if missing:
        raise ValueError(f"{train_path.name} missing required columns: {', '.join(sorted(missing))}")

    conn = get_conn(db_path)
    conn.execute("DELETE FROM train")

    count = 0
    for row in ws.iter_rows(min_row=2, values_only=True):
        date_value = _date(row[col_map["日期"]])
        departure_time = _time(row[col_map["出发时间"]])
        arrival_time = _time(row[col_map["到站时间"]])
        if not date_value and not departure_time and not arrival_time:
            continue
        if not date_value or not departure_time or not arrival_time:
            raise ValueError("train rows must include 日期, 出发时间, 到站时间")

        def optional(name):
            idx = col_map.get(name)
            return _text(row[idx], None) if idx is not None else None

        conn.execute(
            """
            INSERT INTO train
              (date, departure_time, arrival_time, departure_city, arrival_city, train_number, remark)
            VALUES (?,?,?,?,?,?,?)
            """,
            (
                date_value,
                departure_time,
                arrival_time,
                optional("出发地"),
                optional("目的地"),
                optional("车次"),
                optional("备注"),
            ),
        )
        count += 1

    conn.commit()
    conn.close()
    print(f"train: {count} rows imported")
    return count


if __name__ == "__main__":
    import_train()
