#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_NAME="${OCS_DWG_AUDIT_IMAGE:-ocs-dwg-audit:local}"
ODA_DEB_URL="${OCS_ODA_DEB_URL:-https://www.opendesign.com/guestfiles/get?filename=ODAFileConverter_QT6_lnxX64_11dll.deb}"
ODA_DEB_SHA256="${OCS_ODA_DEB_SHA256:-}"
REBUILD_IMAGE=0
KEEP_WORKDIR=0
REPORT_PATH=""

for arg in "$@"; do
  case "$arg" in
    --rebuild-image) REBUILD_IMAGE=1 ;;
    --keep-workdir) KEEP_WORKDIR=1 ;;
    --report=*) REPORT_PATH="${arg#*=}" ;;
    -h|--help)
      cat <<'USAGE'
Usage: scripts/verify-dwg-audit.sh [--rebuild-image] [--keep-workdir] [--report=<json-path>]

Runs the external R14-2018 .dwg round-trip AUDIT / RECOVER gate:
  1. Ensures Docker image ocs-dwg-audit:local (Ubuntu 24.04 + Xvfb + ODAFileConverter + ezdxf + libredwg-tools).
  2. Stage A: Converts canonical repo fixtures to DWG R14..2018 via ODAFileConverter (Audit=1).
  3. Stage B: Round-trips every DWG (clean and +1 LINE edited) through Open CAD Studio's Rust
              DwgReader + ocs_save worker wire boundary and re-parses via the compiled WASM worker.
  4. Stage C: Audits every OCS-saved DWG with ODAFileConverter (Audit=1), ezdxf (readfile + audit + recover),
              and libredwg dwgread (diagnostic).
USAGE
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

export PATH="$HOME/.cargo/bin:$PATH"

NODE_BIN="${OCS_NODE_BIN:-}"
if [[ -z "${NODE_BIN}" ]]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  elif [[ -x "$HOME/.local/node/bin/node" ]]; then
    NODE_BIN="$HOME/.local/node/bin/node"
  else
    echo "FAIL: node binary not found; set OCS_NODE_BIN" >&2
    exit 1
  fi
fi

for cmd in docker cargo python3 "${NODE_BIN}"; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "FAIL: required command '$cmd' not found" >&2
    exit 1
  }
done

WORKER_JS="${ROOT_DIR}/public/wasm/worker_pkg/ocs_web_worker.js"
WORKER_WASM="${ROOT_DIR}/public/wasm/worker_pkg/ocs_web_worker_bg.wasm"
[[ -f "${WORKER_JS}" && -f "${WORKER_WASM}" ]] || {
  echo "FAIL: missing compiled WASM worker assets under public/wasm/worker_pkg/. Run ./spike/build-ocs-wasm.sh --install-app first." >&2
  exit 1
}

OCS_SAVE_TOML="${ROOT_DIR}/vendor/OpenCADStudio/crates/ocs_save/Cargo.toml"
OCS_LOCK="${ROOT_DIR}/vendor/OpenCADStudio/Cargo.lock"
[[ -f "${OCS_SAVE_TOML}" && -f "${OCS_LOCK}" ]] || {
  echo "FAIL: missing vendor/OpenCADStudio/crates/ocs_save/Cargo.toml or Cargo.lock" >&2
  exit 1
}

WORKDIR="$(mktemp -d /tmp/ocs-dwg-audit-XXXXXX)"
cleanup() {
  if (( KEEP_WORKDIR == 0 )); then
    rm -rf "${WORKDIR}"
  else
    echo "Kept audit workdir: ${WORKDIR}"
  fi
}
trap cleanup EXIT

