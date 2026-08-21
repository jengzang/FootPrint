package main

import (
	"compress/gzip"
	"database/sql"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

const (
	durationGapSec  = 21600 // 6h
	durationMaxDist = 2000  // 2km in meters
	cacheTTL        = 1 * time.Hour
)

var adminLevels = []string{"province", "city", "county"}

func haversineM(lat1, lon1, lat2, lon2 float64) float64 {
	const r = 6371000
	dLat := (lat2 - lat1) * math.Pi / 180
	dLon := (lon2 - lon1) * math.Pi / 180
	a := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(lat1*math.Pi/180)*math.Cos(lat2*math.Pi/180)*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 2 * r * math.Atan2(math.Sqrt(a), math.Sqrt(1-a))
}

func keepDuration(dtSec int64, lat1, lon1, lat2, lon2 float64) bool {
	if dtSec <= 0 {
		return false
	}
	if dtSec < durationGapSec {
		return true
	}
	return haversineM(lat1, lon1, lat2, lon2) <= durationMaxDist
}

var (
	db          *sql.DB
	statsCache  = &statsCacheData{items: make(map[string]*cacheEntry)}
	projectRoot string
)

type appConfig struct {
	addr        string
	dbPath      string
	openBrowser bool
	projectRoot string
}

func defaultProjectRoot() (string, error) {
	root, err := os.Getwd()
	if err != nil {
		return "", err
	}
	if filepath.Base(root) == "preview" {
		root = filepath.Dir(root)
	}
	return root, nil
}

func newAppConfig(args []string) (appConfig, error) {
	root, err := defaultProjectRoot()
	if err != nil {
		return appConfig{}, err
	}

	cfg := appConfig{
		addr:        ":8000",
		dbPath:      filepath.Join(root, "MyData.db"),
		openBrowser: true,
		projectRoot: root,
	}

	fs := flag.NewFlagSet("mydata-server", flag.ContinueOnError)
	fs.StringVar(&cfg.addr, "addr", cfg.addr, "HTTP listen address, for example :8000 or 127.0.0.1:8000")
	fs.StringVar(&cfg.dbPath, "db", cfg.dbPath, "path to MyData.db")
	noOpen := fs.Bool("no-open", false, "do not open the browser after starting")
	if err := fs.Parse(args); err != nil {
		return cfg, err
	}
	cfg.openBrowser = !*noOpen
	if !filepath.IsAbs(cfg.dbPath) {
		cfg.dbPath = filepath.Join(cfg.projectRoot, cfg.dbPath)
	}
	return cfg, nil
}

func ensureDatabaseReady(dbPath string) error {
	info, err := os.Stat(dbPath)
	if os.IsNotExist(err) {
		return fmt.Errorf("Database not found: %s. Run `python -m src.db` and import tracks before starting the server", dbPath)
	}
	if err != nil {
		return fmt.Errorf("check database: %w", err)
	}
	if info.IsDir() {
		return fmt.Errorf("database path is a directory: %s", dbPath)
	}

	probe, err := sql.Open("sqlite3", dbPath+"?mode=ro")
	if err != nil {
		return fmt.Errorf("open database: %w", err)
	}
	defer probe.Close()

	var name string
	err = probe.QueryRow(`SELECT name FROM sqlite_master WHERE type='table' AND name='tracks'`).Scan(&name)
	if err == sql.ErrNoRows {
		return fmt.Errorf("Database is not initialized: %s. Run `python -m src.db` first", dbPath)
	}
	if err != nil {
		return fmt.Errorf("read database schema: %w", err)
	}
	return nil
}

func browserURL(addr string) string {
	if strings.HasPrefix(addr, ":") {
		return "http://localhost" + addr
	}
	if strings.HasPrefix(addr, "0.0.0.0:") {
		return "http://localhost:" + strings.TrimPrefix(addr, "0.0.0.0:")
	}
	return "http://" + addr
}

// ── Exclusion data (flight / train time ranges) ────────────

type timeRange struct {
	start int64
	end   int64
}

var (
	flightRanges []timeRange
	trainRanges  []timeRange
	// parsed flight coordinates for replace mode: [][13]interface{}
	flightCoordRows [][]interface{}
	cstLoc          = time.FixedZone("CST", 8*3600)
)

func initExclusionData() {
	// Load flight time ranges
	frows, err := db.Query(`SELECT start_time, end_time, coordinates FROM flight ORDER BY start_time`)
	if err != nil {
		log.Printf("initExclusionData flight: %v", err)
		return
	}
	defer frows.Close()
	for frows.Next() {
		var start, end int64
		var coords string
		frows.Scan(&start, &end, &coords)
		flightRanges = append(flightRanges, timeRange{start, end})
		// Parse coordinates for replace mode
		for _, seg := range splitCS(coords, ";") {
			if seg == "" {
				continue
			}
			parts := splitCS(seg, ",")
			if len(parts) != 4 {
				continue
			}
			lng, _ := strconv.ParseFloat(parts[0], 64)
			lat, _ := strconv.ParseFloat(parts[1], 64)
			alt, _ := strconv.ParseFloat(parts[2], 64)
			ts, _ := strconv.ParseInt(parts[3], 10, 64)
			tv := tsToVisuallyStr(ts)
			flightCoordRows = append(flightCoordRows, []interface{}{
				lng, lat, 0.0, 0.0, 0.0, 0.0, alt,
				ts, tv,
				"", "", "", "",
			})
		}
	}
	log.Printf("Loaded %d flight ranges, %d flight coord points", len(flightRanges), len(flightCoordRows))

	// Load train time ranges
	trows, err := db.Query(`SELECT date, departure_time, arrival_time FROM train`)
	if err != nil {
		log.Printf("initExclusionData train: %v", err)
		return
	}
	defer trows.Close()
	for trows.Next() {
		var date string
		var dep, arr string
		trows.Scan(&date, &dep, &arr)
		start := parseTrainDateTime(date, dep)
		end := parseTrainDateTime(date, arr)
		if end < start {
			end += 86400 // cross midnight
		}
		if start > 0 && end > 0 {
			trainRanges = append(trainRanges, timeRange{start, end})
		}
	}
	log.Printf("Loaded %d train ranges", len(trainRanges))
}

func splitCS(s, sep string) []string {
	var parts []string
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i:i+len(sep)] == sep {
			parts = append(parts, s[start:i])
			start = i + len(sep)
		}
	}
	parts = append(parts, s[start:])
	return parts
}

func parseTrainDateTime(dateStr, timeStr string) int64 {
	dateStr = strings.TrimSpace(strings.ReplaceAll(dateStr, "/", "-"))
	timeStr = strings.TrimSpace(timeStr)
	if len(timeStr) >= 5 {
		timeStr = timeStr[:5]
	}
	t, err := time.ParseInLocation("2006-01-02 15:04", dateStr+" "+timeStr, cstLoc)
	if err != nil {
		return 0
	}
	return t.Unix()
}

func tsToVisuallyStr(ts int64) string {
	return time.Unix(ts, 0).In(cstLoc).Format("2006/01/02 15:04:05") + ".000"
}

// getExcludeRanges returns time ranges to exclude based on the exclude param.
func getExcludeRanges(exclude string) []timeRange {
	var ranges []timeRange
	if exclude == "flight" || exclude == "all" {
		ranges = append(ranges, flightRanges...)
	}
	if exclude == "train" || exclude == "all" {
		ranges = append(ranges, trainRanges...)
	}
	return ranges
}

// excludeTrack checks if a data_time falls within any excluded time range.
func excludeTrack(dataTime int64, exclude string) bool {
	for _, r := range getExcludeRanges(exclude) {
		if dataTime >= r.start && dataTime <= r.end {
			return true
		}
	}
	return false
}

// excludeWhereSQL returns a WHERE fragment like:
// "AND data_time NOT BETWEEN s1 AND e1 AND data_time NOT BETWEEN s2 AND e2 ..."
// col should be the qualified column name, e.g. "t.data_time".
func excludeWhereSQL(exclude, col string) string {
	ranges := getExcludeRanges(exclude)
	if len(ranges) == 0 {
		return ""
	}
	parts := make([]string, 0, len(ranges))
	for _, r := range ranges {
		parts = append(parts, fmt.Sprintf("%s NOT BETWEEN %d AND %d", col, r.start, r.end))
	}
	return "AND " + strings.Join(parts, " AND ")
}

// getExcludeParam reads exclude param from request.
func getExcludeParam(r *http.Request) string {
	return r.URL.Query().Get("exclude")
}

// getReplaceFlight reads replace_flight param from request.
func getReplaceFlight(r *http.Request) bool {
	return r.URL.Query().Get("replace_flight") == "true"
}

