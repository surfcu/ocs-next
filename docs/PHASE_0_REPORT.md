# Phase 0 Report: Embedding Spike (`ocs-next`)

## Executive Summary & Exit Gate Verdict
- **Exit Gate Status:** **CONDITIONALLY PASSED** via Bridge Option 2 ([0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch)) — **Phase 1/2 Unblocked; Desktop CAD `.dwg` `AUDIT`/`RECOVER` Deferred to Phase 3**.
- Open CAD Studio (`v2026.45`, pinned commit `fb0a667e269b6c924233ecd450a11dd7cba40eea`) compiles deterministically to `wasm32-unknown-unknown` via Trunk with valid Subresource Integrity (`4` SHA-384 hashes verified in `index.html`), boots in `561 ms` inside a same-origin `<iframe>` (`?embed=1`), transfers `.dwg`/`.dxf` bytes over `window.postMessage`, preserves unsaved state safely across errors and concurrent edits using monotonic `saveId` correlation, and round-trips `.dxf` drawings cleanly with `0` `ezdxf.audit()` errors.
- **Safety Invariant Preserved:** Per `AGENTS.md`, `.dwg` defaults to **Save as copy** through Phases 1–2 until external desktop CAD (`AutoCAD` / `BricsCAD` / `ODA`) `AUDIT`/`RECOVER` verification passes in Phase 3. Non-`v2026.45` browsers beyond Chromium/Electron (Firefox / WebKit / Safari) were not exercised in Phase 0 and remain flagged for browser matrix testing in Phase 1+.

---

## Pinned Upstream & Deterministic Build Profile
- **Upstream Repository:** `HakanSeven12/OpenCADStudio`
- **Pinned Ref:** Tag `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`)
- **Toolchain Verified:**
  - `rustc 1.99.1` (`wasm32-unknown-unknown`) / `trunk 0.22.1` / `wasm-bindgen 0.2.108` / `wasm-opt version_131`
- **Deterministic Build Profile & Low-Memory Support:**
  - [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh) unconditionally applies `[profile.release.package.OpenCADStudio] opt-level = "s"` (`OCS_ROOT_OPT_LEVEL`, overrideable with `--root-opt-level=3`), so output binaries do not vary silently across CI/dev hosts while all 400+ CAD parsing, geometry, serialization, and rendering crates remain compiled at `opt-level = 3`.
  - Hosts with `< 16 GiB` RAM automatically set `CARGO_BUILD_JOBS=1` (`OCS_LOW_MEM_BUILD=1`) to avoid LLVM `opt` OOM without changing codegen flags.
  - `web-app.html` sets `data-wasm-opt="z"` directly on `<link data-trunk rel="rust">`, so Trunk runs Binaryen `wasm-opt` *before* computing the content-hashed filename and `integrity="sha384-..."` attribute. [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh) verifies all `integrity` hashes against disk after `trunk build`.

---

## `?embed=1` Host Bridge (`patches/0001-web-embed-bridge.patch`)
- **Surface Area (7 touched files, `604` lines):**
  - `src/io/host_bridge.rs` (new, 263 lines): `?embed=1` and `?automation=1` flag detection, strict same-origin `parent` `MessageEvent` validation, `PendingSave` queue with monotonic `saveId`, outbound `ocs:ready`/`ocs:loaded`/`ocs:dirty`/`ocs:save`/`ocs:error` serializers (`ArrayBuffer` transferable copy via standalone `Uint8Array`), and fail-closed `readOnly: true` default on `ocs:open`.
  - `src/io/mod.rs`: exposes `pub(crate) mod host_bridge` on `wasm32`.
  - `src/app/mod.rs`: initializes `host_bridge::install()` on `?embed=1`, suppresses startup modals (`donation_prompt_version`, `automation_seen = true`), disables `autosave_scan` and `?file=` deep-links in embed mode, and gates `control.enabled` on `?automation=1` (`is_automation_allowed()`).
  - `src/app/update/file.rs`: routes *only* `.dxf`/`.dwg` CAD saves in `on_web_save_serialized` to `emit_save`, leaves upstream `sys::download_bytes` untouched for PDF/PNG/SVG/CSV/ZIP exports, gates `dirty` clear in `finalize_web_save` and `HostCommand::SaveAck` on both matching `saveId` and unchanged `(tab_id, geometry_epoch, edit_revision, camera_generation)` snapshot counters, and replaces prior non-start tabs cleanly on `ocs:open`.
  - `src/app/update/mod.rs`: polls `self.poll_embed_bridge()`, emits `ocs:loaded` + initial `ocs:dirty`, and forwards parse failures as `ocs:error` (`open_failed`).
  - `src/sys.rs`: routes only `set_unsaved_changes_warning` -> `emit_dirty` in embed mode.
  - `web-app.html`: removes external analytics loader, disables `sw.js` in `?embed=1`, adds `data-wasm-opt="z"`, and stores `window.__ocsWasm` on `TrunkApplicationStarted` for linear memory telemetry.

