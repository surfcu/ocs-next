# Upstream Collaboration & Anonymous `*D` Block Findings (`HakanSeven12/OpenCADStudio` `v2026.45`)

**Upstream Target:** `HakanSeven12/OpenCADStudio` (`v2026.45`, commit `fb0a667e269b6c924233ecd450a11dd7cba40eea`)  
**Phase 3 Investigation Date:** 2026-11-14  
**Verification Script:** `node scripts/verify-dim-blocks.mjs`

---

## 1. Phase 0 `*D` Anonymous Dimension Block Behaviors — Explained (Expected Upstream Design)

During Phase 0 (`docs/PHASE_0_REPORT.md`) and pre-Phase-2 Opus review (`docs/PRE_PHASE_2_OPUS_REVIEW.md` item 6), two anonymous `*D` block entity-count changes were flagged for root-cause verification before submitting upstream issues. Inspection of the source fixtures and `vendor/OpenCADStudio/src/modules/draw/modify/explode.rs` confirms **both behaviors are intentional DXF specification / cleanup logic, not data-loss bugs**:

### Case A: `tests/fixtures/viewport_associations.dxf` (`16 -> 59` entities on first save)
- **Observation:** `ezdxf` reported `16` entities before opening (`*Model_Space: 7`, `*Paper_Space: 8`, `TESTBLK: 1`) and `59` entities after editing (`+1 LINE`) and saving (`*Model_Space: 8`, `*Paper_Space: 8`, `TESTBLK: 1`, `*D0`–`*D6`: `6` entities each = `42`).
- **Root Cause Verified (`tests/fixtures/viewport_associations.dxf` + `src/modules/draw/modify/explode.rs:2572-2763`):**
  1. In the input fixture `viewport_associations.dxf`, all **7** `DIMENSION` entities (`handles 201..207`) declare group code `2 = *D0`, **but the `BLOCKS` section omits `*D0` entirely**.
  2. Before saving, `prepare_document_for_save()` calls `bake_dimension_blocks(&mut doc)` (`explode.rs:2695`). `sync_dimension_base_points_and_collect_pending()` (`explode.rs:2597-2598`) detects that `*D0` is missing from `doc.block_records`, enqueues all 7 dimensions, generates the 6-entity exploded geometry per dimension via `explode_dimension()`, and allocates distinct anonymous blocks `*D0` through `*D6`.
  3. **Net Effect:** `ezdxf.recover.readfile()` structural fixes dropped from **`7` fixes -> `2` fixes** (`doc.audit()` = `0` errors), and the operation is idempotent (`59 -> 59` on re-save).
- **Disposition:** **Do not file as bug.** Expected spec-compliant dimension baking of unbaked source dimensions.

### Case B: `tests/fixtures/page-setups-metric.dxf` (`38 -> 18` entities on save)
- **Observation:** `ezdxf` reported `38` entities on input (`*Model_Space: 2`, `*Paper_Space: 2`, `*Paper_Space0: 2`, `*Paper_Space9: 2`, `*D1: 10`, `*D2: 10`, `*D3: 10`) and `18` entities after round-trip (pruning `*D1` and `*D2` while keeping `*D3`).
- **Root Cause Verified (`tests/fixtures/page-setups-metric.dxf`):**
  1. Exhaustive pair-scan across `TABLES`, `BLOCKS`, `ENTITIES`, and `OBJECTS` (`scripts/verify-dim-blocks.mjs`) confirms there is only **1** `DIMENSION` entity in the drawing (`handle 22B`, `2 = *D3`).
  2. Anonymous blocks `*D1` (`BLOCK_RECORD` handle `1ED`, `10` entities) and `*D2` (`BLOCK_RECORD` handle `207`, `10` entities) have **zero** references from any `DIMENSION`, `INSERT`, or `AcDbDimObjectContextData` record (`13` handle occurrences each: only the `BLOCK_RECORD`, `BLOCK`, `ENDBLK`, and their own 10 child entities).
  3. `drop_detached_dimension_blocks()` (`explode.rs:2629-2680`) intentionally prunes `*D*` blocks that no dimension, insert, or annotative scale representation refers to (equivalent to `PURGE` of orphaned anonymous dim blocks).
- **Disposition:** **Do not file as bug.** Expected pruning of orphaned anonymous `*D` blocks.

---

## 2. Resolved Upstream Issues & Pull Requests (`HakanSeven12/OpenCADStudio`)

### Issue #1 — Shared `*D<n>` Block Name Collision Across Multiple `DIMENSION` Entities (Fixed in `v2026.46`)

