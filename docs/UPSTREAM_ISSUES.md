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

## 2. Filed Upstream Issues & Pull Requests (`HakanSeven12/OpenCADStudio`)

### Issue #1 — Shared `*D<n>` Block Name Collision Across Multiple `DIMENSION` Entities

- **Upstream Issue:** [#3022](https://github.com/HakanSeven12/OpenCADStudio/issues/3022) (filed 2026-11-14)  
**Title:** `bake_dimension_blocks: deduplicate shared anonymous *D<n> block names and guard invalidate_dim_block against multi-reference deletion`  
**Affected Upstream Files (`v2026.45`):**
- `src/modules/draw/modify/explode.rs` (`sync_dimension_base_points_and_collect_pending` L2572-2623, `bake_dimension_blocks` L2695-2763, `invalidate_dim_block` L2766-2792)
- Reproducer fixture in `ocs-next`: [repro-shared-dim-block.dxf](file:///home/surfcu/ocs-next/tests/fixtures/repro-shared-dim-block.dxf) (`2,927` B)

#### Problem Description
When an imported DXF/DWG has **two or more `DIMENSION` entities pointing to the same existing `*D<n>` block** (a pattern seen in third-party DXF generators, scripted copies, or hand-edited templates where the target `*D0` block exists in `BLOCKS`):
1. `sync_dimension_base_points_and_collect_pending()` (`explode.rs:2597-2598`) only checks whether `base.block_name` exists in `doc.block_records`:
   ```rust
   let block_missing = base.block_name.trim().is_empty()
       || !existing_blocks.contains(&base.block_name.to_ascii_lowercase());
   ```
   Because `*D0` already exists once, **neither** dimension (nor the second duplicate sharer) is queued for rebaking on save, so third-party CAD viewers using the cached `*D0` block display identical stale geometry for both dimensions.
2. Worse, editing **one** of those dimensions calls `invalidate_dim_block(doc, handle)` (`explode.rs:2777-2788`), which deletes `*D0` from `doc.block_records` and removes its owned entities under the assumption (`"unique to the one dimension"`) that no other `DIMENSION` still points to `*D0`.

#### Minimal Reproducer
- Fixture: `tests/fixtures/repro-shared-dim-block.dxf` (`AC1021`, `2,927` B), verified via `node scripts/verify-dim-blocks.mjs`.
- Contains one existing `*D0` block (`BLOCK_RECORD` `21`) and two separate rotated `DIMENSION` entities:
  - Handle `201` (`(0,0,0) -> (10,0,0)`, measurement `10.0`), `2 = *D0`
  - Handle `202` (`(0,20,0) -> (50,20,0)`, measurement `50.0`), `2 = *D0`

#### Proposed Upstream Fix Sketch
In `sync_dimension_base_points_and_collect_pending()` (`src/modules/draw/modify/explode.rs`):
1. Track `let mut claimed_blocks: FxHashSet<String> = FxHashSet::default();`.
2. For each dimension with non-empty `name_lower = base.block_name.trim().to_ascii_lowercase()`:
   - If `existing_blocks.contains(&name_lower) && claimed_blocks.insert(name_lower.clone())`, keep it; otherwise set `block_missing = true` so subsequent sharing dimensions receive freshly allocated `*D<n>` blocks on save.
3. In `invalidate_dim_block()`, before deleting `*D…` from `doc.block_records`, check whether any other `EntityType::Dimension` (or `EntityType::Insert`) still references `bn`.

---

### Contribution #2 — Upstream `?embed=1` Host Bridge Pull Request

- **Upstream PR:** [#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025) (`surfcu:feat/web-embed-host-bridge`, commit `de1b3f4f7c7a8cd75abd6041bd3d59ec3f5f412c`, filed 2026-11-14)
- **Patch Location:** [patches/0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch) (`867` lines)
- **Protocol Spec:** [HOST_BRIDGE_SPEC.md](file:///home/surfcu/ocs-next/docs/HOST_BRIDGE_SPEC.md)
- **Summary of Minimal Upstream Scope (`?embed=1`):**
  - Read-only mode enforcement (`read_only` error code on `on_save_file` when `?embed=1` host opens read-only).
  - Non-invasive `window.postMessage` lifecycle (`ocs:ready`, `ocs:open`, `ocs:loaded`, `ocs:dirty`, `ocs:request-save`, `ocs:save`, `ocs:saved` with `saveId`, `ocs:error`).
  - Disable OPFS `web_recent` / `web_autosave`, `localStorage` `web_session`, `navigator.storage.persist()`, and service worker registration when `?embed=1` is active so Nextcloud/cloud hosts remain the single source of truth without throwing `GetDirectory` security errors in restricted/private contexts.
- **Status:** Submitted upstream (`#3025` against `HakanSeven12/OpenCADStudio` `main`). [patches/0001-web-embed-bridge.patch](file:///home/surfcu/ocs-next/patches/0001-web-embed-bridge.patch) remains applied to pinned `v2026.45` in `ocs-next` until `#3025` is merged and retired via [RELEASE_BUMP_RUNBOOK.md](file:///home/surfcu/ocs-next/docs/RELEASE_BUMP_RUNBOOK.md).
