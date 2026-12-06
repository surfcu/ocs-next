# Open CAD Studio for Nextcloud: Development Plan

## Goal and Scope
The app (`opencadstudio`) opens a `.dwg` or `.dxf` from Nextcloud Files inside a bundled copy of Open CAD Studio's web build and saves edits back over WebDAV as a new file version. It is a thin integration: **all CAD logic stays upstream**, with zero server-side conversion daemons.

The plan has five phases. **Phase 0** is an isolated browser spike that determines the exact shape of the rest of the work, because Open CAD Studio's web build today opens files via local browser pickers and saves them as local downloads.

### In scope for personal use
- Open DWG/DXF from Nextcloud Files — view-only first, then edit and save back
- Automatic file version on every save, conditional `ETag` conflict protection, plus TTL heartbeat locking while open
- Nextcloud 31–35 support (verified live against NC 31 and NC 35)
- Slim release bundle (`latin.ttf` + `greek.ttf`) with Nextcloud Admin Settings UI for large-file warning thresholds and SHA-256-verified on-demand Noto script font packs in `IAppData`

### Deferred until publishing
- Public share links, preview/thumbnail generation, translations
- App Store registration and archive signing

### Out of scope
- Real-time collaborative co-editing
- Any fork of the CAD engine beyond a tiny, vendor-neutral, upstreamable host bridge

---

## Architecture
Four clean pieces, all served from your own Nextcloud origin so drawings never leave your server:

| Piece | What it is | Responsibility |
| :--- | :--- | :--- |
| **App shell** | PHP controller + small JS host entry (`editor-host.js`) | Registers the Files action, fetches/writes bytes via WebDAV (`If-Match` ETag), handles locks & conflict modals |
| **Isolated iframe (`/frame`)** | Minimal PHP template serving Trunk entry inside a same-origin `<iframe>` | Scopes `'wasm-unsafe-eval'` CSP to the editor frame only; isolates `iced`/`wgpu` canvas, hotkeys, and WASM memory |
| **Editor bundle** | Open CAD Studio web build (`wasm32-unknown-unknown`), pinned release | All 2D/3D viewing, drafting, and DWG/DXF serialization |
| **Host bridge (`postMessage`)** | Generic `?embed=1` message boundary (`docs/HOST_BRIDGE_SPEC.md`) | Transfers file `ArrayBuffer`s in, emits dirty state and saved `ArrayBuffer`s out |

### Data flow for opening & saving a drawing
1. Clicking a `.dwg` or `.dxf` in Nextcloud Files navigates to `/apps/opencadstudio/edit/{fileId}`.
2. The outer shell mounts `<iframe src="/apps/opencadstudio/frame?embed=1">` and concurrently fetches the file bytes over WebDAV (`GET`), recording its `ETag` and write permissions.
3. Once the WASM bundle emits `ocs:ready`, the host transfers the file's `ArrayBuffer` into the iframe via `ocs:open` (along with filename and `readOnly` flag).
4. In embed mode, `Ctrl+S` / Save inside Open CAD Studio routes the serialized bytes back to the parent frame via `ocs:save` instead of triggering a browser download.
5. For in-place saves, the host sends a WebDAV `PUT` with `If-Match: <recorded-etag>`, updating the recorded `ETag` from the response; if Nextcloud returns `412 Precondition Failed` (or when `.dwg` "Save as copy" safety mode is active), the host writes a timestamped sibling copy instead of overwriting silently.
6. Nextcloud's built-in `files_versions` app preserves the prior version automatically on every in-place `PUT`.

---

## Phase 0: Embedding Spike ✅
Prove in a standalone static server (`spike/host.html`, outside Nextcloud) that a host page can push bytes into Open CAD Studio's web build and get undamaged saved bytes back. Detailed findings and metrics are recorded in [`docs/PHASE_0_REPORT.md`](PHASE_0_REPORT.md).

