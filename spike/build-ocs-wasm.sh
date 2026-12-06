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
# Pin this to a concrete release tag or commit SHA!
DEFAULT_OCS_REF="23e2b277239d95367edbf16eaf82b44ccddfa375"
OCS_REF="${OCS_REF:-${DEFAULT_OCS_REF}}"
EXPLICIT_EXPECTED_COMMIT="${OCS_EXPECTED_COMMIT:-}"
OCS_EXPECTED_COMMIT="${OCS_EXPECTED_COMMIT:-23e2b277239d95367edbf16eaf82b44ccddfa375}"
OCS_FORCE_FETCH="${OCS_FORCE_FETCH:-0}"
OCS_FORCE_BUILD="${OCS_FORCE_BUILD:-0}"
OCS_OPT_LEVEL="${OCS_OPT_LEVEL:-${OCS_ROOT_OPT_LEVEL:-s}}"
OCS_LTO="${OCS_LTO:-thin}"
OCS_KEEP_FONTS="${OCS_KEEP_FONTS:-latin,greek}"

INSTALL_APP=0
for arg in "$@"; do
    case "$arg" in
        --install-app) INSTALL_APP=1 ;;
        --force-build) OCS_FORCE_BUILD=1 ;;
        --opt-level=*|--root-opt-level=*)
            OCS_OPT_LEVEL="${arg#*=}"
            ;;
        --lto=*)
            OCS_LTO="${arg#*=}"
            ;;
        --keep-fonts=*)
            OCS_KEEP_FONTS="${arg#*=}"
            ;;
        *)
            echo "Unknown option: $arg" >&2
            echo "Usage: $0 [--install-app] [--force-build] [--opt-level=s|z|3] [--lto=thin|fat|off] [--keep-fonts=latin,greek|all]" >&2
            exit 1
            ;;
    esac
done

if [[ "${OCS_OPT_LEVEL}" != "s" && "${OCS_OPT_LEVEL}" != "z" && "${OCS_OPT_LEVEL}" != "3" ]]; then
    echo "Error: --opt-level must be 's', 'z', or '3' (got '${OCS_OPT_LEVEL}')." >&2
    exit 1
fi
if [[ "${OCS_LTO}" != "thin" && "${OCS_LTO}" != "fat" && "${OCS_LTO}" != "off" ]]; then
    echo "Error: --lto must be 'thin', 'fat', or 'off' (got '${OCS_LTO}')." >&2
    exit 1
fi
if [[ -z "${OCS_KEEP_FONTS}" ]]; then
    echo "Error: --keep-fonts must not be empty (use 'all' or comma-separated stems like 'latin,greek')." >&2
    exit 1
fi

TRUNK_OUT="${VENDOR_DIR}/dist/app"
REUSE_EXISTING=0
EXPECTED_PROFILE="opt_level=${OCS_OPT_LEVEL} lto=${OCS_LTO}"

