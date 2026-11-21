#!/usr/bin/env bash
set -euo pipefail

# Ensure standard cargo installation directory is on PATH
export PATH="$HOME/.cargo/bin:$PATH"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR_DIR="${ROOT_DIR}/vendor/OpenCADStudio"
PATCH_DIR="${ROOT_DIR}/patches"
SPIKE_DIST="${ROOT_DIR}/spike/dist"
APP_WASM_DIR="${ROOT_DIR}/public/wasm"

OCS_REPO="${OCS_REPO:-https://github.com/HakanSeven12/OpenCADStudio.git}"
# Pin this to a concrete release tag or commit SHA during Phase 0!
OCS_REF="${OCS_REF:-v2026.46}"
OCS_FORCE_FETCH="${OCS_FORCE_FETCH:-0}"
OCS_FORCE_BUILD="${OCS_FORCE_BUILD:-0}"
OCS_ROOT_OPT_LEVEL="${OCS_ROOT_OPT_LEVEL:-s}"

INSTALL_APP=0
for arg in "$@"; do
    case "$arg" in
        --install-app) INSTALL_APP=1 ;;
        --force-build) OCS_FORCE_BUILD=1 ;;
        --root-opt-level=*)
            OCS_ROOT_OPT_LEVEL="${arg#*=}"
            if [[ "${OCS_ROOT_OPT_LEVEL}" != "s" && "${OCS_ROOT_OPT_LEVEL}" != "3" ]]; then
                echo "Error: --root-opt-level must be 's' or '3' (got '${OCS_ROOT_OPT_LEVEL}')." >&2
                exit 1
            fi
            ;;
        *)
            echo "Unknown option: $arg" >&2
            echo "Usage: $0 [--install-app] [--force-build] [--root-opt-level=s|3]" >&2
            exit 1
            ;;
    esac
done

TRUNK_OUT="${VENDOR_DIR}/dist/app"
REUSE_EXISTING=0