- [x] Build the web version locally from a pinned upstream tag/commit (`./spike/build-ocs-wasm.sh`, pinned to `v2026.45` / `fb0a667e269b6c924233ecd450a11dd7cba40eea`) and verify static serving (`Content-Type: application/wasm`)
- [x] Inspect upstream `Cargo.toml` and web entrypoints:
  - Locate file-open (`Message::WebFileDropped` / worker parse) and file-save (`on_save_file` / `sys::download_bytes`) code paths
  - Verify `wgpu`/`iced` backend configuration on `wasm32` (`features = ["webgl", "fira-sans"]`, `Backend::Hardware(Api::OpenGL)`)
  - Check bundled fallback fonts (embedded LFF + 18 Noto TTF subsets in `fonts/` + `font_register` control op)
- [x] Check upstream hooks (`?file=`, `window.ocsControl`, `window.openCadStudioSaveFile`)
- [x] Prototype the `?embed=1` `window.postMessage` bridge (`ocs:ready`, `ocs:open`, `ocs:loaded`, `ocs:dirty`, `ocs:save`, `ocs:request-save`, `ocs:saved`, `ocs:error`) in `patches/0001-web-embed-bridge.patch`, routing internal `Save` / `Ctrl+S` / `QSAVE` through the bridge and gating dirty reset on `ocs:saved`
- [x] Round-trip three representative drawings (`viewport_associations.dxf`, `page-setups-metric.dwg`, `page-setups-metric.dxf`) + `readOnly`/failed-save guards through `spike/host.html`:
  - Verified embedded `audit` (`0` errors, `0` warnings, `0` dropped records), `.dwg` `AC1027` header + PNG preview, and `zoom_extents` render; external desktop CAD `AUDIT` / `RECOVER` remains part of Phase 3 before lifting the `.dwg` Save-as-copy default
- [x] Record `.wasm` size (raw, `wasm-opt -Oz`, and `gzip`), cold load time (`561 ms`), WASM linear memory (`84.0 MiB`), and JS heap memory (`16.7 MiB`) in `docs/PHASE_0_REPORT.md`
- [x] Independently verify round-tripped `.dxf` exports with `ezdxf` (`0` `doc.audit()` errors across all fixtures) and capture `AC1027` + embedded PNG signature checks on `.dwg`

### Bridge options, in order of preference
| Option | How | Trade-off |
| :--- | :--- | :--- |
| **1. Upstream `?embed=1` feature** | Small, vendor-neutral `window.postMessage` bridge in Rust (`docs/HOST_BRIDGE_SPEC.md`) | Cleanest; reusable by Nextcloud, Forgejo, Obsidian, or any web portal |
| **2. Local patch (`patches/*.patch`)** | Same Rust diff applied cleanly by `spike/build-ocs-wasm.sh` onto a pinned tag | Works immediately while upstream PR is reviewed; small rebase surface |
| **3. JS DOM interception** | Monkey-patch `<input type="file">` and `URL.createObjectURL` / `<a download>` | Zero Rust edits, but brittle across `iced`/`rfd` upgrades and blind to dirty state |

**Exit gate:** **Conditionally Passed** for `.dxf` round-trips (`ezdxf` `doc.audit()` = `0` errors) and `?embed=1` bridge safety guards; external desktop CAD (`AutoCAD` / `BricsCAD` / `ODA`) `AUDIT`/`RECOVER` for `.dwg` remains required in Phase 3 before allowing in-place `.dwg` overwrites.

---

## Phase 1: View-Only Nextcloud App
Clicking a drawing in Nextcloud Files opens it inside the iframe editor in read-only mode. Useful immediately with zero data-loss risk. Rough effort: **1 weekend**.

- [x] Verify Nextcloud app skeleton (`appinfo/info.xml`, `Application.php`, `routes.php`, `EditorController.php`, Vite build)
- [x] Run `./spike/build-ocs-wasm.sh --install-app` to populate `public/wasm/`
- [x] Confirm Nextcloud maps `.dwg` (`image/vnd.dwg`, `application/acad`) and `.dxf` (`image/vnd.dxf`, `application/dxf`); register custom MIME mappings if missing
- [x] Wire `@nextcloud/files` file action (`src/files-action.js`) matching your target Nextcloud server version, keeping this file minimal (~40 lines) to isolate version-specific API churn
- [x] Verify `/apps/opencadstudio/frame` serves `EmptyContentSecurityPolicy` with `$csp->allowEvalWasm(true)` (`'wasm-unsafe-eval'`), `worker-src 'self' blob:`, and `frame-ancestors 'self'`—without altering global Nextcloud CSP
- [x] Stream drawing bytes via WebDAV `GET` in `src/editor-host.js` and pass to iframe with `readOnly: true`
- [x] Surface clear host error states for unsupported WebGPU/WebGL2 browsers, 404/permission errors, or corrupt CAD files

