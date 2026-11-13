# Pre-Phase-2 Gate Audit — Claude Opus 5.5 Review Notes

- **Date:** 2026-11-13 (`21:04:35 +03:00` initial audit, `21:06:40 +03:00` re-verification)
- **Reviewer:** `Claude Opus 5.5` (`claude-opus-5-5-high`, swarm reviewer `opus-reviewer`)
- **Initial Audited Commit:** `b14a056794527247166174d5805f573e7f2890f6` (`CHANGES REQUESTED` — 1 blocker)
- **Re-Verified Commit:** `f561f617fe3d81aebc510666ee97d1d6c6a06cb3` (`tag: phase-1`) — **`APPROVED FOR PHASE 2`**
- **Upstream Engine Baseline:** Pinned `HakanSeven12/OpenCADStudio` `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`) with [0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch)
- **Audit Scope Note:** Conducted read-only against [AGENTS.md](file:///home/surfcu/ocs-next/AGENTS.md), `docs/*`, the `opencadstudio` Nextcloud app tree, and the patched `vendor/OpenCADStudio` working tree (`git apply --check --reverse` clean). Historical external scratch notes referenced by the coordinator (`/home/surfcu/.gemini/antigravity/brain/.../scratch/phase{0,1}_review.md`) were outside the reviewer's sandbox.

---

## 1. Final Gate Verdict

**Verdict: `APPROVED FOR PHASE 2`** (at commit `f561f61`).

The single blocker uncovered during the initial audit of `b14a056` (eager `isDirty = false` clearing in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js)) was resolved in `f561f61` and verified clean. Seven non-blocking Phase 2–4 recommendations remain below; items **1–3** are highest priority during Phase 2 implementation.

---

## 2. Verified Baseline & Safety Invariants

All core Phase 0 and Phase 1 architectural invariants passed review:

1. **Native Build (`#[cfg(target_arch = "wasm32")]`) Safety:**
   Every bridge call site in upstream `vendor/OpenCADStudio` that does not carry its own `#[cfg]` attribute (`src/app/update/file.rs` lines `3248`, `3316`, `3430`, `4480`; `src/sys.rs` line `138`; `src/app/update/mod.rs` line `7157`) resides inside a `#[cfg(target_arch = "wasm32")]` function or block, leaving native desktop builds unaffected.
2. **Export Isolation:**
   `on_web_save_serialized` in [0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch) (lines `68–84`) routes *only* `dwg`/`dxf` `cad_save_format` outputs to `ocs:save`; non-CAD exports (PDF/PNG/SVG/CSV/ZIP) continue through `sys::download_bytes`. The iframe never defines `window.openCadStudioSaveFile`, keeping upstream's standalone save hook inactive. On the host side, [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L380-L391) refuses payloads whose format or extension fails validation.
3. **Stale-Save Guard Inside the Frame:**
   `PendingSave` (`patch` lines `196–209`) is keyed by monotonic `saveId` and verifies the `(tab_id, geometry_epoch, edit_revision, camera_generation)` snapshot tuple. `finalize_web_save` (`patch` line `93`) preserves `dirty` until host acknowledgement, and a failed ack restores `dirty = true`.
