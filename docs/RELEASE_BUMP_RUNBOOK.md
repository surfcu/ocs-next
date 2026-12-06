# Upstream `OCS_REF` Release-Bump Runbook (`ocs-next`)

Repeatable checklist for upgrading the bundled Open CAD Studio WASM engine (`OCS_REPO` / `OCS_REF` in [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh), currently tracking `HakanSeven12/OpenCADStudio`) inside `ocs-next`.

---

## 1. Prerequisites
- **Rust / WASM Toolchain:**
  - `rustup target add wasm32-unknown-unknown`
  - `trunk` (`trunk build` used by `spike/build-ocs-wasm.sh`)
  - `wasm-bindgen` matching the exact version pinned inside `vendor/OpenCADStudio/Cargo.lock` (checked automatically at `spike/build-ocs-wasm.sh:98-108`)
  - `wasm-opt` (`binaryen`, optional/auto-detected in `~/.cache/trunk/wasm-opt-version_131/bin` for worker `.wasm` `-Oz` optimization)
- **Node.js & Python:** Node (`v20+` / `~/.local/node/bin/node`) for Vite bundles & WASM worker harnesses, `python3` (+ `ezdxf` for offline fixture audits).
- **Live Nextcloud Dev Container (for integration gates):** Running `ocs-nc-dev` via `./scripts/dev-nextcloud.sh`.

---

## 2. Check & Rebase `patches/*.patch`

> **Invariant:** Never edit `vendor/OpenCADStudio/` without either retiring merged upstream fixes or exporting cleanly to `patches/*.patch`.
> **Current Status (`HakanSeven12/OpenCADStudio` `main` `23e2b2772`):** **Zero (`0`) active patches.** `0001-web-embed-bridge.patch` was merged upstream in `HakanSeven12/OpenCADStudio#3025` (`v2026.46`) and retired; `0001-upstream-proj4wkt-native-only.patch` (`23617c62a6`) shipped upstream in `v2026.47+` and was retired; PR `#3902` (`fix/web-self-hosted-analytics-csp`) was merged upstream (`4d207e236`). Standalone `app-boot.js`, `analytics.js`, and hashed `logo-*.svg` / `app-icon-*.png` icons copied by Trunk are pruned from `public/wasm/` and blocked in `scripts/package-release.sh`.

1. Inspect the new upstream release notes and fetch tags into the local clone:
   ```bash
   git -C vendor/OpenCADStudio fetch --tags origin
   ```
2. Reset any transient build tweaks (e.g., `.cargo/config.toml` root opt-level appended during prior builds) and test-checkout the target ref (`<NEW_TAG>`):
   ```bash
   git -C vendor/OpenCADStudio reset --hard
   git -C vendor/OpenCADStudio clean -fd
   git -C vendor/OpenCADStudio checkout --force <NEW_TAG>
   ```