**Exit gate:** Every drawing in your test folders opens cleanly from Nextcloud Files on desktop and one mobile browser. *(Verified on Nextcloud `31.0.14.1`; see [PHASE_1_REPORT.md](PHASE_1_REPORT.md).)*

---

## Phase 2: Safe Save-Back & Locking
Edits write back to Nextcloud safely: never over a file changed concurrently, and always with version recovery. Rough effort: **1–2 weekends**.

- [x] Enable `ocs:save` → WebDAV `PUT` with `If-Match: <recorded-etag>`
- [x] On HTTP `412 Precondition Failed` (ETag mismatch), prompt (`#ocs-conflict-modal`) and save as a timestamped copy instead of overwriting (adopting the new copy as the active session target)
- [x] Default **`.dwg` to "Save as copy"** (`checked` and `disabled` while editing the original `.dwg`) until Phase 3 proves clean round-trips; allow in-place conditional save for `.dxf`
- [x] Confirm `files_versions` records every in-place save and test restoring a prior version cleanly via Nextcloud SabreDAV (`MOVE .../restore/target`, plus visual Files sidebar click-through recommended in a live desktop browser)
- [x] Acquire a **time-bounded TTL lock** (`900 s` in `ocs_file_locks`) refreshed by a `180 s` JS heartbeat while open, plus best-effort `pagehide` keepalive release and same-tab token rotation (avoids permanent stale locks on tab crash)
- [x] Force `readOnly: true` when user lacks write permissions or another user/tab holds an active lock
- [x] Wire `ocs:dirty` to a `beforeunload` unsaved-changes guard
- [x] Add "New DXF drawing" template entry (`resources/blank.dxf` via `POST /apps/opencadstudio/new`) to the Nextcloud Files `+ New` menu

**Exit gate:** Edit, save, conflict prompt/copy adoption, `.dwg` copy safety, lock contention/expiry, `+ New`, and SabreDAV `files_versions` restore all pass automated CLI + compiled `editor-host.js` live-Nextcloud checks with zero lost updates (see [PHASE_2_REPORT.md](PHASE_2_REPORT.md); visual WebGL2 `webview_browser` click-through blocked by environment Hub window requirement).

---

## Phase 3: Hardening & Upstream Collaboration
Dogfood on real drawings for several weeks and contribute back upstream. Decides whether to publish publicly.