- **Upstream Issue:** [#3022](https://github.com/HakanSeven12/OpenCADStudio/issues/3022) (filed 2026-11-14; **closed / completed 2026-11-14**, shipped in **`v2026.46`** via commits `3ed5fb748` and `a7c9424df`)  
**Title:** `bake_dimension_blocks: deduplicate shared anonymous *D<n> block names and guard invalidate_dim_block against multi-reference deletion`  
**Affected Upstream Files (`v2026.45` -> fixed in `v2026.46`):**
- `src/modules/draw/modify/explode.rs` (`sync_dimension_base_points_and_collect_pending`, `shared_dimension_blocks`, `bake_dimension_blocks`, `invalidate_dim_block`)
- Reproducer fixture in `ocs-next`: [repro-shared-dim-block.dxf](file:///home/surfcu/ocs-next/tests/fixtures/repro-shared-dim-block.dxf) (`2,927` B)

#### Problem Description (Historical Baseline `v2026.45`)
When an imported DXF/DWG has **two or more `DIMENSION` entities pointing to the same existing `*D<n>` block** (a pattern seen in third-party DXF generators, scripted copies, or hand-edited templates where the target `*D0` block exists in `BLOCKS`):
1. `sync_dimension_base_points_and_collect_pending()` only checked whether `base.block_name` existed once in `doc.block_records`, so neither sharing dimension was queued for rebaking on save.
2. Worse, editing **one** of those dimensions called `invalidate_dim_block(doc, handle)`, which deleted `*D0` from `doc.block_records` and removed its owned entities under the assumption that no other `DIMENSION` still pointed to `*D0`.

#### Minimal Reproducer
- Fixture: `tests/fixtures/repro-shared-dim-block.dxf` (`AC1021`, `2,927` B), verified via `node scripts/verify-dim-blocks.mjs` and `scripts/verify-dwg-audit.sh` (`dim_2018`, `0` ODA/`ezdxf` audit errors).
- Contains one existing `*D0` block (`BLOCK_RECORD` `21`) and two separate rotated `DIMENSION` entities:
  - Handle `201` (`(0,0,0) -> (10,0,0)`, measurement `10.0`), `2 = *D0`
  - Handle `202` (`(0,20,0) -> (50,20,0)`, measurement `50.0`), `2 = *D0`

#### Upstream Resolution (`v2026.46`)
Verified in `vendor/OpenCADStudio/src/modules/draw/modify/explode.rs` (`v2026.46`):
1. `shared_dimension_blocks(doc)` deduplicates dimensions by handle (`counted`) across model/paper space and nested blocks and flags any `*D` block referenced by more than one dimension.
2. `sync_dimension_base_points_and_collect_pending()` queues every dimension referencing a shared `*D` block so each receives its own freshly baked `*D<n>` block on save.
3. `invalidate_dim_block()` skips deleting `*D…` from `doc.block_records` while `shared_dimension_blocks(doc)` still contains it.

---

### Contribution #2 — Upstream `?embed=1` Host Bridge Pull Request (Merged in `v2026.46`)

- **Upstream PR:** [#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025) (`surfcu:feat/web-embed-host-bridge`, **merged 2026-11-14** via `07e69d4cfbfcff30d8400cab83959c239fee49da`, shipped natively in **`v2026.46`**)
- **Protocol Spec:** [HOST_BRIDGE_SPEC.md](file:///home/surfcu/ocs-next/docs/HOST_BRIDGE_SPEC.md)
- **Summary of Upstreamed Scope (`?embed=1`):**
  - Read-only mode enforcement (`read_only` error code on `on_save_file` when `?embed=1` host opens read-only).
  - Non-invasive `window.postMessage` lifecycle (`ocs:ready`, `ocs:open`, `ocs:loaded`, `ocs:dirty`, `ocs:request-save`, `ocs:save`, `ocs:saved` with `saveId`, `ocs:error`).
  - Disable OPFS `web_recent` / `web_autosave`, `localStorage` `web_session`, `navigator.storage.persist()`, and service worker registration when `?embed=1` is active so Nextcloud/cloud hosts remain the single source of truth without throwing `GetDirectory` security errors in restricted/private contexts.
- **Status:** **Merged and retired.** `patches/0001-web-embed-bridge.patch` was removed upon bumping `OCS_REF` to `v2026.46`.

---

### Temporary Build Backport on `v2026.46` (`proj4wkt` `wasm32` Link Fix)

- **Upstream Fix Commit:** [`23617c62a62c1aea17c6755e28738f0cd6e9c95c`](https://github.com/HakanSeven12/OpenCADStudio/commit/23617c62a62c1aea17c6755e28738f0cd6e9c95c) (*"Web: keep proj4wkt native-only so the wasm app links"*, landed on `main` 32 minutes after `v2026.46` was tagged).
- **Patch Location:** [0001-upstream-proj4wkt-native-only.patch](file:///home/surfcu/ocs-next/patches/0001-upstream-proj4wkt-native-only.patch) (`89` lines, zero `?embed=1` changes).
- **Disposition:** Verbatim cherry-pick of upstream `Cargo.toml` + `src/io/crs.rs` so `v2026.46` links cleanly to `wasm32-unknown-unknown` without colliding on `proj4wkt`'s `main` export; drop on the next `OCS_REF` bump (`v2026.47+`) via [RELEASE_BUMP_RUNBOOK.md](file:///home/surfcu/ocs-next/docs/RELEASE_BUMP_RUNBOOK.md).
