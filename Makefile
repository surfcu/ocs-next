.PHONY: build dist clean-dist

NODE ?= node

build:
	./spike/build-ocs-wasm.sh --install-app
	$(NODE) ./scripts/build-js.mjs

dist:
	./scripts/package-release.sh

clean-dist:
	rm -rf ./dist
