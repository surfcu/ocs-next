# Phase 3 Report — Hardening & Upstream Collaboration

**Target Baseline:** `HakanSeven12/OpenCADStudio` `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`, `workerVersion: dc6a2c200308`)  
**Nextcloud Container Tested:** `ocs-nc-dev` (`nextcloud:31-apache`, Nextcloud `31.0.14.1`)  
**Date Completed (In-Repo Hardening):** 2026-11-14

---

## 1. Large-Drawing (`20–50 MiB+`) Profiling Findings

Measured directly against the bundled WASM worker (`public/wasm/worker_pkg/ocs_web_worker.js` + `ocs_web_worker_bg.wasm`) using [profile-large-dxf.mjs](file:///home/surfcu/ocs-next/scripts/profile-large-dxf.mjs), instantiating a cold `WebAssembly.Memory` (`6.31 MiB` initial) per case and parsing in strict mode (`recovery_mode = false`, verifying `PROTOCOL_VERSION = 5` `Ok` prefix `050000000000`):

| Case | Input Size | Entities | Parse + Serialize (Worker) | Bincode Payload | Worker WASM Linear Memory |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `fixture:viewport_associations.dxf` | `0.01 MiB` | — | `67.3 ms` | `0.05 MiB` | `6.31 -> 6.56 MiB (+0.25 MiB)` |
| `fixture:page-setups-metric.dxf` | `0.13 MiB` | — | `11.7 ms` | `0.13 MiB` | `6.31 -> 7.63 MiB (+1.31 MiB)` |
| `fixture:page-setups-metric.dwg` | `0.04 MiB` | — | `50.8 ms` | `0.10 MiB` | `6.31 -> 8.00 MiB (+1.69 MiB)` |
| `fixture:embedded-image-print.dxf` | `0.05 MiB` | — | `4.7 ms` | `0.08 MiB` | `6.31 -> 6.88 MiB (+0.56 MiB)` |
| `synthetic:20MiB` (`AC1027`) | `20.00 MiB` (`20,971,565` B) | `158,154` | **`1,368.6 ms`** | `39.48 MiB` (`41,398,594` B) | **`6.31 -> 221.75 MiB (+215.44 MiB)`** |
| `synthetic:50MiB` (`AC1027`) | `50.00 MiB` (`52,428,876` B) | `394,849` | **`3,683.2 ms`** | `98.40 MiB` (`103,175,943` B) | **`6.31 -> 511.19 MiB (+504.88 MiB)`** |

### Per-Stage Worker Breakdown (Synthetic Stress Cases)
- **`synthetic:20MiB`:** `copy input`: `66.09 ms`, `parse document`: `1,124.84 ms`, `serialize document`: `177.20 ms`, `copy output`: `0.09 ms`, `sha256_document`: `50.6 ms`.
- **`synthetic:50MiB`:** `copy input`: `109.39 ms`, `parse document`: `2,817.54 ms`, `serialize document`: `755.90 ms`, `copy output`: `0.10 ms`, `sha256_document`: `123.6 ms`.

> **Key Architectural Takeaway:** An uncompressed `50 MiB` ASCII DXF expands by ~`2x` into a `98.40 MiB` bincode transfer payload and grows the worker WASM heap alone to `511.19 MiB`—before the main `OpenCADStudio` WASM instance deserializes the document and uploads WebGPU vertex/text buffers. Gating transfer and iframe WASM initialization behind a configurable warning threshold prevents unintended mobile/low-RAM tab crashes.

---

## 2. Configurable File-Size Warning Gate & Dynamic Open Watchdog

Implemented across [EditorController.php](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php), [editor.php](file:///home/surfcu/ocs-next/templates/editor.php), [editor.css](file:///home/surfcu/ocs-next/css/editor.css), and [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) (compiled to [js/editor-host.js](file:///home/surfcu/ocs-next/js/editor-host.js), `94.93 kB` / `34.09 kB` gzip):

1. **Admin-Configurable Threshold (`IConfig`):**
   - App config key: `opencadstudio` / `large_file_warn_bytes` (default `20971520` B = `20 MiB`; `0` disables the prompt; invalid/non-numeric values fall back to `20971520`).
   - Adjust at runtime via `php occ config:app:set opencadstudio large_file_warn_bytes --value="<bytes>"`.
2. **Zero-Transfer Gate Before Confirmation:**
   - When `fileSize >= warnSizeBytes`, [editor.php](file:///home/surfcu/ocs-next/templates/editor.php) omits `src` on `<iframe id="ocs-editor-frame">` (`data-deferred-src="1"`), renders `#ocs-size-modal` visibly, and [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) pauses before starting WebDAV `GET`, edit-lock `POST /lock/.../acquire`, or the `86.6 MiB` iframe WASM download until the user clicks **Open drawing** (`#ocs-size-continue-btn`). Clicking **← Back to Files** exits without touching locks or downloading bytes.
3. **Dynamic Open Watchdog (`armOpenWatchdog`):**
   - Scales open/parse timeout with drawing size: `clamp(30000, 30000 + ceil(sizeMiB) * 1500, 180000)` ms (e.g., `60 s` for `20 MiB`, `105 s` for `50 MiB`, capped at `180 s`), avoiding false `load_timeout` errors on multi-ten-megabyte drawings.

---

## 3. Keyboard Shortcut Isolation & Focus Management

Verified in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) and Test H2 of [verify-frontend-host.mjs](file:///home/surfcu/ocs-next/scripts/verify-frontend-host.mjs):

| Shortcut / Context | Target Behavior | Implementation & Verification |
| :--- | :--- | :--- |
| Canvas CAD shortcuts (`Esc`, `Del`, `F3`, `F8`, `Ctrl+Z`, `Ctrl+Y`, `Ctrl+S` inside iframe) | Routed directly to `iced`/`wgpu` `<canvas>` without outer Nextcloud capture | Outer host calls `frame?.focus?.()` on `ocs:loaded` (when no error/conflict/size modal is visible) and after toolbar **Save** click |
| `Ctrl+S` / `Cmd+S` when focus is on outer Nextcloud toolbar (`#ocs-save-as-copy`, `#ocs-toolbar`) | Suppresses browser "Save Webpage As HTML" dialog and triggers Nextcloud save (`ocs:request-save`) | Outer `window.addEventListener('keydown')` calls `e.preventDefault()` on Ctrl/Cmd+S, ignores when a modal is open or session is read-only, invokes `requestSaveFromFrame()`, and refocuses `frame` (verified by Test H2) |
| Modal `Esc` (`#ocs-conflict-modal`) | Dismisses conflict prompt without saving | Verified in Test E |

*(Manual interactive cross-browser keyboard/WebGL2 click-through in Chrome/Firefox remains part of ongoing dogfooding because headless sandbox cannot spawn GPU browser sessions directly.)*

---

## 4. Anonymous `*D` Block Root-Cause Audit & Upstream Collaboration

- **Root-Cause Closure (`vendor/OpenCADStudio/src/modules/draw/modify/explode.rs`):**
  - `viewport_associations.dxf` (`16 -> 59` entities): All `7` `DIMENSION` entities (`201..207`) reference an omitted `*D0` block; `bake_dimension_blocks` intentionally synthesizes `*D0`–`*D6` (`6` entities each = `42`), cutting `ezdxf` `recover` fixes from `7 -> 2` and preserving idempotency (`59 -> 59`). Not a bug.
  - `page-setups-metric.dxf` (`38 -> 18` entities): `*D1` (`1ED`) and `*D2` (`207`) have zero `DIMENSION`, `INSERT`, or `AcDbDimObjectContextData` references; `drop_detached_dimension_blocks` intentionally purges unreferenced anonymous `*D` blocks while keeping referenced `*D3` (`22C`). Not a bug.
- **New Minimal Repro + Upstream Submissions:**
  - Created [repro-shared-dim-block.dxf](file:///home/surfcu/ocs-next/tests/fixtures/repro-shared-dim-block.dxf) (`2,927` B) reproducing shared existing `*D0` block references across two `DIMENSION` entities (`201` and `202`), verified by [verify-dim-blocks.mjs](file:///home/surfcu/ocs-next/scripts/verify-dim-blocks.mjs) and documented in [UPSTREAM_ISSUES.md](file:///home/surfcu/ocs-next/docs/UPSTREAM_ISSUES.md).
  - Filed upstream Issue [#3022](https://github.com/HakanSeven12/OpenCADStudio/issues/3022) and `?embed=1` Host Bridge PR [#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025) (`surfcu:feat/web-embed-host-bridge`, commit `de1b3f4f7c7a8cd75abd6041bd3d59ec3f5f412c`) against `HakanSeven12/OpenCADStudio`.
- **Release-Bump Runbook:**
  - Documented repeatable `OCS_REF` upgrade, patch rebase, `PROTOCOL_VERSION` check, SRI/asset-manifest verification, and rollback steps in [RELEASE_BUMP_RUNBOOK.md](file:///home/surfcu/ocs-next/docs/RELEASE_BUMP_RUNBOOK.md).

---

## 5. Verification Results (After Final Edits)

- **JS Production Build (`node scripts/build-js.mjs`):** Exited `0` (`js/editor-host.js` `94.93 kB`, `js/files-action.js` `156.57 kB`, `js/frame-boot.js` `6.64 kB`).
- **Large-DXF Worker Profiler (`node scripts/profile-large-dxf.mjs`):** Exited `0`; all 4 fixtures + synthetic `20 MiB` (`158,154` entities) and `50 MiB` (`394,849` entities) DXFs returned strict protocol v5 `Ok` prefix `050000000000`.
- **Fixture & `*D` Structural Verifier (`node scripts/verify-dim-blocks.mjs`):** Exited `0` (`ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`).
- **Full Live Nextcloud Integration Suite (`./scripts/verify-phase2.sh`):** Exited `0`:
  - `ALL PHASE 1 CLI CHECKS PASSED`
  - `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED` (Tests A–G + Test H large-file warning gate, deferred iframe load, and `Ctrl+S` isolation)
  - `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`
  - `ALL PHASE 2 CLI CHECKS PASSED` (including `large_file_warn_bytes` `1024` / default `20971520` live SSR checks)
- **Upstream Submodule Integrity:** `git -C vendor/OpenCADStudio apply --check --reverse ../../patches/0001-web-embed-bridge.patch` exited `0`; `vendor/OpenCADStudio/` has zero unpatched edits.

---

## 6. Remaining External Phase 3 Gates (Updated 2026-11-22)

1. ~~**External Desktop CAD `.dwg` `AUDIT` / `RECOVER` Matrix ([ROUNDTRIP_LOG.md §2](file:///home/surfcu/ocs-next/docs/ROUNDTRIP_LOG.md)):**~~ **DONE (Automated Gate Passed).** Replaced manual placeholder with [verify-dwg-audit.sh](file:///home/surfcu/ocs-next/scripts/verify-dwg-audit.sh) (`ODAFileConverter v27.10.0.0` `Audit=1` + `ezdxf 1.4.5` + `ocs_web_worker` WASM re-parse across all 7 DWG versions `R14`–`2018`, clean + `+1 LINE` edit: `22/22` `0` errors / `0` fixes). Original `.dwg` **Save as copy** remains locked until 1-month real-drawing dogfooding finishes.
2. ~~**Track Upstream Review/Merge (Issue [#3022](https://github.com/HakanSeven12/OpenCADStudio/issues/3022) & PR [#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025)):**~~ **DONE (`v2026.46`).** Both Issue `#3022` and PR `#3025` merged/shipped in `v2026.46`, retiring `0001-web-embed-bridge.patch`; `OCS_REF` is updated in §7 below.
3. **Multi-Week Real-Drawing Dogfooding (Remaining Gate):** Complete 1 month of interactive real-drawing usage on Nextcloud (`ocs:fetch-relative` evaluated and deferred to `v1.1` in [HOST_BRIDGE_SPEC.md](file:///home/surfcu/ocs-next/docs/HOST_BRIDGE_SPEC.md)).

---

## 7. `v2026.46` Upgrade, Patch Retirement, Automated ODA `.dwg` Audit & `ocs:fetch-relative` Closure (2026-11-22)

- **Engine Bump (`v2026.45` -> `v2026.46`):**
  - Pinned `OCS_REF=v2026.46` (`8b4d27046040b27eb07d3faed7b7472bd7bdaea9`, `workerVersion: 901105a55233`, `OpenCADStudio-fae9fabc04040613.js` + `OpenCADStudio-fe5fc50b7f2167a0_bg.wasm`).
  - Retired `patches/0001-web-embed-bridge.patch` (`867` lines) — `?embed=1` host bridge shipped natively via upstream PR [#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025) (`07e69d4cf`), and shared `*D<n>` dimension-block deduplication (#3022) shipped via `3ed5fb748` and `a7c9424df`.
  - Temporary 89-line upstream cherry-pick [0001-upstream-proj4wkt-native-only.patch](file:///home/surfcu/ocs-next/patches/0001-upstream-proj4wkt-native-only.patch) (`23617c62a6`) fixes `v2026.46`'s `proj4wkt` duplicate-`main` `wasm32` link error (`v2026.47+` drops `patches/` to zero).
- **`v2026.46` Worker Profiler & Fixture Verification:**
  - `node scripts/verify-dim-blocks.mjs`: `5/5` fixtures passed (`v5 Ok`).
  - `node scripts/profile-large-dxf.mjs`: `synthetic:20MiB` improved to `1,212.5 ms` (`6.50 -> 224.25 MiB`), `synthetic:50MiB` improved to `3,022.8 ms` (`6.50 -> 515.94 MiB`).
- **Automated External CAD `.dwg` `AUDIT`/`RECOVER` Gate (`./scripts/verify-dwg-audit.sh`):**
  - Tested `11` canonical DWG inputs across `R14` (`AC1014`), `2000` (`AC1015`), `2004` (`AC1018`), `2007` (`AC1021`), `2010` (`AC1024`), `2013` (`AC1027`, converted + raw), and `2018` (`AC1032`, including `page-setups-metric`, `embedded-image-print`, and `repro-shared-dim-block`) in both clean and `+1 LINE` edited states (`22` DWG round-trips).
  - Result: **`22/22` passed** strict `ocs_web_worker` re-parse (`050000000000`), **`ODAFileConverter v27.10.0.0` (`Audit=1`)** produced `0` `.err` files, **`ezdxf 1.4.5`** `doc.audit()` + `recover.readfile()` reported **`0` errors and `0` fixes** across every output, and all `$ACADVER` headers, layouts, layers, and `+1 LINE` counts matched cleanly (see [ROUNDTRIP_LOG.md §2](file:///home/surfcu/ocs-next/docs/ROUNDTRIP_LOG.md)).
- **Sibling XREF / `.shx` / `.ctb` Evaluation (`ocs:fetch-relative`):**
  - Upstream `v2026.46` `wasm32` already supports in-session byte registries (`xref::register_source` with `SOURCE_CAP = 6`, `plot_style::register_session_table` + 8 built-in `.ctb` tables, `font_repo` bundled fonts) via browser drag-and-drop/file picker.
  - Evaluated and deferred `v1.1` `ocs:fetch-relative` / `ocs:relative-resource` host-fetch specification (with bare-filename traversal rejection, byte-cap alignment with `large_file_warn_bytes`, and public-share disablement) in [HOST_BRIDGE_SPEC.md §2](file:///home/surfcu/ocs-next/docs/HOST_BRIDGE_SPEC.md).

---

## 8. Nextcloud 35 (`@nextcloud/files` v4.0) Compatibility & Dual-Version Verification (2026-11-22)

- **Production Root Cause (Nextcloud `35.0.3.2` / `@nextcloud/files` v4.0):**
  - `dist/files-main.js` reads file actions exclusively from `window._nc_files_scope.v4_0.fileActions` (a `Map`) and listens for `register:action` `CustomEvent`s on `window._nc_files_scope.v4_0.registry`, ignoring legacy `window._nc_fileactions`.
  - `dist/files-init.js` creates `window._nc_files_scope.v4_0.newFileMenu` via `??=` and overwrites `window._nc_newfilemenu` with a `Proxy` wrapping it.
- **Dual v3 + v4.0 Registration Fix ([files-action.js](file:///home/surfcu/ocs-next/src/files-action.js)):**
  - Registers both legacy v3 (`registerFileAction` / `addNewFileMenuEntry` via `@nextcloud/files` `^3.9.0` for Nextcloud 31–32) and `window._nc_files_scope.v4_0` (`fileActions` `Map` + `newFileMenu` for Nextcloud 33–35).
  - Leaves `v4_0.registry` `undefined` on early load (before `files-init.js` / `files-main.js`) so `@nextcloud/files` v4 lazily creates its `TypedEventTarget`; on late load, emits `CustomEvent('register:action', { detail: action })` via `dispatchTypedEvent` / `dispatchEvent`.
  - Uses duck-typed `Map` checks (`has`, `set`, `values`) on `v4_0.fileActions`, checks `getEntryIndex('opencadstudio-new-dxf')` on both `v4_0.newFileMenu` and `window._nc_newfilemenu` to prevent `Duplicate entry` errors on late load, and supports both `iconSvgInline` and `iconClass` in `createV4NewFileMenu().validateEntry()`.
- **Automated Regression & Dual-Version Live Results:**
  - **JS Production Build (`node scripts/build-js.mjs`):** Exited `0` ([js/files-action.js](file:///home/surfcu/ocs-next/js/files-action.js) `158,962` B / `158.96 kB`, gzip `56.02 kB`).
  - **Frontend Regression (`Test B0` in [verify-frontend-host.mjs](file:///home/surfcu/ocs-next/scripts/verify-frontend-host.mjs)):** Verified legacy v3 (`_nc_fileactions`, `_nc_newfilemenu`), v4.0 early load (`v4_0.fileActions` `Map`, `v4_0.registry === undefined`, `v4_0.newFileMenu`, post-`files-init.js` `Proxy` takeover with `iconSvgInline` + `iconClass` entries), v4.0 late load (`dispatchTypedEvent` `register:action`, strict `NewMenu` without `Duplicate entry`, re-run idempotency), and `dispatchEvent` fallback.
  - **Live Nextcloud 35 (`nextcloud:35-apache`, Nextcloud `35.0.3.2`):** `./scripts/verify-phase2.sh` exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `Test B0`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).
  - **Live Nextcloud 31 (`nextcloud:31-apache`, Nextcloud `31.0.14.1`):** `./scripts/verify-phase2.sh` exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `Test B0`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).
  - **Release Archive (`make dist`):** Packaged `dist/opencadstudio-0.2.0.tar.gz` (`62M`, SHA-256 `fd766b0996f19c3c8120a956cd84e50b63804c71c714aeab2d79384dc7ff5f42`), verified with `sha256sum -c` and confirmed `opencadstudio/js/files-action.js` includes `_nc_files_scope` without trailing `sourceMappingURL`.

---

## 9. Upstream Rebase to `main` `8c104d837` (Post-`v2026.48`, Zero Patches, Protocol `v7`) (2026-11-30)

- **Engine Rebase (`v2026.46` -> `8c104d8371653f6609aadbfbd4bc41c4e39f7fcc`):**
  - Pinned `DEFAULT_OCS_REF` and `OCS_EXPECTED_COMMIT` to `8c104d8371653f6609aadbfbd4bc41c4e39f7fcc` (`OpenCADStudio-31c7b11d1602c432.js` `195,961` B, `OpenCADStudio-c04fc0233e318b2c_bg.wasm` `136,200,320` B / `129.89 MiB`, `ocs_web_worker_bg.wasm` `14,238,106` B / `13.58 MiB`, `workerVersion: 9a48d23a23dc`, `optLevel: "s"`, `lto: "thin"`, `keepFonts: "latin,greek"`).
  - Retired `patches/0001-upstream-proj4wkt-native-only.patch` (`patches/` now carries **zero** local patches; `8c104d837` includes `v2026.48`, post-tag `wasm32` fixes `a36e89782` and `e41b4e886`, 40-char dependency rev pins `dae2dfdf3`, and PRs `#3801`/`#3804`).
  - Updated worker wire-protocol assertions (`scripts/verify-dim-blocks.mjs`, `scripts/profile-large-dxf.mjs`, `scripts/verify-dwg-audit.sh`, `scripts/verify-frontend-host.mjs`) from `PROTOCOL_VERSION = 5` (`050000000000`) to `PROTOCOL_VERSION = 7` (`070000000000`; `blank.dxf` 16-byte prefix `07000000000008000000000100000000`).
  - Reproduced the Apache-2.0 `solidcore` / NVIDIA `USD BRep` `NOTICE` attribution in [THIRD_PARTY_NOTICES.md](file:///home/surfcu/ocs-next/THIRD_PARTY_NOTICES.md).
- **Offline Worker, Profiler & `.dwg` Audit Gates (`8c104d837`):**
  - `node scripts/verify-dim-blocks.mjs`: `5/5` fixtures passed (`v7 Ok`).
  - `node scripts/profile-large-dxf.mjs`: `synthetic:20MiB` improved to `1,050.2 ms` (`6.44 -> 224.19 MiB (+217.75 MiB)`), `synthetic:50MiB` improved to `2,694.5 ms` (`6.44 -> 515.88 MiB (+509.44 MiB)`).
  - `./scripts/verify-dwg-audit.sh`: **`22/22` passed** strict `v7` `ocs_web_worker` re-parse, `ODAFileConverter v27.10.0.0` (`Audit=1`, `0` `.err` files), and `ezdxf 1.4.5` (`0` audit errors, `0` recover fixes) across `R14`–`2018` clean and `+1 LINE` edited outputs (see [ROUNDTRIP_LOG.md §2](file:///home/surfcu/ocs-next/docs/ROUNDTRIP_LOG.md)).
- **Deterministic Slim Release Archive (`./scripts/package-release.sh`):**
  - Packaged `dist/opencadstudio-0.2.0.tar.gz` (`49,926,549` B / `47.61 MiB`, deterministic SHA-256 `7ccbb44cd1007e692d1fe9da0004dddf6e8da1abaeb209232c3b19447cebacfa`, verified byte-identical across consecutive builds).
- **Dual-Version Live Nextcloud Verification (`./scripts/verify-phase2.sh`):**
  - **Nextcloud 31 (`nextcloud:31-apache`):** Exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).
  - **Nextcloud 35 (`nextcloud:35-apache`):** Exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).

---

## 10. Switch to Fork `surfcu/OpenCADStudio` (`6373177bb`, Zero Patches, Protocol `v7`) (2026-12-01)

- **Engine Source & Pin (`HakanSeven12/OpenCADStudio@8c104d837` -> `surfcu/OpenCADStudio@6373177bb22c460ad73211db601412006b17edfc`):**
  - Updated `OCS_REPO` in [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh) to `https://github.com/surfcu/OpenCADStudio.git` with automatic `origin` remote sync, fork-derived `font-catalog.json` `defaultBaseUrl` (`https://raw.githubusercontent.com/surfcu/OpenCADStudio/6373177bb22c460ad73211db601412006b17edfc/web/fonts/`), and `ocsRepo` recorded in `asset-manifest.json`.
  - Built clean upstream fork (`OpenCADStudio-927a193a9809b42a.js` `196,302` B, `OpenCADStudio-35bfc0446f331b60_bg.wasm` `136,601,352` B / `130.27 MiB`, `ocs_web_worker_bg.wasm` `14,263,417` B / `13.60 MiB`, `workerVersion: 1feb6b1b7852`, `optLevel: "s"`, `lto: "thin"`, `keepFonts: "latin,greek"`, zero local patches). Includes the `#3882` web `setInterval` host-bridge timer fix (`6c2e51d6a`), `opencaddocument f1a3b680` / `acadrust 79e792ae`, and fork commit `6373177bb`.
  - Pruned newly added standalone `app-boot.js` and `analytics.js` from `public/wasm/`, added both to `forbidden_files` in [package-release.sh](file:///home/surfcu/ocs-next/scripts/package-release.sh), and added `404` checks in [verify-phase2.sh](file:///home/surfcu/ocs-next/scripts/verify-phase2.sh).
- **Offline Worker, Profiler & `.dwg` Audit Gates (`6373177bb`):**
  - `node scripts/verify-dim-blocks.mjs`: `5/5` fixtures passed (`v7 Ok`, `blank.dxf` 16-byte prefix `07000000000008000000000100000000`).
  - `node scripts/profile-large-dxf.mjs`: `synthetic:20MiB` `1,263.3 ms` (`6.44 -> 224.19 MiB`), `synthetic:50MiB` `2,988.5 ms` (`6.44 -> 515.88 MiB`).
  - `./scripts/verify-dwg-audit.sh`: **`22/22` passed** strict `v7` `ocs_web_worker` re-parse, `ODAFileConverter v27.10.0.0` (`Audit=1`, `0` `.err` files), and `ezdxf 1.4.5` (`0` audit errors, `0` recover fixes) across `R14`–`2018` clean and `+1 LINE` edited outputs.
- **Deterministic Slim Release Archive (`./scripts/package-release.sh`):**
  - Packaged `dist/opencadstudio-0.2.0.tar.gz` (`50,268,883` B / `47.94 MiB`, deterministic SHA-256 `4d29a943a0ac048eb00487b04cb63989db3646f03c91910c1c01bf7ceec1e117`, verified byte-identical across consecutive builds).
- **Dual-Version Live Nextcloud Verification (`./scripts/verify-phase2.sh`):**
  - **Nextcloud 31 (`nextcloud:31-apache`):** Exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).
  - **Nextcloud 35 (`nextcloud:35-apache`):** Exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).

---

## 11. Upstream Rebase to `HakanSeven12/OpenCADStudio` `main` `23e2b2772` (Zero Patches, Protocol `v7`) (2026-12-06)

- **Engine Source & Pin (`surfcu/OpenCADStudio@6373177bb` -> `HakanSeven12/OpenCADStudio@23e2b277239d95367edbf16eaf82b44ccddfa375`):**
  - Switched `OCS_REPO` in [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh) back to upstream `https://github.com/HakanSeven12/OpenCADStudio.git` (899 commits ahead of `6373177bb`, incorporating merged PR `#3902` `4d207e236`, DWG decompression budgets in `ocs_save` / `ocs_web_worker`, `opencaddocument 2b9c8db1` / `acadrust a5276862` / `solidcore f6079814` / `ifccad d9bc5b2d`, MultiPlot batch PDF publishing `#2326`, Lao Noto font support, and narrow/phone layout improvements) with `font-catalog.json` `defaultBaseUrl` pinned to `https://raw.githubusercontent.com/HakanSeven12/OpenCADStudio/23e2b277239d95367edbf16eaf82b44ccddfa375/web/fonts/`.
  - Built clean upstream (`OpenCADStudio-cc68e0a1030dc72b.js` `196,302` B, `OpenCADStudio-7b757d994af7db69_bg.wasm` `161,150,091` B / `153.68 MiB`, `ocs_web_worker_bg.wasm` `26,920,542` B / `25.67 MiB`, `workerVersion: a88e2b38b510`, `optLevel: "s"`, `lto: "thin"`, `keepFonts: "latin,greek"`, zero local patches).
  - Updated [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh), [package-release.sh](file:///home/surfcu/ocs-next/scripts/package-release.sh), and [verify-phase2.sh](file:///home/surfcu/ocs-next/scripts/verify-phase2.sh) to prune and block upstream's new Trunk icon artifact `app-icon-*.png` alongside `logo-*.svg`, and mirrored upstream `web-app.html`'s `canvas { touch-action: none; }` into [frame.css](file:///home/surfcu/ocs-next/css/frame.css).
- **Offline Worker, Profiler & `.dwg` Audit Gates (`23e2b2772`):**
  - `node scripts/verify-dim-blocks.mjs`: `5/5` fixtures passed (`v7 Ok`, `blank.dxf` 16-byte prefix `07000000000008000000000100000000`).
  - `node scripts/profile-large-dxf.mjs`: `synthetic:20MiB` `1,218.4 ms` (`6.56 -> 223.94 MiB (+217.38 MiB)`), `synthetic:50MiB` `3,108.5 ms` (`6.56 -> 515.56 MiB (+509.00 MiB)`).
  - `./scripts/verify-dwg-audit.sh`: **`22/22` passed** strict `v7` `ocs_web_worker` re-parse, `ODAFileConverter v27.10.0.0` (both raw `Audit=0` and `Audit=1`, `0` `.err` files), and `ezdxf 1.4.5` (`0` audit errors, `0` recover fixes) across `R14`–`2018` clean and `+1 LINE` edited outputs.
- **Deterministic Slim Release Archive (`./scripts/package-release.sh`):**
  - Packaged `dist/opencadstudio-0.2.0.tar.gz` (`59,183,042` B / `56.44 MiB`, deterministic SHA-256 `74280fa1020ec128f6a2e25c5644b5e3959a686339d28f4159064c459302f724`, verified byte-identical across consecutive builds).
- **Dual-Version Live Nextcloud Verification (`./scripts/verify-phase2.sh`):**
  - **Nextcloud 31 (`nextcloud:31-apache`):** Exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED` Tests `A`–`J`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).
  - **Nextcloud 35 (`nextcloud:35-apache`):** Exited `0` (`ALL PHASE 1 CLI CHECKS PASSED`, `ALL FRONTEND HOST LIVE INTEGRATION TESTS PASSED` Tests `A`–`J`, `ALL DIMENSION BLOCK & FIXTURE CHECKS PASSED`, `ALL PHASE 2 CLI CHECKS PASSED`).

---

## 12. Nextcloud App Store `0.2.0-beta.1` Preparation & Signing Pipeline (2026-12-06)

- **Strict `info.xsd` Compliance & Metadata (`0.2.0-beta.1`):**
  - Updated [info.xml](file:///home/surfcu/ocs-next/appinfo/info.xml) to `0.2.0-beta.1` with exact `info.xsd` `<xs:sequence>` ordering (`dependencies` → `background-jobs` → `repair-steps` with `<post-migration>` before `<install>` → `settings`), required `<bugs>`, `<author mail="..." homepage="...">surfcu</author>`, `<documentation>`, `<website>`, `<repository type="git">`, and Markdown `<description>`; verified `0` errors via PHP `DOMDocument::schemaValidate()` against live `https://apps.nextcloud.com/schema/apps/info.xsd`.
  - Added [CHANGELOG.md](file:///home/surfcu/ocs-next/CHANGELOG.md) (with `## [Unreleased]` for Nextcloud App Store pre-release parsing + `## 0.2.0-beta.1 – 2026-12-06`), [.github/ISSUE_TEMPLATE/bug_report.yml](file:///home/surfcu/ocs-next/.github/ISSUE_TEMPLATE/bug_report.yml), and [APP_STORE_PUBLISH_RUNBOOK.md](file:///home/surfcu/ocs-next/docs/APP_STORE_PUBLISH_RUNBOOK.md).
- **Cryptographic App Store Signing (`scripts/package-release.sh --sign` / `make dist-signed`):**
  - Added Nextcloud-native `appinfo/signature.json` generation (`phpseclib3` RSA-PSS `sha1`/`sha512`, `saltLength=0`, matching `OC\IntegrityCheck\Checker::writeAppSignature()`, or host `OCS_OCC_PATH integrity:sign-app`), full archive SHA-512 hash verification, and detached base64 SHA-512 `.tar.gz.sig` creation + `openssl dgst -sha512 -verify` verification.
  - Verified unsigned deterministic `dist/opencadstudio-0.2.0-beta.1.tar.gz` (`59,184,069` B / `56.44 MiB`, SHA-256 `77af811aa74072c2c643349b1300eaa5ba0d34d179a377d1caa0791b48c8a6a5`, byte-identical across consecutive builds) and end-to-end `--sign` smoke test (`51` files signed & verified via Nextcloud 35 `phpseclib3` + `openssl dgst -sha512 -verify` using an ephemeral `/tmp` test certificate).
