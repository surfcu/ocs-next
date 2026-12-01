# Upstream Patches (`patches/`)

This directory holds minimal, rebaseable `git diff` patches applied onto a pinned release or commit of `surfcu/OpenCADStudio` (fork of `HakanSeven12/OpenCADStudio`) by `spike/build-ocs-wasm.sh`.

## Current Status (`surfcu/OpenCADStudio` `main` `6373177bb`)
- **Active:** None (`0` local patches — building clean `surfcu/OpenCADStudio` `main`).
- **Retired:**
  - `0001-web-embed-bridge.patch` (`?embed=1` `window.postMessage` host bridge) — merged upstream in [`HakanSeven12/OpenCADStudio#3025`](https://github.com/HakanSeven12/OpenCADStudio/pull/3025) (`v2026.46`).
  - `0001-upstream-proj4wkt-native-only.patch` (upstream commit [`23617c62a6`](https://github.com/HakanSeven12/OpenCADStudio/commit/23617c62a62c1aea17c6755e28738f0cd6e9c95c) *"Web: keep proj4wkt native-only so the wasm app links"*) — shipped upstream in `v2026.47+` and retired.

## Rules for Any Future Patches Here
1. **Keep diffs focused and upstreamable:** Prefer opening an upstream PR in `HakanSeven12/OpenCADStudio`; only stage temporary rebaseable patches here while waiting for an upstream release tag.
2. **Gate behind `?embed=1`:** Never break standalone `trunk serve` or native desktop behavior.
3. **Testing clean application:**
   ```bash
   ./spike/build-ocs-wasm.sh --force-build
   ```