// normalizeExcludeForReplace: if replace_flight is true, flight should NOT be in exclude.
// Returns the effective exclude value to use.
func effectiveExclude(exclude string, replaceFlight bool) string {
	if !replaceFlight {
		if exclude == "" {
			return "none"
		}
		return exclude
	}
	// replace_flight: always exclude original tracks in flight ranges
	switch exclude {
	case "none", "":
		return "flight"
	case "train":
		return "all"
	case "flight", "all":
		// "规范飞机" and "忽略飞机" are mutually exclusive in frontend,
		// but if both set, replace takes priority — don't exclude flight,
		// we'll replace instead
		if exclude == "flight" {
			return "none"
		}
		return "train"
	}
	return exclude
}

type statsCacheData struct {
	mu    sync.RWMutex
	items map[string]*cacheEntry // keyed by metric
}

type cacheEntry struct {
	data []byte
	ts   time.Time
}

type trackRow [13]interface{}

// ── GeoJSON types ──────────────────────────────────────────

type feature struct {
	Type       string                 `json:"type"`
	Geometry   map[string]interface{} `json:"geometry"`
	Properties map[string]interface{} `json:"properties"`
}

type featureCollection struct {
	Type     string    `json:"type"`
	Features []feature `json:"features"`
}

// ── Handler: /api/tracks ──────────────────────────────────

func handleTracks(w http.ResponseWriter, r *http.Request) {
	compact := r.URL.Query().Get("compact") == "1"
	excludeRaw := getExcludeParam(r)
	replaceFlight := getReplaceFlight(r)
	// When replacing flight coords, still exclude original track points in flight ranges
	exclude := excludeRaw
	if replaceFlight {
		exclude = effectiveExclude(excludeRaw, replaceFlight)
	}

	cacheKey := fmt.Sprintf("tracks_%v_%s_%v", compact, exclude, replaceFlight)
	statsCache.mu.RLock()
	if ent, ok := statsCache.items[cacheKey]; ok && ent != nil && time.Since(ent.ts) < cacheTTL {
		w.Header().Set("Content-Type", "application/json")
		w.Write(ent.data)
		statsCache.mu.RUnlock()
		return
	}
	statsCache.mu.RUnlock()

	rows, err := db.Query(`
		SELECT t.longitude, t.latitude, t.heading, t.speed,
		       t.distance, t.accuracy, t.altitude,
		       t.data_time, t.time_visually,
		       tl.province, tl.city, tl.county, tl.town
		FROM tracks t
		LEFT JOIN track_location tl ON t.id = tl.id
		ORDER BY t.data_time, t.id
	`)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	defer rows.Close()

	if compact {
		rows_ := make([]trackRow, 0, 641000)
		for rows.Next() {
			var heading, speed, distance, accuracy, altitude float64
			var lng, lat float64
			var dataTime int64
			var timeVisually string
			var province, city, county, town sql.NullString

			rows.Scan(&lng, &lat, &heading, &speed, &distance, &accuracy, &altitude,
				&dataTime, &timeVisually, &province, &city, &county, &town)

			if excludeTrack(dataTime, exclude) {
				continue
			}
			rows_ = append(rows_, trackRow{
				lng, lat, heading, speed, distance, accuracy, altitude,
				dataTime, timeVisually,
				ns(province), ns(city), ns(county), ns(town),
			})
		}

		if replaceFlight {
			rows_ = mergeFlightCoordsCompact(rows_, excludeRaw)
		}

		body, _ := json.Marshal(map[string]interface{}{
			"compact": true,
			"count":   len(rows_),
			"rows":    rows_,
		})
		statsCache.mu.Lock()
		statsCache.items[cacheKey] = &cacheEntry{data: body, ts: time.Now()}
		statsCache.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Write(body)
		return
	}

	features := make([]feature, 0, 641000)
	for rows.Next() {
		var heading, speed, distance, accuracy, altitude float64
		var lng, lat float64
		var dataTime int64
		var timeVisually string
		var province, city, county, town sql.NullString

		rows.Scan(&lng, &lat, &heading, &speed, &distance, &accuracy, &altitude,
			&dataTime, &timeVisually, &province, &city, &county, &town)

		if excludeTrack(dataTime, exclude) {
			continue
		}
		f := feature{
			Type: "Feature",
			Geometry: map[string]interface{}{
				"type":        "Point",
				"coordinates": [2]float64{lng, lat},
			},
			Properties: map[string]interface{}{
				"heading":       heading,
				"speed":         speed,
				"distance":      distance,
				"accuracy":      accuracy,
				"altitude":      altitude,
				"data_time":     dataTime,
				"time_visually": timeVisually,
				"province":      ns(province),
				"city":          ns(city),
				"county":        ns(county),
				"town":          ns(town),
			},
		}
		features = append(features, f)
	}

	if replaceFlight {
		for _, cr := range flightCoordRows {
			ts := cr[7].(int64)
			if excludeTrack(ts, excludeRaw) {
				continue
			}
			features = append(features, feature{
				Type: "Feature",
				Geometry: map[string]interface{}{
					"type":        "Point",
					"coordinates": [2]float64{cr[0].(float64), cr[1].(float64)},
				},
				Properties: map[string]interface{}{
					"heading":       cr[2],
					"speed":         cr[3],
					"distance":      cr[4],
					"accuracy":      cr[5],
					"altitude":      cr[6],
					"data_time":     cr[7],
					"time_visually": cr[8],
					"province":      cr[9],
					"city":          cr[10],
					"county":        cr[11],
					"town":          cr[12],
				},
			})
		}
	}

	body, _ := json.Marshal(featureCollection{Type: "FeatureCollection", Features: features})
	statsCache.mu.Lock()
	statsCache.items[cacheKey] = &cacheEntry{data: body, ts: time.Now()}
	statsCache.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}

func mergeFlightCoordsCompact(trackRows []trackRow, exclude string) []trackRow {
	var fc []trackRow
	for _, cr := range flightCoordRows {
		ts := cr[7].(int64)
		if !excludeTrack(ts, exclude) {
			fc = append(fc, trackRow{
				cr[0], cr[1], cr[2], cr[3], cr[4], cr[5], cr[6],
				cr[7], cr[8], cr[9], cr[10], cr[11], cr[12],
			})
		}
	}
	if len(fc) == 0 {
		return trackRows
	}
	result := make([]trackRow, 0, len(trackRows)+len(fc))
	ti, fi := 0, 0
	for ti < len(trackRows) && fi < len(fc) {
		tTs := trackRows[ti][7].(int64)
		fTs := fc[fi][7].(int64)
		if tTs <= fTs {
			result = append(result, trackRows[ti])
			ti++
		} else {
			result = append(result, fc[fi])
			fi++
		}
	}
	for ti < len(trackRows) {
		result = append(result, trackRows[ti])
		ti++
	}
	for fi < len(fc) {
		result = append(result, fc[fi])
		fi++
	}
	return result
}

// ── Handler: /api/stats ───────────────────────────────────

func handleStats(w http.ResponseWriter, r *http.Request) {
	metric := r.URL.Query().Get("metric")
	if metric == "" {
		metric = "count"
	}
	minDayDur := r.URL.Query().Get("min_day_dur")
	excludeRaw := getExcludeParam(r)
	replaceFlight := getReplaceFlight(r)
	exclude := excludeRaw
	if replaceFlight {
		exclude = effectiveExclude(excludeRaw, replaceFlight)
	}
	cacheKey := fmt.Sprintf("%s_%s_%v", metric, minDayDur, exclude)
	if replaceFlight {
		cacheKey += "_rf"
	}

	statsCache.mu.RLock()
	if ent, ok := statsCache.items[cacheKey]; ok && ent != nil && time.Since(ent.ts) < cacheTTL {
		w.Header().Set("Content-Type", "application/json")
		w.Write(ent.data)
		statsCache.mu.RUnlock()
		return
	}
	statsCache.mu.RUnlock()

	var thresholdSec int64
	if minDayDur != "" {
		thresholdSec, _ = strconv.ParseInt(minDayDur, 10, 64)
	}
	data := buildStats(metric, thresholdSec, exclude, excludeRaw, replaceFlight)
	body, _ := json.Marshal(data)

	statsCache.mu.Lock()
	statsCache.items[cacheKey] = &cacheEntry{data: body, ts: time.Now()}
	statsCache.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	w.Write(body)
}

func cntCol(metric string) string {
	switch metric {
	case "days":
		return "COUNT(DISTINCT strftime('%Y-%m-%d', t.data_time, 'unixepoch'))"
	case "duration":
		return "COUNT(*)" // duration uses separate computation for location ranks
	default:
		return "COUNT(*)"
	}
}

