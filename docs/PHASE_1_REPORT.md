# Phase 1 Report — View-Only Nextcloud App (`opencadstudio`)

**Completed:** 2026-11-13  
**Target Environment:** `nextcloud:31-apache` (Nextcloud `31.0.14.1`)  
**Upstream Engine:** Pinned `HakanSeven12/OpenCADStudio` `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`) with [0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch)  
**Result:** **PASS** — `.dwg` and `.dxf` drawings open read-only directly from Nextcloud Files inside a CSP-isolated same-origin `<iframe>`, with gzipped + immutable `.wasm` delivery, automatic MIME registration, strict server/client safety guards, and live browser-verified error/permission handling.

---

## 1. Packaged App Assets & Bundle Sizes

| Artifact | Path | Format / Role | Measured Size |
| :--- | :--- | :--- | ---: |
| Files click action | [js/files-action.js](file:///home/surfcu/ocs-next/src/files-action.js) | IIFE (`@nextcloud/files` + `@nextcloud/router`) | `147.51 kB` (gzip `52.66 kB`) |
| Outer WebDAV host | [js/editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) | IIFE (`@nextcloud/axios` + `@nextcloud/router`) | `83.51 kB` (gzip `30.48 kB`) |
| Iframe bootstrap + shims | [js/frame-boot.js](file:///home/surfcu/ocs-next/src/frame-boot.js) | ES module | `6.54 kB` (gzip `2.74 kB`) |
| Main WASM binary | `public/wasm/OpenCADStudio-a3c3e939830c3078_bg.wasm` | Upstream CAD app + `wgpu`/`iced` | `90,930,973` B (`86.72 MiB`, gzip `29.61 MiB`) |
| Main WASM JS glue | `public/wasm/OpenCADStudio-8f2ffaa784a1aeff.js` | `wasm-bindgen` bindings | `185,169` B (`180.8 KiB`) |
| Web parser worker + WASM | `public/wasm/ocs-parse-worker.js`, `worker_pkg/ocs_web_worker_bg.wasm` | Off-main-thread DWG/DXF parser | `1.7 KiB` + `15,527,762` B (`14.81 MiB`, gzip `4.75 MiB`) |
| Apache WASM delivery config | [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) | `application/wasm`, `mod_deflate`, `immutable` headers | `444` B |

---

## 2. Nextcloud 31 Integration Architecture & Review Hardening

1. **Event Listener & Controller Asset Registration (`Application.php`, `LoadAdditionalScriptsListener.php`, `EditorController.php`):**
   - `LoadAdditionalScriptsListener::handle()` registers `files-action.js` on `OCA\Files\Event\LoadAdditionalScriptsEvent`.
   - `EditorController::editor()` registers `css/editor.css` and `js/editor-host.js` via `Util::addStyle()` / `Util::addScript()` before returning the template response (instead of template inline calls), resolves writable `File` nodes first across mounts (`Constants::PERMISSION_UPDATE`), validates `.dwg`/`.dxf` extension server-side (`ALLOWED_EXTENSIONS`, returning `Not a CAD file` without rendering `<iframe id="ocs-editor-frame">` on non-CAD files), and enforces `$outerCsp->addAllowedFrameDomain("'self'")`.
2. **Isolated Iframe CSP & Bundle Hygiene (`EditorController::frame()`, `templates/frame.php`):**
   - `EmptyContentSecurityPolicy` sets `allowEvalWasm(true)` (`'wasm-unsafe-eval'`), `worker-src 'self' blob:`, and `frame-ancestors 'self'` unconditionally on `/frame`, never touching global Nextcloud CSP.
   - Removed unused `ocs-control.js` loading and `window.wasmBindings` exposure from `templates/frame.php` / `src/frame-boot.js`.
   - `EditorController::editor()` forwards `?disableWebgl2=1` onto the iframe route to support deterministic headless browser fault-injection testing of the WebGL2-unavailable path.
3. **Host-Side Save, Timeout & Diagnostic Safety (`src/editor-host.js`, `src/frame-boot.js`):**
   - `src/frame-boot.js` checks `WebAssembly` and `WebGL2` *before* downloading `.wasm`, immediately calls `WEBGL_lose_context?.loseContext()` to avoid leaking a probe GL context, streams `.wasm` download bytes via `ReadableStream` to emit `ocs:progress` (guarding compressed responses where `Content-Encoding !== identity`), and narrows async `unhandledrejection` reporting to fatal WASM panics or pre-canvas WebGL2/WGPU boot failures.
   - `src/editor-host.js` implements a progress-resettable `45 s` boot watchdog (`ready_timeout`), a `30 s` post-open watchdog (`load_timeout`), `PROPFIND` ETag fallback (`fetchPropfindEtag`) when WebDAV `GET` omits an `ETag`, mandatory `If-Match` in-place `PUT` or collision-safe `putCopySafely` (`If-None-Match: *` with `-2`..`-10` suffix retries), outer `try/catch` ensuring `ocs:saved` always settles, `saveId` correlation, and payload format checks (`dxf`/`dwg`) preventing accidental non-CAD exports from reaching WebDAV.
4. **Automatic CAD MIME Registration (`lib/Migration/RegisterMimeTypes.php`, `appinfo/info.xml`, `config/mimetypemapping.sample.json`):**
   - `RegisterMimeTypes` (`IRepairStep`) runs under both `<install>` and `<post-migration>` in `appinfo/info.xml`, merging `application/acad`, `image/vnd.dwg`, `application/dwg`, `application/dxf`, `image/vnd.dxf`, and `x-office-drawing` icon aliases into `config/mimetypemapping.json` and `config/mimetypealiases.json` when writable.

---

## 3. Verified Security, Compression & Cache Headers

Verified via [verify-phase1.sh](file:///home/surfcu/ocs-next/scripts/verify-phase1.sh) against `nextcloud:31-apache` (`http://127.0.0.1:8088`):

- **WASM Static Delivery (`curl -sSI -H 'Accept-Encoding: br, gzip'` on `/custom_apps/opencadstudio/public/wasm/OpenCADStudio-a3c3e939830c3078_bg.wasm`):**
  ```
  HTTP/1.1 200 OK
  Content-Encoding: gzip
  Cache-Control: public, max-age=31536000, immutable
  Content-Type: application/wasm
  ```
  *(Note: nested `<FilesMatch> -> <If "true">` in [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) ensures this rule overrides Nextcloud's root `.htaccess` `Cache-Control: max-age=15778463`.)*
- **Unauthenticated Protection:** `GET /index.php/apps/opencadstudio/frame?embed=1` without a session returns `401`.
- **Authenticated `/frame?embed=1` CSP (`200 OK`):** Contains `'wasm-unsafe-eval'`, excludes `'unsafe-eval'`, and HTML contains zero `ocs-control.js` references.
- **Global `/apps/files/` CSP:** `'wasm-unsafe-eval'` is **absent**.
- **MIME Registration Verified in DB (`oc_mimetypes` + `oc_filecache`):** `.dwg` mapped to `application/acad`; `.dxf` mapped to `application/dxf`.

---

## 4. Live Browser & CLI Verification Summary (`http://127.0.0.1:8088`)

| Check | Method | Result | Observed Details |
| :--- | :--- | :--- | :--- |
| Special-character & nested folder path (`admin`, `Sub Folder/plan #1 (2026) 50% ümlaut.dxf`, `fileId 66`) | Live Browser | **PASS** | `#ocs-status` & `#ocs-mode-badge` = `View-only`; `#ocs-host-error` hidden; CAD toolbar, properties panel, and `<canvas>` rendered cleanly; `0` `ocs-control.js` or SRI errors |
| Non-CAD server-side guard (`readme.pdf`, `fileId 62`) | CLI + Live Browser | **PASS** | `#ocs-error-card` rendered `Not a CAD file`; no `<iframe id="ocs-editor-frame">` emitted |
| Corrupt DXF error overlay (`corrupt.dxf`, `fileId 63`) | Live Browser | **PASS** | `#ocs-host-error` visible: `Unable to open drawing`, `Error code: open_failed` |
| WebGL2 fault injection (`edit/60?disableWebgl2=1`) | CLI + Live Browser | **PASS** | `frameUrl` carried `disableWebgl2=1`; `#ocs-host-error` visible: `WebGL2 unavailable`, `Error code: webgl2_unsupported` |
| Read-only share (`viewer` user on shared `viewport_associations.dxf`, `fileId 60`, `permissions=1`) | CLI + Live Browser | **PASS** | `#ocs-host-root` `data-can-write="0"` and `data-view-only="1"`; `#ocs-mode-badge` = `View-only`; `#ocs-save-btn` and `#ocs-save-copy-wrap` hidden; drawing rendered in `<canvas>` |

---

## 5. Exit Gate Status
Phase 1 exit gate satisfied and hardened for Phase 2. Next step: **Phase 2 (Safe Save-Back & Locking)** — enable editable `.dxf` sessions with `If-Match: <ETag>` WebDAV `PUT` (`412` -> Save as copy), keep `.dwg` defaulted to Save as copy until Phase 3 desktop CAD `AUDIT`, add bounded-TTL locking + heartbeat renewal, and verify `beforeunload` dirty-state prompts.
