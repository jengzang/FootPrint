# 一生足迹展示台

把手机里「一生足迹」App 记录的足迹点，做一份属于自己的多维度备份与展示。

App 每天在后台记录你的位置，时间久了就是一条条「人生的足迹」。这个项目把这些足迹点导入本地数据库，生成你自己的地图、排行、热力图，还能按时间段筛选、导出，让走过的路变得可看、可查、可回味。

## 能做什么

- **轨迹地图**：把全部足迹画在地图上，缩放、拖动、点击查看
- **排行榜**：按省 / 市 / 区县统计停留时长和到访次数
- **热力图**：一眼看出常去的地方
- **区块视图**：按区域块汇总足迹
- **出行过滤**：导入火车、航班记录后，可以过滤掉坐车、坐飞机时的轨迹
- **导出**：把筛选结果导出保存

## 环境准备

- Python 3.10 或更高版本
- Go 1.26 或更高版本（编译 SQLite 需要 C 工具链；macOS 装 Xcode 命令行工具即可）

## 快速开始

```bash
# 1. 安装 Python 依赖
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt

# 2. 建库
python -m src.db

# 3. 准备足迹数据（见下方「数据准备」），然后导入
python -m src.process_tracks
python -m src.process_train     # 可选：火车
python -m src.process_flight    # 可选：航班

# 4. 启动服务器
cd preview
go run .
```

启动后会自动打开浏览器；如果没有，访问 `http://localhost:8000`。

## 数据准备

### 足迹数据（必需）

从「一生足迹」App 导出备份文件，放到：

```text
data/update/backUpData*.csv
```

导入器只读取文件名以 `backUpData` 开头、以 `.csv` 结尾的文件。每个文件至少要有三列：

| 列名 | 含义 |
| --- | --- |
| `dataTime` | Unix 时间戳（秒） |
| `longitude` | 经度 |
| `latitude` | 纬度 |

App 导出的备份通常还会带这些列，有就一起导入，没有也没关系：

| 列名 | 默认值 | 含义 |
| --- | ---: | --- |
| `stepType` | `0` | 为 `1` 的记录会被跳过 |
| `heading` | `0` | 方向（度） |
| `accuracy` | `0` | 定位精度 |
| `speed` | `0` | 速度 |
| `distance` | `0` | 距离 |
| `isBackForeground` | `0` | 前台/后台标记 |
| `altitude` | `0` | 海拔 |

可以参考 `examples/tracks/backUpData-example.csv` 的格式。

### 行政区划（可选，用于排行）

排行榜需要识别每条足迹属于哪个省、市、区县，用公开的三级行政区划数据即可：

1. 到 [AreaCity](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov/releases) 下载 `ok_geo.csv.7z`，例如 [ok_geo.csv.7z](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov/releases/download/2025.251231.260403/ok_geo.csv.7z)
2. 解压出 `ok_geo.csv`，放到：

```text
data/geo/ok_geo.csv
```

不装的话也能正常导入和看地图，只是没有省市区排行。导入器只用 `ok_geo.csv` 里 `deep=2` 的区县/县级边界。

> 提示：`ok_geo.csv` 用的是高德（GCJ-02）坐标系，你的轨迹坐标也应该是同一坐标系，否则边界附近的点可能对不上。

### 火车（可选）

把示例文件复制一份并按格式填写：

```text
data/raw/train/train.example.xlsx  →  data/raw/train/train.xlsx
```

用于过滤坐车时的轨迹，至少要有这三列：

| 列名 | 格式 | 用途 |
| --- | --- | --- |
| `日期` | `YYYY-MM-DD` | 火车过滤 |
| `出发时间` | `HH:MM` | 火车过滤 |
| `到站时间` | `HH:MM` | 火车过滤 |

可选展示列：`出发地`、`目的地`、`车次`、`备注`。

### 航班（可选）

支持 Variflight / 航班管家导出的航班轨迹 CSV，把文件放到：

```text
data/raw/flight/
```

文件名格式：

```text
Variflight_<航班号>_<YYYYMMDD>.csv
```

例如 `Variflight_CA1615_20250104.csv`。至少要有这几列：

| 列名 | 含义 |
| --- | --- |
| `Time` | Unix 时间戳（秒） |
| `Longitude` | 经度 |
| `Latitude` | 纬度 |
| `Height` | 海拔 |
| `Anum` | 飞机注册号 |

另外可以放一个 `flight_routes.csv` 用来补充航班展示信息，格式见 `examples/flight/flight_routes.csv`：

```csv
flight_number,airline,departure_city,arrival_city,sched_dep_time,sched_arr_time
CA1615,Air China,Beijing,Guangzhou,08:00,11:20
```

> 本项目不提供航班数据爬虫，需要你自己合法获取轨迹文件。

这两类数据都是锦上添花，不导入也不影响核心功能。

## 启动参数

```bash
cd preview
go run . --addr :8080 --db ../MyData.db --no-open
```

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `--addr` | `:8000` | 监听地址 |
| `--db` | `../MyData.db` | 数据库路径 |
| `--no-open` | 关闭 | 启动后不自动打开浏览器 |

想要一个独立的可执行文件：

```bash
cd preview
go build -o ../mydata-server .
cd ..
./mydata-server --addr :8000 --db MyData.db
```

## 常见问题

- **提示 `Database not found` 或 `Database is not initialized`**：先运行 `python -m src.db` 并导入足迹，再启动服务器。
- **排行是空的**：确认 `data/geo/ok_geo.csv` 已就位，并重新导入足迹。
- **火车/航班过滤没效果**：先导入对应的火车、航班数据。

## 隐私提醒

位置数据属于敏感信息，请勿公开你的 `MyData.db` 或原始 CSV/XLSX 文件。