func buildStats(metric string, minDayDur int64, exclude string, excludeRaw string, replaceFlight bool) map[string]interface{} {
	// geo tab: separate data path
	if metric == "geo" {
		return buildGeoStats(excludeRaw, replaceFlight)
	}

	cnt := cntCol(metric)
	excl := excludeWhereSQL(exclude, "t.data_time")

	var daily, weekly, monthly []map[string]interface{}
	var ds map[string]interface{}
	var continuousStays, continuousDays map[string][]map[string]interface{}
	if metric == "days" && minDayDur > 0 {
		ds = computeDayStats(minDayDur, exclude, replaceFlight)
		daily = ds["daily"].([]map[string]interface{})
		weekly = ds["weekly"].([]map[string]interface{})
		monthly = ds["monthly"].([]map[string]interface{})
	} else if metric == "duration" {
		continuousStays = longestContinuousStays(exclude, replaceFlight)
	} else {
		daily = rankQuery("strftime('%Y-%m-%d', data_time, 'unixepoch')", "strftime('%Y-%m-%d', data_time, 'unixepoch')", metric, exclude)
		weekly = rankQuery("strftime('%Y-%W', data_time, 'unixepoch')", "strftime('%Y-%W', data_time, 'unixepoch')", metric, exclude)
		monthly = rankQuery("strftime('%Y-%m', data_time, 'unixepoch')", "strftime('%Y-%m', data_time, 'unixepoch')", metric, exclude)
	}
	var allTotal int64
	db.QueryRow(fmt.Sprintf("SELECT COUNT(*) FROM tracks t WHERE 1=1 %s", excl)).Scan(&allTotal)
	if replaceFlight {
		for _, cr := range flightCoordRows {
			ts := cr[7].(int64)
			if !excludeTrack(ts, excludeRaw) {
				allTotal++
			}
		}
	}
	var totalDays int64
	db.QueryRow(fmt.Sprintf("SELECT COUNT(DISTINCT strftime('%%Y-%%m-%%d', data_time, 'unixepoch')) FROM tracks t WHERE 1=1 %s", excl)).Scan(&totalDays)
	if replaceFlight {
		flightDays := map[string]bool{}
		for _, cr := range flightCoordRows {
			ts := cr[7].(int64)
			if !excludeTrack(ts, excludeRaw) {
				flightDays[time.Unix(ts, 0).In(cstLoc).Format("2006-01-02")] = true
			}
		}
		totalDays += int64(len(flightDays))
	}
	totalDur := totalDuration(exclude, replaceFlight)
	var dayPairs map[string]int64
	var durTotals map[string]int64
	if metric == "duration" {
		durTotals = levelDurationTotals(exclude, replaceFlight)
	}
	// The map.html geo tab uses /api/stats?metric=geo for these,
	// but keep them here for older clients that still read /api/stats.
	cov := coverages(exclude)
	extremes := geoExtremes(exclude)

	var locations map[string][]map[string]interface{}
	var monthlyTotals []map[string]interface{}
	var monthlyLocs map[string][]map[string]interface{}

	if ds != nil {
		dayPairs = make(map[string]int64)
		for k, v := range ds["day_pairs"].(map[string]int64) {
			dayPairs[k] = v
		}
		locs := ds["locations"].(map[string][]map[string]interface{})
		locations = locs
		monthlyTotals = ds["monthly_totals"].([]map[string]interface{})
		monthlyLocs = ds["monthly_locations"].(map[string][]map[string]interface{})
		continuousDays = longestContinuousDays(exclude, replaceFlight)
	} else {
		if metric == "days" {
			dayPairs = levelDayPairs(exclude)
		}
		if metric == "duration" {
			locations = locationDurationRank(exclude, replaceFlight)
		} else {
			if metric == "days" {
				continuousDays = longestContinuousDays(exclude, replaceFlight)
			}
			locations = map[string][]map[string]interface{}{
				"province": locationRank("province", metric, exclude),
				"city":     locationRank("city", metric, exclude),
				"county":   locationRank("county", metric, exclude),
			}
		}
		if metric == "duration" {
			monthlyTotals = monthlyDurationTotals(exclude, replaceFlight)
			monthlyLocs = monthlyLocationDurationRank(exclude, replaceFlight)
		} else {
			rows, _ := db.Query(fmt.Sprintf(`
				SELECT strftime('%%Y-%%m', t.data_time, 'unixepoch') AS month, %s
				FROM tracks t WHERE 1=1 %s GROUP BY month ORDER BY month`, cnt, excl))
			defer rows.Close()
			for rows.Next() {
				var m string
				var c int64
				rows.Scan(&m, &c)
				monthlyTotals = append(monthlyTotals, map[string]interface{}{"month": m, "total": c})
			}
			if replaceFlight {
				for _, cr := range flightCoordRows {
					ts := cr[7].(int64)
					if !excludeTrack(ts, excludeRaw) {
						m := time.Unix(ts, 0).In(cstLoc).Format("2006-01")
						found := false
						for _, mt := range monthlyTotals {
							if mt["month"] == m {
								mt["total"] = mt["total"].(int64) + 1
								found = true
								break
							}
						}
						if !found {
							monthlyTotals = append(monthlyTotals, map[string]interface{}{"month": m, "total": int64(1)})
						}
					}
				}
			}
		}
	}

	if ds == nil {
		if metric == "duration" {
			monthlyLocs = monthlyLocationDurationRank(exclude, replaceFlight)
		} else {
			monthlyLocs = map[string][]map[string]interface{}{
				"province": monthlyLocationRank("province", metric, exclude),
				"city":     monthlyLocationRank("city", metric, exclude),
				"county":   monthlyLocationRank("county", metric, exclude),
			}
		}
	}

	return map[string]interface{}{
		"rankings": map[string]interface{}{
			"daily":            daily,
			"weekly":           weekly,
			"monthly":          monthly,
			"all_total":        allTotal,
			"total_days":       totalDays,
			"total_duration":   totalDur,
			"locations":        locations,
			"day_pairs":        dayPairs,
			"duration_totals":  durTotals,
			"coverages":        cov,
			"continuous_stays": continuousStays,
			"continuous_days":  continuousDays,
		},
		"monthly":           monthlyTotals,
		"monthly_locations": monthlyLocs,
		"extremes":          extremes,
	}
}

// ── geo stats ────────────────────────────────────────────────

func geoExtremes(exclude string) map[string]interface{} {
	excl := excludeWhereSQL(exclude, "t.data_time")
	directions := []struct {
		key   string
		col   string
		order string
	}{
		{"northernmost", "latitude", "DESC"},
		{"southernmost", "latitude", "ASC"},
		{"easternmost", "longitude", "DESC"},
		{"westernmost", "longitude", "ASC"},
	}
	extremes := map[string]interface{}{}
	for _, d := range directions {
		var lng, lat float64
		var dataTime int64
		var timeVisually string
		var province, city, county sql.NullString
		db.QueryRow(fmt.Sprintf(`
			SELECT t.longitude, t.latitude, t.time_visually, t.data_time,
			       tl.province, tl.city, tl.county
			FROM tracks t LEFT JOIN track_location tl ON t.id = tl.id
			WHERE 1=1 %s
			ORDER BY t.%s %s LIMIT 1`, excl, d.col, d.order),
		).Scan(&lng, &lat, &timeVisually, &dataTime, &province, &city, &county)
		extremes[d.key] = map[string]interface{}{
			"lng": lng, "lat": lat,
			"time_visually": timeVisually, "data_time": dataTime,
			"province": ns(province), "city": ns(city),
			"county": ns(county),
		}
	}
	return extremes
}

// flightBufferSQL returns NOT BETWEEN clauses for flight ranges buffered by ±30 min.
func flightBufferSQL(col string) string {
	var parts []string
	for _, r := range flightRanges {
		parts = append(parts, fmt.Sprintf("%s NOT BETWEEN %d AND %d", col, r.start-1800, r.end+1800))
	}
	if len(parts) > 0 {
		return " AND " + strings.Join(parts, " AND ")
	}
	return ""
}

