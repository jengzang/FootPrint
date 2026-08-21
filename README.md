# MyData Release

MyData Release 是一个轻量级的个人位置数据查看器。它把手机 GPS 备份 CSV 文件导入 SQLite，可选地导入火车和航班记录用于过滤，并通过 Go API 服务器提供一个交互式的 MapLibre/ECharts 前端。

本公开版本只保留：

- `tracks`：从 `backUpData*.csv` 导入的核心 GPS 轨迹。
- `track_location`：基于公开的三级 AreaCity 行政区划数据的省/市/区县查询。
- `train`：可选的、用户自行填写的火车行程，用于前端设置中的“忽略火车轨迹”。
- `flight`：可选的 Variflight / 航班管家 CSV 轨迹，用于“忽略航班轨迹”和“替换航班轨迹”。
- `preview`：网页地图、排行榜、过滤器、热力图、区块视图和导出界面。

它有意不依赖 `Appletotal.xlsx`、Rond 导出数据或私有的乡镇边界文件。公开的统计和排行榜仅限省/市/区县三级。

## 环境要求

Python 侧：

- Python 3.10 或更高版本
- `openpyxl`，用于读取可选的火车工作簿
- `shapely`，用于基于 `ok_geo.csv` 的省/市/区县边界查询

安装 Python 依赖：

```bash
pip install -r requirements.txt
```

Go / 前端侧：

- Go 1.26 或更高版本，与 `preview/go.mod` 一致
- 一个可用的 C 工具链，因为 `github.com/mattn/go-sqlite3` 使用 CGO
- 在 macOS 上，如果 `go run` 无法编译 SQLite，请安装 Xcode 命令行工具
- 在 Linux 上，如果 CGO 编译失败，请安装对应发行版的构建工具

## 快速开始

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt

python -m src.db

# 可选但推荐（用于省/市/区县排行）：
# 下载 ok_geo.csv.7z，解压出 ok_geo.csv，放到 data/geo/ok_geo.csv
python -m src.process_tracks
python -m src.process_train
python -m src.process_flight

cd preview
go run .
```

如果浏览器没有自动打开，请手动访问 `http://localhost:8000`。

## 轨迹数据

把手机备份文件放在：

```text
data/update/backUpData*.csv
```

导入器只读取文件名以 `backUpData` 开头、以 `.csv` 结尾的文件。

必需列：

| 列名 | 含义 |
| --- | --- |
| `dataTime` | Unix 时间戳（秒） |
| `longitude` | 经度 |
| `latitude` | 纬度 |

推荐的可选列：

| 列名 | 默认值 | 含义 |
| --- | ---: | --- |
| `stepType` | `0` | `stepType=1` 的行会被跳过 |
| `heading` | `0` | 方向（度） |
| `accuracy` | `0` | GPS 精度 |
| `speed` | `0` | 速度 |
| `distance` | `0` | App 提供的累计或分段距离 |
| `isBackForeground` | `0` | App 前台/后台标记 |
| `altitude` | `0` | 海拔 |

参见 `examples/tracks/backUpData-example.csv`。

导入新的轨迹点后，导入器会自动尝试把它们解析到 `track_location` 的省/市/区县，与原 MyData 流程一致。如果缺少 `data/geo/ok_geo.csv`，轨迹导入仍然会成功，只是跳过区县查询。

## 行政区划边界

本版本使用公开的三级 AreaCity 边界文件：

- 项目：[xiangyuecn/AreaCity-JsSpider-StatsGov](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov)
- 最新发布：[AreaCity GitHub Releases](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov/releases)
- 当前 README 中列出的文件：[ok_geo.csv.7z](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov/releases/download/2025.251231.260403/ok_geo.csv.7z)

下载 `ok_geo.csv.7z`，解压，然后把解压出的 CSV 放到这里：

```text
data/geo/ok_geo.csv
```

本版本的导入器只读取 `ok_geo.csv` 中 `deep=2` 的区县/县级多边形。它写入：

```text
track_location.province
track_location.city
track_location.county
track_location.town = NULL
```

