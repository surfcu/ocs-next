.PHONY: build dist dist-full dist-slim clean-dist

NODE ?= node

build:
	./spike/build-ocs-wasm.sh --install-app
	$(NODE) ./scripts/build-js.mjs

dist:
	./scripts/package-release.sh

dist-full:
	./scripts/package-release.sh --variant=full

dist-slim:
	./scripts/package-release.sh --variant=slim

clean-dist:
	rm -rf ./dist