func geoMonthlyExtremes(exclude string) []map[string]interface{} {
	excl := excludeWhereSQL(exclude, "t.data_time")
	altExcl := excl + flightBufferSQL("t.data_time") + ` AND t.accuracy < 30 AND t.speed < 100 AND (t.altitude > -50 OR (tl.city = '吐鲁番市' AND t.altitude > -300))`
	directions := []struct {
		key   string
		col   string
		order string
		extra string
	}{
		{"northernmost", "latitude", "DESC", excl},
		{"southernmost", "latitude", "ASC", excl},
		{"easternmost", "longitude", "DESC", excl},
		{"westernmost", "longitude", "ASC", excl},
		{"highest", "altitude", "DESC", altExcl},
		{"lowest", "altitude", "ASC", altExcl},
	}

	var parts []string
	for _, d := range directions {
		parts = append(parts, fmt.Sprintf(`
				SELECT strftime('%%Y-%%m', t.data_time, 'unixepoch') AS month,
				       t.longitude AS lng, t.latitude AS lat,
				       t.altitude,
				       t.time_visually, t.data_time,
				       tl.province, tl.city, tl.county,
				       '%s' AS dir,
				       ROW_NUMBER() OVER (PARTITION BY strftime('%%Y-%%m', t.data_time, 'unixepoch') ORDER BY t.%s %s) AS rn
				FROM tracks t LEFT JOIN track_location tl ON t.id = tl.id
				WHERE 1=1 %s`, d.key, d.col, d.order, d.extra))
	}

	query := "SELECT month, lng, lat, altitude, time_visually, data_time, province, city, county, dir FROM (" +
		strings.Join(parts, " UNION ALL ") + ") WHERE rn = 1 ORDER BY month, dir"

	rows, err := db.Query(query)
	if err != nil {
		return nil
	}
	defer rows.Close()

	var result []map[string]interface{}
	for rows.Next() {
		var month string
		var lng, lat float64
		var altitude sql.NullFloat64
		var dataTime int64
		var timeVisually string
		var province, city, county sql.NullString
		var dir string
		rows.Scan(&month, &lng, &lat, &altitude, &timeVisually, &dataTime, &province, &city, &county, &dir)
		item := map[string]interface{}{
			"month": month, "dir": dir,
			"lng": lng, "lat": lat,
			"time_visually": timeVisually, "data_time": dataTime,
			"province": ns(province), "city": ns(city),
			"county": ns(county),
		}
		if altitude.Valid {
			item["altitude"] = altitude.Float64
		}
		result = append(result, item)
	}
	return result
}
func geoBandRanks(exclude string, replaceFlight bool) map[string]interface{} {
	excl := excludeWhereSQL(exclude, "t.data_time")

	// count and days per band (SQL)
	bandQuery := func(col string) []map[string]interface{} {
		rows, err := db.Query(fmt.Sprintf(`
			SELECT CAST(t.%s AS INTEGER) AS band,
			       COUNT(*) AS cnt,
			       COUNT(DISTINCT strftime('%%Y-%%m-%%d', t.data_time, 'unixepoch')) AS days
			FROM tracks t WHERE 1=1 %s
			GROUP BY band ORDER BY cnt DESC LIMIT 50`, col, excl))
		if err != nil {
			log.Printf("geoBandRanks query error for %s: %v", col, err)
			return nil
		}
		defer rows.Close()
		var result []map[string]interface{}
		for rows.Next() {
			var band, cnt, days int64
			rows.Scan(&band, &cnt, &days)
			result = append(result, map[string]interface{}{
				"band": band, "count": cnt, "days": days, "duration": int64(0),
			})
		}
		return result
	}

	latBands := bandQuery("latitude")
	lngBands := bandQuery("longitude")

	// duration per band (Go pass — same pattern as levelDurationTotals)
	rows, err := db.Query(`
		SELECT t.data_time, t.longitude, t.latitude
		FROM tracks t ORDER BY t.data_time, t.id`)
	if err != nil {
		return map[string]interface{}{"lat_bands": latBands, "lng_bands": lngBands}
	}
	defer rows.Close()

	type pt struct {
		dt       int64
		lng, lat float64
	}
	latDur := map[int64]int64{}
	lngDur := map[int64]int64{}
	var prev *pt
	for rows.Next() {
		var r pt
		rows.Scan(&r.dt, &r.lng, &r.lat)
		if excludeTrack(r.dt, exclude) {
			continue
		}
		if prev != nil && r.dt > prev.dt && keepDuration(r.dt-prev.dt, prev.lat, prev.lng, r.lat, r.lng) {
			dt := r.dt - prev.dt
			latDur[int64(math.Floor(r.lat))] += dt
			lngDur[int64(math.Floor(r.lng))] += dt
		}
		prev = &r
	}

	// merge duration into band results
	for _, b := range latBands {
		band := b["band"].(int64)
		if d, ok := latDur[band]; ok {
			b["duration"] = d
		}
	}
	for _, b := range lngBands {
		band := b["band"].(int64)
		if d, ok := lngDur[band]; ok {
			b["duration"] = d
		}
	}

	return map[string]interface{}{"lat_bands": latBands, "lng_bands": lngBands}
}

func geoAltitudeExtremes(exclude string) map[string]interface{} {
	excl := excludeWhereSQL(exclude, "t.data_time") + flightBufferSQL("t.data_time")
	result := map[string]interface{}{}

	for _, d := range []struct{ key, order string }{
		{"highest", "DESC"}, {"lowest", "ASC"},
	} {
		var lng, lat, alt float64
		var dataTime int64
		var timeVisually string
		var province, city, county sql.NullString
		err := db.QueryRow(fmt.Sprintf(`
			SELECT t.longitude, t.latitude, t.altitude, t.time_visually, t.data_time,
			       tl.province, tl.city, tl.county
			FROM tracks t LEFT JOIN track_location tl ON t.id = tl.id
			WHERE t.accuracy < 30 AND t.speed < 100 AND (t.altitude > -50 OR (tl.city = '吐鲁番市' AND t.altitude > -300)) %s
			ORDER BY t.altitude %s LIMIT 1`, excl, d.order),
		).Scan(&lng, &lat, &alt, &timeVisually, &dataTime, &province, &city, &county)
		if err != nil {
			continue
		}
		result[d.key] = map[string]interface{}{
			"lng": lng, "lat": lat, "altitude": alt,
			"time_visually": timeVisually, "data_time": dataTime,
			"province": ns(province), "city": ns(city),
			"county": ns(county),
		}
	}
	return result
}

func buildGeoStats(userExclude string, replaceFlight bool) map[string]interface{} {
	// extremes: always force-exclude flights and trains
	forceExclude := "all"
	bands := geoBandRanks(userExclude, replaceFlight)
	return map[string]interface{}{
		"coverages":         coverages(userExclude),
		"extremes":          geoExtremes(forceExclude),
		"altitude_extremes": geoAltitudeExtremes(forceExclude),
		"monthly_extremes":  geoMonthlyExtremes(forceExclude),
		"lat_bands":         bands["lat_bands"],
		"lng_bands":         bands["lng_bands"],
	}
}

func rankQuery(groupExpr, labelExpr, metric, exclude string) []map[string]interface{} {
	cnt := cntCol(metric)
	excl := excludeWhereSQL(exclude, "t.data_time")
	rows, err := db.Query(fmt.Sprintf(`
		SELECT %s AS label, %s AS cnt FROM tracks t
		WHERE 1=1 %s
		GROUP BY label ORDER BY cnt DESC LIMIT 50`, labelExpr, cnt, excl))
	if err != nil {
		return nil
	}
	defer rows.Close()
	var result []map[string]interface{}
	for rows.Next() {
		var label string
		var cnt int64
		rows.Scan(&label, &cnt)
		result = append(result, map[string]interface{}{"key": label, "count": cnt})
	}
	return result
}

func locationRank(field, metric, exclude string) []map[string]interface{} {
	cnt := cntCol(metric)
	nameExpr, groupCols := locHierarchy(field)
	excl := excludeWhereSQL(exclude, "t.data_time")
	rows, err := db.Query(fmt.Sprintf(`
		SELECT %s AS name, %s AS cnt FROM tracks t
		LEFT JOIN track_location tl ON t.id = tl.id
		WHERE tl.%s IS NOT NULL AND tl.%s != '' %s
		GROUP BY %s ORDER BY cnt DESC LIMIT 50`, nameExpr, cnt, field, field, excl, groupCols))
	if err != nil {
		return nil
	}
	defer rows.Close()
	var result []map[string]interface{}
	for rows.Next() {
		var name string
		var cnt int64
		rows.Scan(&name, &cnt)
		result = append(result, map[string]interface{}{"name": name, "count": cnt})
	}
	return result
}