if (( REBUILD_IMAGE == 1 )) || ! docker image inspect "${IMAGE_NAME}" >/dev/null 2>&1; then
  if [[ -z "${ODA_DEB_SHA256}" ]]; then
    if [[ "${OCS_REQUIRE_PINNED_ODA:-0}" == "1" ]]; then
      echo "FAIL: OCS_ODA_DEB_SHA256 must be set when OCS_REQUIRE_PINNED_ODA=1" >&2
      exit 1
    fi
    echo "WARN: OCS_ODA_DEB_SHA256 is unset; ODAFileConverter .deb SHA-256 will be printed but not pinned." >&2
  fi
  echo "=== Building Docker image ${IMAGE_NAME} (ODAFileConverter + ezdxf + libredwg) ==="
  CTX="${WORKDIR}/docker-ctx"
  mkdir -p "${CTX}"
  cat > "${CTX}/Dockerfile" <<'DOCKERFILE'
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ARG ODA_DEB_URL
ARG ODA_DEB_SHA256=""

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    xvfb \
    xauth \
    python3 \
    python3-venv \
    libgl1 \
    libegl1 \
    libopengl0 \
    libglib2.0-0 \
    libfontconfig1 \
    libfreetype6 \
    libdbus-1-3 \
    libnss3 \
    libx11-xcb1 \
    libxcb-cursor0 \
    libxcb-icccm4 \
    libxcb-image0 \
    libxcb-keysyms1 \
    libxcb-randr0 \
    libxcb-render-util0 \
    libxcb-shape0 \
    libxcb-xfixes0 \
    libxcb-xinerama0 \
    libxcb-util1 \
    libxkbcommon0 \
    libxkbcommon-x11-0 \
    && (apt-get install -y --no-install-recommends libredwg-tools || true) \
    && rm -rf /var/lib/apt/lists/*

RUN cd /usr/lib/x86_64-linux-gnu && \
    if [ -f libxcb-util.so.1 ] && [ ! -f libxcb-util.so.0 ]; then \
      ln -s libxcb-util.so.1 libxcb-util.so.0; \
    fi

RUN curl -fsSL "${ODA_DEB_URL}" -o /tmp/oda.deb && \
    ACTUAL_ODA_SHA="$(sha256sum /tmp/oda.deb | awk '{print $1}')" && \
    echo "ODAFileConverter .deb SHA-256: ${ACTUAL_ODA_SHA}" && \
    if [ -n "${ODA_DEB_SHA256}" ] && [ "${ACTUAL_ODA_SHA}" != "${ODA_DEB_SHA256}" ]; then \
      echo "ERROR: ODA .deb SHA-256 mismatch (expected ${ODA_DEB_SHA256}, got ${ACTUAL_ODA_SHA})" >&2; \
      exit 1; \
    fi && \
    dpkg-deb --info /tmp/oda.deb && \
    apt-get update && \
    apt-get install -y --no-install-recommends /tmp/oda.deb && \
    rm -f /tmp/oda.deb && \
    rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/venv && \
    /opt/venv/bin/pip install --no-cache-dir --upgrade pip && \
    /opt/venv/bin/pip install --no-cache-dir "ezdxf==1.4.5"

ENV PATH="/opt/venv/bin:${PATH}"
WORKDIR /work
DOCKERFILE
  docker build --build-arg "ODA_DEB_URL=${ODA_DEB_URL}" --build-arg "ODA_DEB_SHA256=${ODA_DEB_SHA256}" -t "${IMAGE_NAME}" "${CTX}"
fi

mkdir -p \
  "${WORKDIR}/seed" \
  "${WORKDIR}/stage_a_in" \
  "${WORKDIR}/stage_a_dxf" \
  "${WORKDIR}/stage_b_out" \
  "${WORKDIR}/stage_c_dxf" \
  "${WORKDIR}/stage_c_dxf_raw" \
  "${WORKDIR}/stage_c_dwg" \
  "${WORKDIR}/harness"

cp "${ROOT_DIR}/tests/fixtures/page-setups-metric.dwg" "${WORKDIR}/seed/page-setups-metric.dwg"
cp "${ROOT_DIR}/tests/fixtures/page-setups-metric.dxf" "${WORKDIR}/seed/page-setups-metric.dxf"
cp "${ROOT_DIR}/tests/fixtures/embedded-image-print.dxf" "${WORKDIR}/seed/embedded-image-print.dxf"
cp "${ROOT_DIR}/tests/fixtures/repro-shared-dim-block.dxf" "${WORKDIR}/seed/repro-shared-dim-block.dxf"

echo "=== Stage A: Generating canonical R14-2018 DWG inputs via ODAFileConverter ==="
cat > "${WORKDIR}/stage_a.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
mkdir -p /work/seed_ps /work/seed_other
cp /work/seed/page-setups-metric.dwg /work/seed_ps/
cp /work/seed/page-setups-metric.dxf /work/seed_other/
cp /work/seed/embedded-image-print.dxf /work/seed_other/
cp /work/seed/repro-shared-dim-block.dxf /work/seed_other/

for spec in \
  "R14:ACAD14" \
  "2000:ACAD2000" \
  "2004:ACAD2004" \
  "2007:ACAD2007" \
  "2010:ACAD2010" \
  "2013:ACAD2013" \
  "2018:ACAD2018"; do
  label="${spec%%:*}"
  oda_ver="${spec##*:}"
  out_dir="/work/stage_a_in/${label}"
  mkdir -p "${out_dir}"
  xvfb-run -a ODAFileConverter "/work/seed_ps" "${out_dir}" "${oda_ver}" "DWG" "0" "1" "*.dwg"
  mv "${out_dir}/page-setups-metric.dwg" "${out_dir}/ps_${label}.dwg"
  if [[ "${label}" == "2018" ]]; then
    xvfb-run -a ODAFileConverter "/work/seed_other" "${out_dir}" "${oda_ver}" "DWG" "0" "1" "*.dxf"
    mv "${out_dir}/page-setups-metric.dwg" "${out_dir}/psdxf_${label}.dwg"
    mv "${out_dir}/embedded-image-print.dwg" "${out_dir}/img_${label}.dwg"
    mv "${out_dir}/repro-shared-dim-block.dwg" "${out_dir}/dim_${label}.dwg"
  fi
done
cp /work/seed/page-setups-metric.dwg "/work/stage_a_in/2013/ps_orig_2013.dwg"

# Normalize Stage A inputs to DXF once so baseline entity/layer/layout counts match ODA output
for d in /work/stage_a_in/*; do
  label="$(basename "${d}")"
  mkdir -p "/work/stage_a_dxf/${label}"
  xvfb-run -a ODAFileConverter "${d}" "/work/stage_a_dxf/${label}" "ACAD2018" "DXF" "0" "1" "*.dwg"
done

# Fail fast if Stage A ODA conversions produced any .err files
stage_a_errs="$(find /work/stage_a_in /work/stage_a_dxf -type f -name '*.err' | sort)"
if [[ -n "${stage_a_errs}" ]]; then
  echo "FAIL: Stage A ODAFileConverter produced .err files:" >&2
  printf '%s\n' "${stage_a_errs}" >&2
  exit 1
fi
SH
docker run --rm --user "$(id -u):$(id -g)" -e LC_ALL=C.UTF-8 -e HOME=/tmp -v "${WORKDIR}:/work" "${IMAGE_NAME}" bash /work/stage_a.sh

echo "=== Stage B: Round-tripping & editing DWGs through Open CAD Studio + ocs_save + WASM worker ==="
python3 - "${OCS_SAVE_TOML}" "${WORKDIR}/harness/Cargo.toml" "${ROOT_DIR}/vendor/OpenCADStudio/crates/ocs_save" <<'PY'
import pathlib, re, sys

toml_text = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
m = re.search(r'^document\s*=\s*\{([^\n]+)\}', toml_text, re.MULTILINE)
if not m:
    raise SystemExit("Could not locate `document = {...}` in ocs_save/Cargo.toml")
doc_inline = m.group(1)
rev_m = re.search(r'rev\s*=\s*"([^"]+)"', doc_inline)
git_m = re.search(r'git\s*=\s*"([^"]+)"', doc_inline)
feat_m = re.search(r'features\s*=\s*(\[[^\]]+\])', doc_inline)
if not (rev_m and git_m):
    raise SystemExit(f"Unexpected document dependency format: {doc_inline}")
features = feat_m.group(1) if feat_m else '["serde"]'

cargo_toml = f"""[package]
name = "ocs-dwg-roundtrip"
version = "0.1.0"
edition = "2021"

[dependencies]
ocs_save = {{ path = "{sys.argv[3]}" }}
document = {{ package = "opencaddocument", git = "{git_m.group(1)}", rev = "{rev_m.group(1)}", features = {features} }}
serde_json = "1"
"""
pathlib.Path(sys.argv[2]).write_text(cargo_toml, encoding="utf-8")
PY

cp "${OCS_LOCK}" "${WORKDIR}/harness/Cargo.lock"
mkdir -p "${WORKDIR}/harness/src"
cat > "${WORKDIR}/harness/src/main.rs" <<'RUST'
use std::env;
use std::fs;
use std::io::Cursor;
use std::path::Path;

use document::entities::{EntityType, Line};
use document::types::Vector3;
use document::DwgReader;
use serde_json::json;

fn magic6(bytes: &[u8]) -> String {
    String::from_utf8_lossy(&bytes[..bytes.len().min(6)]).into_owned()
}

fn roundtrip_dwg(doc: &document::Document) -> Result<Vec<u8>, String> {
    let req = ocs_save::encode_request(doc, "dwg")?;
    let (decoded, ext) = ocs_save::decode_request(&req)?;
    let serialized = ocs_save::serialize_document(&decoded, &ext);
    let resp = ocs_save::encode_response(serialized)?;
    ocs_save::decode_response(&resp)?
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().collect();
    if args.len() != 4 {
        return Err("Usage: ocs-dwg-roundtrip <in_dir> <out_dir> <summary.json>".into());
    }
    let in_dir = Path::new(&args[1]);
    let out_dir = Path::new(&args[2]);
    let summary_path = Path::new(&args[3]);

    let mut cases = Vec::new();
    let mut version_dirs: Vec<_> = fs::read_dir(in_dir)?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .collect();
    version_dirs.sort_by_key(|e| e.file_name());

    for vdir in version_dirs {
        let ver_label = vdir.file_name().to_string_lossy().into_owned();
        let mut files: Vec<_> = fs::read_dir(vdir.path())?
            .filter_map(Result::ok)
            .filter(|e| {
                e.path()
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.eq_ignore_ascii_case("dwg"))
                    .unwrap_or(false)
            })
            .collect();
        files.sort_by_key(|e| e.file_name());

        for entry in files {
            let path = entry.path();
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("drawing")
                .to_string();
            let raw = fs::read(&path)?;
            let in_magic = magic6(&raw);
            let outcome = DwgReader::from_stream(Cursor::new(&raw)).read_with_stats()?;
            if outcome.stats.recovered() {
                return Err(format!("{stem}: DwgReader entered recovery mode").into());
            }
            if outcome.stats.skipped_source_records > 0 {
                return Err(format!(
                    "{stem}: DwgReader skipped {} records",
                    outcome.stats.skipped_source_records
                )
                .into());
            }
            if !outcome.stats.stream_completed {
                return Err(format!("{stem}: DwgReader stream incomplete").into());
            }

            let doc_version = format!("{:?}", outcome.document.version);
            let in_entities = outcome.document.entities().count();
            let clean_bytes = roundtrip_dwg(&outcome.document)?;
            let clean_name = format!("{ver_label}__{stem}.clean.dwg");
            let clean_out = out_dir.join(&clean_name);
            fs::write(&clean_out, &clean_bytes)?;

            let mut edited_doc = outcome.document.clone();
            let mut line = Line::new();
            line.start = Vector3::new(0.0, 0.0, 0.0);
            line.end = Vector3::new(100.0, 100.0, 0.0);
            line.common.layer = "0".to_string();
            line.common.handle = edited_doc.allocate_handle();
            edited_doc.add_entity(EntityType::Line(line))?;

            let edited_bytes = roundtrip_dwg(&edited_doc)?;
            let edited_name = format!("{ver_label}__{stem}.edited.dwg");
            let edited_out = out_dir.join(&edited_name);
            fs::write(&edited_out, &edited_bytes)?;

            cases.push(json!({
                "versionLabel": ver_label,
                "stem": stem,
                "docVersion": doc_version,
                "inputMagic": in_magic,
                "inputBytes": raw.len(),
                "inEntities": in_entities,
                "cleanFile": clean_name,
                "cleanMagic": magic6(&clean_bytes),
                "cleanBytes": clean_bytes.len(),
                "editedFile": edited_name,
                "editedMagic": magic6(&edited_bytes),
                "editedBytes": edited_bytes.len(),
            }));
        }
    }

    fs::write(summary_path, serde_json::to_string_pretty(&cases)?)?;
    Ok(())
}
RUST

(
  cd "${WORKDIR}/harness"
  if ! cargo run --release --offline -- "${WORKDIR}/stage_a_in" "${WORKDIR}/stage_b_out" "${WORKDIR}/stage_b.json"; then
    cargo run --release -- "${WORKDIR}/stage_a_in" "${WORKDIR}/stage_b_out" "${WORKDIR}/stage_b.json"
  fi
)

"${NODE_BIN}" - "${WORKER_JS}" "${WORKER_WASM}" "${WORKDIR}/stage_b_out" "${WORKDIR}/stage_b.json" <<'NODE'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [workerJs, workerWasm, outDir, summaryPath] = process.argv.slice(2)
const mod = await import(pathToFileURL(workerJs).href)
mod.initSync({ module: await readFile(workerWasm) })

const cases = JSON.parse(await readFile(summaryPath, 'utf8'))
for (const c of cases) {
  for (const fn of [c.cleanFile, c.editedFile]) {
    const bytes = await readFile(join(outDir, fn))
    const encoded = mod.parse_document(fn, bytes, false, '', () => {})
    const prefixHex = Buffer.from(encoded.slice(0, 6)).toString('hex')
    assert.equal(prefixHex, '070000000000', `${fn}: expected v7 Ok prefix, got ${prefixHex}`)
  }
}
console.log(`PASS: WASM worker strictly re-parsed ${cases.length * 2} round-tripped DWG outputs (v7 Ok)`)
NODE

echo "=== Stage C: Auditing all OCS-saved DWGs via ODAFileConverter (Audit=1), ezdxf, and dwgread ==="
cat > "${WORKDIR}/stage_c_verify.py" <<'PY'
import json
import pathlib
import shutil
import subprocess
import sys
import ezdxf
from ezdxf import recover

stage_b = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
stage_a_dxf = pathlib.Path(sys.argv[2])
stage_c_dxf = pathlib.Path(sys.argv[3])
stage_c_dxf_raw = pathlib.Path(sys.argv[4])
stage_c_dwg = pathlib.Path(sys.argv[5])
stage_b_out = pathlib.Path(sys.argv[6])
report_out = pathlib.Path(sys.argv[7])

err_files = sorted(
    list(stage_c_dxf.glob("*.err"))
    + list(stage_c_dxf_raw.glob("*.err"))
    + list(stage_c_dwg.glob("*.err"))
)
if err_files:
    details = "\n".join(f"{p.name}: {p.read_text(errors='replace')}" for p in err_files)
    raise SystemExit(f"ODAFileConverter produced .err files:\n{details}")

def inspect_dxf(path: pathlib.Path):
    doc = ezdxf.readfile(path)
    auditor = doc.audit()
    rec_doc, rec_aud = recover.readfile(path)
    msp_count = len(doc.modelspace())
    all_count = sum(len(layout) for layout in doc.layouts)
    layout_names = sorted(doc.layouts.names())
    layers = sorted(layer.dxf.name for layer in doc.layers)
    return {
        "auditErrors": len(auditor.errors),
        "auditFixes": len(auditor.fixes),
        "recoverErrors": len(rec_aud.errors),
        "recoverFixes": len(rec_aud.fixes),
        "modelspaceEntities": msp_count,
        "allLayoutEntities": all_count,
        "layouts": layout_names,
        "layerCount": len(layers),
        "acadver": doc.dxfversion,
    }

def run_dwgread(dwg_path: pathlib.Path):
    if not shutil.which("dwgread"):
        return None
    proc = subprocess.run(["dwgread", "-v0", str(dwg_path)], capture_output=True, text=True)
    return proc.returncode

results = []
failures = []
for c in stage_b:
    ver = c["versionLabel"]
    stem = c["stem"]
    base_dxf = stage_a_dxf / ver / f"{stem}.dxf"
    clean_dxf = stage_c_dxf / f"{ver}__{stem}.clean.dxf"
    edited_dxf = stage_c_dxf / f"{ver}__{stem}.edited.dxf"
    clean_dxf_raw = stage_c_dxf_raw / f"{ver}__{stem}.clean.dxf"
    edited_dxf_raw = stage_c_dxf_raw / f"{ver}__{stem}.edited.dxf"
    clean_oda_dwg = stage_c_dwg / f"{ver}__{stem}.clean.dwg"
    edited_oda_dwg = stage_c_dwg / f"{ver}__{stem}.edited.dwg"

    missing = [
        str(p)
        for p in (base_dxf, clean_dxf, edited_dxf, clean_dxf_raw, edited_dxf_raw, clean_oda_dwg, edited_oda_dwg)
        if not p.is_file()
    ]
    if missing:
        failures.append(f"{ver}/{stem}: Missing ODA output(s): {missing}")
        continue

    base_info = inspect_dxf(base_dxf)
    clean_info = inspect_dxf(clean_dxf)
    edited_info = inspect_dxf(edited_dxf)
    clean_raw_info = inspect_dxf(clean_dxf_raw)
    edited_raw_info = inspect_dxf(edited_dxf_raw)
    dwgread_clean_rc = run_dwgread(stage_b_out / c["cleanFile"])
    dwgread_edited_rc = run_dwgread(stage_b_out / c["editedFile"])

    if clean_info["auditErrors"] != 0 or clean_info["recoverErrors"] != 0:
        failures.append(f"{ver}/{stem} clean (Audit=1): ezdxf audit/recover errors ({clean_info})")
    if edited_info["auditErrors"] != 0 or edited_info["recoverErrors"] != 0:
        failures.append(f"{ver}/{stem} edited (Audit=1): ezdxf audit/recover errors ({edited_info})")
    if clean_raw_info["auditErrors"] != 0 or clean_raw_info["recoverErrors"] != 0:
        failures.append(f"{ver}/{stem} clean (Audit=0 raw): ezdxf audit/recover errors ({clean_raw_info})")
    if edited_raw_info["auditErrors"] != 0 or edited_raw_info["recoverErrors"] != 0:
        failures.append(f"{ver}/{stem} edited (Audit=0 raw): ezdxf audit/recover errors ({edited_raw_info})")
    if clean_info["modelspaceEntities"] != base_info["modelspaceEntities"]:
        failures.append(
            f"{ver}/{stem}: clean modelspace expected {base_info['modelspaceEntities']} (baseline), got {clean_info['modelspaceEntities']}"
        )
    if clean_raw_info["modelspaceEntities"] != base_info["modelspaceEntities"]:
        failures.append(
            f"{ver}/{stem}: raw (Audit=0) clean modelspace expected {base_info['modelspaceEntities']}, got {clean_raw_info['modelspaceEntities']}"
        )
    if edited_info["modelspaceEntities"] != clean_info["modelspaceEntities"] + 1:
        failures.append(
            f"{ver}/{stem}: edited modelspace expected {clean_info['modelspaceEntities'] + 1}, got {edited_info['modelspaceEntities']}"
        )
    if edited_raw_info["modelspaceEntities"] != clean_raw_info["modelspaceEntities"] + 1:
        failures.append(
            f"{ver}/{stem}: raw (Audit=0) edited modelspace expected {clean_raw_info['modelspaceEntities'] + 1}, got {edited_raw_info['modelspaceEntities']}"
        )
    if clean_info["layouts"] != base_info["layouts"]:
        failures.append(f"{ver}/{stem}: layout parity mismatch clean={clean_info['layouts']} base={base_info['layouts']}")
    if clean_info["layerCount"] != base_info["layerCount"]:
        failures.append(f"{ver}/{stem}: layerCount mismatch clean={clean_info['layerCount']} base={base_info['layerCount']}")

    results.append({
        **c,
        "base": base_info,
        "cleanOda": clean_info,
        "editedOda": edited_info,
        "cleanOdaRaw": clean_raw_info,
        "editedOdaRaw": edited_raw_info,
        "dwgreadCleanRc": dwgread_clean_rc,
        "dwgreadEditedRc": dwgread_edited_rc,
    })

report_out.write_text(json.dumps(results, indent=2), encoding="utf-8")
if failures:
    raise SystemExit("FAIL:\n" + "\n".join(failures))
PY

cat > "${WORKDIR}/stage_c.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
ODA_VER="$(dpkg-query -W -f='${Version}' odafileconverter 2>/dev/null || echo unknown)"
EZDXF_VER="$(python3 -c 'import ezdxf; print(ezdxf.__version__)' 2>/dev/null || echo unknown)"
DWGREAD_STATE="absent (diagnostic skipped)"
if command -v dwgread >/dev/null 2>&1; then
  DWGREAD_STATE="present (diagnostic)"
fi
echo "Audit toolchain: ODAFileConverter=${ODA_VER}, ezdxf=${EZDXF_VER}, dwgread=${DWGREAD_STATE}"
xvfb-run -a ODAFileConverter "/work/stage_b_out" "/work/stage_c_dxf" "ACAD2018" "DXF" "0" "1" "*.dwg"
xvfb-run -a ODAFileConverter "/work/stage_b_out" "/work/stage_c_dxf_raw" "ACAD2018" "DXF" "0" "0" "*.dwg"
xvfb-run -a ODAFileConverter "/work/stage_b_out" "/work/stage_c_dwg" "ACAD2018" "DWG" "0" "1" "*.dwg"
python3 /work/stage_c_verify.py /work/stage_b.json /work/stage_a_dxf /work/stage_c_dxf /work/stage_c_dxf_raw /work/stage_c_dwg /work/stage_b_out /work/final_report.json
SH

docker run --rm --user "$(id -u):$(id -g)" -e LC_ALL=C.UTF-8 -e HOME=/tmp -v "${WORKDIR}:/work" "${IMAGE_NAME}" bash /work/stage_c.sh

if [[ -n "${REPORT_PATH}" ]]; then
  cp "${WORKDIR}/final_report.json" "${REPORT_PATH}"
fi

python3 - "${WORKDIR}/final_report.json" <<'PY'
import json, pathlib, sys

rows = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
print("version\tstem\tinMagic\toutMagic\tinBytes\tcleanBytes\teditedBytes\tcleanErr/Fix\teditedErr/Fix\tmsp(base->clean->edit)\tlayouts\tlayers\tdwgreadRc")
for r in rows:
    b, c, e = r["base"], r["cleanOda"], r["editedOda"]
    print(
        f"{r['versionLabel']}\t{r['stem']}\t{r['inputMagic']}\t{r['cleanMagic']}\t"
        f"{r['inputBytes']}\t{r['cleanBytes']}\t{r['editedBytes']}\t"
        f"{c['auditErrors']}/{c['recoverFixes']}\t{e['auditErrors']}/{e['recoverFixes']}\t"
        f"{b['modelspaceEntities']}->{c['modelspaceEntities']}->{e['modelspaceEntities']}\t"
        f"{len(c['layouts'])}\t{c['layerCount']}\t{r['dwgreadCleanRc']}/{r['dwgreadEditedRc']}"
    )
PY

echo "ALL EXTERNAL DWG AUDIT CHECKS PASSED"