3. Dry-run any remaining patches in `patches/*.patch` before building (`0` patches is valid on `v2026.47+`):
   ```bash
   for p in patches/*.patch; do git -C vendor/OpenCADStudio apply --check "../../$p"; done
   ```
   - Drop any patch already merged in `<NEW_TAG>`. If carrying temporary patches, verify all `?embed=1` protocol contracts in [HOST_BRIDGE_SPEC.md](file:///home/surfcu/ocs-next/docs/HOST_BRIDGE_SPEC.md) remain intact.
4. **Verify Worker Wire Protocol Compatibility:**
   - Compare `PROTOCOL_VERSION` in `vendor/OpenCADStudio/crates/ocs_save/src/lib.rs` against `?v=` in `vendor/OpenCADStudio/web/ocs-parse-worker.js` and the test prefix in `scripts/verify-dim-blocks.mjs`, `scripts/profile-large-dxf.mjs`, and `scripts/verify-frontend-host.mjs`.
5. **Confirm `wasm-bindgen-cli` Version Match:**
   ```bash
   sed -n '/name = "wasm-bindgen"/{n;p;q;}' vendor/OpenCADStudio/Cargo.lock
   wasm-bindgen --version
   ```
   If `Cargo.lock` bumped `wasm-bindgen`, install the matching `wasm-bindgen-cli` version before building.

---

## 3. Update `OCS_REF` & Rebuild WASM + JS Assets

1. Update `DEFAULT_OCS_REF` and `OCS_EXPECTED_COMMIT` in [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh#L15-L17):
   ```bash
   DEFAULT_OCS_REF="<NEW_REF>"
   OCS_REF="${OCS_REF:-${DEFAULT_OCS_REF}}"
   OCS_EXPECTED_COMMIT="${OCS_EXPECTED_COMMIT:-<NEW_40_CHAR_COMMIT_SHA>}"
   ```
2. Reset `vendor/OpenCADStudio` to clean upstream state so `--force-build` clones/checks out and re-applies patches cleanly, then build and install into `public/wasm/` (`spike/build-ocs-wasm.sh` defaults to `--opt-level=s --lto=thin --keep-fonts=latin,greek`; pass `OCS_FORCE_FETCH=1` when `Cargo.lock` bumped crates so Trunk does not pass `--offline`):
   ```bash
   git -C vendor/OpenCADStudio reset --hard
   git -C vendor/OpenCADStudio clean -fd
   OCS_FORCE_FETCH=1 ./spike/build-ocs-wasm.sh --force-build --install-app
   ```
   Confirm the build output verifies:
   - SRI `sha384` hashes in `vendor/OpenCADStudio/dist/app/index.html`
   - `public/wasm/asset-manifest.json` and `public/wasm/font-catalog.json` updated with new `js`, `wasm`, `workerVersion`, `ocsRef`, `ocsCommit`, and SHA-256 checksums for all 14 upstream Noto fonts
   - Cache-busted `?v=<N>&b=<workerVersion>` patched inside `public/wasm/ocs-parse-worker.js`
   - Standalone Trunk files (`index.html`, `ocs-control.js`, `sw.js`, `app.webmanifest`, `fonts/generate.sh`) removed from `public/wasm/`
3. Rebuild Nextcloud JS bundles (`js/files-action.js`, `js/editor-host.js`, `js/frame-boot.js`, `js/admin-settings.js`):
   ```bash
   npm run build
   ```
4. When preparing a release commit/tarball:
   - Bump `<version>` in `appinfo/info.xml`, `version` in `package.json`, and the pinned `OCS_REF` commit in `THIRD_PARTY_NOTICES.md`.
   - Build and self-verify the slim allowlisted release tarball (`dist/opencadstudio-<version>.tar.gz` + `.sha256`, bundling `latin` + `greek` fonts with `font-catalog.json` for on-demand SHA-256-verified appdata installation in Nextcloud Admin Settings):
     ```bash
     make dist
     ```
   - Inside Nextcloud, run `php occ upgrade` (or `php occ maintenance:repair`) and bump theming cachebuster if needed (`php occ config:app:set theming cachebuster --value=<N>`), noting that `.htaccess` already sets `Cache-Control: no-cache` on app `js/*.js` and `css/*.css` while hashed WASM binaries keep `max-age=31536000, immutable`.

---

## 4. Verification Gates (All Required Before Tagging)

1. **DXF/DWG Fixture & `*D` Dimension Block Suite:**
   ```bash
   node scripts/verify-dim-blocks.mjs
   ```
2. **Large-Drawing (`20–50 MiB+`) Memory & Worker Parse Profile:**
   ```bash
   node scripts/profile-large-dxf.mjs
   ```
   Record any regression in `parseTotalMs` or `wasmMemAfterMiB` inside [ROUNDTRIP_LOG.md](file:///home/surfcu/ocs-next/docs/ROUNDTRIP_LOG.md).
3. **Full Nextcloud Integration Suite (Phase 1 CSP/MIME + Phase 2 Save-Back/Locking/New + Phase 3 Config/Shortcuts/Warning Modal):**
   ```bash
   ./scripts/verify-phase2.sh
   ```
4. **External `ODAFileConverter` + `ezdxf` `.dwg` `AUDIT` Matrix (`R14`–`2018`):**
   ```bash
   ./scripts/verify-dwg-audit.sh
   ```
   Verifies clean and `+1 LINE` edited round-trips across `R14`–`2018` through `ocs_save`, `ocs_web_worker`, `ODAFileConverter` (`Audit=1`), and `ezdxf`.
5. **Interactive Phase 0 WebGL2 Harness Check (Recommended for GPU/UI Changes):**
   - Run `spike/host.html` (`?embed=1&automation=1&saveArtifacts=1`) with an interactive Chromium/Firefox session to verify GPU/WebGL2 rendering (`ocs:loaded`) and visual canvas output.

---

## 5. Rollback Procedure

If a new `OCS_REF` fails any verification gate:
```bash
git checkout -- spike/build-ocs-wasm.sh patches/
git -C vendor/OpenCADStudio reset --hard
git -C vendor/OpenCADStudio clean -fd
./spike/build-ocs-wasm.sh --force-build --install-app
npm run build
```
*(Since `public/wasm/` and `js/` are gitignored build outputs, `git checkout` alone does not restore them—rebuild them from the reverted `OCS_REF` and `patches/`.)*
Then re-run `./scripts/verify-phase2.sh` to confirm the prior `OCS_REF` baseline passes cleanly.