shopt -s nullglob
patches=("${PATCH_DIR}"/*.patch)
main_wasms=("${TRUNK_OUT}"/OpenCADStudio-*_bg.wasm)
if [[ "${OCS_FORCE_BUILD}" != "1" ]] \
    && [[ -d "${VENDOR_DIR}/.git" ]] \
    && [[ -f "${TRUNK_OUT}/worker_pkg/ocs_web_worker_bg.wasm" ]] \
    && [[ -f "${TRUNK_OUT}/.ocs-build-profile" ]] \
    && (( ${#main_wasms[@]} > 0 )); then
    ACTUAL_PROFILE="$(tr '\n' ' ' < "${TRUNK_OUT}/.ocs-build-profile" | sed 's/ $//')"
    HEAD_COMMIT="$(git -C "${VENDOR_DIR}" rev-parse --verify HEAD 2>/dev/null || true)"
    TARGET_COMMIT="$(git -C "${VENDOR_DIR}" rev-parse --verify "${OCS_REF}^{commit}" 2>/dev/null || true)"
    if [[ ("${OCS_REF}" == "${DEFAULT_OCS_REF}" || -n "${EXPLICIT_EXPECTED_COMMIT}") && -n "${OCS_EXPECTED_COMMIT}" && "${TARGET_COMMIT}" != "${OCS_EXPECTED_COMMIT}" ]]; then
        echo "Error: OCS_REF '${OCS_REF}' resolved to '${TARGET_COMMIT}', expected '${OCS_EXPECTED_COMMIT}'." >&2
        exit 1
    fi
    if [[ -n "${HEAD_COMMIT}" && "${HEAD_COMMIT}" == "${TARGET_COMMIT}" && "${ACTUAL_PROFILE}" == "${EXPECTED_PROFILE}" ]]; then
        PATCHES_APPLIED=1
        for p in "${patches[@]}"; do
            if ! git -C "${VENDOR_DIR}" apply --check --reverse "$p" >/dev/null 2>&1; then
                PATCHES_APPLIED=0
                break
            fi
        done
        # Only reuse if the vendor tree has no unexpected uncommitted edits (excluding patches/ when present).
        DIRTY_FILES="$(git -C "${VENDOR_DIR}" status --porcelain --untracked-files=no 2>/dev/null || true)"
        if (( ${#patches[@]} == 0 )) && [[ -n "${DIRTY_FILES}" ]]; then
            PATCHES_APPLIED=0
        fi
        if (( PATCHES_APPLIED == 1 )); then
            REUSE_EXISTING=1
            echo "Reusing existing up-to-date WASM build in ${TRUNK_OUT} (${EXPECTED_PROFILE}; pass --force-build to recompile)."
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

    CURRENT_ORIGIN="$(git -C "${VENDOR_DIR}" remote get-url origin 2>/dev/null || true)"
    if [[ "${CURRENT_ORIGIN}" != "${OCS_REPO}" ]]; then
        echo "Updating vendor/OpenCADStudio origin URL to ${OCS_REPO}..."
        git -C "${VENDOR_DIR}" remote set-url origin "${OCS_REPO}"
    fi

    echo "Checking out OpenCADStudio ref '${OCS_REF}'..."
    if [[ "${OCS_FORCE_FETCH}" == "1" ]] || ! git -C "${VENDOR_DIR}" rev-parse --verify "${OCS_REF}^{commit}" >/dev/null 2>&1; then
        git -C "${VENDOR_DIR}" fetch --tags origin main
    fi
    git -C "${VENDOR_DIR}" reset --hard
    git -C "${VENDOR_DIR}" clean -fd
    git -C "${VENDOR_DIR}" checkout --force "${OCS_REF}"
    CHECKED_COMMIT="$(git -C "${VENDOR_DIR}" rev-parse --verify HEAD)"
    if [[ ("${OCS_REF}" == "${DEFAULT_OCS_REF}" || -n "${EXPLICIT_EXPECTED_COMMIT}") && -n "${OCS_EXPECTED_COMMIT}" && "${CHECKED_COMMIT}" != "${OCS_EXPECTED_COMMIT}" ]]; then
        echo "Error: Checked-out OCS_REF '${OCS_REF}' is commit '${CHECKED_COMMIT}', expected '${OCS_EXPECTED_COMMIT}'." >&2
        exit 1
    fi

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

    LTO_ENV="${OCS_LTO}"
    if [[ "${OCS_LTO}" == "off" ]]; then
        LTO_ENV="false"
    fi
    echo "Applying deterministic release profile via env: CARGO_PROFILE_RELEASE_OPT_LEVEL=${OCS_OPT_LEVEL}, CARGO_PROFILE_RELEASE_LTO=${LTO_ENV}."

    if (( LOW_MEM_BUILD == 1 )); then
        echo "Note: Host RAM < 16 GiB detected; setting CARGO_BUILD_JOBS=1 to avoid rustc OOM."
        if [[ "${OCS_LTO}" != "off" ]]; then
            echo "Warning: lto = \"${OCS_LTO}\" on < 16 GiB RAM host may OOM during linking (consider --lto=off or building on a >= 16 GiB host)." >&2
        fi
    fi

    if [[ -d "${HOME}/.cache/trunk/wasm-opt-version_131/bin" ]]; then
        export PATH="${HOME}/.cache/trunk/wasm-opt-version_131/bin:$PATH"
        export TRUNK_TOOLS_WASM_OPT="${TRUNK_TOOLS_WASM_OPT:-version_131}"
    fi

    echo "Building OpenCADStudio for wasm32-unknown-unknown via Trunk..."
    (
        cd "${VENDOR_DIR}"
        export CARGO_PROFILE_RELEASE_OPT_LEVEL="${OCS_OPT_LEVEL}"
        export CARGO_PROFILE_RELEASE_LTO="${LTO_ENV}"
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

    printf 'opt_level=%s\nlto=%s\n' "${OCS_OPT_LEVEL}" "${OCS_LTO}" > "${TRUNK_OUT}/.ocs-build-profile"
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
rm -f "${SPIKE_DIST}/.trunk-lock" "${SPIKE_DIST}/.ocs-build-profile"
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
    python3 - "${TRUNK_OUT}" "${APP_WASM_DIR}" "${OCS_REPO}" "${OCS_REF}" "${OCS_COMMIT}" "${WORKER_VERSION}" "${OCS_OPT_LEVEL}" "${OCS_LTO}" "${OCS_KEEP_FONTS}" <<'PY'
import json
import pathlib
import re
import sys

trunk_out = pathlib.Path(sys.argv[1])
app_wasm = pathlib.Path(sys.argv[2])
ocs_repo = sys.argv[3]
ocs_ref = sys.argv[4]
ocs_commit = sys.argv[5]
worker_version = sys.argv[6]
opt_level = sys.argv[7]
lto = sys.argv[8]
keep_fonts = sys.argv[9]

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
    "ocsRepo": ocs_repo,
    "ocsRef": ocs_ref,
    "ocsCommit": ocs_commit,
    "optLevel": opt_level,
    "lto": lto,
    "keepFonts": keep_fonts,
}
(app_wasm / "asset-manifest.json").write_text(
    json.dumps(manifest, indent=2) + "\n", encoding="utf-8"
)
print(f"Wrote {app_wasm / 'asset-manifest.json'} (workerVersion={worker_version})")
PY

    rm -f \
        "${APP_WASM_DIR}/.trunk-lock" \
        "${APP_WASM_DIR}/.ocs-build-profile" \
        "${APP_WASM_DIR}/index.html" \
        "${APP_WASM_DIR}/app-boot.js" \
        "${APP_WASM_DIR}/analytics.js" \
        "${APP_WASM_DIR}/ocs-control.js" \
        "${APP_WASM_DIR}/sw.js" \
        "${APP_WASM_DIR}/app.webmanifest" \
        "${APP_WASM_DIR}/fonts/generate.sh" \
        "${APP_WASM_DIR}"/logo-*.svg \
        "${APP_WASM_DIR}"/app-icon-*.png \
        "${APP_WASM_DIR}"/worker_pkg/*.d.ts
    cp -p "${VENDOR_DIR}/LICENSE" "${APP_WASM_DIR}/LICENSE"

    if [[ "${OCS_KEEP_FONTS}" != "all" && -d "${APP_WASM_DIR}/fonts" ]]; then
        python3 - "${APP_WASM_DIR}/fonts" "${OCS_KEEP_FONTS}" <<'PY'
import pathlib
import sys

fonts_dir = pathlib.Path(sys.argv[1])
raw_keep = sys.argv[2]
stems = [s.strip() for s in raw_keep.split(",") if s.strip()]
if not stems:
    sys.exit(f"Invalid --keep-fonts value: {raw_keep!r}")

keep_files = {f"{stem}.ttf" for stem in stems}
for name in sorted(keep_files):
    target = fonts_dir / name
    if not target.is_file():
        sys.exit(f"Requested font not found in {fonts_dir}: {name}")

removed = 0
kept = 0
for font_file in sorted(fonts_dir.glob("*.ttf")):
    if font_file.name in keep_files:
        kept += 1
    else:
        font_file.unlink()
        removed += 1

print(f"Pruned web fonts in {fonts_dir}: kept {kept} ({', '.join(sorted(keep_files))}), removed {removed}")
PY
    fi

    python3 - "${VENDOR_DIR}/web/fonts" "${APP_WASM_DIR}" "${OCS_REF}" "${OCS_COMMIT}" "${OCS_REPO}" <<'PY'
import hashlib
import json
import pathlib
import re
import sys

upstream_fonts = pathlib.Path(sys.argv[1])
app_wasm = pathlib.Path(sys.argv[2])
ocs_ref = sys.argv[3]
ocs_commit = sys.argv[4]
ocs_repo = sys.argv[5]

slug_m = re.search(r"github\.com[:/]([^/\s]+/[^/\s]+?)(?:\.git)?/?$", ocs_repo)
if not slug_m:
    sys.exit(f"Could not derive GitHub owner/repo slug from OCS_REPO: {ocs_repo!r}")
repo_slug = slug_m.group(1)

if not upstream_fonts.is_dir():
    sys.exit(f"Missing upstream fonts directory: {upstream_fonts}")

ttfs = sorted(upstream_fonts.glob("*.ttf"))
if len(ttfs) < 14:
    sys.exit(f"Expected at least 14 upstream .ttf fonts in {upstream_fonts}, found {len(ttfs)}")

fonts = {}
for ttf in ttfs:
    data = ttf.read_bytes()
    stem = ttf.stem
    fonts[stem] = {
        "file": ttf.name,
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "bundled": (app_wasm / "fonts" / ttf.name).is_file(),
    }

catalog = {
    "schemaVersion": 1,
    "ocsRepo": ocs_repo,
    "ocsRef": ocs_ref,
    "ocsCommit": ocs_commit,
    "defaultBaseUrl": f"https://raw.githubusercontent.com/{repo_slug}/{ocs_commit}/web/fonts/",
    "fonts": fonts,
}
out_path = app_wasm / "font-catalog.json"
out_path.write_text(json.dumps(catalog, indent=2) + "\n", encoding="utf-8")
print(f"Wrote {out_path} ({len(fonts)} fonts, repo={repo_slug}, commit={ocs_commit[:12]})")
PY

    chmod -R u=rwX,go=rX "${APP_WASM_DIR}"
    echo "Installed web bundle into Nextcloud app asset folder: ${APP_WASM_DIR}"
fi

echo "Done. Test Phase 0 harness with:"
echo "  python3 -m http.server 8080 --directory \"${ROOT_DIR}/spike\""
echo "  Then open http://localhost:8080/host.html"
