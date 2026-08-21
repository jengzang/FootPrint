# MyData Release

MyData Release is a lightweight personal location-data viewer. It imports phone GPS backup CSV files into SQLite, optionally imports train and flight records for filtering, and serves an interactive MapLibre/ECharts frontend through a Go API server.

This public edition keeps only:

- `tracks`: core GPS trajectory import from `backUpData*.csv`.
- `track_location`: province/city/county lookup from public three-level AreaCity boundary data.
- `train`: optional user-filled train trips, used by the frontend setting "ignore train tracks".
- `flight`: optional Variflight / Flight Manager CSV tracks, used by "ignore flight tracks" and "replace flight tracks".
- `preview`: the web map, rankings, filters, heatmap, block view, and export UI.

It intentionally does not depend on `Appletotal.xlsx`, Rond exports, or private township boundary files. Public statistics and rankings are limited to province/city/county.

## Requirements

Python side:

- Python 3.10 or newer
- `openpyxl`, for reading the optional train workbook
- `shapely`, for province/city/county boundary lookup from `ok_geo.csv`

Install Python dependencies with:

```bash
pip install -r requirements.txt
```

Go/frontend side:

- Go 1.26 or newer, matching `preview/go.mod`
- A working C toolchain because `github.com/mattn/go-sqlite3` uses CGO
- On macOS, install Xcode Command Line Tools if `go run` cannot compile SQLite
- On Linux, install your distribution's build tools if CGO compilation fails

## Quick Start

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt

python -m src.db

# Optional but recommended for province/city/county rankings:
# download ok_geo.csv.7z, extract ok_geo.csv, and put it at data/geo/ok_geo.csv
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

After importing new track points, the importer automatically tries to resolve their province/city/county into `track_location`, matching the original MyData pipeline. If `data/geo/ok_geo.csv` is missing, the track import still succeeds and county lookup is skipped.

## Administrative Boundaries

This release uses the public three-level AreaCity boundary file:

- Project: [xiangyuecn/AreaCity-JsSpider-StatsGov](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov)
- Latest releases: [AreaCity GitHub Releases](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov/releases)
- Current README-listed file: [ok_geo.csv.7z](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov/releases/download/2025.251231.260403/ok_geo.csv.7z)

Download `ok_geo.csv.7z`, extract it, and place the extracted CSV here:

```text
data/geo/ok_geo.csv
```

The release importer reads only `deep=2` county/district polygons from `ok_geo.csv`. It writes:

```text
track_location.province
track_location.city
track_location.county
track_location.town = NULL
```

AreaCity's `ok_geo.csv` uses Amap/GCJ-02 coordinates. For best county matching, your track coordinates should be in the same coordinate system. If your source exports WGS-84 GPS coordinates, boundary-edge points may be offset unless you convert one side.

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

Useful server flags:

```bash
cd preview
go run . --addr :8080 --db ../MyData.db --no-open
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--addr` | `:8000` | HTTP listen address |
| `--db` | `../MyData.db` when running inside `preview/` | SQLite database path |
| `--no-open` | off | Do not open a browser automatically |

For a reusable local binary:

```bash
cd preview
go build -o ../mydata-server .
cd ..
./mydata-server --addr :8000 --db MyData.db
```

You can also use the Makefile:

```bash
make test
make build
./mydata-server --no-open
```

For public distribution, do not commit one prebuilt binary into the repository. A single binary only works for one OS/CPU combination. Prefer publishing binaries through GitHub Releases, for example:

- `mydata-server-darwin-arm64`
- `mydata-server-darwin-amd64`
- `mydata-server-linux-amd64`
- `mydata-server-windows-amd64.exe`

This repository includes `.github/workflows/release.yml`. Push a tag such as `v0.1.0` to build native CGO binaries on Linux, macOS, and Windows runners and upload them to the GitHub Release.

```bash
git tag v0.1.0
git push origin v0.1.0
```

## Notes

- Location data is sensitive. Do not publish your `MyData.db` or raw CSV/XLSX files.
- This release resolves and displays only province/city/county boundaries. The SQLite schema keeps a `town` column only for compatibility with the original project; release statistics do not compute township rankings.
- Flight and train filtering only works after importing the corresponding optional data.
- If the server says `Database not found` or `Database is not initialized`, run `python -m src.db` and import tracks before starting the frontend.

## Test

```bash
make test
```
