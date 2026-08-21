from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
UPDATE_DIR = DATA_DIR / "update"
RAW_DIR = DATA_DIR / "raw"
RAW_TRAIN = RAW_DIR / "train" / "train.xlsx"
RAW_FLIGHT = RAW_DIR / "flight"
DB_PATH = ROOT / "MyData.db"