AreaCity 的 `ok_geo.csv` 使用高德 / GCJ-02 坐标系。为了获得最佳的区县匹配效果，你的轨迹坐标应该处于同一坐标系。如果你的数据源导出的是 WGS-84 GPS 坐标，除非你转换其中一侧，否则边界边缘的点可能会发生偏移。

## 火车数据

火车数据是可选的。如果你想让前端的“忽略火车轨迹”设置生效，请把：

```text
data/raw/train/train.example.xlsx
```

复制为：

```text
data/raw/train/train.xlsx
```

必需列：

| 列名 | 格式 | 用途 |
| --- | --- | --- |
| `日期` | `YYYY-MM-DD` | 火车过滤 |
| `出发时间` | `HH:MM` | 火车过滤 |
| `到站时间` | `HH:MM` | 火车过滤 |

可选展示列：

| 列名 | 含义 |
| --- | --- |
| `出发地` | 出发城市 |
| `目的地` | 到达城市 |
| `车次` | 车次号 |
| `备注` | 备注 |

火车过滤只需要 `日期`、`出发时间` 和 `到站时间`。

## 航班数据

航班数据是可选的。本项目支持 Variflight / 航班管家风格的航班轨迹数据导出的 CSV 文件。

官方入口：

- [Variflight](https://www.variflight.com/cn/home)
- [Variflight 航班地图](https://map.variflight.com/)

把文件放到：

```text
data/raw/flight/
```

文件名格式：

```text
Variflight_<航班号>_<YYYYMMDD>.csv
```

示例：

```text
Variflight_CA1615_20250104.csv
```

必需列：

| 列名 | 含义 |
| --- | --- |
| `Time` | Unix 时间戳（秒） |
| `Longitude` | 经度 |
| `Latitude` | 纬度 |
| `Height` | 海拔 |
| `Anum` | 飞机注册号 |

`flight_routes.csv` 是可选的，用于丰富展示元数据。参见 `examples/flight/flight_routes.csv`。

```csv
flight_number,airline,departure_city,arrival_city,sched_dep_time,sched_arr_time
CA1615,Air China,Beijing,Guangzhou,08:00,11:20
```

本仓库不包含 Variflight 爬虫。用户需自行以合法方式获取自己的航班轨迹 CSV 文件，且 Variflight 可能随时变更导出格式。

## 前端与 Go 服务器

前端位于 `preview/`。Go 服务器读取 `MyData.db`，提供 API 接口，并托管静态前端。

对于安装了 Go 的用户：

```bash
cd preview
go run .
```

常用的服务器参数：

```bash
cd preview
go run . --addr :8080 --db ../MyData.db --no-open
```

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `--addr` | `:8000` | HTTP 监听地址 |
| `--db` | 在 `preview/` 内运行时为 `../MyData.db` | SQLite 数据库路径 |
| `--no-open` | 关闭 | 启动后不自动打开浏览器 |

构建一个可复用的本地二进制：

```bash
cd preview
go build -o ../mydata-server .
cd ..
./mydata-server --addr :8000 --db MyData.db
```

你也可以使用 Makefile：

```bash
make test
make build
./mydata-server --no-open
```

对于公开分发，不要把预编译的二进制提交到仓库里。一个单独的二进制只适用于一种操作系统/CPU 组合。建议通过 GitHub Releases 发布二进制，例如：

- `mydata-server-darwin-arm64`
- `mydata-server-darwin-amd64`
- `mydata-server-linux-amd64`
- `mydata-server-windows-amd64.exe`

本仓库包含 `.github/workflows/release.yml`。推送一个诸如 `v0.1.0` 的 tag，即可在 Linux、macOS 和 Windows 运行器上构建原生 CGO 二进制并上传到 GitHub Release。

```bash
git tag v0.1.0
git push origin v0.1.0
```

## 注意事项

- 位置数据属于敏感信息。请勿公开你的 `MyData.db` 或原始 CSV/XLSX 文件。
- 本版本只解析和展示省/市/区县三级边界。SQLite 的 schema 保留 `town` 列只是为了与原项目兼容；本版本的统计不会计算乡镇排行。
- 只有导入了对应的可选数据后，火车和航班过滤才会生效。
- 如果服务器提示 `Database not found` 或 `Database is not initialized`，请先运行 `python -m src.db` 并导入轨迹，再启动前端。

## 测试

```bash
make test
```