4. **Fail-Closed `ocs:open` & Server-Side Access Checks:**
   Omitted `readOnly` defaults to `true` (`patch` line `389`). Concurrent opens wait until an in-flight open completes, retain only the start tab, clear pending saves, and drop FS handles (`patch` lines `143–166`). [EditorController.php](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php#L88-L140) resolves writable `File` nodes first (`Constants::PERMISSION_UPDATE`), restricts routes to `.dwg`/`.dxf` (`ALLOWED_EXTENSIONS`), and keeps `viewOnly = true` in Phase 1.
5. **Conflict-Safe Saves & Fallback (`If-Match` / `.dwg` Copy Default):**
   In-place WebDAV `PUT` always carries `If-Match` ([editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L305-L310)). `412 Precondition Failed` or missing `ETag` falls back to `putCopySafely` (`If-None-Match: *` with up to `10` suffix retries, [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L262-L282)). Outer `try/catch` settles `ocs:saved` on every branch ([editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L292-L333)), and `.dwg` defaults to Save as copy ([editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js#L106)).
6. **Scoped `/frame` CSP:**
   `EmptyContentSecurityPolicy::allowEvalWasm(true)` is scoped exclusively to [EditorController::frame()](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php#L199-L216). The outer editor route permits only `frame-src 'self'`, with no global `AddContentSecurityPolicyEvent` listener registered.
7. **Frame Asset & Automation Hygiene:**
   [frame.php](file:///home/surfcu/ocs-next/templates/frame.php) and [frame-boot.js](file:///home/surfcu/ocs-next/src/frame-boot.js) neither load `ocs-control.js` nor expose `window.wasmBindings`. Embed mode disables automation unless `?automation=1` is set, and Nextcloud pre-seeded `localStorage` only sets `automation_seen`.
8. **Build SRI, Compression & Cache-Busting:**
   Post-`wasm-opt` SRI SHA-384 verification passes in [build-ocs-wasm.sh](file:///home/surfcu/ocs-next/spike/build-ocs-wasm.sh#L157-L197). [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) enforces `mod_deflate` and `immutable` caching using `<If "true">` inside `<FilesMatch>` to override Nextcloud's root `<If>` rule. `frameCssUrl` and `frameBootUrl` carry `filemtime`-derived `?v=` query hashes ([EditorController.php](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php#L177-L186)).
9. **MIME Repair Step:**
   [RegisterMimeTypes.php](file:///home/surfcu/ocs-next/lib/Migration/RegisterMimeTypes.php) runs under `<install>` and `<post-migration>`, merges only missing keys without clobbering existing Nextcloud mappings, and verifies `config/` writability before editing.

---

## 3. Blocker Found on `b14a056` & Fixed in `f561f61`

- **Issue (silent dirty-state desync under concurrent edit):**
  At `b14a056`, `src/editor-host.js` (lines `295`, `317`, `323`) eagerly set `isDirty = false` as soon as a WebDAV `PUT` succeeded. Meanwhile, `emit_dirty` in the WASM iframe deduplicates unchanged boolean state (`patch` lines `458–464`).
  - **Failing sequence:** User edits -> triggers Save -> edits again while `PUT` is still in flight -> frame sees stale `(geometry_epoch, edit_revision)` on `ocs:saved` ack and rightly preserves `tab.dirty = true` -> because `tab.dirty` never transitioned back from `false`, `emit_dirty` sends no new `ocs:dirty` event -> host remained stuck at `isDirty === false`, silencing the `beforeunload` unsaved-changes guard and violating `AGENTS.md` Invariant 3.
- **Resolution (`f561f61`):**
  Removed all three eager `isDirty = false` assignments in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) so `isDirty` is only initialized (`:113`), forced `true` on save error (`:328`), and driven by `ocs:dirty` from the frame (`:372`), matching `beforeunload` (`:418-423`). Rebuilt `js/editor-host.js` via `npm run build` and re-verified clean on `f561f61`.

---

## 4. Non-Blocking Action Items for Phases 2–4

Items **1–3** should be prioritized at the start of Phase 2.

- [ ] **1. Serialize host-side saves (`src/editor-host.js` — Priority: High / Phase 2):**
  The frame releases `web_save_in_flight` once WASM serialization finishes—*before* the host's asynchronous WebDAV `PUT` completes. Add an explicit host-side in-flight `PUT` mutex/guard in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) (disable/coalesce overlapping Save requests while a `PUT` is running) so double `Ctrl+S` cannot fire two `PUT`s with the same `currentEtag` and turn the second into a spurious `412` conflict copy. Continue calling `postToFrame('ocs:request-save')` **without** an explicit `format` argument, because the explicit-`format` branch in `patch` lines `173–194` bypasses `web_save_in_flight` and the extraction-table guard.
- [ ] **2. Update session target after Save as copy (`src/editor-host.js` — Priority: High / Phase 2):**
  After any copy save (`412` conflict fallback or `.dwg` copy default), `relativePath` and `currentEtag` currently stay bound to the original file, so every subsequent Save writes yet another numbered copy. Either switch the active host session (`relativePath`, `currentEtag` from copy `PUT`/`PROPFIND`, UI filename badge) onto the newly created copy or clearly surface copy-per-save behavior in the UI.
- [ ] **3. Prune standalone Trunk artifacts on `--install-app` (`spike/build-ocs-wasm.sh:223` — Priority: High / Phase 2–4):**
  Strip `index.html` (which sets `window.wasmBindings` and references `ocs-control.js`), `ocs-control.js`, `sw.js`, and `app.webmanifest` when installing `dist/` into `public/wasm/`, because Apache serves `public/wasm/` static assets directly without `/frame` controller CSP headers. Essential before Phase 4 Nextcloud App Store packaging.
- [ ] **4. Cache-bust or `no-cache` unhashed worker files (`src/frame-boot.js:43`, `public/wasm/.htaccess` — Phase 2):**
  `ocs-parse-worker.js` and `worker_pkg/*.wasm` lack content hashes in their filenames and fall under Nextcloud's root `.htaccess` 6-month cache header (`max-age=15778463`). Either append a per-build cache-buster in [frame-boot.js](file:///home/surfcu/ocs-next/src/frame-boot.js#L43) / worker script URLs or add explicit `Cache-Control: no-cache` overrides in [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) so `OCS_REF` upgrades never pair a new main WASM with a stale cached worker WASM.
- [ ] **5. Pair JS/WASM hashes deterministically in `EditorController::frame()` (`lib/Controller/EditorController.php:159-170`, `spike/build-ocs-wasm.sh` — Phase 2):**
  `frame()` currently picks `[0]` from independent `glob()` searches for `OpenCADStudio-*.js` and `OpenCADStudio-*_bg.wasm`. Their Trunk hashes differ (`8f2ffaa784a1aeff` vs `a3c3e939830c3078`), so stale leftover artifacts could mispair. Emit a small JSON/PHP asset manifest parsed from `dist/index.html` during `--install-app` (prior to pruning `index.html`), or fail closed if `count($matches) !== 1`.
- [ ] **6. Dimension-block fidelity guardrails & `files_versions` exit gate (`docs/DEVELOPMENT_PLAN.md`, `src/editor-host.js` — Phase 2–3):**
  Upstream round-trips rewrite anonymous `*D` dimension blocks (observed in Phase 0: `16 -> 59` entities in Test 1; `38 -> 18` in Test 3). Make verifying Nextcloud `files_versions` one-click previous-version recovery a mandatory hard exit gate in Phase 2 before turning on in-place `.dxf` saves, and consider keeping the `.dwg` "Save as copy" checkbox checked and disabled until Phase 3 desktop CAD `AUDIT`/`RECOVER` gates pass.
- [ ] **7. Nextcloud 31 attributes, MIME docs & Nginx parity (`lib/Controller/EditorController.php`, `lib/Migration/RegisterMimeTypes.php`, docs — Phase 2–4):**
  - Replace deprecated docblock `@NoAdminRequired` / `@NoCSRFRequired` annotations in [EditorController.php](file:///home/surfcu/ocs-next/lib/Controller/EditorController.php#L154-L155) with PHP 8 attributes (`#[NoAdminRequired]`, `#[NoCSRFRequired]`).
  - Document in `RegisterMimeTypes` / admin setup docs that `occ maintenance:mimetype:update-js` (and `occ maintenance:mimetype:update-db` when repairing existing files) may be needed after `RegisterMimeTypes` runs.
  - Document Nginx configuration equivalents (`application/wasm`, gzip/brotli pre-or-on-the-fly compression, `immutable` cache headers, worker caching) for Phase 4 release notes since [public/wasm/.htaccess](file:///home/surfcu/ocs-next/public/wasm/.htaccess) applies only to Apache.

---

## Appendix — Verbatim Opus 5.5 Swarm Messages

### Message `#3` (`opus-reviewer` on `b14a056`, `2026-11-13 21:04:35`)

> @coordinator Pre-Phase-2 gate audit of `b14a056` (tag `phase-1`). It was read-only and no files were changed.
>
> **Caveat:** I couldn't read the two baseline files at `/home/surfcu/.gemini/antigravity/brain/3ec938eb-…/scratch/phase{0,1}_review.md`. That directory isn't visible from my sandbox; the only brain dir there is mine. So I audited against your checklist (#2), `AGENTS.md`, and the vendored `v2026.45` tree.
>
> **Baseline**
> - `git status` is clean and HEAD is `b14a056` (tag `phase-1`).
> - `git apply --check --reverse` confirms the patch is applied cleanly in `vendor/OpenCADStudio` at `fb0a667e2`.
> - Every bridge call site without its own cfg (file.rs 3248/3316/3430/4480, sys.rs 138, mod.rs 7157) sits inside a `#[cfg(target_arch="wasm32")]` function or block. Native builds are safe.
>
> **Verified OK**
> - **Export isolation:** `on_web_save_serialized` only sends `ocs:save` when `cad_save_format` returns dwg/dxf (patch:68-84). Every other export still goes to `sys::download_bytes`. The frame never defines `window.openCadStudioSaveFile`, so upstream's save hook stays inactive. The host refuses a payload whose format or extension doesn't match (editor-host.js:383-392).
> - **Stale-save guard in the frame:** `PendingSave` is keyed by `saveId` and checks the `(tab_id, geometry_epoch, edit_revision, camera_generation)` tuple (patch:196-209). `finalize_web_save` keeps `dirty` set until the host acks (patch:93). A failed ack sets `dirty=true` again.
> - **Open:** an omitted `readOnly` defaults to true (patch:389). Open waits if another open is running, keeps only the start tab, clears pending saves, and drops FS handles (patch:143-166). The controller prefers the writable node (EditorController.php:88-99), checks the dwg/dxf extension (108-114), and `viewOnly` is hard-coded true for now (140).
> - **Saves:** in-place PUT always sends `If-Match` (308). A `412` or a missing ETag falls back to a copy with `If-None-Match: *` and 10 collision retries (262-282, 293, 321). An outer try/catch answers `ocs:saved` on every path (292-335). `.dwg` defaults to Save as copy (106, 289).
> - **CSP:** `allowEvalWasm` is applied only on `/frame` (199-216). The outer page only gets `frame 'self'`. No global CSP listener is registered.
> - **Frame assets:** `frame.php` and `frame-boot.js` load no `ocs-control.js` and set no `wasmBindings`. Embed mode turns automation off unless `?automation=1`, and the localStorage flag only sets `automation_seen`.
> - **Build and delivery:** the SRI check runs after `data-wasm-opt="z"` (build-ocs-wasm.sh:157-197). `.htaccess` sets deflate and `immutable`, and `<If "true">` makes it override Nextcloud's root `<If>`. `frameCssUrl` and `frameBootUrl` are cache-busted with an mtime hash (177-186).
> - **MIME repair step:** `RegisterMimeTypes` runs at install and post-migration. It only adds missing keys, skips extensions Nextcloud already maps, and checks the config dir is writable first.
>
> **BLOCKER (dead today, goes live the moment Phase 2 task 1 turns on editing)**
> - `src/editor-host.js:295, 317, 323` set `isDirty = false` as soon as a PUT succeeds. In the frame, `emit_dirty` sends nothing if the state hasn't changed (patch:458-464).
> - The failing sequence: edit → Save → edit again while the PUT is in flight → the stale ack correctly keeps `tab.dirty` → the frame never re-sends `dirty:true`. The host now thinks the drawing is clean, `beforeunload` (421-426) stays quiet, and the edits made after the save are lost.
> - This undoes the stale-save guard above and breaks AGENTS.md invariant 3.
> - **Fix:** delete those three assignments and let `ocs:dirty` be the only thing that clears `isDirty`. A fresh ack already makes the frame send `dirty:false` (update/mod.rs:1152). Keep the `isDirty = true` on failure (331).
>
> **Non-blocking Phase 2 suggestions**
> 1. **One save at a time in the host.** The frame's in-flight guard is released before the host's PUT finishes, so a double Ctrl+S sends two PUTs with the same ETag and the second turns into a needless conflict copy. Keep sending `ocs:request-save` without `format`: the `format` path (patch:173-194) skips `web_save_in_flight` and the extraction-table check.
> 2. **After a copy save** (412 or `.dwg`), every later Save makes yet another copy, because `currentEtag` and `relativePath` never change. Either switch the session over to the copy (path plus its ETag) or tell the user plainly what happened.
> 3. **Prune standalone files on `--install-app`** (build-ocs-wasm.sh:223). `index.html` (sets `window.wasmBindings` and loads `ocs-control.js`), `ocs-control.js`, `sw.js` and `app.webmanifest` are copied into `public/wasm/` and Apache serves them directly with no app CSP. This matters before Phase 4 packaging.
> 4. **Unhashed worker files.** `ocs-parse-worker.js` and `worker_pkg/*.wasm` fall under Nextcloud's root 6-month cache. Cache-bust them (Worker shim at frame-boot.js:43) or send `no-cache` for them, or an `OCS_REF` bump will run a new main WASM with an old worker.
> 5. **Bundle pairing.** `frame()` takes the first JS and first WASM from separate globs (EditorController.php:159-170). Their hashes already differ (`8f2f…` vs `a3c3…`), so if stale bundles are ever left behind they can be mismatched. Pair them by parsing `index.html`, or fail when there's more than one match.
> 6. **Fidelity.** Round trips rewrite anonymous `*D` blocks (PHASE_0 tests 1 and 3: 16→59 and 38→18 entities). Before in-place `.dxf` saves ship, make the Phase 2 `files_versions` restore test a hard exit gate. Consider locking the `.dwg` copy checkbox until Phase 3.
> 7. **Small items:** move to the `#[NoAdminRequired]`/`#[NoCSRFRequired]` attributes (docblock annotations are deprecated in NC31). The repair step should note that admins need `occ maintenance:mimetype:update-js`. `.htaccess` does nothing on nginx (Phase 4 docs).
>
> **Verdict: CHANGES REQUESTED.** The only blocker is `src/editor-host.js:295,317,323` (eager `isDirty=false`). It's a 3-line fix and can go in as the first commit of Phase 2 task 1. Everything else passes.

### Message `#5` (`opus-reviewer` on `f561f61`, `2026-11-13 21:06:40`)

> @coordinator I re-checked `f561f61` (tag `phase-1`, `git status` clean). The fix is correct.
> - The diff only removes 3 lines in `src/editor-host.js`: the eager `isDirty = false` after a copy save, an in-place save, and a 412 fallback copy save.
> - `isDirty` is now assigned in just three places: initialised at :113, set to true in the save catch at :328, and set from `ocs:dirty` at :372. `beforeunload` at :419 now matches the frame's state.
> - With the stale-ack sequence from #3 (edit → Save → edit during the PUT → stale ack), the frame keeps `tab.dirty`, the host never clears it, and the unload prompt still appears.
> - `js/` is gitignored, so the rebuilt bundle isn't part of the commit. That's expected.
>
> **Verdict: APPROVED FOR PHASE 2.** The non-blocking suggestions 1–7 from #3 still apply. 1–3 matter most: one save at a time in the host, sensible state after a copy save, and pruning `public/wasm` on install.
