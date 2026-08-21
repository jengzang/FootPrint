# MyData Release

MyData Release is a lightweight personal location-data viewer. It imports phone GPS backup CSV files into SQLite, optionally imports train and flight records for filtering, and serves an interactive MapLibre/ECharts frontend through a Go API server.

This public edition keeps only:

- `tracks`: core GPS trajectory import from `backUpData*.csv`.
- `train`: optional user-filled train trips, used by the frontend setting "ignore train tracks".
- `flight`: optional Variflight / Flight Manager CSV tracks, used by "ignore flight tracks" and "replace flight tracks".
- `preview`: the web map, rankings, filters, heatmap, block view, and export UI.

It intentionally does not depend on `Appletotal.xlsx`, Rond exports, or private township boundary files.

## Quick Start

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt

python -m src.db
python -m src.process_tracks
python -m src.process_train
python -m src.process_flight

cd preview
go run .
```

Open `http://localhost:8000` if the browser does not open automatically.

## Tracks Data

Put phone backup files in:

```text
data/update/backUpData*.csv
```

The importer only reads files whose names start with `backUpData` and end with `.csv`.

Required columns:

| Column | Meaning |
| --- | --- |
| `dataTime` | Unix timestamp in seconds |
| `longitude` | Longitude |
| `latitude` | Latitude |

Recommended optional columns:

| Column | Default | Meaning |
| --- | ---: | --- |
| `stepType` | `0` | Rows with `stepType=1` are skipped |
| `heading` | `0` | Direction in degrees |
| `accuracy` | `0` | GPS accuracy |
| `speed` | `0` | Speed |
| `distance` | `0` | App-provided cumulative or segment distance |
| `isBackForeground` | `0` | App foreground/background flag |
| `altitude` | `0` | Altitude |

See `examples/tracks/backUpData-example.csv`.

## Train Data

Train data is optional. If you want the frontend setting "ignore train tracks" to work, copy:

```text
data/raw/train/train.example.xlsx
```

to:

```text
data/raw/train/train.xlsx
```

Required columns:

| Column | Format | Used for |
| --- | --- | --- |
| `日期` | `YYYY-MM-DD` | Train filtering |
| `出发时间` | `HH:MM` | Train filtering |
| `到站时间` | `HH:MM` | Train filtering |

Optional display columns:

| Column | Meaning |
| --- | --- |
| `出发地` | Departure city |
| `目的地` | Arrival city |
| `车次` | Train number |
| `备注` | Notes |

The train filter only needs `日期`, `出发时间`, and `到站时间`.

## Flight Data

Flight data is optional. This project supports CSV files exported from Variflight / Flight Manager style flight-track data.

Official entry points:

- [Variflight](https://www.variflight.com/cn/home)
- [Variflight flight map](https://map.variflight.com/)

Place files in:

```text
data/raw/flight/
```

Filename format:

```text
Variflight_<flight-number>_<YYYYMMDD>.csv
```

Example:

```text
Variflight_CA1615_20250104.csv
```

Required columns:

| Column | Meaning |
| --- | --- |
| `Time` | Unix timestamp in seconds |
| `Longitude` | Longitude |
| `Latitude` | Latitude |
| `Height` | Altitude |
| `Anum` | Aircraft registration |

`flight_routes.csv` is optional and enriches display metadata. See `examples/flight/flight_routes.csv`.

```csv
flight_number,airline,departure_city,arrival_city,sched_dep_time,sched_arr_time
CA1615,Air China,Beijing,Guangzhou,08:00,11:20
```

This repository does not include a Variflight scraper. Users are responsible for legally obtaining their own flight-track CSV files, and Variflight may change export formats over time.

## Frontend And Go Server

The frontend is in `preview/`. The Go server reads `MyData.db`, exposes API endpoints, and serves the static frontend.

For users with Go installed:

```bash
cd preview
go run .
```

For a reusable local binary:

```bash
cd preview
go build -o ../mydata-server .
cd ..
./mydata-server
```

For public distribution, do not commit one prebuilt binary into the repository. A single binary only works for one OS/CPU combination. Prefer publishing binaries through GitHub Releases, for example:

- `mydata-server-darwin-arm64`
- `mydata-server-darwin-amd64`
- `mydata-server-linux-amd64`
- `mydata-server-windows-amd64.exe`

That gives non-developer users a direct download while keeping the repo source-first.

## Notes

- Location data is sensitive. Do not publish your `MyData.db` or raw CSV/XLSX files.
- This release edition does not resolve GPS points to province/city/county/town boundaries. The frontend still works, but administrative-area rankings will be empty unless you add a boundary resolver later.
- Flight and train filtering only works after importing the corresponding optional data.

## Test

```bash
python -m unittest discover -s tests -v
cd preview && go build .
```