func monthlyLocationRank(field, metric, exclude string) []map[string]interface{} {
	cnt := cntCol(metric)
	nameExpr, groupCols := locHierarchy(field)
	excl := excludeWhereSQL(exclude, "t.data_time")
	rows, err := db.Query(fmt.Sprintf(`
		SELECT month, name, cnt FROM (
			SELECT strftime('%%Y-%%m', t.data_time, 'unixepoch') AS month,
			       %s AS name,
			       %s AS cnt,
			       ROW_NUMBER() OVER (PARTITION BY strftime('%%Y-%%m', t.data_time, 'unixepoch') ORDER BY %s DESC) AS rn
			FROM tracks t
			LEFT JOIN track_location tl ON t.id = tl.id
			WHERE tl.%s IS NOT NULL AND tl.%s != '' %s
			GROUP BY month, %s
		) WHERE rn <= 50
		ORDER BY month, rn`, nameExpr, cnt, cnt, field, field, excl, groupCols))
	if err != nil {
		return nil
	}
	defer rows.Close()
	var result []map[string]interface{}
	for rows.Next() {
		var month, name string
		var cnt int64
		rows.Scan(&month, &name, &cnt)
		result = append(result, map[string]interface{}{"month": month, "name": name, "count": cnt})
	}
	return result
}

// locHierarchy returns the SQL expression and GROUP BY columns for each admin level.
// The expression produces "省·市·县·镇" style hierarchical names using COALESCE
// so NULL parent levels are gracefully omitted.
func locationDurationRank(exclude string, replaceFlight bool) map[string][]map[string]interface{} {
	rows, err := db.Query(`
		SELECT t.data_time, t.longitude, t.latitude, tl.province, tl.city, tl.county
		FROM tracks t
		LEFT JOIN track_location tl ON t.id = tl.id
		ORDER BY t.data_time, t.id`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	// duration accumulators per location
	provDur := map[string]int64{}
	cityDur := map[string]int64{}
	cntyDur := map[string]int64{}

	var prevDT *int64
	var prevProv, prevCity, prevCnty sql.NullString

	type row struct {
		dt       int64
		lng, lat float64
		prov     sql.NullString
		city     sql.NullString
		cnty     sql.NullString
	}
	var all []row
	for rows.Next() {
		var r row
		rows.Scan(&r.dt, &r.lng, &r.lat, &r.prov, &r.city, &r.cnty)
		if excludeTrack(r.dt, exclude) {
			continue
		}
		all = append(all, r)
	}

	if replaceFlight {
		for _, cr := range flightCoordRows {
			ts := cr[7].(int64)
			if excludeTrack(ts, exclude) {
				continue
			}
			all = append(all, row{
				dt: ts, lng: cr[0].(float64), lat: cr[1].(float64),
			})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].dt < all[j].dt })
	}

	for i := 0; i < len(all); i++ {
		r := all[i]
		if prevDT != nil && r.dt > *prevDT {
			dt := r.dt - *prevDT
			if r.prov.Valid && prevProv.Valid && r.prov.String == prevProv.String {
				provDur[r.prov.String] += dt
			}
			if r.city.Valid && prevCity.Valid && r.city.String == prevCity.String {
				cityDur[r.city.String] += dt
			}
			if r.cnty.Valid && prevCnty.Valid && r.cnty.String == prevCnty.String {
				cntyDur[r.cnty.String] += dt
			}
		}
		allEmpty := !r.prov.Valid && !r.city.Valid && !r.cnty.Valid
		if !allEmpty {
			prevDT = &r.dt
		}
		prevProv, prevCity, prevCnty = r.prov, r.city, r.cnty
	}

	top50 := func(m map[string]int64) []map[string]interface{} {
		type entry struct {
			name string
			dur  int64
		}
		var list []entry
		for k, v := range m {
			if k != "" {
				list = append(list, entry{k, v})
			}
		}
		sort.Slice(list, func(i, j int) bool { return list[i].dur > list[j].dur })
		n := 50
		if len(list) < n {
			n = len(list)
		}
		result := make([]map[string]interface{}, n)
		for i := 0; i < n; i++ {
			result[i] = map[string]interface{}{"name": list[i].name, "count": list[i].dur}
		}
		return result
	}

	return map[string][]map[string]interface{}{
		"province": top50(provDur),
		"city":     top50(cityDur),
		"county":   top50(cntyDur),
	}
}

func monthlyLocationDurationRank(exclude string, replaceFlight bool) map[string][]map[string]interface{} {
	rows, err := db.Query(`
		SELECT strftime('%Y-%m', t.data_time, 'unixepoch') AS month,
		       t.data_time, t.longitude, t.latitude, tl.province, tl.city, tl.county
		FROM tracks t
		LEFT JOIN track_location tl ON t.id = tl.id
		ORDER BY t.data_time, t.id`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	// durMap[month][level][name] = seconds
	durMap := map[string]map[string]map[string]int64{}
	initLevel := func(month string) {
		if durMap[month] == nil {
			durMap[month] = map[string]map[string]int64{
				"province": {}, "city": {}, "county": {},
			}
		}
	}

	type row struct {
		month    string
		dt       int64
		lng, lat float64
		prov     sql.NullString
		city     sql.NullString
		cnty     sql.NullString
	}
	var prev *row
	for rows.Next() {
		var r row
		rows.Scan(&r.month, &r.dt, &r.lng, &r.lat, &r.prov, &r.city, &r.cnty)
		if excludeTrack(r.dt, exclude) {
			continue
		}
		if prev != nil && prev.month == r.month {
			dt := r.dt - prev.dt
			initLevel(r.month)
			if r.prov.Valid && prev.prov.Valid && r.prov.String == prev.prov.String {
				durMap[r.month]["province"][r.prov.String] += dt
			}
			if r.city.Valid && prev.city.Valid && r.city.String == prev.city.String {
				durMap[r.month]["city"][r.city.String] += dt
			}
			if r.cnty.Valid && prev.cnty.Valid && r.cnty.String == prev.cnty.String {
				durMap[r.month]["county"][r.cnty.String] += dt
			}
		}
		allEmpty := !r.prov.Valid && !r.city.Valid && !r.cnty.Valid
		if !allEmpty {
			prev = &r
		}
	}

	// convert to []map per month per level
	result := map[string][]map[string]interface{}{}
	for _, level := range adminLevels {
		var all []map[string]interface{}
		for month, lv := range durMap {
			for name, dur := range lv[level] {
				if name != "" {
					all = append(all, map[string]interface{}{"month": month, "name": name, "count": dur})
				}
			}
		}
		// sort and take top 50 per month
		byMonth := map[string][]map[string]interface{}{}
		for _, e := range all {
			m := e["month"].(string)
			byMonth[m] = append(byMonth[m], e)
		}
		var flat []map[string]interface{}
		for _, entries := range byMonth {
			sort.Slice(entries, func(i, j int) bool {
				return entries[i]["count"].(int64) > entries[j]["count"].(int64)
			})
			n := 50
			if len(entries) < n {
				n = len(entries)
			}
			flat = append(flat, entries[:n]...)
		}
		sort.Slice(flat, func(i, j int) bool {
			return flat[i]["month"].(string) < flat[j]["month"].(string)
		})
		result[level] = flat
	}
	return result
}

func totalDuration(exclude string, replaceFlight bool) int64 {
	rows, err := db.Query(`SELECT data_time FROM tracks ORDER BY data_time, id`)
	if err != nil {
		return 0
	}
	defer rows.Close()
	var total int64
	var prev *int64
	for rows.Next() {
		var dt int64
		rows.Scan(&dt)
		if excludeTrack(dt, exclude) {
			continue
		}
		if prev != nil && dt > *prev && dt-*prev < durationGapSec {
			total += dt - *prev
		}
		prev = &dt
	}
	if replaceFlight {
		for _, cr := range flightCoordRows {
			dt := cr[7].(int64)
			if excludeTrack(dt, exclude) {
				continue
			}
			if prev != nil && dt > *prev && dt-*prev < durationGapSec {
				total += dt - *prev
			}
			prev = &dt
		}
	}
	return total
}

func durationRankQuery(groupExpr, labelExpr string, exclude string, replaceFlight bool) []map[string]interface{} {
	rows, err := db.Query(fmt.Sprintf(`
		SELECT %s AS label, data_time, longitude, latitude FROM tracks ORDER BY data_time, id`, labelExpr))
	if err != nil {
		return nil
	}
	defer rows.Close()

	durMap := map[string]int64{}
	var prevLabel string
	var prevDT *int64
	var prevLat, prevLng *float64
	for rows.Next() {
		var label string
		var dt int64
		var lat, lng float64
		rows.Scan(&label, &dt, &lng, &lat)
		if excludeTrack(dt, exclude) {
			continue
		}
		if prevDT != nil && dt > *prevDT && keepDuration(dt-*prevDT, *prevLat, *prevLng, lat, lng) && label == prevLabel {
			durMap[label] += dt - *prevDT
		}
		prevLabel = label
		prevDT = &dt
		prevLat = &lat
		prevLng = &lng
	}

	type entry struct {
		key string
		dur int64
	}
	var list []entry
	for k, v := range durMap {
		list = append(list, entry{k, v})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].dur > list[j].dur })
	n := 50
	if len(list) < n {
		n = len(list)
	}
	result := make([]map[string]interface{}, n)
	for i := 0; i < n; i++ {
		result[i] = map[string]interface{}{"key": list[i].key, "count": list[i].dur}
	}
	return result
}