- [x] Maintain a round-trip test log: file, DWG version (R14–R2018), entity types, `AUDIT` result, and visual fidelity *(automated fixture + `20/50 MiB` DXF stress log + automated `ODAFileConverter v27.10.0.0` `R14`–`2018` `.dwg` `AUDIT`/`RECOVER` matrix passing `0` errors / `0` fixes in [ROUNDTRIP_LOG.md](ROUNDTRIP_LOG.md); 1-month interactive real-drawing visual fidelity dogfooding ongoing with `.dwg` Save-as-copy retained)*
- [x] File minimal reproducible DWG/DXF round-trip bug reports upstream *(resolved: `*D` investigation + [repro-shared-dim-block.dxf](../tests/fixtures/repro-shared-dim-block.dxf) + Issue [#3022](https://github.com/HakanSeven12/OpenCADStudio/issues/3022), fixed upstream in `v2026.46` commits `3ed5fb748` / `a7c9424df`)*
- [x] Submit the `?embed=1` `postMessage` bridge upstream if still maintained in `patches/` *(merged upstream in [HakanSeven12/OpenCADStudio#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025), shipped in `v2026.46`; temporary `proj4wkt` backport `0001-upstream-proj4wkt-native-only.patch` subsequently retired on rebase to `8c104d837` — **zero** local patches remain)*
- [x] Document the release bump runbook: update pinned `OCS_REF` tag, run `./spike/build-ocs-wasm.sh`, re-run round-trip `AUDIT` suite *(see [RELEASE_BUMP_RUNBOOK.md](RELEASE_BUMP_RUNBOOK.md))*
- [x] Profile memory/load time on large drawings (20–50 MB+) and add a configurable file-size warning prompt before transfer *(see [PHASE_3_REPORT.md](PHASE_3_REPORT.md), `scripts/profile-large-dxf.mjs`, and `large_file_warn_bytes` `20 MiB` default warning gate)*
- [x] Explore resolving sibling XREFs and custom `.shx`/`.ctb` files in the same Nextcloud folder via optional `ocs:fetch-relative` host bridge messages *(evaluated upstream in-session registries and documented deferred `v1.1` spec/security rules in [HOST_BRIDGE_SPEC.md](HOST_BRIDGE_SPEC.md))*

**Exit gate:** Automated `R14`–`2018` `.dwg` `AUDIT`/`RECOVER` matrix (`ODAFileConverter v27.10.0.0` + `ezdxf`) passed `0` errors (`verify-dwg-audit.sh`) and `?embed=1` bridge merged upstream (`#3025`); 1-month real-world dogfooding remains before Phase 4 publishing.

---

## Phase 4: Publishing (Optional)
Packaging, licensing polish, and store release once Phase 3 earns confidence.

- [x] Verify license notices: outer Nextcloud app (`AGPL-3.0-or-later` in `info.xml`) + bundled Open CAD Studio WASM assets (`GPL-3.0` [LICENSE](../LICENSE) + [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md), compatible via GPLv3/AGPLv3 §13)
- [x] Declare `<nextcloud min-version="31" max-version="35" />` *(declared in `appinfo/info.xml` and parameterized in `scripts/dev-nextcloud.sh`; both Nextcloud `31.0.14.1` and `35.0.3.2` — `@nextcloud/files` v3 and v4.0 — passed `./scripts/verify-phase2.sh` in Docker)*
- [x] Package prebuilt `public/wasm/` assets in the release tarball so Nextcloud admins need no Rust toolchain *(`Makefile` + `scripts/package-release.sh` producing deterministic allowlisted slim `dist/opencadstudio-0.2.0-beta.1.tar.gz` (`56.44 MiB`, SHA-256 `77af811aa74072c2c643349b1300eaa5ba0d34d179a377d1caa0791b48c8a6a5`, `opt-level = "s"` + `lto = "thin"`, bundling `latin.ttf` + `greek.ttf` + `OFL.txt` + `CHANGELOG.md` + `font-catalog.json` pinned to `HakanSeven12/OpenCADStudio@23e2b2772`) + `.sha256`, plus `--sign` / `make dist-signed` generating `appinfo/signature.json` + `.tar.gz.sig`)*
- [x] Add Nextcloud Admin Settings UI (`Settings → Administration → Open CAD Studio`) for configuring `large_file_warn_bytes`, optional `font_source_base_url`, and downloading/removing optional Noto script font packs into Nextcloud `IAppData` with HTTP 200 + byte-size + font-header + SHA-256 verification *(`FontPackService.php`, `SettingsController.php`, `/apps/opencadstudio/font/{name}`, verified live on NC 31 & 35 in `scripts/verify-phase2.sh` Section 9)*
- [x] Validate `appinfo/info.xml` (`0.2.0-beta.1`) strictly against Nextcloud's live `info.xsd`, add Keep-a-Changelog `CHANGELOG.md`, GitHub bug report issue template (`.github/ISSUE_TEMPLATE/bug_report.yml`), and publishing runbook ([APP_STORE_PUBLISH_RUNBOOK.md](APP_STORE_PUBLISH_RUNBOOK.md))
- [ ] Display a clear beta/backup recommendation banner matching upstream guidance
- [ ] Add view-only support for public Nextcloud share links
- [ ] Add l10n strings and App Store screenshots (`<screenshot>` tags in `appinfo/info.xml`)
- [ ] Submit human DCO-signed CSR PR to `nextcloud/app-certificate-requests`, register `opencadstudio` on `apps.nextcloud.com`, run `make dist-signed`, and publish `v0.2.0-beta.1` (see [APP_STORE_PUBLISH_RUNBOOK.md](APP_STORE_PUBLISH_RUNBOOK.md))

**Exit gate:** Clean 1-click install from the Nextcloud App Store works out of the box on a fresh Nextcloud instance.
