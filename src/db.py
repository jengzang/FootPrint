import sqlite3
from pathlib import Path

from .config import DB_PATH


def get_conn(db_path: Path | str = DB_PATH) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db(db_path: Path | str = DB_PATH) -> None:
    conn = get_conn(db_path)
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS tracks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            data_time INTEGER NOT NULL,
            longitude REAL NOT NULL,
            latitude REAL NOT NULL,
            heading REAL DEFAULT 0,
            accuracy REAL DEFAULT 0,
            speed REAL DEFAULT 0,
            distance REAL DEFAULT 0,
            distance_to_prev REAL DEFAULT 0,
            is_back_foreground INTEGER DEFAULT 0,
            altitude REAL DEFAULT 0,
            time_visually TEXT
        );

        CREATE TABLE IF NOT EXISTS flight (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            flight_number TEXT,
            aircraft_reg TEXT,
            airline TEXT,
            flight_date TEXT,
            departure_city TEXT,
            arrival_city TEXT,
            sched_dep_time TEXT,
            sched_arr_time TEXT,
            start_time INTEGER,
            end_time INTEGER,
            start_time_visually TEXT,
            end_time_visually TEXT,
            coordinates TEXT,
            point_count INTEGER
        );

        CREATE TABLE IF NOT EXISTS train (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            date TEXT NOT NULL,
            departure_time TEXT NOT NULL,
            arrival_time TEXT NOT NULL,
            departure_city TEXT,
            arrival_city TEXT,
            train_number TEXT,
            remark TEXT
        );

        CREATE TABLE IF NOT EXISTS track_location (
            id INTEGER PRIMARY KEY,
            province TEXT,
            city TEXT,
            county TEXT,
            town TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_tracks_data_time ON tracks(data_time);
        CREATE INDEX IF NOT EXISTS idx_tracks_lng_lat ON tracks(longitude, latitude);
        """
    )
    conn.commit()
    conn.close()


if __name__ == "__main__":
    init_db()
    print(f"Database initialized at {DB_PATH}")