func monthlyDurationTotals(exclude string, replaceFlight bool) []map[string]interface{} {
	rows, err := db.Query(`
		SELECT strftime('%Y-%m', data_time, 'unixepoch') AS month, data_time, longitude, latitude
		FROM tracks ORDER BY data_time, id`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	durMap := map[string]int64{}
	order := []string{}
	seen := map[string]bool{}
	var prevMonth string
	var prevDT *int64
	var prevLat, prevLng *float64
	for rows.Next() {
		var month string
		var dt int64
		var lat, lng float64
		rows.Scan(&month, &dt, &lng, &lat)
		if excludeTrack(dt, exclude) {
			continue
		}
		if prevDT != nil && dt > *prevDT && keepDuration(dt-*prevDT, *prevLat, *prevLng, lat, lng) && month == prevMonth {
			durMap[month] += dt - *prevDT
		}
		if !seen[month] {
			seen[month] = true
			order = append(order, month)
		}
		prevMonth = month
		prevDT = &dt
		prevLat = &lat
		prevLng = &lng
	}

	var result []map[string]interface{}
	for _, m := range order {
		result = append(result, map[string]interface{}{"month": m, "total": durMap[m]})
	}
	return result
}

// computeDayStats does one pass through tracks to compute all days-related
// stats filtered by min stay duration (seconds). Returns a map with keys:
// day_pairs, daily, weekly, monthly, locations, monthly_totals, monthly_locations.
func computeDayStats(thresholdSec int64, exclude string, replaceFlight bool) map[string]interface{} {
	rows, err := db.Query(`
		SELECT strftime('%Y-%m-%d', t.data_time, 'unixepoch') AS day,
		       strftime('%Y-%W', t.data_time, 'unixepoch') AS week,
		       strftime('%Y-%m', t.data_time, 'unixepoch') AS month,
		       t.data_time, tl.province, tl.city, tl.county
		FROM tracks t LEFT JOIN track_location tl ON t.id = tl.id
		ORDER BY t.data_time, t.id`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	type row struct {
		day, week, month string
		dt               int64
		prov, city, cnty sql.NullString
	}
	var all []row
	for rows.Next() {
		var r row
		rows.Scan(&r.day, &r.week, &r.month, &r.dt, &r.prov, &r.city, &r.cnty)
		if excludeTrack(r.dt, exclude) {
			continue
		}
		all = append(all, r)
	}

	// day-location durations: dur[level][day][locName] = seconds
	dur := map[string]map[string]map[string]int64{
		"province": {}, "city": {}, "county": {},
	}
	locCol := map[string]func(r row) (string, bool){
		"province": func(r row) (string, bool) { return r.prov.String, r.prov.Valid },
		"city": func(r row) (string, bool) {
			if r.prov.Valid && r.city.Valid {
				return r.prov.String + "·" + r.city.String, true
			}
			return "", false
		},
		"county": func(r row) (string, bool) {
			if r.prov.Valid && r.city.Valid && r.cnty.Valid {
				return r.prov.String + "·" + r.city.String + "·" + r.cnty.String, true
			}
			return "", false
		},
	}

	// pass 1: accumulate per-day per-location durations
	for i := 1; i < len(all); i++ {
		curr, prev := all[i], all[i-1]
		delta := curr.dt - prev.dt
		if delta <= 0 {
			continue
		}
		for lv, fn := range locCol {
			currName, cOk := fn(curr)
			prevName, pOk := fn(prev)
			if !cOk || !pOk || currName != prevName {
				continue
			}
			if dur[lv][curr.day] == nil {
				dur[lv][curr.day] = map[string]int64{}
			}
			dur[lv][curr.day][currName] += delta
		}
	}

	// pass 2: derive all stats from qualified day-locs
	dayPairs := map[string]int64{}
	dailyMap := map[string]int64{}
	weeklyMap := map[string]int64{}
	monthlyMap := map[string]int64{}
	locMaps := map[string]map[string]int64{
		"province": {}, "city": {}, "county": {},
	}
	mlMaps := map[string]map[string]map[string]int64{ // mlMaps[level][month][loc] = count
		"province": {}, "city": {}, "county": {},
	}
	monthSet := map[string]bool{}
	monthOrder := []string{}

	for lv := range dur {
		for day, locs := range dur[lv] {
			for name, d := range locs {
				if d < thresholdSec {
					continue
				}
				dayPairs[lv]++
				dailyMap[day]++
				// derive week/month from day (YYYY-MM-DD)
				week := dayToWeek(day)
				weeklyMap[week]++
				month := day[:7] // YYYY-MM
				monthlyMap[month]++
				locMaps[lv][name]++
				if mlMaps[lv][month] == nil {
					mlMaps[lv][month] = map[string]int64{}
				}
				mlMaps[lv][month][name]++
				if !monthSet[month] {
					monthSet[month] = true
					monthOrder = append(monthOrder, month)
				}
			}
		}
	}
	sort.Strings(monthOrder)

	// build daily/weekly/monthly rank top 50
	top50 := func(m map[string]int64) []map[string]interface{} {
		type entry struct {
			k string
			v int64
		}
		var list []entry
		for k, v := range m {
			list = append(list, entry{k, v})
		}
		sort.Slice(list, func(i, j int) bool { return list[i].v > list[j].v })
		n := 50
		if len(list) < n {
			n = len(list)
		}
		out := make([]map[string]interface{}, n)
		for i := 0; i < n; i++ {
			out[i] = map[string]interface{}{"key": list[i].k, "count": list[i].v}
		}
		return out
	}

	// build location ranks per level (use "name" field for frontend)
	top50Name := func(m map[string]int64) []map[string]interface{} {
		type entry struct {
			k string
			v int64
		}
		var list []entry
		for k, v := range m {
			list = append(list, entry{k, v})
		}
		sort.Slice(list, func(i, j int) bool { return list[i].v > list[j].v })
		n := 50
		if len(list) < n {
			n = len(list)
		}
		out := make([]map[string]interface{}, n)
		for i := 0; i < n; i++ {
			out[i] = map[string]interface{}{"name": list[i].k, "count": list[i].v}
		}
		return out
	}
	locRank := map[string][]map[string]interface{}{}
	for _, lv := range adminLevels {
		locRank[lv] = top50Name(locMaps[lv])
	}

	// build monthly totals
	monthlyTotals := []map[string]interface{}{}
	for _, m := range monthOrder {
		monthlyTotals = append(monthlyTotals, map[string]interface{}{"month": m, "total": monthlyMap[m]})
	}

	// build monthly locations per level (already uses "name" field)
	mlRank := map[string][]map[string]interface{}{}
	for _, lv := range adminLevels {
		var all []map[string]interface{}
		for month, locs := range mlMaps[lv] {
			for name, cnt := range locs {
				if name == "" {
					continue
				}
				all = append(all, map[string]interface{}{"month": month, "name": name, "count": cnt})
			}
		}
		byMonth := map[string][]map[string]interface{}{}
		for _, e := range all {
			m := e["month"].(string)
			byMonth[m] = append(byMonth[m], e)
		}
		var flat []map[string]interface{}
		for _, entries := range byMonth {
			sort.Slice(entries, func(i, j int) bool {
				return entries[i]["count"].(int64) > entries[j]["count"].(int64)
			})
			n := 50
			if len(entries) < n {
				n = len(entries)
			}
			flat = append(flat, entries[:n]...)
		}
		sort.Slice(flat, func(i, j int) bool {
			return flat[i]["month"].(string) < flat[j]["month"].(string)
		})
		mlRank[lv] = flat
	}

	return map[string]interface{}{
		"day_pairs":         dayPairs,
		"daily":             top50(dailyMap),
		"weekly":            top50(weeklyMap),
		"monthly":           top50(monthlyMap),
		"locations":         locRank,
		"monthly_totals":    monthlyTotals,
		"monthly_locations": mlRank,
	}
}

func dayToWeek(day string) string {
	t, err := time.Parse("2006-01-02", day)
	if err != nil {
		return day
	}
	yr, wk := t.ISOWeek()
	return fmt.Sprintf("%04d-%02d", yr, wk)
}

// ── longest continuous chains ───────────────────────────────────────

type chainRec struct {
	name    string
	startDT int64
	endDT   int64
	startTV string
	endTV   string
	days    map[string]bool
}

func buildContinuousChains(exclude string, replaceFlight bool) map[string][]chainRec {
	rows, err := db.Query(`
		SELECT t.data_time, t.longitude, t.latitude, t.time_visually,
		       tl.province, tl.city, tl.county
		FROM tracks t
		LEFT JOIN track_location tl ON t.id = tl.id
		ORDER BY t.data_time, t.id`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	levels := adminLevels
	chains := map[string][]chainRec{
		"province": {}, "city": {}, "county": {},
	}
	current := map[string]*chainRec{
		"province": nil, "city": nil, "county": nil,
	}

	for rows.Next() {
		var dt int64
		var lng, lat float64
		var tv string
		var prov, city, cnty sql.NullString
		rows.Scan(&dt, &lng, &lat, &tv, &prov, &city, &cnty)
		if excludeTrack(dt, exclude) {
			continue
		}

		dayStr := tv[:10]
		names := map[string]string{
			"province": prov.String,
			"city":     city.String,
			"county":   cnty.String,
		}

		for _, lv := range levels {
			name := names[lv]
			if name == "" {
				continue
			}
			if current[lv] != nil && name == current[lv].name {
				current[lv].endDT = dt
				current[lv].endTV = tv
				current[lv].days[dayStr] = true
			} else {
				if current[lv] != nil {
					chains[lv] = append(chains[lv], *current[lv])
				}
				current[lv] = &chainRec{
					name:    name,
					startDT: dt,
					endDT:   dt,
					startTV: tv,
					endTV:   tv,
					days:    map[string]bool{dayStr: true},
				}
			}
		}

	}

	for _, lv := range levels {
		if current[lv] != nil {
			chains[lv] = append(chains[lv], *current[lv])
		}
	}
	return chains
}

func longestContinuousStays(exclude string, replaceFlight bool) map[string][]map[string]interface{} {
	allChains := buildContinuousChains(exclude, replaceFlight)
	if allChains == nil {
		return nil
	}

	result := map[string][]map[string]interface{}{}
	for lv, chains := range allChains {
		// for each name, keep the chain with max duration
		best := map[string]chainRec{}
		for _, c := range chains {
			prev, ok := best[c.name]
			if !ok || (c.endDT-c.startDT) > (prev.endDT-prev.startDT) {
				best[c.name] = c
			}
		}

		type entry struct {
			name     string
			duration int64
			days     int
			start    string
			end      string
		}
		var list []entry
		for _, c := range best {
			list = append(list, entry{
				name:     c.name,
				duration: c.endDT - c.startDT,
				days:     len(c.days),
				start:    c.startTV[:16],
				end:      c.endTV[:16],
			})
		}
		sort.Slice(list, func(i, j int) bool { return list[i].duration > list[j].duration })
		n := 50
		if len(list) < n {
			n = len(list)
		}
		arr := make([]map[string]interface{}, n)
		for i := 0; i < n; i++ {
			arr[i] = map[string]interface{}{
				"name":     list[i].name,
				"duration": list[i].duration,
				"days":     list[i].days,
				"start":    list[i].start,
				"end":      list[i].end,
			}
		}
		result[lv] = arr
	}
	return result
}

func longestContinuousDays(exclude string, replaceFlight bool) map[string][]map[string]interface{} {
	allChains := buildContinuousChains(exclude, replaceFlight)
	if allChains == nil {
		return nil
	}

	result := map[string][]map[string]interface{}{}
	for lv, chains := range allChains {
		// for each name, keep the chain with max days
		best := map[string]chainRec{}
		for _, c := range chains {
			prev, ok := best[c.name]
			if !ok || len(c.days) > len(prev.days) || (len(c.days) == len(prev.days) && (c.endDT-c.startDT) > (prev.endDT-prev.startDT)) {
				best[c.name] = c
			}
		}

		type entry struct {
			name  string
			days  int
			start string
			end   string
		}
		var list []entry
		for _, c := range best {
			list = append(list, entry{
				name:  c.name,
				days:  len(c.days),
				start: c.startTV[:10],
				end:   c.endTV[:10],
			})
		}
		sort.Slice(list, func(i, j int) bool { return list[i].days > list[j].days })
		n := 50
		if len(list) < n {
			n = len(list)
		}
		arr := make([]map[string]interface{}, n)
		for i := 0; i < n; i++ {
			arr[i] = map[string]interface{}{
				"name":  list[i].name,
				"days":  list[i].days,
				"start": list[i].start,
				"end":   list[i].end,
			}
		}
		result[lv] = arr
	}
	return result
}

func levelDayPairs(exclude string) map[string]int64 {
	result := map[string]int64{}
	excl := excludeWhereSQL(exclude, "t.data_time")
	levels := []struct {
		key string
		col string
	}{
		{"province", "tl.province"},
		{"city", "COALESCE(tl.province||'·','')||tl.city"},
		{"county", "COALESCE(tl.province||'·','')||COALESCE(tl.city||'·','')||tl.county"},
	}
	for _, lv := range levels {
		var n int64
		db.QueryRow(fmt.Sprintf(`
			SELECT COUNT(DISTINCT strftime('%%Y-%%m-%%d', t.data_time, 'unixepoch') || '|' || %s)
			FROM tracks t LEFT JOIN track_location tl ON t.id = tl.id
			WHERE %s IS NOT NULL AND %s != '' %s`, lv.col, lv.col, lv.col, excl)).Scan(&n)
		result[lv.key] = n
	}
	return result
}

func levelDurationTotals(exclude string, replaceFlight bool) map[string]int64 {
	rows, err := db.Query(`
		SELECT t.data_time, t.longitude, t.latitude, tl.province, tl.city, tl.county
		FROM tracks t LEFT JOIN track_location tl ON t.id = tl.id
		ORDER BY t.data_time, t.id`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	result := map[string]int64{"province": 0, "city": 0, "county": 0}

	type row struct {
		dt       int64
		lng, lat float64
		prov     sql.NullString
		city     sql.NullString
		cnty     sql.NullString
	}
	var prev *row
	for rows.Next() {
		var r row
		rows.Scan(&r.dt, &r.lng, &r.lat, &r.prov, &r.city, &r.cnty)
		if excludeTrack(r.dt, exclude) {
			continue
		}
		if prev != nil && r.dt > prev.dt {
			dt := r.dt - prev.dt
			if r.prov.Valid && prev.prov.Valid && r.prov.String == prev.prov.String {
				result["province"] += dt
			}
			if r.city.Valid && prev.city.Valid && r.city.String == prev.city.String {
				result["city"] += dt
			}
			if r.cnty.Valid && prev.cnty.Valid && r.cnty.String == prev.cnty.String {
				result["county"] += dt
			}
		}
		allEmpty := !r.prov.Valid && !r.city.Valid && !r.cnty.Valid
		if !allEmpty {
			prev = &r
		}
	}
	return result
}

func coverages(exclude string) map[string]int64 {
	result := map[string]int64{}
	excl := excludeWhereSQL(exclude, "t.data_time")
	levels := []struct{ key, col string }{
		{"province", "tl.province"},
		{"city", "tl.city"},
		{"county", "tl.county"},
	}
	for _, lv := range levels {
		var n int64
		db.QueryRow(fmt.Sprintf(`
			SELECT COUNT(DISTINCT %s) FROM tracks t
			LEFT JOIN track_location tl ON t.id = tl.id
			WHERE %s IS NOT NULL AND %s != '' %s`, lv.col, lv.col, lv.col, excl)).Scan(&n)
		result[lv.key] = n
	}
	return result
}

func locHierarchy(field string) (nameExpr, groupCols string) {
	switch field {
	case "province":
		return "tl.province", "tl.province"
	case "city":
		return "COALESCE(tl.province || '·', '') || tl.city", "tl.province, tl.city"
	case "county":
		return "COALESCE(tl.province || '·', '') || COALESCE(tl.city || '·', '') || tl.county",
			"tl.province, tl.city, tl.county"
	}
	return "tl." + field, "tl." + field
}

// ── Helpers ───────────────────────────────────────────────

func ns(n sql.NullString) string {
	if n.Valid {
		return n.String
	}
	return ""
}

func writeJSON(w http.ResponseWriter, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

// ── CORS + Gzip middleware ─────────────────────────────────

func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		if r.Method == "OPTIONS" {
			w.WriteHeader(204)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gz *gzip.Writer
}

func (w *gzipResponseWriter) Write(b []byte) (int, error) {
	return w.gz.Write(b)
}

func gzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept-Encoding") == "" {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		defer gz.Close()
		next.ServeHTTP(&gzipResponseWriter{ResponseWriter: w, gz: gz}, r)
	})
}

// ── Main ──────────────────────────────────────────────────

func openBrowser(url string) {
	switch runtime.GOOS {
	case "darwin":
		exec.Command("open", url).Start()
	case "linux":
		exec.Command("xdg-open", url).Start()
	case "windows":
		exec.Command("cmd", "/c", "start", url).Start()
	}
}

// ── Handler: /api/band_detail ──────────────────────────────────

func handleBandDetail(w http.ResponseWriter, r *http.Request) {
	bandType := r.URL.Query().Get("type") // "lat" or "lng"
	bandStr := r.URL.Query().Get("band")
	band, err := strconv.Atoi(bandStr)
	if err != nil || (bandType != "lat" && bandType != "lng") {
		http.Error(w, "invalid params", 400)
		return
	}
	exclude := getExcludeParam(r)
	replaceFlight := getReplaceFlight(r)
	if replaceFlight {
		exclude = effectiveExclude(exclude, replaceFlight)
	}

	// Query all tracks (not filtered by band) so duration matches geoBandRanks.
	// Count/days/points are filtered to the band below.
	rows, err := db.Query(`
		SELECT t.longitude, t.latitude, t.data_time, t.time_visually,
		       tl.province, tl.city, tl.county
		FROM tracks t LEFT JOIN track_location tl ON t.id = tl.id
		ORDER BY t.data_time, t.id`)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	defer rows.Close()

	type pt struct {
		lng, lat         float64
		dt               int64
		tv               string
		prov, city, cnty sql.NullString
	}
	var allPts []pt
	for rows.Next() {
		var p pt
		rows.Scan(&p.lng, &p.lat, &p.dt, &p.tv, &p.prov, &p.city, &p.cnty)
		if excludeTrack(p.dt, exclude) {
			continue
		}
		allPts = append(allPts, p)
	}

	if replaceFlight {
		for _, cr := range flightCoordRows {
			ts := cr[7].(int64)
			if excludeTrack(ts, exclude) {
				continue
			}
			allPts = append(allPts, pt{
				lng: cr[0].(float64), lat: cr[1].(float64),
				dt: ts, tv: cr[8].(string),
			})
		}
		sort.Slice(allPts, func(i, j int) bool { return allPts[i].dt < allPts[j].dt })
	}

	inBand := func(p pt) bool {
		v := p.lat
		if bandType == "lng" {
			v = p.lng
		}
		return int(math.Floor(v)) == band
	}

	// Aggregate admin levels
	provMap := map[string]*struct {
		cnt, days int64
		dur       int64
		daySet    map[string]bool
	}{}
	cityMap := map[string]*struct {
		cnt, days int64
		dur       int64
		daySet    map[string]bool
	}{}
	cntyMap := map[string]*struct {
		cnt, days int64
		dur       int64
		daySet    map[string]bool
	}{}

	getOrCreate := func(m map[string]*struct {
		cnt, days int64
		dur       int64
		daySet    map[string]bool
	}, k string) *struct {
		cnt, days int64
		dur       int64
		daySet    map[string]bool
	} {
		if v, ok := m[k]; ok {
			return v
		}
		v := &struct {
			cnt, days int64
			dur       int64
			daySet    map[string]bool
		}{daySet: map[string]bool{}}
		m[k] = v
		return v
	}

	var totalCount int64
	var totalDays int64
	var totalDur int64
	daySet := map[string]bool{}
	var prevDT *int64
	var prevLat, prevLng *float64
	dayDurs := map[string]int64{}
	var bandPts []pt // tracks in the band, for sampling

	for _, p := range allPts {
		nameProv := p.prov.String
		nameCity := p.city.String
		nameCnty := p.cnty.String

		dayStr := ""
		if len(p.tv) >= 10 {
			dayStr = p.tv[:10]
		}

		in := inBand(p)
		if in {
			bandPts = append(bandPts, p)
			totalCount++
			if dayStr != "" && !daySet[dayStr] {
				daySet[dayStr] = true
				totalDays++
			}

			for _, pair := range []struct {
				m map[string]*struct {
					cnt, days int64
					dur       int64
					daySet    map[string]bool
				}
				name string
			}{
				{provMap, nameProv},
				{cityMap, nameCity},
				{cntyMap, nameCnty},
			} {
				if pair.name == "" {
					continue
				}
				e := getOrCreate(pair.m, pair.name)
				e.cnt++
				if dayStr != "" && !e.daySet[dayStr] {
					e.daySet[dayStr] = true
					e.days++
				}
			}
		}

		// Duration: matches geoBandRanks — iterate ALL tracks, add to band only when current track is in band
		if prevDT != nil && p.dt > *prevDT && keepDuration(p.dt-*prevDT, *prevLat, *prevLng, p.lat, p.lng) {
			dt := p.dt - *prevDT
			if in {
				totalDur += dt
				if dayStr != "" {
					dayDurs[dayStr] += dt
				}
				for _, pair := range []struct {
					m map[string]*struct {
						cnt, days int64
						dur       int64
						daySet    map[string]bool
					}
					name string
				}{
					{provMap, nameProv},
					{cityMap, nameCity},
					{cntyMap, nameCnty},
				} {
					if pair.name == "" {
						continue
					}
					e := getOrCreate(pair.m, pair.name)
					e.dur += dt
				}
			}
		}
		prevDT = &p.dt
		prevLat = &p.lat
		prevLng = &p.lng
	}

	// Sample points for mini map (max 500)
	type samplePt struct {
		Lng float64 `json:"lng"`
		Lat float64 `json:"lat"`
		Tv  string  `json:"tv"`
	}
	var sampled []samplePt
	step := 1
	if len(bandPts) > 500 {
		step = len(bandPts) / 500
	}
	for i := 0; i < len(bandPts); i += step {
		p := bandPts[i]
		sampled = append(sampled, samplePt{Lng: p.lng, Lat: p.lat, Tv: p.tv})
	}
	if len(sampled) > 500 {
		sampled = sampled[:500]
	}

	// Build location rank arrays
	topN := func(m map[string]*struct {
		cnt, days int64
		dur       int64
		daySet    map[string]bool
	}) []map[string]interface{} {
		type entry struct {
			name string
			cnt  int64
			days int64
			dur  int64
		}
		var list []entry
		for k, v := range m {
			if k != "" {
				list = append(list, entry{k, v.cnt, v.days, v.dur})
			}
		}
		sort.Slice(list, func(i, j int) bool { return list[i].cnt > list[j].cnt })
		n := 50
		if len(list) < n {
			n = len(list)
		}
		result := make([]map[string]interface{}, n)
		for i := 0; i < n; i++ {
			result[i] = map[string]interface{}{
				"name": list[i].name, "count": list[i].cnt,
				"days": list[i].days, "duration": list[i].dur,
			}
		}
		return result
	}

	writeJSON(w, map[string]interface{}{
		"band":     band,
		"type":     bandType,
		"count":    totalCount,
		"days":     totalDays,
		"duration": totalDur,
		"points":   sampled,
		"locations": map[string]interface{}{
			"province": topN(provMap),
			"city":     topN(cityMap),
			"county":   topN(cntyMap),
		},
	})
}

func main() {
	var err error
	cfg, err := newAppConfig(os.Args[1:])
	if err != nil {
		log.Fatal(err)
	}
	projectRoot = cfg.projectRoot

	if err := ensureDatabaseReady(cfg.dbPath); err != nil {
		log.Fatal(err)
	}

	db, err = sql.Open("sqlite3", cfg.dbPath+"?_journal_mode=WAL")
	if err != nil {
		log.Fatalf("open db: %v", err)
	}
	defer db.Close()

	initExclusionData()

	mux := http.NewServeMux()

	mux.HandleFunc("/api/tracks", handleTracks)
	mux.HandleFunc("/api/stats", handleStats)
	mux.HandleFunc("/api/band_detail", handleBandDetail)

	previewDir := filepath.Join(projectRoot, "preview")
	fs := http.FileServer(http.Dir(previewDir))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			http.Redirect(w, r, "/map.html", http.StatusFound)
			return
		}
		fs.ServeHTTP(w, r)
	})

	var handler http.Handler = mux
	handler = corsMiddleware(handler)
	handler = gzipMiddleware(handler)

	addr := cfg.addr
	url := browserURL(addr)
	fmt.Printf("mydata-server → %s\n", url)

	if cfg.openBrowser {
		openBrowser(url)
	}

	if err := http.ListenAndServe(addr, handler); err != nil {
		log.Fatal(err)
	}
}
