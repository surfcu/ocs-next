.PHONY: build dist dist-signed clean-dist

NODE ?= node

build:
	./spike/build-ocs-wasm.sh --install-app
	$(NODE) ./scripts/build-js.mjs

dist:
	./scripts/package-release.sh

dist-signed:
	./scripts/package-release.sh --sign

clean-dist:
	rm -rf ./dist
