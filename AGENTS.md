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
   - Every in-place WebDAV `PUT` **must** carry `If-Match: <recorded-etag>` alongside a pre-`PUT` `PROPFIND` `getcontentlength` check (mitigating Nextcloud `Local::calculateEtag()` 1-second integer `mtime` granularity together with `ocs_file_locks`). On `412 Precondition Failed` (or size drift), fall back to **Save as copy**.
   - Original `.dwg` opens enforce **Save as copy** (`checked` and `disabled`) until Phase 3 desktop CAD `AUDIT`/`RECOVER` checks pass without errors; once saved to a copy, subsequent saves in that session update the new copy.
   - File locks (Phase 2) must use bounded TTLs + heartbeat renewal + `pageshow` bfcache recovery, never rely solely on `unload`.

## Key Paths
- `docs/DEVELOPMENT_PLAN.md` — Phased roadmap (Phase 0 spike through Phase 4 publishing) and exit gates.
- `docs/HOST_BRIDGE_SPEC.md` — `window.postMessage` binary protocol (`ArrayBuffer` transferables) + Rust `iced::Subscription` blueprint.
- `docs/PHASE_0_REPORT.md` — Pinned `v2026.45` build findings, WASM bundle sizes, and verified Phase 0 round-trip/audit results.
- `docs/PHASE_1_REPORT.md` — Nextcloud 31 live verification report, scoped CSP headers, MIME setup, and Phase 1 exit gate results.
- `docs/PHASE_2_REPORT.md` — Phase 2 safe save-back, TTL locking, Opus review resolutions, and verification report.
- `docs/PRE_PHASE_2_OPUS_REVIEW.md` — Pre-Phase-2 Claude Opus 5.5 gate audit verdict, resolved blocker, and Phase 2–4 hardening checklist.
- `spike/` — Standalone Phase 0 browser harness (`spike/host.html`) and upstream WASM build script (`spike/build-ocs-wasm.sh`).
- `patches/` — Rebaseable git patches applied onto pinned `HakanSeven12/OpenCADStudio` releases until merged upstream.
- `appinfo/`, `lib/`, `templates/`, `src/` — Nextcloud app shell (`opencadstudio`).

## Current Status
- **Active Phase:** Phase 3 (Hardening & Upstream Collaboration) — Phase 0, Phase 1, and Phase 2 are complete (see `docs/PHASE_0_REPORT.md`, `docs/PHASE_1_REPORT.md`, and `docs/PHASE_2_REPORT.md`).
- **Next Immediate Tasks:**
  1. Run external desktop CAD (`AutoCAD`/`BricsCAD`/`ODA`) `AUDIT`/`RECOVER` matrix on round-tripped `.dwg` files before considering optional in-place `.dwg` saves.
  2. Track anonymous `*D` dimension block round-trip behavior (`viewport_associations.dxf`, `page-setups-metric.dxf`) and file minimal upstream repros.
  3. Profile `20–50 MB+` drawing memory/load times, verify keyboard shortcuts across browsers, and add configurable file-size warning prompts.
