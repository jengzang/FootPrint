package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	_ "github.com/mattn/go-sqlite3"
)

func openTestDB(t *testing.T) *sql.DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "MyData.db")
	tdb, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	t.Cleanup(func() { tdb.Close() })
	if _, err := tdb.Exec(`
		CREATE TABLE tracks (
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
		CREATE TABLE flight (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			start_time INTEGER,
			end_time INTEGER,
			coordinates TEXT
		);
		CREATE TABLE train (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			date TEXT NOT NULL,
			departure_time TEXT NOT NULL,
			arrival_time TEXT NOT NULL
		);
		CREATE TABLE track_location (
			id INTEGER PRIMARY KEY,
			province TEXT,
			city TEXT,
			county TEXT,
			town TEXT
		);
		INSERT INTO tracks (id, data_time, longitude, latitude, time_visually)
		VALUES
			(1, 1700000000, 114.05, 22.55, '2023/11/15 06:13:20.000'),
			(2, 1700000060, 114.06, 22.56, '2023/11/15 06:14:20.000');
		INSERT INTO track_location (id, province, city, county, town)
		VALUES
			(1, '广东省', '深圳市', '福田区', '福田街道'),
			(2, '广东省', '深圳市', '福田区', '福田街道');
	`); err != nil {
		t.Fatalf("seed test db: %v", err)
	}
	return tdb
}

func TestNewAppConfigParsesServerFlags(t *testing.T) {
	cfg, err := newAppConfig([]string{
		"--addr", "127.0.0.1:0",
		"--db", "/tmp/custom.db",
		"--no-open",
	})
	if err != nil {
		t.Fatalf("newAppConfig returned error: %v", err)
	}
	if cfg.addr != "127.0.0.1:0" {
		t.Fatalf("addr = %q", cfg.addr)
	}
	if cfg.dbPath != "/tmp/custom.db" {
		t.Fatalf("dbPath = %q", cfg.dbPath)
	}
	if cfg.openBrowser {
		t.Fatal("openBrowser should be false with --no-open")
	}
}

func TestEnsureDatabaseReadyReportsMissingDatabaseClearly(t *testing.T) {
	err := ensureDatabaseReady(filepath.Join(t.TempDir(), "missing.db"))
	if err == nil {
		t.Fatal("expected missing database error")
	}
	if !strings.Contains(err.Error(), "Database not found") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestStatsResponseOmitsTownRanksForThreeLevelRelease(t *testing.T) {
	oldDB := db
	oldCache := statsCache
	db = openTestDB(t)
	statsCache = &statsCacheData{items: make(map[string]*cacheEntry)}
	flightRanges = nil
	trainRanges = nil
	flightCoordRows = nil
	t.Cleanup(func() {
		db = oldDB
		statsCache = oldCache
	})

	req := httptest.NewRequest(http.MethodGet, "/api/stats?metric=count", nil)
	rec := httptest.NewRecorder()
	handleStats(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	rankings := body["rankings"].(map[string]interface{})
	locations := rankings["locations"].(map[string]interface{})
	if _, ok := locations["town"]; ok {
		t.Fatalf("locations contains town rank: %#v", locations["town"])
	}
	monthlyLocations := body["monthly_locations"].(map[string]interface{})
	if _, ok := monthlyLocations["town"]; ok {
		t.Fatalf("monthly_locations contains town rank: %#v", monthlyLocations["town"])
	}
}

func TestBandDetailOmitsTownRanksForThreeLevelRelease(t *testing.T) {
	oldDB := db
	db = openTestDB(t)
	flightRanges = nil
	trainRanges = nil
	flightCoordRows = nil
	t.Cleanup(func() { db = oldDB })

	req := httptest.NewRequest(http.MethodGet, "/api/band_detail?type=lat&band=22", nil)
	rec := httptest.NewRecorder()
	handleBandDetail(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	locations := body["locations"].(map[string]interface{})
	if _, ok := locations["town"]; ok {
		t.Fatalf("band detail locations contains town rank: %#v", locations["town"])
	}
}
