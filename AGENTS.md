# AGENTS.md — Open CAD Studio for Nextcloud (`ocs-next`)

## Project Goal
Integrate **Open CAD Studio** (`HakanSeven12/OpenCADStudio`, Rust + `iced` + `wgpu` compiled to `wasm32-unknown-unknown` via Trunk) into **Nextcloud** (`opencadstudio` app ID) to view and edit `.dwg` and `.dxf` files directly from Nextcloud Files with zero backend daemon.

## Core Architectural Invariants
1. **Thin Integration Only:** Keep all CAD parsing, rendering, and editing upstream. The only upstream touchpoint is a small, vendor-neutral `window.postMessage` host bridge (`?embed=1`) documented in `docs/HOST_BRIDGE_SPEC.md`.
2. **Same-Origin `<iframe>` Isolation:**
   - Outer Nextcloud page (`/apps/opencadstudio/edit/{fileId}`) handles Nextcloud auth, WebDAV `GET`/`PUT`, `ETag` conflict checks, file locking, and `beforeunload` warnings.
   - Inner iframe (`/apps/opencadstudio/frame?embed=1`) mounts the Trunk WASM `<canvas>` so `iced`/`wgpu` owns keyboard shortcuts, resize events, and linear memory lifecycle cleanly.
   - Scoped CSP (`EmptyContentSecurityPolicy::allowEvalWasm(true)`) is applied **exclusively** on the `/frame` response—never globally via `AddContentSecurityPolicyEvent`.
3. **Zero Silent Data Loss:**
   - Every in-place WebDAV `PUT` **must** carry `If-Match: <recorded-etag>`. On `412 Precondition Failed`, fall back to **Save as copy**.
   - `.dwg` defaults to **Save as copy** until Phase 3 round-trip verification passes desktop CAD `AUDIT`/`RECOVER` checks without errors.
   - File locks (Phase 2) must use bounded TTLs + heartbeat renewal, never rely solely on `unload`.

## Key Paths
- `docs/DEVELOPMENT_PLAN.md` — Phased roadmap (Phase 0 spike through Phase 4 publishing) and exit gates.
- `docs/HOST_BRIDGE_SPEC.md` — `window.postMessage` binary protocol (`ArrayBuffer` transferables) + Rust `iced::Subscription` blueprint.
- `docs/PHASE_0_REPORT.md` — Pinned `v2026.45` build findings, WASM bundle sizes, and verified Phase 0 round-trip/audit results.
- `docs/PHASE_1_REPORT.md` — Nextcloud 31 live verification report, scoped CSP headers, MIME setup, and Phase 1 exit gate results.
- `docs/PRE_PHASE_2_OPUS_REVIEW.md` — Pre-Phase-2 Claude Opus 5.5 gate audit verdict, resolved blocker, and Phase 2–4 hardening checklist.
- `spike/` — Standalone Phase 0 browser harness (`spike/host.html`) and upstream WASM build script (`spike/build-ocs-wasm.sh`).
- `patches/` — Rebaseable git patches applied onto pinned `HakanSeven12/OpenCADStudio` releases until merged upstream.
- `appinfo/`, `lib/`, `templates/`, `src/` — Nextcloud app shell (`opencadstudio`).

## Current Status
- **Active Phase:** Phase 2 (Read/Write Editing + Conflict-Safe Saving) — Phase 0 and Phase 1 are complete (see `docs/PHASE_0_REPORT.md` and `docs/PHASE_1_REPORT.md`).
- **Next Immediate Tasks:**
  1. Enable editable `.dxf` mode in `EditorController::editor()` / `src/editor-host.js`, wiring conditional `If-Match: <recorded-etag>` WebDAV `PUT` and automatic `412 Precondition Failed` -> **Save as copy** fallback.
  2. Default `.dwg` opens to **Save as copy** until Phase 3 desktop CAD `AUDIT`/`RECOVER` round-trip gates pass.
  3. Add bounded-TTL WebDAV/NC file locking + heartbeat renewal and verify `beforeunload` unsaved-changes prompts.
