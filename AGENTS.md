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
- `docs/PHASE_3_REPORT.md` — Phase 3 large-drawing `20/50 MiB` profiling, configurable warning prompt, shortcut isolation, and hardening summary.
- `docs/ROUNDTRIP_LOG.md` — Fixture & stress test log plus external desktop CAD `.dwg` `AUDIT`/`RECOVER` gate matrix.
- `docs/UPSTREAM_ISSUES.md` — Root-cause `*D` dimension block findings and filed upstream Issue `#3022` & `?embed=1` PR `#3025` (`tests/fixtures/repro-shared-dim-block.dxf`).
- `docs/RELEASE_BUMP_RUNBOOK.md` — Repeatable checklist for bumping `OCS_REF`, rebasing `patches/`, rebuilding WASM/JS assets, and running verification gates.
- `docs/APP_STORE_PUBLISH_RUNBOOK.md` — End-to-end Nextcloud App Store certificate CSR, app registration, `make dist-signed` signing, and release submission runbook.
- `docs/PRE_PHASE_2_OPUS_REVIEW.md` — Pre-Phase-2 Claude Opus 5.5 gate audit verdict, resolved blocker, and Phase 2–4 hardening checklist.
- `docs/PHASE_3_OPUS_REVIEW.md` — Phase 2 & 3 Claude Opus 5.5 gate audit verdict (`APPROVED`), resolved `B1`/`L10` items, and Phase 4 hardening checklist.
- `spike/` — Standalone Phase 0 browser harness (`spike/host.html`) and upstream WASM build script (`spike/build-ocs-wasm.sh`).
- `patches/` — Rebaseable git patches applied onto pinned `HakanSeven12/OpenCADStudio` releases until merged upstream.
- `appinfo/`, `lib/`, `templates/`, `src/`, `css/` — Nextcloud app shell (`opencadstudio`), including Admin Settings and `IAppData` font-pack delivery.

## Current Status
- **Active Phase:** Phase 3 (Hardening & Upstream Collaboration) → Phase 4 (Publishing, `0.2.0-beta.1`) — `OCS_REPO` tracks `https://github.com/HakanSeven12/OpenCADStudio.git` pinned to `23e2b277239d95367edbf16eaf82b44ccddfa375` (**zero** local patches in `patches/`; worker wire protocol `v7`; standalone `app-boot.js`, `analytics.js`, and hashed `logo-*.svg` / `app-icon-*.png` icons pruned/blocked from `public/wasm/` and release archives), `appinfo/info.xml` (`0.2.0-beta.1`) validates strictly against Nextcloud's live `info.xsd`, `CHANGELOG.md` and `.github/ISSUE_TEMPLATE/bug_report.yml` are in place, `scripts/package-release.sh --sign` / `make dist-signed` generates verified `appinfo/signature.json` + `.tar.gz.sig` for `apps.nextcloud.com`, the automated `ODAFileConverter v27.10.0.0` + `ezdxf` `R14`–`2018` `.dwg` `AUDIT` matrix (`scripts/verify-dwg-audit.sh`) passed (`22/22` with `0` errors / `0` fixes across raw `Audit=0` and `Audit=1`), the deterministic slim ThinLTO tarball (`dist/opencadstudio-0.2.0-beta.1.tar.gz`, `56.44 MiB`, `opt-level = "s"` + `lto = "thin"`, bundling `latin.ttf` + `greek.ttf` + `OFL.txt` + `CHANGELOG.md` + `font-catalog.json` pinned to `HakanSeven12/OpenCADStudio`) and Nextcloud Admin Settings UI (`large_file_warn_bytes` + SHA-256-verified on-demand Noto font packs in `IAppData` served via `/apps/opencadstudio/font/{name}`) are implemented, and dual Nextcloud `31` (`@nextcloud/files` v3) + `35` (`@nextcloud/files` v4.0) live suites (`./scripts/verify-phase2.sh`) verify the full integration.
- **Next Immediate Tasks:**
  1. Complete human certificate CSR PR to `nextcloud/app-certificate-requests`, register `opencadstudio` on `apps.nextcloud.com`, run `make dist-signed`, and publish `v0.2.0-beta.1` per `docs/APP_STORE_PUBLISH_RUNBOOK.md`.
  2. Complete 1 month of real-drawing interactive dogfooding before considering relaxing `.dwg` **Save as copy** (currently intentionally retained) or implementing deferred `v1.1` `ocs:fetch-relative` (`docs/HOST_BRIDGE_SPEC.md`) and optional Phase 4 polish (beta UI banner, public share-link view-only support, l10n/screenshots).
