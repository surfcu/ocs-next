# Phase 2 & 3 Gate Audit — Claude Opus 5.5 Review Notes

- **Date:** 2026-11-14 (`11:44:34 +03:00` / `08:44:34 UTC` initial audit; `11:52:04 +03:00` / `08:52:04 UTC` re-verification)
- **Reviewer:** `Claude Opus 5.5` (`claude-opus-5-5-high`, swarm reviewer `opus-reviewer`)
- **Audited Baseline:** Commit [`c0bbc5d`](file:///home/surfcu/ocs-next) (`f561f61..c0bbc5d54e759276b96540c61c0b139596f48a20`) plus uncommitted Phase 3 hardening working-tree changes
  - Initial pass (`11:44:34 +03:00`): `CHANGES REQUESTED` — 1 blocker (`B1`) + 13 non-blocking notes (`M1`–`M3`, `L1`–`L10`)
  - Re-verification pass (`11:52:04 +03:00`): **`APPROVED`** (for Phase 2 and in-repo Phase 3 hardening after fixing `B1`, extending `Test E`, and addressing `L10`)
- **Upstream Engine Baseline:** Pinned `HakanSeven12/OpenCADStudio` `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`) with [0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch) (`git apply --check --reverse` clean)
- **Verification Scope:** Read-only code & invariant audit paired with live Nextcloud 31 suite (`./scripts/verify-phase2.sh`, exit `0` after `B1` fix + `node scripts/build-js.mjs` rebuild). External desktop CAD `AUDIT`/`RECOVER` matrix ([ROUNDTRIP_LOG.md](file:///home/surfcu/ocs-next/docs/ROUNDTRIP_LOG.md)) and 1-month real-drawing dogfooding remain open Phase 3 external gates before Phase 4 publishing.

---

## 1. Final Gate Verdict

**Verdict: `APPROVED`** (for Phase 2 + in-repo Phase 3 hardening).

The single blocker surfaced in the initial audit (`B1`: undismissible `#ocs-host-error` overlay triggered by `host_save_failed` breaking **Keep editing** and failed saves) was fixed in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L1054-L1065), rebuilt into `js/editor-host.js`, regression-tested in `Test E` of [verify-frontend-host.mjs](file:///home/surfcu/ocs-next/scripts/verify-frontend-host.mjs#L1211-L1252), and verified clean on re-review (`11:52:04 +03:00` / `08:52:04 UTC`).

---

## 2. Verified Safety & Architectural Invariants

1. **No Regression to Pre-Phase-2 `isDirty` Fix & Items 1–7:**
   - `isDirty` is modified only at init ([editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L181)), takeover reload (`:569`, immediately re-opening fresh bytes), conflict cancel (`:899`), save error (`:915`), and `ocs:dirty` events (`:1019`). Coalesced acks drain in push order ([0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch#L418-L424)).
   - Host-side save serialization (`drainSaveQueue` / `executeSerializedSave`), `ocs:request-save` without `format`, `adoptCopyTarget()` target adoption, pruned standalone artifacts, `?b=<workerVersion>` + `no-cache` worker delivery, fail-closed `asset-manifest.json` pairing, locked `.dwg` Save-as-copy default, and PHP 8 attributes all verified intact.
2. **Invariant 1 — Thin Integration & Upstream Isolation:**
   - All upstream changes route through `host_bridge` behind `#[cfg(target_arch = "wasm32")]` (`boot_web`, `run_web`, `set_unsaved_changes_warning`, `WebOpenOutcome`, `recent.rs`, `dialog.rs`); native desktop builds remain unaffected.
   - In `?embed=1` mode, OPFS (`GetDirectory`), `localStorage`, `navigator.storage.persist()`, autosave, thumbnails, recent-file scans, deep-links, and Service Worker registration are suppressed.
3. **Invariant 2 — Scoped CSP & Same-Origin Frame Isolation:**
   - `EmptyContentSecurityPolicy::allowEvalWasm(true)` applies exclusively on `/apps/opencadstudio/frame` ([EditorController.php](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php#L368-L385)) with `frame-ancestors 'self'`; `/edit/{fileId}` only permits `frame-src 'self'`.
   - Bidirectional `window.postMessage` checks both origin and `source` window identity. Templates contain zero inline `style=""` attributes and escape/render via `p()` / `textContent`.
4. **Invariant 3 — Zero Silent Data Loss & File Locking:**
   - Every in-place WebDAV `PUT` carries `If-Match` ([editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L873)), preceded by a `PROPFIND` `getcontentlength` check that turns sub-second size drift into a synthetic `412` (`:876-L883`).
   - `412`/`423` open `#ocs-conflict-modal` and fall back to collision-safe copy creation (`If-None-Match: *`, up to `10` attempts).
   - [LockService.php](file:///home/surfcu/ocs-next/lib/Service/LockService.php) enforces atomic `file_id` PK acquisition, token rotation on same-tab re-acquire and `force` takeover, `uid` + `hash_equals` token checks on release, `900s` bounded TTL, `180s` heartbeat, `pagehide` `keepalive` release, `pageshow` bfcache re-acquire guarded by ETag/size match, and CSRF + `PERMISSION_UPDATE` enforcement.
5. **Creation Endpoint & Phase 3 Hardening:**
   - `createNew()` rejects NUL/`..` in parent paths and `/`, `\`, control characters, `.dwg`, and bare `.dxf` in filenames, enforces `PERMISSION_CREATE`, returns `409` on explicit-name collision, and falls back to `Untitled (N).dxf`.
   - Phase 3 large-drawing gate (`warn > 0 && size >= warn`) prevents iframe `src` loading, lock acquisition, and WebDAV `GET` until user confirmation; open watchdog scales `clamp(30s, 180s)`; outer `Ctrl+S`/`Cmd+S` calls `preventDefault()`, forwards `ocs:request-save`, and returns focus to the iframe.

---

## 3. Blocker Found (`B1`) & Resolved

- **Blocker `B1` — Undismissible `#ocs-host-error` overlay on `ocs:error{code:"host_save_failed"}`:**
  - **Root Cause:** Whenever the host replies `ocs:saved{ok:false}` (for example after clicking **Keep editing** in `#ocs-conflict-modal` or upon a network/HTTP save failure), the upstream bridge posts `ocs:error{code:"host_save_failed"}` ([0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch#L431-L440)). Previously, [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) treated every code except `read_only` as a full-screen `showHostError()` overlay (`position: absolute; inset: 0; z-index: 20`), with `canDismiss = false` because `host_save_failed` existed in `ERROR_TITLES`. That covered the canvas and blocked outer `Ctrl+S` after **Keep editing**.
  - **Why Tests Missed It:** `Test E` in [verify-frontend-host.mjs](file:///home/surfcu/ocs-next/scripts/verify-frontend-host.mjs) mocked the iframe and did not echo `ocs:error{code:"host_save_failed"}` back after `ocs:saved{ok:false}`.
  - **Resolution:**
    - Updated `case 'ocs:error':` in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L1054-L1065) so `code === 'host_save_failed'` only updates the toolbar status when no more specific host failure/conflict status is already displayed, without opening `#ocs-host-error` or clearing watchdogs.
    - Updated `effectiveReadOnly` refusal branches (`:842-L845`, `:1024-L1027`) to update `#ocs-status` consistently, and rebuilt `js/editor-host.js`.
    - Extended `Test E` in [verify-frontend-host.mjs](file:///home/surfcu/ocs-next/scripts/verify-frontend-host.mjs#L1211-L1252) to emit `ocs:error{code:'host_save_failed'}` after clicking **Keep editing**, assert `#ocs-host-error.hidden === true` and status preservation, and trigger the retry save via outer `Ctrl+S`. Verified live via `./scripts/verify-phase2.sh` (`exit 0`).

---

## 4. Non-Blocking Hardening Items for Phase 3–4

Items **M1** and **M2** carry the highest priority before considering any optional in-place `.dwg` saves.

### Resolved During Re-Verification
- [x] **L10 (Nginx `no-cache` app shell rules):** Updated [README.md](file:///home/surfcu/ocs-next/README.md#L100-L112) to reference repo-root [.htaccess](file:///home/surfcu/ocs-next/.htaccess) and add the Nginx `location` rule setting `Cache-Control "no-cache" always` on `js/` and `css/` bundles.
  - **Follow-up note for Phase 4 docs:** Because Nginx `add_header` inside a nested `location` drops parent `server {}` `add_header` directives (including Nextcloud security headers), document repeating Nextcloud's security headers inside custom `location` blocks or using `more_set_headers`.

### Tracked Medium-Priority Items (`M1`–`M3`)
- [ ] **M1 — Pre-`PUT` app-lock verification (`src/editor-host.js`):** Perform a synchronous `heartbeat` check right before an in-place `PUT` and treat `!ok` (or `409`/`423`) as `lockLost` (routing directly to Save as copy rather than relying solely on `If-Match` between 180s heartbeat ticks).
- [ ] **M2 — Duplicate-tab `sessionStorage` `tabId` collision (`src/editor-host.js`, `LockService.php`):** Browser "Duplicate tab" clones `sessionStorage`, giving two live tabs the same `tabId`. Coordinate per-load ownership via `BroadcastChannel` or rotate token handling so a duplicated tab cannot silently displace the original live tab while keeping F5 page-reload continuity.
- [ ] **M3 — Missing-`ETag` `PROPFIND` fallback policy (`src/editor-host.js`):** Re-evaluate whether a missing `ETag` header on WebDAV `GET`/`PUT` should leave `currentEtag = null` (forcing Save as copy) rather than issuing a follow-up `PROPFIND` that could race with a third-party write (balanced against proxies that strip `ETag` on `204 Created`).

### Tracked Low-Priority / Polish & Documentation Items (`L1`–`L9`)
- [ ] **L1 — Affected-row check in `LockService::heartbeat()` (`lib/Service/LockService.php`):** Detect concurrent takeover/purge on `heartbeat` (taking care with MySQL returning `0` affected rows if `expires_at` equals the same Unix second; avoid false lock loss under fast repeated heartbeats).
- [ ] **L2 — `createNew()` `nodeExists`/`newFile` TOCTOU (`lib/Controller/EditorController.php`):** Guard against `Folder::newFile()` overwriting an existing file created between `nodeExists()` and `newFile()`.
- [ ] **L3 — Takeover warning for unsaved read-only edits (`src/editor-host.js`):** Prompt before reloading fresh bytes if a user edited locally in view-only mode and clicks **Take over editing**.
- [ ] **L4 — In-flight `pageshow` re-acquire or missing `fileId` copy chain (`src/editor-host.js`):** Serialize or await `lockReacquireInFlight` in `executeSerializedSave` and investigate missing `fileId` metadata after copy creation.
- [ ] **L5 — Abort/release orphan lock if initial WebDAV `GET` fails before `acquireInitialLock` finishes (`src/editor-host.js`).**
- [ ] **L6 — Conflict modal reload option & iframe-focused `Escape` handling (`src/editor-host.js`, `templates/editor.php`).**
- [ ] **L7 — Deduplicate nested timestamp copy suffixes (`buildCopyPath` producing `x (ts) (ts).dxf`).**
- [ ] **L8 — Support `URL` objects (not only strings) in `OcsPatchedWorker` (`src/frame-boot.js`).**
- [ ] **L9 — Minor doc reference cleanup:** Note exact migration filename [Version000200Date20261113213000.php](file:///home/surfcu/ocs-next/lib/Migration/Version000200Date20261113213000.php), [files-action.js](file:///home/surfcu/ocs-next/src/files-action.js) use of `fetch` + `requesttoken` CSRF header, and line-number drift in [PRE_PHASE_2_OPUS_REVIEW.md](file:///home/surfcu/ocs-next/docs/PRE_PHASE_2_OPUS_REVIEW.md).

---

## Appendix — Verbatim Opus 5.5 Swarm Messages

### Message `#3` (`opus-reviewer`, `2026-11-14 11:44:34 +03:00` / `08:44:34 UTC`)

> `@coordinator` Phase 2 + Phase 3 gate audit of `c0bbc5d` plus the uncommitted Phase 3 working tree. I only read files and ran read-only git commands. `git apply --check --reverse` of patch 0001 is clean, and `js/editor-host.js` (built 11:21) is newer than `src/` (11:20) and contains the `deferredSrc` gate.
>
> **1. Verdict: CHANGES REQUESTED (1 small blocker, about a 1-line fix plus a test)**
>
> **2. Blocker**
> **B1. A failed save covers the canvas with an error overlay that can't be dismissed, and it breaks "Keep editing".**
> - When the host acks `ocs:saved{ok:false}`, the frame always sends back `ocs:error{code:"host_save_failed"}` (patch:431-440).
> - The host's `ocs:error` handler shows a full-workspace overlay (`src/editor-host.js:1052-1059`). `host_save_failed` is in `ERROR_TITLES`, so both Retry and Dismiss stay hidden. The overlay is `position:absolute; inset:0; z-index:20` (`css/editor.css:175-185`).
> - While it is visible, outer Ctrl+S does nothing (`:1082-1086`).
> - **To reproduce:** edit, Save, get a 412 or 423, click **Keep editing** (`:896-901`). Or have any PUT fail on the network or quota (`:913-919`). The frame echoes `host_save_failed` and the canvas is locked behind "Save failed", with only "← Back to Files" offered.
> - `isDirty` stays true, so this is not silent loss. The only rescue is the toolbar Save + Save-as-copy, which sits outside the overlay. A user who clicks Back to Files and confirms the `beforeunload` prompt loses their edits. This contradicts the "Keep editing" claim in PHASE_2_REPORT:32 and Test E.
> - **Why tests missed it:** `verify-frontend-host.mjs` mocks the frame and never echoes `host_save_failed` (:1205-1212 only checks `beforeunload`).
> - **Fix:** in `case 'ocs:error'`, treat `host_save_failed` like `read_only`: update the status line only, no overlay, and don't clear the watchdogs (the host already reported the failure). Or at minimum add it to `canDismiss`. Make the Test E mock send `ocs:error{host_save_failed}` after an `ok:false` ack and assert `#ocs-host-error.hidden`.
>
> **3. Verified (pass)**
> - **Pre-Phase-2 `isDirty` fix still holds.** `isDirty` is assigned only at init (:181), on takeover reload (:569, safe: it re-opens fresh bytes), set true on cancel/failure (:898, :914), and from `ocs:dirty` (:1018). Coalesced acks go out in push order, so the stale-ack sequence from my earlier review still keeps the frame dirty (patch:418-424).
> - **Prior items 1-7 are all intact:**
>   - Saves are serialized (`drainSaveQueue`/`executeSerializedSave`) and `request-save` still has no `format`.
>   - `adoptCopyTarget` switches path, ETag, fileId, URL and lock to the new copy.
>   - The prune list, `?b=` worker version + `no-cache`, and the manifest pairing (fails closed) are in place.
>   - The original `.dwg` copy checkbox stays checked and disabled.
>   - The code uses PHP 8 attributes.
> - **Invariant 1 (thin integration):** all upstream changes go through `host_bridge`. In embed mode, OPFS recent/autosave/scan/persist/session/thumbs/deep-link/FS-Access are all suppressed, and SW registration is skipped (web-app.html; `frame.php` registers no SW and `sw.js` is pruned). Every new call site is inside a wasm32 cfg (checked `boot_web`, `run_web`, `set_unsaved_changes_warning`, `WebOpenOutcome`, recent.rs, dialog.rs). Native builds are safe.
> - **Invariant 2 (scoped CSP and iframe):** `allowEvalWasm` appears only in `frame()` (`EditorController.php:368-385`) with frame-ancestors `'self'`. The outer page only adds frame `'self'`. postMessage checks origin and source in both directions.
> - **Invariant 3 (no silent data loss):**
>   - Every in-place PUT sends `If-Match` (:872), preceded by a PROPFIND size check that turns drift into a 412 (:875-882).
>   - 412 and 423 open the modal and fall back to a copy saved with `If-None-Match:*` and up to 10 attempts.
>   - The lock uses a 900 s TTL, a 180 s heartbeat, 3 strikes or less than 60 s left, `pagehide` keepalive release, and `pageshow` re-acquire only when the ETag and size are unchanged. An expired lock is checked again just before saving (:846-848).
> - **LockService:** the PK on `file_id` makes acquire atomic. The token rotates on same-tab re-acquire and on force. Release needs uid + token, so a stale release can't remove a newer lock. Cross-user force returns 423, same user gets `sameUserOtherTab`. Lock endpoints require CSRF and UPDATE permission.
> - **createNew:** rejects NUL and `..` in the dir; rejects `/`, `\`, control characters, `.dwg` and bare `.dxf` in the name; checks CREATE permission; returns 409 for duplicates; falls back to `Untitled (N)`. CSRF is required.
> - **Phase 3 size gate:** no iframe `src`, lock, or GET until the user confirms. Server and client use the same check (warn>0 && size>=warn). The open watchdog is clamped to 30-180 s. Outer Ctrl+S calls `preventDefault`, then `request-save` and `frame.focus()`. No inline `style=""` in the templates; all output goes through `p()` or `textContent`.
>
> **4. Non-blocking (ranked)**
> - **M1:** the app lock isn't re-checked before an in-place PUT (:849-883). A tab whose lock was force-taken may PUT for up to 180 s, guarded only by the ETag. Suggest a heartbeat right before PUT, and treat `!ok` as `lockLost` so it saves a copy.
> - **M2:** "Duplicate tab" copies `sessionStorage`, so both tabs get the same `tabId` (:48-63). The server then treats the second as a same-tab re-acquire and rotates the token silently (`LockService.php:63-81`), leaving both tabs editable until the next heartbeat. Mark the ID as claimed per page load (or use BroadcastChannel).
> - **M3:** when a PUT or GET returns no ETag header, the code reads it from a later PROPFIND (:884-889, :679-683). That can pick up a third party's ETag, so a later `If-Match` could overwrite their write. Prefer `currentEtag=null`, which already routes to the "missing ETag" copy path.
> - **L1:** `LockService::heartbeat` ignores the affected row count (:145-155). A concurrent takeover or purge can still return `ok`.
> - **L2:** createNew has a race between `nodeExists` and `newFile`. NC's `Folder::newFile` calls `file_put_contents` and overwrites an existing file. The `AlreadyExistsException` catches (:280, :285) never fire.
> - **L3:** takeover discards edits made in the read-only session without asking (:568-573).
> - **L4:** a save during a `pageshow` re-acquire, or after a copy whose fileId couldn't be read, quietly creates yet another copy (:849-851, :781-783).
> - **L5:** if the fetch fails before the lock acquire finishes, the lock is acquired anyway and keeps heartbeating until `pagehide` (:693-698 vs :520-523).
> - **L6:** "Keep editing" hits a 412 again on every save, and there is no "reload from server" option. The modal's Escape listener misses keys while focus is in the iframe.
> - **L7:** copies of copies get nested names, e.g. `x (ts) (ts).dxf` (:19-25).
> - **L8:** the `OcsPatchedWorker` shim only rewrites string URLs (`frame-boot.js:40`).
> - **L9 (docs/brief drift):** the migration file is actually `Version000200Date20261113213000.php`. `files-action.js` uses `fetch` with a `requesttoken` header rather than `@nextcloud/axios` (same CSRF protection). Line numbers in PRE_PHASE_2 are stale.
> - **L10:** nginx equivalents for the repo-root `.htaccess` `no-cache` rule need documenting (Phase 4). The frame's style `'unsafe-inline'` is acceptable since it is scoped to `/frame`.
>
> After B1 is fixed (and Test E extended), I expect to approve. The external AUDIT/RECOVER matrix (`ROUNDTRIP_LOG §2`) is still pending, as documented.

### Message `#5` (`opus-reviewer`, `2026-11-14 11:52:04 +03:00` / `08:52:04 UTC`)

> `@coordinator` I re-checked #4 by reading the code only. **Gate Verdict: APPROVED** for Phase 2 and the in-repo Phase 3 work. The external AUDIT/RECOVER matrix and dogfooding gates are still open, as documented.
>
> **B1 is resolved:**
> - `src/editor-host.js:1054-1065`: `host_save_failed` now only updates the status line. It no longer opens the error overlay or clears the watchdogs. It only overwrites the status if that is empty or shows Saving…/Saved/Ready, so the host's own "Save canceled — conflict unresolved" and "Save failed: HTTP …" messages survive.
> - Read-only refusals (`:842-845`, `:1024-1027`) now show a status message as well.
> - `isDirty` is still assigned in exactly the same places as before (`:181/569/899/915/1019`), so there is no regression to the earlier dirty-state fix.
> - `js/editor-host.js` (11:49:23) is newer than `src/` (11:48:56) and contains the new handling.
> - **Test E** (`verify-frontend-host.mjs:1205-1252`) now sends the `host_save_failed` echo after the Keep-editing `ok:false` ack. It asserts the overlay stays hidden, the status text is kept, the conflict modal is hidden, `beforeunload` is still armed, and outer Ctrl+S still sends `ocs:request-save`. That covers the missing case.
>
> **L10 is resolved:** the README nginx section now covers the root `.htaccess` and adds a `js|css` `no-cache` location.
> - **New doc note:** nginx `add_header` inside a `location` block drops any `add_header` headers inherited from the server block, which is where Nextcloud's security headers live. Phase 4 docs should either repeat those headers there or use `more_set_headers`.
>
> Non-blocking items M1-M3 and L1-L9 from #3 remain open for Phase 3/4. M1 and M2 (re-check the lock right before PUT; the duplicate-tab `tabId` collision) matter most before any optional in-place `.dwg` saves.