---

## WASM Bundle Sizes & Runtime Metrics

| Artifact | Raw `rustc` Size | After `wasm-opt -Oz` | `gzip -6` Size |
| :--- | ---: | ---: | ---: |
| `OpenCADStudio-a3c3e939830c3078_bg.wasm` | `134,001,650` B (`127.79 MiB`) | `90,930,973` B (`86.72 MiB`) | `31,053,407` B (`29.61 MiB`) |
| `worker_pkg/ocs_web_worker_bg.wasm` | — | `15,527,762` B (`14.81 MiB`) | `4,983,205` B (`4.75 MiB`) |
| `OpenCADStudio-8f2ffaa784a1aeff.js` | — | `185,169` B (`180.8 KiB`) | — |
| **Main + Worker WASM** | — | `106,458,735` B (`101.53 MiB`) | `36,036,612` B (`34.37 MiB`) |

- **Browser Environment Tested:** `Chrome/152.0.7977.167 Electron/44.9.1` via [host.html](file:///home/surfcu/ocs-next/spike/host.html?saveArtifacts=1).
- **`dist/index.html?embed=1` Direct Check:** `0` SRI integrity errors, `0` analytics requests, `0` service-worker registrations.
- **Cold Load (`ocs:ready`):** **`561 ms`** (`version: "2026.45"`, `capabilities: ["dwg", "dxf", "readOnly", "save", "saveId", "dirty"]`).
- **Post-Suite Memory Telemetry:**
  - `wasmLinearMemoryBytes`: `88,080,384` B (`84.00 MiB`)
  - JS heap (`usedJSHeapSize`): `17,512,066` B (`16.70 MiB`)

---

## Live Round-Trip, Bridge Safety & Independent `ezdxf` Audit Results

All four fixtures staged in [tests/fixtures/](file:///home/surfcu/ocs-next/tests/fixtures) ran through [host.html](file:///home/surfcu/ocs-next/spike/host.html) (`?embed=1&automation=1&saveArtifacts=1`), and the exported DXF/DWG files were audited independently with `ezdxf` (`recover.readfile()` + `doc.audit()`):

| Test Case & Fixture | Input Size | Saved Size | First Frame | Built-in `ocsControl` `audit` | Bridge & Safety Checks |
| :--- | ---: | ---: | ---: | :--- | :--- |
| **Test 1:** `viewport_associations.dxf` (`LINE 0,0 100,100` + `QSAVE`) | `7,790` B | `73,180` B | `1,250 ms` | `passed` (`errors: 0`, `lossless: true`, `16 -> 59` entities) | `savedSaveId: "save-1"`, `dirtyVisibleAfterEdit: true`, `dirtyHiddenAfterSave: true` |
| **Test 2:** `page-setups-metric.dwg` (`ocs:request-save`) | `37,821` B | `30,768` B | `1,175 ms` | `passed` (`errors: 0`, `lossless: true`, `38 -> 18` entities) | `AC1027` header, PNG preview signature at byte offset `3294`, `savedSaveId: "save-2"` |
| **Test 3a/3b:** `page-setups-metric.dxf` (`readOnly` + failed `ocs:saved`) | `136,437` B | `163,088` B | `243 ms` | `passed` (`errors: 0`, `lossless: true`, `38 -> 18` entities) | `readOnlyBlockedSave: true` (`read_only`), `failedSaveRetainedDirty: true` (`host_save_failed`) |
| **Test 4a/4b:** Concurrent edit `saveId` race guard + omitted `readOnly` | `7,790` B | `73,313` B | — | — | `staleAckKeptDirty: true`, `freshSaveClearedDirty: true`, `omittedReadOnlyErrorCode: "read_only"`, `openTabsCount: 2` |
| **Test 5:** `embedded-image-print.dxf` (`ocs:request-save`) | `54,008` B | `115,960` B | `1,243 ms` | `errors: 1` -> `1` (`undeclared_layer` pre-existing in fixture, `lossless: true`, `11 -> 11`) | `droppedOnSave: 0`, `savedSaveId: "save-6"` |

### Independent `ezdxf` Structural Audit Breakdown

| File Compared | `$ACADVER` | `recover.readfile()` | `doc.audit()` | Block Entity Breakdown (`ezdxf`) |
| :--- | :---: | :--- | :--- | :--- |
| `ORIG viewport_associations.dxf` | `AC1021` | `0` err, `7` fixes | `0` err, `0` fixes | `*Model_Space: 7`, `*Paper_Space: 8`, `TESTBLK: 1` (total `16`) |
| `RT-T1 roundtrip-t1.dxf` | `AC1021` | `0` err, `2` fixes | `0` err, `0` fixes | `*Model_Space: 8` (`+1 LINE`), `*Paper_Space: 8`, `TESTBLK: 1`, `*D0`–`*D6`: `6` each (`42`) (total `59`) |
| `ORIG page-setups-metric.dxf` | `AC1027` | `0` err, `0` fixes | `0` err, `0` fixes | `*Model_Space: 2`, `*Paper_Space: 2`, `*Paper_Space0: 2`, `*Paper_Space9: 2`, `*D1: 10`, `*D2: 10`, `*D3: 10` (total `38`) |
| `RT-T3 roundtrip-t3.dxf` | `AC1027` | `0` err, `0` fixes | `0` err, `0` fixes | `*Model_Space: 2`, `*Paper_Space: 2`, `*Paper_Space0: 2`, `*Paper_Space9: 2`, `*D3: 10` (total `18`; unused `*D1`/`*D2` pruned) |
| `ORIG embedded-image-print.dxf` | `AC1024` | `0` err, `0` fixes | `0` err, `0` fixes | `*Model_Space: 0`, `*Paper_Space: 6`, `_ARCHTICK: 1`, `_CLOSEDFILLED: 1`, `_CLOSEDBLANK: 1`, `SyntheticImage: 1` (total `10`) |
| `RT-T5 roundtrip-t5-image.dxf` | `AC1024` | `0` err, `1` fix | `0` err, `0` fixes | `*Model_Space: 0`, `*Paper_Space: 7`, `_ARCHTICK: 1`, `_CLOSEDFILLED: 1`, `_CLOSEDBLANK: 1`, `SyntheticImage: 1` (total `11`) |
| `RT-T2 roundtrip-t2.dwg` (`30,768` B) | `AC1027` | N/A (binary `.dwg`) | N/A (Phase 3 desktop CAD) | Header bytes `AC1027`; PNG preview signature at byte offset `3294` |

### Open Phase 0 Caveats (Tracked for Later Phases)
- **Desktop CAD `AUDIT`/`RECOVER` for `.dwg` (Phase 3):** Open CAD Studio re-parsed `roundtrip-t2.dwg` (`errors: 0`), and the output carries a valid `AC1027` header + PNG preview, but external AutoCAD / BricsCAD / ODA validation is still required in Phase 3 before enabling in-place `.dwg` overwrites (`AGENTS.md` invariant).
- **`embedded-image-print.dxf` (`undeclared_layer`):** Both original and round-tripped DXF had `0` `ezdxf` `doc.audit()` errors and `lossless: true` (`droppedOnSave: 0`); visual raster image verification remains part of Phase 3 fidelity testing.
