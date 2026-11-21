# Round-Trip & Hardening Test Log (`ocs-next` — Phase 3)

**Pinned Engine:** `HakanSeven12/OpenCADStudio` `v2026.46` (`8b4d27046040b27eb07d3faed7b7472bd7bdaea9`, `workerVersion: 901105a55233`, with upstream `proj4wkt` `wasm32` link fix [0001-upstream-proj4wkt-native-only.patch](file:///home/surfcu/ocs-next/patches/0001-upstream-proj4wkt-native-only.patch))  
**DWG Save Policy:** Original `.dwg` files **strictly enforce Save-as-copy** (`checked` & `disabled`) until the remaining 1-month real-drawing dogfooding gate completes alongside the passing automated external CAD `AUDIT`/`RECOVER` matrix below (`AGENTS.md` Invariant 3). Users can also export a sibling `.dxf` copy in one click via **Save copy as .dxf** for lossless in-place editing.

---

## 1. Automated Fixture & Stress Round-Trip Matrix (`v2026.46`)

| Case / File | Format / `$ACADVER` | Input Size | Entity Breakdown / Notes | Worker Strict Parse (`v5 Ok`) | `ezdxf` Audit / Status | Reference / Repro |
| :--- | :---: | ---: | :--- | :--- | :--- | :--- |
| `tests/fixtures/viewport_associations.dxf` | DXF `AC1021` | `7,790` B (`0.01 MiB`) | `16 -> 59` entities (`+1 LINE`, synthesizes `*D0`–`*D6` for unbaked `*D0` dims); `59 -> 59` idempotent | **PASS** (`52,987` B bincode, `62.4 ms`) | `ezdxf` recover fixes `7 -> 2`; `doc.audit()` `0` err ([PHASE_0_REPORT.md](file:///home/surfcu/ocs-next/docs/PHASE_0_REPORT.md)) | [UPSTREAM_ISSUES.md §1A](file:///home/surfcu/ocs-next/docs/UPSTREAM_ISSUES.md) |
| `tests/fixtures/page-setups-metric.dxf` | DXF `AC1027` | `136,437` B (`0.13 MiB`) | `38 -> 18` entities (`*D3` preserved; unreferenced `*D1`, `*D2` pruned) | **PASS** (`136,267` B bincode, `7.6 ms`) | `doc.audit()` `0` err, `0` fixes ([PHASE_0_REPORT.md](file:///home/surfcu/ocs-next/docs/PHASE_0_REPORT.md)) | [UPSTREAM_ISSUES.md §1B](file:///home/surfcu/ocs-next/docs/UPSTREAM_ISSUES.md) |
| `tests/fixtures/page-setups-metric.dwg` | DWG `AC1027` | `37,821` B (`0.04 MiB`) | Round-tripped clean (`31,283` B) and `+1 LINE` (`31,346` B) via `ocs_save`, valid `AC1027` | **PASS** (`104,460` B bincode, `53.2 ms`) | **ODA `Audit=1` + `ezdxf` PASS** (`0` err, `0` fixes; `2->2->3` msp) | §2 below |
| `tests/fixtures/embedded-image-print.dxf` | DXF `AC1024` | `54,008` B (`0.05 MiB`) | `11 -> 11` entities (`_ARCHTICK`, `_CLOSEDFILLED`, `_CLOSEDBLANK`, `SyntheticImage`) | **PASS** (`83,650` B bincode, `5.7 ms`) | `doc.audit()` `0` err, `1` recover fix ([PHASE_0_REPORT.md](file:///home/surfcu/ocs-next/docs/PHASE_0_REPORT.md)) | DWG 2018 ODA check `0/0` in §2 |
| `tests/fixtures/repro-shared-dim-block.dxf` | DXF `AC1021` | `2,927` B | Minimal repro: existing `*D0` shared by `DIMENSION` `201` & `202` | **PASS** (`44,738` B bincode) | Structural repro verified (`verify-dim-blocks.mjs`); upstream fixed in `#3022` / `v2026.46` | [UPSTREAM_ISSUES.md §2](file:///home/surfcu/ocs-next/docs/UPSTREAM_ISSUES.md) |
| `synthetic-20mib.dxf` (stress profile) | DXF `AC1027` | `20,971,565` B (`20.00 MiB`) | `158,154` entities (`LINE`, `CIRCLE`, closed `LWPOLYLINE`) | **PASS** (`41,399,851` B bincode, `1,212.5 ms`) | Worker WASM heap: `6.50 -> 224.25 MiB (+217.75 MiB)` | [profile-large-dxf.mjs](file:///home/surfcu/ocs-next/scripts/profile-large-dxf.mjs) |
| `synthetic-50mib.dxf` (stress profile) | DXF `AC1027` | `52,428,876` B (`50.00 MiB`) | `394,849` entities (`LINE`, `CIRCLE`, closed `LWPOLYLINE`) | **PASS** (`103,177,200` B bincode, `3,022.8 ms`) | Worker WASM heap: `6.50 -> 515.94 MiB (+509.44 MiB)` | [profile-large-dxf.mjs](file:///home/surfcu/ocs-next/scripts/profile-large-dxf.mjs) |

---

## 2. Automated External CAD `.dwg` `AUDIT` / `RECOVER` Gate Matrix (`R14`–`2018`)

Executed automatically via [verify-dwg-audit.sh](file:///home/surfcu/ocs-next/scripts/verify-dwg-audit.sh) against `HakanSeven12/OpenCADStudio` `v2026.46` (`ocs_save` worker wire protocol + compiled `ocs_web_worker` WASM re-parse) inside `ocs-dwg-audit:local` (`Ubuntu 24.04` + `Xvfb` + **ODA File Converter `v27.10.0.0`** with `Audit=1` + **`ezdxf 1.4.5`** `doc.audit()` / `recover.readfile()`). Every fixture was tested as both a **clean round-trip** and a **`+1 LINE` edited round-trip** (`22/22` outputs re-parsed strictly in `ocs_web_worker`, `0` ODA `.err` files, `0` `ezdxf` audit errors, `0` `ezdxf` recover fixes):

| DWG Format Version | Sample Drawing Source | Input -> Clean / Edited Size (B) | Output `$ACADVER` | External Tool (`ODAFileConverter v27.10` + `ezdxf 1.4.5`) | `AUDIT` Errors | `RECOVER` Fixes | Entity / Layout / Layer Parity | Gate Status |
| :--- | :--- | :---: | :---: | :--- | :---: | :---: | :--- | :--- |
| `R14` (`AC1014`) | `ps_R14` (`page-setups-metric.dwg` via ODA `ACAD14`) | `47,913` -> `45,829` / `45,874` | `AC1014` | ODA `Audit=1` -> `ezdxf` | `0` / `0` | `0` / `0` | msp `2 -> 2 -> 3`, `4` layouts, `2` layers | **PASS** |
| `2000` (`AC1015`) | `ps_2000` (`page-setups-metric.dwg` via ODA `ACAD2000`) | `121,849` -> `119,801` / `119,862` | `AC1015` | ODA `Audit=1` -> `ezdxf` | `0` / `0` | `0` / `0` | msp `2 -> 2 -> 3`, `4` layouts, `2` layers | **PASS** |
| `2004` (`AC1018`) | `ps_2004` (`page-setups-metric.dwg` via ODA `ACAD2004`) | `32,456` -> `32,970` / `32,937` | `AC1018` | ODA `Audit=1` -> `ezdxf` | `0` / `0` | `0` / `0` | msp `2 -> 2 -> 3`, `4` layouts, `2` layers | **PASS** |
| `2007` (`AC1021`) | `ps_2007` (`page-setups-metric.dwg` via ODA `ACAD2007`) | `44,896` -> `42,688` / `42,944` | `AC1021` | ODA `Audit=1` -> `ezdxf` | `0` / `0` | `0` / `0` | msp `2 -> 2 -> 3`, `4` layouts, `2` layers | **PASS** |
| `2010` (`AC1024`) | `ps_2010` (`page-setups-metric.dwg` via ODA `ACAD2010`) | `33,363` -> `32,194` / `32,292` | `AC1024` | ODA `Audit=1` -> `ezdxf` | `0` / `0` | `0` / `0` | msp `2 -> 2 -> 3`, `4` layouts, `2` layers | **PASS** |
| `2013` (`AC1027`) | `ps_2013` (`ACAD2013`) & raw `page-setups-metric.dwg` (`ps_orig_2013`) | `32,846` -> `29,426` / `29,490` (`orig`: `37,821` -> `31,283` / `31,346`) | `AC1027` | ODA `Audit=1` -> `ezdxf` | `0` / `0` | `0` / `0` | msp `2 -> 2 -> 3`, `4` layouts, `2` layers | **PASS** |
| `2018` (`AC1032`) | `ps_2018`, `psdxf_2018`, `img_2018`, `dim_2018` (`ACAD2018`) | `ps`: `32,516` -> `29,235` / `29,301`; `psdxf`: `33,024` -> `29,873` / `29,938`; `img`: `15,513` -> `14,826` / `14,858`; `dim`: `11,736` -> `11,083` / `11,148` | `AC1032` | ODA `Audit=1` -> `ezdxf` | `0` / `0` | `0` / `0` | `ps`/`psdxf`: msp `2->2->3`, `4` layouts, `2` layers; `img`: `0->0->1`, `2` layouts, `3` layers; `dim`: `2->2->3`, `2` layouts, `2` layers | **PASS** |

> **Policy Note:** Although all 7 DWG versions (`R14`–`2018`) passed automated `ODAFileConverter v27.10.0.0` (`Audit=1`) + `ezdxf` + WASM worker verification with zero errors, `editingOriginalDwg` in [editor-host.js](file:///home/surfcu/ocs-next/src/editor-host.js) intentionally remains locked to **Save as copy** until the 1-month interactive real-drawing dogfooding gate completes (`AGENTS.md` Invariant 3).
