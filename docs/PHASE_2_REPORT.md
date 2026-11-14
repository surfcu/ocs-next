# Phase 2 Report — Safe Save-Back, Locking & Opus Review Hardening (`opencadstudio`)

**Completed:** 2026-11-13  
**App Version:** `0.2.0` (`appinfo/info.xml`, `package.json`)  
**Target Environment:** `nextcloud:31-apache` (Nextcloud `31.0.14.1`)  
**Upstream Engine:** Pinned `HakanSeven12/OpenCADStudio` `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`) with [0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch)
**Result:** **PASS** (automated CLI, WebDAV `If-Match`/`412`, SabreDAV `files_versions` restore, TTL lock DB/controller suite, `ocs_web_worker.js`, and compiled `js/files-action.js` / `js/editor-host.js` / `js/frame-boot.js` live-Nextcloud integration tests all pass; interactive WebGL2 `webview_browser` click-through could not attach without an open Hub window—see Section 5)

---

## 1. Packaged App Assets & Bundle Sizes

| Artifact | Path | Role | Measured Size |
| :--- | :--- | :--- | ---: |
| Files click + `+ New` entry | [js/files-action.js](file:///home/surfcu/ocs-next/js/files-action.js) ([src](file:///home/surfcu/ocs-next/src/files-action.js)) | `@nextcloud/files` action & Collabora-style New DXF dialog | `156,573` B (`156.57 kB`, gzip `55.65 kB`) |
| New DXF modal stylesheet | [css/files-action.css](file:///home/surfcu/ocs-next/css/files-action.css) | Nextcloud-themed CSP-safe styling for `.ocs-new-dialog` | `2,514` B (`2.51 kB`) |
| Outer WebDAV host & lock client | [js/editor-host.js](file:///home/surfcu/ocs-next/js/editor-host.js) ([src](file:///home/surfcu/ocs-next/src/editor-host.js)) | Serialized `If-Match` `PUT`, conflict modal, TTL locks | `93,223` B (`93.22 kB`, gzip `33.49 kB`) |
| Iframe bootstrap + worker shim | [js/frame-boot.js](file:///home/surfcu/ocs-next/js/frame-boot.js) ([src](file:///home/surfcu/ocs-next/src/frame-boot.js)) | WebGL2 probe, `?b=<workerVersion>`, meta JSON shim | `6,639` B (`6.64 kB`, gzip `2.78 kB`) |
| Blank DXF template | [blank.dxf](file:///home/surfcu/ocs-next/resources/blank.dxf) | Clean `AC1027` DXF for `POST /apps/opencadstudio/new` | `122,500` B |
| WASM bundle manifest | [asset-manifest.json](file:///home/surfcu/ocs-next/public/wasm/asset-manifest.json) | Deterministic `js`/`wasm` pairing & `workerVersion` | `dc6a2c200308` |
| App JS/CSS delivery rules | [.htaccess](file:///home/surfcu/ocs-next/.htaccess) | `no-cache` override on unhashed `?v=` app JS/CSS bundles | `354` B |
| Apache WASM delivery config | [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) | `immutable` main WASM + `no-cache` worker rules | `641` B |

---

## 2. Phase 2 Architecture & Implemented Behavior

1. **Editable `.dxf` Mode, `If-Match` PUT & Conflict Modal ([EditorController.php](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php), [editor.php](file:///home/surfcu/ocs-next/templates/editor.php), [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js)):**
   - Writable `.dxf` files open in editable mode (`#ocs-mode-badge` = `Editable`, `data-can-write="1"`, `data-view-only="0"`).
   - Every in-place WebDAV `PUT` carries `If-Match: <currentEtag>` and refreshes `currentEtag` and `currentSize` from the response / `PROPFIND`. Missing initial ETag forces **Save as copy**.
   - Nextcloud `Local::calculateEtag()` hashes integer 1-second `mtime` (`mtime . ino . dev`). Alongside bounded-TTL `ocs_file_locks` and host save serialization, `executeSerializedSave` performs a pre-`PUT` `PROPFIND` checking both `getetag` and `getcontentlength` against `currentSize` (raising a synthetic `412` on sub-second size drift), while same-size sub-second out-of-band writes still require `mtime` > 1 s for wire `If-Match` rejection.
   - On HTTP `412 Precondition Failed`, `423 Locked`, or `missingLock`, `#ocs-conflict-modal` prompts the user to choose **Save as copy** (`putCopySafely(activeRelativePath, buffer)` using `If-None-Match: *`) or **Keep editing** (leaving `isDirty = true` and emitting `ocs:saved { ok: false }`).
   - Save completion **never** clears `isDirty` directly; only inbound `ocs:dirty` from the iframe clears `isDirty` (preserving commit `f561f61`), driving `beforeunload` protection whenever edits remain unsaved or saves are in flight.
2. **Locked `.dwg` Safety Default ([editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js)):**
   - Opening an original `.dwg` (`editingOriginalDwg = true`) checks and disables `#ocs-save-as-copy` (`Save as copy (required for original .dwg)`) until Phase 3 desktop CAD `AUDIT`/`RECOVER` gates pass. Once **Save as copy** succeeds and `adoptCopyTarget()` switches the session onto the adopted copy (`editingOriginalDwg = false`), subsequent saves update that copy in place.
3. **Bounded-TTL Edit Locks, Same-User Takeover & bfcache Recovery ([Version000200Date20261113213000.php](file:///home/surfcu/ocs-next/lib/Migration/Version000200Date20261113213000.php), [LockService.php](file:///home/surfcu/ocs-next/lib/Service/LockService.php), [LockController.php](file:///home/surfcu/ocs-next/lib/Controller/LockController.php)):**
   - `ocs_file_locks` table stores `{ file_id (PK), owner_uid, owner_display_name, tab_id, lock_token, acquired_at, expires_at }` indexed on `expires_at`.
   - Locks use a `900 s` TTL, `180 s` heartbeat renewal (with pre-expiry renewal guard, immediate `401`/`403`/`404` handling, and copy-only fallback after `>= 3` consecutive network failures), and best-effort `fetch(..., { keepalive: true })` `pagehide` release.
   - Same-user `F5` reload (`owner_uid` + `tab_id` match) rotates `lock_token` so delayed `pagehide` release requests carrying an old token cannot delete the reloaded tab's active lock.
   - Second tabs (`sameUserOtherTab: true`) and other users (`423 Locked`) automatically enter `View-only (Locked by ...)` mode while still rendering the drawing read-only. For writable same-user sessions (`sameUserOtherTab: true`), `#ocs-takeover-btn` (**Take over editing**) allows sending `force: true` to `LockController::acquire()` (strictly restricted to matching `owner_uid`; cross-user `force: true` still returns `423`) and reloading the authoritative server bytes via `fetchDrawing()`; `heartbeat()` also includes `sameUserOtherTab` so displaced tabs see the prompt.
   - `handlePageShow()` handles browser bfcache (`pagehide` -> `pageshow`) restoration by inspecting server ETag/size and attempting transparent re-acquire when unchanged, or failing closed to copy-only / read-only mode on contention or drift; `executeSerializedSave` likewise checks for missing/expired locks (`missingLock`) and falls back to copy-only saving rather than overwriting unguarded.
   - **Nextcloud 31 Runtime Fix:** Initial testing revealed `OC\DB\ResultAdapter` implements `fetch()` rather than Doctrine DBAL's `fetchAssociative()`; updated `LockService::fetchRow()` (`lib/Service/LockService.php:183`).
4. **Files `+ New -> New DXF drawing` ([files-action.js](file:///home/surfcu/ocs-next/src/files-action.js), [files-action.css](file:///home/surfcu/ocs-next/css/files-action.css), [LoadAdditionalScriptsListener.php](file:///home/surfcu/ocs-next/lib/Listener/LoadAdditionalScriptsListener.php), [EditorController.php](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php), [blank.dxf](file:///home/surfcu/ocs-next/resources/blank.dxf)):**
   - Checks `Permission.CREATE` in Nextcloud Files and opens a Collabora-style Nextcloud-themed `.ocs-new-dialog` modal (styled via `Util::addStyle` CSS, complying with `style-src 'self'`) pre-filled with `getUniqueName('Untitled.dxf', existingNames)` and stem selected.
   - Validates filenames client-side (`validateFilename`, slashes/control chars, `.dwg` rejection, case-insensitive duplicate detection) and only `POST`s `{ dir, name }` with CSRF `requesttoken` to `/apps/opencadstudio/new` after clicking **Create**, redirecting to `/apps/opencadstudio/edit/{fileId}` on `201` or keeping the modal open with inline error on `409 Conflict` / validation errors.
   - Hardened `EditorController::createNew()` validates explicit `name` (strips/trims, rejects empty/`.`/`..`/slashes/control chars/`.dwg` with `400`, appends `.dxf` if omitted, returns `409` JSON on conflict while preserving auto-numbered `Untitled.dxf` -> `Untitled (50).dxf` fallback when `name` is omitted) and enforces `400`/`403`/`404`/`503`/`507`/`500` JSON errors.

---

## 3. Pre-Phase-2 Opus Review Items (1–7) Resolution

All seven non-blocking recommendations in [PRE_PHASE_2_OPUS_REVIEW.md](file:///home/surfcu/ocs-next/docs/PRE_PHASE_2_OPUS_REVIEW.md) were addressed:

1. **Serialized Host Save Queue:** Added `saveQueueRunning` / `pendingSaveBatch` + `saveRequestPending` in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) so overlapping `Ctrl+S` / Save triggers coalesce and run one WebDAV `PUT` at a time while keeping `postToFrame('ocs:request-save')` without `format`.
2. **Copy Target Adoption:** Added `adoptCopyTarget()` in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) switching `activeRelativePath`, `activeFileName`, `currentEtag`, `activeFileId`, `#ocs-filename`, browser URL (`history.replaceState`), and lock ownership onto the saved copy so subsequent Saves update the copy in-place.
3. **Standalone Artifact Pruning:** [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh) (`--install-app`) strips `index.html`, `ocs-control.js`, `sw.js`, `app.webmanifest`, and `fonts/generate.sh` from `public/wasm/`.
4. **Worker Cache-Busting & `no-cache`:** [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) overrides `Cache-Control: no-cache` on `ocs-parse-worker.js`, `worker_pkg/ocs_web_worker.js`, and `worker_pkg/ocs_web_worker_bg.wasm` (while `asset-manifest.json` returns `404` under Nextcloud's root `.htaccess` rewrite); [frame-boot.js](file:///home/surfcu/ocs-next/src/frame-boot.js) appends `?b=<workerVersion>` (`dc6a2c200308`) in `OcsPatchedWorker`.
5. **Deterministic Manifest Pairing:** [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh) writes `public/wasm/asset-manifest.json` parsed from `dist/index.html`, and `EditorController::resolveWasmBundle()` pairs the hashed JS/WASM assets from the manifest and fails closed if ambiguous files exist without a manifest.
6. **`.dwg` Safeguard & `files_versions` Gate:** Kept `#ocs-save-as-copy` checked and disabled for original `.dwg` opens and added SabreDAV `files_versions` restore verification to [verify-phase2.sh](file:///home/surfcu/ocs-next/scripts/verify-phase2.sh).
7. **PHP 8 Attributes, MIME Docs & Nginx Config:** Converted controller annotations to `#[NoAdminRequired]` and `#[NoCSRFRequired]` attributes, documented `occ maintenance:mimetype:update-js` / `update-db` in [RegisterMimeTypes.php](file:///home/surfcu/ocs-next/lib/Migration/RegisterMimeTypes.php) and [README.md](file:///home/surfcu/ocs-next/README.md), and added Nginx parity rules below and in `README.md`.

---

## 4. Automated Verification Results (`./scripts/verify-phase2.sh`)

Verified against live Nextcloud `31.0.14.1` (`http://127.0.0.1:8088`, provisioned via [dev-nextcloud.sh](file:///home/surfcu/ocs-next/scripts/dev-nextcloud.sh)):

- **Phase 1 Baseline (`verify-phase1.sh`):** WASM `Content-Type: application/wasm`, `Content-Encoding: gzip`, `Cache-Control: public, max-age=31536000, immutable`; `application/acad` & `application/dxf` MIME registration; unauthenticated `/frame` `401`; `'wasm-unsafe-eval'` isolated to `/frame`; `readme.pdf` rejected; `disableWebgl2=1` forwarded; `viewer` share (`permissions=1`) served with `data-can-write="0"` / `data-view-only="1"`.
- **Bundle & Worker Caching:** Pruned `index.html`, `ocs-control.js`, `sw.js`, `app.webmanifest` and `asset-manifest.json` all return `404`; `ocs-parse-worker.js`, `worker_pkg/ocs_web_worker.js`, `worker_pkg/ocs_web_worker_bg.wasm` serve `200` with `Cache-Control: no-cache`; unhashed `js/files-action.js?v=cachecheck` and `css/files-action.css?v=cachecheck` serve `200` with `Cache-Control: no-cache` (without `immutable`) and active `ocs-new-dialog` / `ocs-new-backdrop` markup; `/apps/files/` links both `files-action.css` and `files-action.js` with the bumped `?v=` cache-buster; `/frame` exposes `data-worker-ver="dc6a2c200308"`.
- **Locks (`LockController` / `LockService`):** Missing CSRF rejected (`412`); read-only `viewer` lock acquire rejected (`403`); SSR editor HTML includes `#ocs-takeover-btn`; same-tab reload rotated `lock_token` and blocked stale `pagehide` release while `heartbeat` succeeded with the new token; second tab rejected (`423`, `sameUserOtherTab=true`); cross-user `editor2` rejected (`423`, including with `force=true`) with SSR `data-view-only="1"` and non-empty `data-locked-by`; same-user `force=true` takeover succeeded (`200`, rotating to `TOKEN_3`) while displaced heartbeat returned `423` with `sameUserOtherTab=true`; simulated SQLite TTL expiry caused `409` heartbeat and clean lock takeover/release.
- **`POST /apps/opencadstudio/new`:** Created explicit `floorplan.dxf` from `name: "floorplan"` matching `resources/blank.dxf`, returned `409` JSON on duplicate `floorplan.dxf`, rejected `../evil`, `drawing.dwg`, empty `""`, and `/../../etc` traversal (`400` JSON), preserved auto-numbered `Untitled.dxf` / `Untitled (2).dxf` fallback when `name` is omitted, and returned `403` on read-only folders.
- **WebDAV `If-Match` & `files_versions` Recovery:** Conditional `If-Match` `PUT` succeeded (`200`/`204`), stale ETag `PUT` returned `412 Precondition Failed`, and SabreDAV `MOVE` (`Destination: /remote.php/dav/versions/admin/restore/target`) recovered exact original `V1` SHA-256 bytes (`8b65c38d97cd3490d37856ef9697154140c58f9673d490d4dc74a9876b49f931`).
- **Compiled Frontend Host + WASM Worker Integration ([verify-frontend-host.mjs](file:///home/surfcu/ocs-next/scripts/verify-frontend-host.mjs)):**
  - `Test A`: `js/frame-boot.js` rewrote `./ocs-parse-worker.js` to `?b=dc6a2c200308` and rewrote `locale-labels.json` to `/index.php/apps/opencadstudio/meta/locale-labels.json`.
  - `Test B`: Compiled `js/files-action.js` opened the `.ocs-new-backdrop` dialog with `Untitled (1).dxf` stem selected and zero inline `style` attributes, dismissed cleanly on Cancel without requests, blocked client duplicate/invalid filenames, created `CAD/_verify_host_new/site-layout.dxf` (`122,500` B) via **Create** (`POST { dir, name: 'site-layout.dxf' }`), handled server `409 Conflict` inline and Escape dismiss, and parsed the created DXF cleanly in `ocs_web_worker.js` (`parse_document`, bincode `PROTOCOL_VERSION=5` `Ok`).
  - `Test C`: `js/editor-host.js` initialized editable session on `viewport_associations.dxf`, serialized overlapping saves cleanly without spurious `412`, updated ETag, and kept `beforeunload` blocked until `ocs:dirty { dirty: false }` arrived.
  - `Test D`: Cross-user `editor2` opened `readOnly: true` (`View-only (Locked by admin)`) with `#ocs-takeover-btn` hidden; second same-user tab opened `readOnly: true` (`View-only (Locked by another tab)`) with `#ocs-takeover-btn` visible, and clicking **Take over editing** forced takeover and promoted the tab to `Editable` (`readOnly: false`).
  - `Test E`: Sub-second out-of-band size drift was caught by the pre-`PUT` `PROPFIND` `getcontentlength` check before sending wire `PUT`, and a `> 1 s` same-size server mutation triggered wire `If-Match` `412` -> `#ocs-conflict-modal` (`Keep editing` preserved `isDirty`; `Save as copy` saved `CAD/viewport_associations (...).dxf`, updated `#ocs-filename`, URL via `history.replaceState`, and lock ownership onto the new file ID), followed by an in-place second `Save` (`Saved`) and `pagehide` keepalive lock release.
  - `Test F`: `page-setups-metric.dwg` forced checked & disabled **Save as copy**, saved `CAD/page-setups-metric (...).dwg`, and left the original `.dwg` SHA-256 unchanged.
  - `Test G`: Simulated browser bfcache `pagehide` -> `pageshow` recovery transparently re-acquired the lock when uncontended (`G1`) and fell back to copy-only / read-only mode when contended by another user (`G2`).

---

## 5. Interactive Browser Scope Note

An attempt to run interactive `webview_browser` verification via the `browser` subagent failed before visiting any origin (`conversation is not open in any Hub window; please open this conversation in a Hub window and try again`; `BROWSER_HOST_FACTS`: `visited_origins: none`), and no standalone Chrome/Chromium/Firefox binary was installed on the host. While all Nextcloud 31 HTTP endpoints, SabreDAV version restore, WASM parser worker, and compiled `js/editor-host.js` / `js/frame-boot.js` state machines are verified end-to-end against the live container, a quick interactive desktop browser click-through of the `+ New -> New DXF drawing` menu item, WebGL2 canvas edit save, and Nextcloud Files `Versions` sidebar UI is recommended when launching `./scripts/dev-nextcloud.sh up` in an active Hub/desktop session.

---

## 6. Nginx Configuration Reference

Deployments behind Nginx should apply the following rules matching [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) (added also to [README.md](file:///home/surfcu/ocs-next/README.md)):

```nginx
location ~ ^/(?:custom_apps|apps)/opencadstudio/public/wasm/asset-manifest\.json$ {
    deny all;
    return 404;
}

location ~ ^/(?:custom_apps|apps)/opencadstudio/public/wasm/OpenCADStudio-[0-9a-f]+(_bg\.wasm|\.js)$ {
    include mime.types;
    types {
        application/wasm wasm;
    }
    gzip on;
    gzip_static on;
    gzip_types application/wasm application/javascript text/javascript;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    try_files $uri =404;
}

location ~ ^/(?:custom_apps|apps)/opencadstudio/public/wasm/(ocs-parse-worker\.js|worker_pkg/.+)$ {
    include mime.types;
    types {
        application/wasm wasm;
    }
    gzip on;
    gzip_static on;
    gzip_types application/wasm application/javascript text/javascript;
    add_header Cache-Control "no-cache" always;
    try_files $uri =404;
}
```
