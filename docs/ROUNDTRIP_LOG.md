# Round-Trip & Hardening Test Log (`ocs-next` — Phase 3)

**Pinned Engine:** `HakanSeven12/OpenCADStudio` `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`, `workerVersion: dc6a2c200308`)  
**DWG Save Policy:** Original `.dwg` files **strictly enforce Save-as-copy** (`checked` & `disabled`) until external desktop CAD `AUDIT`/`RECOVER` gates pass with `0` errors (`AGENTS.md` Invariant 3).

---

## 1. Automated Fixture & Stress Round-Trip Matrix

| Case / File | Format / `$ACADVER` | Input Size | Entity Breakdown / Notes | Worker Strict Parse (`v5 Ok`) | `ezdxf` Audit / Status | Reference / Repro |
| :--- | :---: | ---: | :--- | :--- | :--- | :--- |
| `tests/fixtures/viewport_associations.dxf` | DXF `AC1021` | `7,790` B (`0.01 MiB`) | `16 -> 59` entities (`+1 LINE`, synthesizes `*D0`–`*D6` for unbaked `*D0` dims); `59 -> 59` idempotent | **PASS** (`52,945` B bincode, `67.3 ms`) | `ezdxf` recover fixes `7 -> 2`; `doc.audit()` `0` err ([PHASE_0_REPORT.md](file:///home/surfcu/ocs-next/docs/PHASE_0_REPORT.md)) | [UPSTREAM_ISSUES.md §1A](file:///home/surfcu/ocs-next/docs/UPSTREAM_ISSUES.md) |
| `tests/fixtures/page-setups-metric.dxf` | DXF `AC1027` | `136,437` B (`0.13 MiB`) | `38 -> 18` entities (`*D3` preserved; unreferenced `*D1`, `*D2` pruned) | **PASS** (`135,010` B bincode, `11.7 ms`) | `doc.audit()` `0` err, `0` fixes ([PHASE_0_REPORT.md](file:///home/surfcu/ocs-next/docs/PHASE_0_REPORT.md)) | [UPSTREAM_ISSUES.md §1B](file:///home/surfcu/ocs-next/docs/UPSTREAM_ISSUES.md) |
| `tests/fixtures/page-setups-metric.dwg` | DWG `AC1027` | `37,821` B (`0.04 MiB`) | Round-tripped `.dwg` (`30,768` B) re-parsed by OCS (`errors: 0`), valid `AC1027` + PNG preview | **PASS** (`104,441` B bincode, `50.8 ms`) | **Desktop CAD `AUDIT` PENDING** (`.dwg` Save-as-copy locked) | §2 below |
| `tests/fixtures/embedded-image-print.dxf` | DXF `AC1024` | `54,008` B (`0.05 MiB`) | `11 -> 11` entities (`_ARCHTICK`, `_CLOSEDFILLED`, `_CLOSEDBLANK`, `SyntheticImage`) | **PASS** (`82,393` B bincode, `4.7 ms`) | `doc.audit()` `0` err, `1` recover fix ([PHASE_0_REPORT.md](file:///home/surfcu/ocs-next/docs/PHASE_0_REPORT.md)) | Visual print check pending |
| `tests/fixtures/repro-shared-dim-block.dxf` | DXF `AC1021` | `2,927` B | Minimal repro: existing `*D0` shared by `DIMENSION` `201` & `202` | **PASS** (`44,696` B bincode) | Structural repro verified (`verify-dim-blocks.mjs`) | [UPSTREAM_ISSUES.md §2](file:///home/surfcu/ocs-next/docs/UPSTREAM_ISSUES.md) |
| `synthetic-20mib.dxf` (stress profile) | DXF `AC1027` | `20,971,565` B (`20.00 MiB`) | `158,154` entities (`LINE`, `CIRCLE`, closed `LWPOLYLINE`) | **PASS** (`41,398,594` B bincode, `1,368.6 ms`) | Worker WASM heap: `6.31 -> 221.75 MiB (+215.44 MiB)` | [profile-large-dxf.mjs](file:///home/surfcu/ocs-next/scripts/profile-large-dxf.mjs) |
| `synthetic-50mib.dxf` (stress profile) | DXF `AC1027` | `52,428,876` B (`50.00 MiB`) | `394,849` entities (`LINE`, `CIRCLE`, closed `LWPOLYLINE`) | **PASS** (`103,175,943` B bincode, `3,683.2 ms`) | Worker WASM heap: `6.31 -> 511.19 MiB (+504.88 MiB)` | [profile-large-dxf.mjs](file:///home/surfcu/ocs-next/scripts/profile-large-dxf.mjs) |

---

## 2. External Desktop CAD `.dwg` `AUDIT` / `RECOVER` Gate Matrix (Required Before Enabling Optional In-Place `.dwg` Save)

Proprietary desktop CAD tools (`AutoCAD`, `BricsCAD`, or `ODA File Converter`) are not installed on this headless Linux host. Until every row below is executed externally on real sample drawings exported by the active `OCS_REF` (`v2026.45`+) and passes with `0` errors/corruptions, **in-place `.dwg` overwrite MUST remain disabled** (`editingOriginalDwg` forces **Save as copy** checked + disabled in `src/editor-host.js`):

| DWG Format Version | Sample Drawing Source | OCS Save Output Size | External Tool (`AutoCAD` / `BricsCAD` / `ODA`) | `AUDIT` Errors | `RECOVER` Fixes | Visual / Layout Parity | Gate Status |
| :--- | :--- | :---: | :--- | :---: | :---: | :--- | :--- |
| `R14` (`AC1014`) | Real drawing sample (pending) | — | AutoCAD / BricsCAD / ODA | — | — | — | **PENDING EXTERNAL RUN** |
| `2000` (`AC1015`) | Real drawing sample (pending) | — | AutoCAD / BricsCAD / ODA | — | — | — | **PENDING EXTERNAL RUN** |
| `2004` (`AC1018`) | Real drawing sample (pending) | — | AutoCAD / BricsCAD / ODA | — | — | — | **PENDING EXTERNAL RUN** |
| `2007` (`AC1021`) | Real drawing sample (pending) | — | AutoCAD / BricsCAD / ODA | — | — | — | **PENDING EXTERNAL RUN** |
| `2010` (`AC1024`) | Real drawing sample (pending) | — | AutoCAD / BricsCAD / ODA | — | — | — | **PENDING EXTERNAL RUN** |
| `2013` (`AC1027`) | `tests/fixtures/page-setups-metric.dwg` (`roundtrip-t2.dwg`) | `30,768` B | AutoCAD / BricsCAD / ODA | — | — | — | **PENDING EXTERNAL RUN** |
| `2018` (`AC1032`) | Real drawing sample (pending) | — | AutoCAD / BricsCAD / ODA | — | — | — | **PENDING EXTERNAL RUN** |

### External `AUDIT` Verification Procedure (When Running on Windows/macOS Desktop CAD)
1. Save a copy of each `.dwg` fixture from Open CAD Studio in Nextcloud (`Save as copy` produces `<name> (<timestamp>).dwg`).
2. Download the saved `.dwg` copy and open in **AutoCAD** or **BricsCAD**:
   - Run `AUDIT` → `Y` (fix any errors detected) and record total errors found / fixed from the text window (`F2`).
   - Optionally run `RECOVER` on the saved copy to verify handle table and object dictionary integrity.
   - Visually compare Model Space geometry, Paper Space layouts/viewports, dimensions, and hatches against the original `.dwg`.
3. Alternatively, batch-convert via **ODA File Converter** to `.dxf` and inspect with `ezdxf` (`doc.audit()`).
