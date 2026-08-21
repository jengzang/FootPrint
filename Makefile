PYTHON ?= python3
GO ?= go
NODE ?= node
SERVER_NAME ?= mydata-server

.PHONY: test test-python test-go test-js build run clean

test: test-python test-go test-js

test-python:
	$(PYTHON) -m unittest discover -s tests -v

test-go:
	cd preview && $(GO) test ./...

test-js:
	$(NODE) --check preview/js/map-dashboard.js
	$(NODE) --check preview/js/map-main.js
	$(NODE) --check preview/js/map-source.js
	$(NODE) --check preview/js/map-tracks.js

build:
	cd preview && $(GO) build -trimpath -o ../$(SERVER_NAME) .

run:
	cd preview && $(GO) run . --no-open

clean:
	rm -rf dist $(SERVER_NAME) preview/mydata preview/mydata-server