shopt -s nullglob
patches=("${PATCH_DIR}"/*.patch)
main_wasms=("${TRUNK_OUT}"/OpenCADStudio-*_bg.wasm)
if [[ "${OCS_FORCE_BUILD}" != "1" ]] \
    && [[ -d "${VENDOR_DIR}/.git" ]] \
    && [[ -f "${TRUNK_OUT}/worker_pkg/ocs_web_worker_bg.wasm" ]] \
    && (( ${#main_wasms[@]} > 0 )); then
    HEAD_COMMIT="$(git -C "${VENDOR_DIR}" rev-parse --verify HEAD 2>/dev/null || true)"
    TARGET_COMMIT="$(git -C "${VENDOR_DIR}" rev-parse --verify "${OCS_REF}^{commit}" 2>/dev/null || true)"
    if [[ -n "${HEAD_COMMIT}" && "${HEAD_COMMIT}" == "${TARGET_COMMIT}" ]]; then
        PATCHES_APPLIED=1
        for p in "${patches[@]}"; do
            if ! git -C "${VENDOR_DIR}" apply --check --reverse "$p" >/dev/null 2>&1; then
                PATCHES_APPLIED=0
                break
            fi
        done
        if (( PATCHES_APPLIED == 1 )); then
            REUSE_EXISTING=1
            echo "Reusing existing up-to-date WASM build in ${TRUNK_OUT} (pass --force-build to recompile)."
        fi
    fi
fi

if (( REUSE_EXISTING == 0 )); then
    for cmd in git cargo rustup trunk wasm-bindgen; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            echo "Error: '$cmd' is not installed or not in PATH." >&2
            if [[ "$cmd" == "trunk" || "$cmd" == "wasm-bindgen" ]]; then
                echo "Install with: cargo install trunk wasm-bindgen-cli" >&2
            fi
            exit 1
        fi
    done

    if ! rustup target list --installed | grep -qx "wasm32-unknown-unknown"; then
        echo "Adding rustup target wasm32-unknown-unknown..."
        rustup target add wasm32-unknown-unknown
    fi

    mkdir -p "${ROOT_DIR}/vendor"
    if [[ ! -d "${VENDOR_DIR}/.git" ]] || ! git -C "${VENDOR_DIR}" rev-parse --verify HEAD >/dev/null 2>&1; then
        echo "Cloning ${OCS_REPO} into ${VENDOR_DIR}..."
        rm -rf "${VENDOR_DIR}"
        git clone "${OCS_REPO}" "${VENDOR_DIR}"
    fi

    echo "Checking out OpenCADStudio ref '${OCS_REF}'..."
    if [[ "${OCS_FORCE_FETCH}" == "1" ]] || ! git -C "${VENDOR_DIR}" rev-parse --verify "${OCS_REF}^{commit}" >/dev/null 2>&1; then
        git -C "${VENDOR_DIR}" fetch --tags origin
    fi
    git -C "${VENDOR_DIR}" reset --hard
    git -C "${VENDOR_DIR}" clean -fd
    git -C "${VENDOR_DIR}" checkout --force "${OCS_REF}"

    WB_LOCK_VER="$(sed -n '/name = "wasm-bindgen"/{n;s/version = "\(.*\)"/\1/p;q;}' "${VENDOR_DIR}/Cargo.lock")"
    if [[ -n "${WB_LOCK_VER}" ]]; then
        if [[ -d "${HOME}/.cache/trunk/wasm-bindgen-${WB_LOCK_VER}" ]]; then
            export PATH="${HOME}/.cache/trunk/wasm-bindgen-${WB_LOCK_VER}:$PATH"
        fi
        WB_CLI_VER="$(wasm-bindgen --version | awk '{print $2}')"
        if [[ "${WB_CLI_VER}" != "${WB_LOCK_VER}" ]]; then
            echo "Error: wasm-bindgen CLI version '${WB_CLI_VER}' does not match Cargo.lock '${WB_LOCK_VER}'." >&2
            exit 1
        fi
    fi

    if (( ${#patches[@]} > 0 )); then
        for p in "${patches[@]}"; do
            echo "Applying patch $(basename "$p")..."
            git -C "${VENDOR_DIR}" apply "$p"
        done
    else
        echo "No local patches found in ${PATCH_DIR} (building clean upstream)."
    fi

    MEM_KB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
    LOW_MEM_BUILD=0
    if [[ "${OCS_LOW_MEM_BUILD:-auto}" == "1" ]]; then
        LOW_MEM_BUILD=1
    elif [[ "${OCS_LOW_MEM_BUILD:-auto}" == "auto" ]] && (( MEM_KB > 0 && MEM_KB < 16777216 )); then
        LOW_MEM_BUILD=1
    fi

    echo "Applying deterministic root crate profile: opt-level = \"${OCS_ROOT_OPT_LEVEL}\" (all CAD/rendering crates remain opt-level = 3)."
    printf '\n[profile.release.package.OpenCADStudio]\nopt-level = "%s"\n' "${OCS_ROOT_OPT_LEVEL}" >> "${VENDOR_DIR}/.cargo/config.toml"

    if (( LOW_MEM_BUILD == 1 )); then
        echo "Note: Host RAM < 16 GiB detected; setting CARGO_BUILD_JOBS=1 to avoid rustc OOM."
    fi

    if [[ -d "${HOME}/.cache/trunk/wasm-opt-version_131/bin" ]]; then
        export PATH="${HOME}/.cache/trunk/wasm-opt-version_131/bin:$PATH"
        export TRUNK_TOOLS_WASM_OPT="${TRUNK_TOOLS_WASM_OPT:-version_131}"
    fi

    echo "Building OpenCADStudio for wasm32-unknown-unknown via Trunk..."
    (
        cd "${VENDOR_DIR}"
        if (( LOW_MEM_BUILD == 1 )); then
            export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-1}"
        fi
        TRUNK_OFFLINE_ARGS=()
        if [[ "${OCS_FORCE_FETCH}" != "1" && -d "${VENDOR_DIR}/target" ]]; then
            TRUNK_OFFLINE_ARGS+=(--offline)
        fi
        trunk build --skip-version-check "${TRUNK_OFFLINE_ARGS[@]}" --locked --release --public-url "./" --dist dist/app --html-output index.html web-app.html
    )

    if [[ ! -d "${TRUNK_OUT}" ]]; then
        echo "Error: Trunk output directory not found at ${TRUNK_OUT}" >&2
        exit 1
    fi

    # Trunk runs wasm-opt on the main OpenCADStudio WASM via data-wasm-opt="z"
    # BEFORE computing its content-hashed filename and SRI integrity hash.
    # Only optimize worker_pkg/*.wasm here (built by post_build hook without SRI).
    if command -v wasm-opt >/dev/null 2>&1; then
        for wasm_file in "${TRUNK_OUT}/worker_pkg"/*.wasm; do
            [[ -f "$wasm_file" ]] || continue
            echo "Optimizing $(basename "$wasm_file") with wasm-opt -Oz..."
            wasm-opt -Oz "$wasm_file" -o "$wasm_file"
        done
    else
        echo "Note: 'wasm-opt' (binaryen) not found; skipping post-build worker WASM size shrink."
    fi

    python3 - "${TRUNK_OUT}" <<'PY'
import base64
import hashlib
import pathlib
import re
import sys

dist_dir = pathlib.Path(sys.argv[1])
index_html = (dist_dir / "index.html").read_text(encoding="utf-8")
links = re.findall(r'<link\b[^>]*>', index_html)
checked = 0
for tag in links:
    href_m = re.search(r'\bhref="([^"]+)"', tag)
    sri_m = re.search(r'\bintegrity="sha384-([^"]+)"', tag)
    if not (href_m and sri_m):
        continue
    rel = href_m.group(1).lstrip("./")
    asset = dist_dir / rel
    if not asset.is_file():
        sys.exit(f"SRI check failed: missing asset {asset}")
    actual = base64.b64encode(hashlib.sha384(asset.read_bytes()).digest()).decode("ascii")
    if actual != sri_m.group(1):
        sys.exit(f"SRI mismatch for {rel}: html={sri_m.group(1)} actual={actual}")
    checked += 1
if checked == 0:
    sys.exit("SRI check failed: no integrity attributes found in index.html")
print(f"Verified {checked} SRI integrity hashes in {dist_dir / 'index.html'}")
PY

    if [[ -f "${TRUNK_OUT}/sw.js" ]]; then
        SW_HASH="$(find "${TRUNK_OUT}" -type f ! -name sw.js -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c 1-12)"
        sed -i "s/^const CACHE_VERSION = \"[^\"]*\";/const CACHE_VERSION = \"${SW_HASH}\";/" "${TRUNK_OUT}/sw.js"
    fi
fi

WORKER_VERSION="$(python3 - "${TRUNK_OUT}" <<'PY'
import hashlib
import pathlib
import sys

trunk_out = pathlib.Path(sys.argv[1])
hasher = hashlib.sha256()
for rel in (
    "ocs-parse-worker.js",
    "worker_pkg/ocs_web_worker.js",
    "worker_pkg/ocs_web_worker_bg.wasm",
):
    target = trunk_out / rel
    if not target.is_file():
        sys.exit(f"Missing worker file for version hash: {target}")
    hasher.update(rel.encode("utf-8"))
    hasher.update(b"\0")
    hasher.update(target.read_bytes())
print(hasher.hexdigest()[:12])
PY
)"

rm -rf "${SPIKE_DIST}"
mkdir -p "${SPIKE_DIST}"
cp -a "${TRUNK_OUT}/." "${SPIKE_DIST}/"
rm -f "${SPIKE_DIST}/.trunk-lock"
python3 - "${SPIKE_DIST}/ocs-parse-worker.js" "${WORKER_VERSION}" <<'PY'
import pathlib
import re
import sys

worker_js_path = pathlib.Path(sys.argv[1])
worker_version = sys.argv[2]
worker_js = worker_js_path.read_text(encoding="utf-8")
updated_worker_js, sub_count = re.subn(
    r"(\./worker_pkg/ocs_web_worker(?:_bg\.wasm|\.js)\?v=\d+)(?:&b=[0-9a-f]+)?",
    rf"\1&b={worker_version}",
    worker_js,
)
if sub_count != 2:
    sys.exit(f"Expected 2 worker_pkg URLs in {worker_js_path}, patched {sub_count}")
worker_js_path.write_text(updated_worker_js, encoding="utf-8")
PY
mkdir -p "${SPIKE_DIST}/fixtures"
for fixture_name in \
    viewport_associations.dxf \
    page-setups-metric.dwg \
    page-setups-metric.dxf \
    embedded-image-print.dxf; do
    if [[ -f "${ROOT_DIR}/tests/fixtures/${fixture_name}" ]]; then
        cp -f "${ROOT_DIR}/tests/fixtures/${fixture_name}" "${SPIKE_DIST}/fixtures/"
    fi
done
chmod -R u=rwX,go=rX "${SPIKE_DIST}"
echo "Copied web bundle to ${SPIKE_DIST}"

if (( INSTALL_APP == 1 )); then
    mkdir -p "${APP_WASM_DIR}"
    find "${APP_WASM_DIR}" -mindepth 1 ! -name '.gitkeep' ! -name '.htaccess' -exec rm -rf {} +
    cp -a "${TRUNK_OUT}/." "${APP_WASM_DIR}/"

    OCS_COMMIT="$(git -C "${VENDOR_DIR}" rev-parse HEAD 2>/dev/null || echo unknown)"
    python3 - "${TRUNK_OUT}" "${APP_WASM_DIR}" "${OCS_REF}" "${OCS_COMMIT}" "${WORKER_VERSION}" <<'PY'
import json
import pathlib
import re
import sys

trunk_out = pathlib.Path(sys.argv[1])
app_wasm = pathlib.Path(sys.argv[2])
ocs_ref = sys.argv[3]
ocs_commit = sys.argv[4]
worker_version = sys.argv[5]

index_html = (trunk_out / "index.html").read_text(encoding="utf-8")
js_match = re.search(r"from\s+['\"]\.\/(OpenCADStudio-[0-9a-f]+\.js)['\"]", index_html)
wasm_match = re.search(r"module_or_path:\s*['\"]\.\/(OpenCADStudio-[0-9a-f]+_bg\.wasm)['\"]", index_html)
if not js_match or not wasm_match:
    sys.exit("Failed to extract paired JS/WASM filenames from index.html")

js_name = js_match.group(1)
wasm_name = wasm_match.group(1)
if not (app_wasm / js_name).is_file() or not (app_wasm / wasm_name).is_file():
    sys.exit(f"Missing paired bundle files in {app_wasm}: {js_name}, {wasm_name}")

worker_js_path = app_wasm / "ocs-parse-worker.js"
worker_js = worker_js_path.read_text(encoding="utf-8")
updated_worker_js, sub_count = re.subn(
    r"(\./worker_pkg/ocs_web_worker(?:_bg\.wasm|\.js)\?v=\d+)(?:&b=[0-9a-f]+)?",
    rf"\1&b={worker_version}",
    worker_js,
)
if sub_count != 2:
    sys.exit(f"Expected 2 worker_pkg URLs in ocs-parse-worker.js, patched {sub_count}")
worker_js_path.write_text(updated_worker_js, encoding="utf-8")

manifest = {
    "js": js_name,
    "wasm": wasm_name,
    "workerVersion": worker_version,
    "ocsRef": ocs_ref,
    "ocsCommit": ocs_commit,
}
(app_wasm / "asset-manifest.json").write_text(
    json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
)
print(f"Wrote {app_wasm / 'asset-manifest.json'} (workerVersion={worker_version})")
PY

    rm -f \
        "${APP_WASM_DIR}/.trunk-lock" \
        "${APP_WASM_DIR}/index.html" \
        "${APP_WASM_DIR}/ocs-control.js" \
        "${APP_WASM_DIR}/sw.js" \
        "${APP_WASM_DIR}/app.webmanifest" \
        "${APP_WASM_DIR}/fonts/generate.sh"

    chmod -R u=rwX,go=rX "${APP_WASM_DIR}"
    echo "Installed web bundle into Nextcloud app asset folder: ${APP_WASM_DIR}"
fi

echo "Done. Test Phase 0 harness with:"
echo "  python3 -m http.server 8080 --directory \"${ROOT_DIR}/spike\""
echo "  Then open http://localhost:8080/host.html"
