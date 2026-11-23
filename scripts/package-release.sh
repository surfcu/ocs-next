#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${DIST_DIR:-$ROOT_DIR/dist}"
OCS_RELEASE_VARIANT="${OCS_RELEASE_VARIANT:-all}"
OCS_SLIM_FONTS="${OCS_SLIM_FONTS:-latin,greek}"

FULL_FONT_STEMS="arabic,armenian,chinese,cyrillic,devanagari,georgian,greek,hebrew,japanese,korean,lao,latin,thai,traditional_chinese"

usage() {
  cat <<'EOF'
Usage: package-release.sh [--variant=all|full|slim] [--slim-fonts=<csv>] [-h|--help]

Packages allowlisted Nextcloud app release tarballs into dist/:
  full  dist/opencadstudio-<version>.tar.gz       (all 14 Noto script fonts)
  slim  dist/opencadstudio-<version>-slim.tar.gz  (trimmed fonts, default: latin,greek)
  all   builds both full and slim release archives (default)
EOF
}

for arg in "$@"; do
  case "$arg" in
    --variant=*)
      OCS_RELEASE_VARIANT="${arg#*=}"
      ;;
    --slim-fonts=*)
      OCS_SLIM_FONTS="${arg#*=}"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$OCS_RELEASE_VARIANT" != "all" && "$OCS_RELEASE_VARIANT" != "full" && "$OCS_RELEASE_VARIANT" != "slim" ]]; then
  echo "ERROR: --variant must be 'all', 'full', or 'slim' (got '$OCS_RELEASE_VARIANT')." >&2
  exit 1
fi
if [[ -z "${OCS_SLIM_FONTS//[, ]/}" ]]; then
  echo "ERROR: --slim-fonts must not be empty." >&2
  exit 1
fi

read -r APP_ID APP_VERSION < <(
  python3 - "$ROOT_DIR/appinfo/info.xml" <<'PY'
import sys, xml.etree.ElementTree as ET
root = ET.parse(sys.argv[1]).getroot()
app_id = (root.findtext('id') or '').strip()
ver = (root.findtext('version') or '').strip()
if not app_id or not ver:
    raise SystemExit("Missing <id> or <version> in appinfo/info.xml")
print(f"{app_id} {ver}")
PY
)

read -r MANIFEST_JS MANIFEST_WASM < <(
  python3 - "$ROOT_DIR/public/wasm/asset-manifest.json" <<'PY'
import json, sys
with open(sys.argv[1], 'r', encoding='utf-8') as fh:
    data = json.load(fh)
js_name = (data.get('js') or '').strip()
wasm_name = (data.get('wasm') or '').strip()
if not js_name or not wasm_name:
    raise SystemExit("Invalid public/wasm/asset-manifest.json")
print(f"{js_name} {wasm_name}")
PY
)

REQUIRED_FILES=(
  ".htaccess"
  "LICENSE"
  "THIRD_PARTY_NOTICES.md"
  "README.md"
  "appinfo/info.xml"
  "appinfo/routes.php"
  "js/files-action.js"
  "js/editor-host.js"
  "js/frame-boot.js"
  "public/wasm/.htaccess"
  "public/wasm/asset-manifest.json"
  "public/wasm/$MANIFEST_JS"
  "public/wasm/$MANIFEST_WASM"
  "public/wasm/ocs-parse-worker.js"
  "public/wasm/worker_pkg/ocs_web_worker.js"
  "public/wasm/worker_pkg/ocs_web_worker_bg.wasm"
  "resources/blank.dxf"
)

for rel in "${REQUIRED_FILES[@]}"; do
  if [[ ! -f "$ROOT_DIR/$rel" ]]; then
    echo "ERROR: Missing required release asset: $rel" >&2
    echo "Run ./spike/build-ocs-wasm.sh --install-app and npm run build first." >&2
    exit 1
  fi
done

WORK_STAGE="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_STAGE"
}
trap cleanup EXIT

package_variant() {
  local variant="$1"
  local stage_parent="$WORK_STAGE/$variant"
  local stage_app="$stage_parent/$APP_ID"
  local archive_name expected_stems manifest_keep_fonts

  if [[ "$variant" == "full" ]]; then
    archive_name="${APP_ID}-${APP_VERSION}.tar.gz"
    expected_stems="$FULL_FONT_STEMS"
    manifest_keep_fonts="all"
  elif [[ "$variant" == "slim" ]]; then
    archive_name="${APP_ID}-${APP_VERSION}-slim.tar.gz"
    expected_stems="$OCS_SLIM_FONTS"
    manifest_keep_fonts="$OCS_SLIM_FONTS"
  else
    echo "ERROR: Internal unknown release variant '$variant'" >&2
    exit 1
  fi

  mkdir -p "$stage_app" "$DIST_DIR"

  # Strictly copy allowlisted runtime files and directories only
  cp -p "$ROOT_DIR/.htaccess" "$stage_app/.htaccess"
  cp -p "$ROOT_DIR/LICENSE" "$stage_app/LICENSE"
  cp -p "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$stage_app/THIRD_PARTY_NOTICES.md"
  cp -p "$ROOT_DIR/README.md" "$stage_app/README.md"

  for dir in appinfo config css lib public resources templates; do
    cp -R "$ROOT_DIR/$dir" "$stage_app/$dir"
  done

  rm -f \
    "$stage_app/public/wasm/.gitkeep" \
    "$stage_app/public/wasm/.ocs-build-profile" \
    "$stage_app/public/wasm/.trunk-lock" \
    "$stage_app/public/wasm/fonts/generate.sh"

  mkdir -p "$stage_app/js"
  for bundle in files-action.js editor-host.js frame-boot.js; do
    python3 - "$ROOT_DIR/js/$bundle" "$stage_app/js/$bundle" <<'PY'
import re, sys
with open(sys.argv[1], 'r', encoding='utf-8') as src:
    content = src.read()
cleaned = re.sub(r'\n?//# sourceMappingURL=[^\n]+\s*$', '\n', content)
with open(sys.argv[2], 'w', encoding='utf-8') as dst:
    dst.write(cleaned)
PY
  done

  python3 - "$stage_app/public/wasm" "$variant" "$expected_stems" "$manifest_keep_fonts" <<'PY'
import json
import pathlib
import sys

wasm_dir = pathlib.Path(sys.argv[1])
variant = sys.argv[2]
raw_stems = sys.argv[3]
manifest_keep_fonts = sys.argv[4]

fonts_dir = wasm_dir / "fonts"
if not fonts_dir.is_dir():
    raise SystemExit(f"ERROR: Missing fonts directory in staging: {fonts_dir}")
if not (fonts_dir / "OFL.txt").is_file():
    raise SystemExit(f"ERROR: Missing required font license notice: {fonts_dir / 'OFL.txt'}")

stems = [s.strip() for s in raw_stems.split(",") if s.strip()]
if not stems:
    raise SystemExit(f"ERROR: Empty font stem list for variant '{variant}'")
for stem in stems:
    if "/" in stem or "\\" in stem or "." in stem:
        raise SystemExit(f"ERROR: Invalid font stem {stem!r}")

expected_ttfs = {f"{stem}.ttf" for stem in stems}
for ttf_name in sorted(expected_ttfs):
    if not (fonts_dir / ttf_name).is_file():
        hint = "Run ./spike/build-ocs-wasm.sh --install-app --keep-fonts=all first." if variant == "full" else f"Missing requested slim font {ttf_name}."
        raise SystemExit(f"ERROR: Missing font {fonts_dir / ttf_name} for '{variant}' release. {hint}")

if variant == "slim":
    for font_file in sorted(fonts_dir.glob("*.ttf")):
        if font_file.name not in expected_ttfs:
            font_file.unlink()
    manifest_keep_fonts = ",".join(dict.fromkeys(stems))

manifest_path = wasm_dir / "asset-manifest.json"
manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
manifest["releaseVariant"] = variant
manifest["keepFonts"] = manifest_keep_fonts
manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
PY

  find "$stage_app" -type d -exec chmod 0755 {} +
  find "$stage_app" -type f -exec chmod 0644 {} +

  local archive_path="$DIST_DIR/$archive_name"
  local sha_path="${archive_path}.sha256"

  tar -C "$stage_parent" \
    --owner=0 \
    --group=0 \
    --numeric-owner \
    -czf "$archive_path" \
    "$APP_ID"

  # Self-verify archive hygiene (allowlist, forbidden paths, font set, and manifest)
  python3 - "$archive_path" "$APP_ID" "$variant" "$expected_stems" <<'PY'
import json
import pathlib
import sys
import tarfile

archive_path, app_id, variant, raw_stems = sys.argv[1:5]
prefix = f"{app_id}/"
forbidden_prefixes = (
    f"{app_id}/vendor/",
    f"{app_id}/node_modules/",
    f"{app_id}/scripts/",
    f"{app_id}/spike/",
    f"{app_id}/tests/",
    f"{app_id}/patches/",
    f"{app_id}/src/",
    f"{app_id}/docs/",
    f"{app_id}/.git",
)
forbidden_files = {
    f"{app_id}/public/wasm/.ocs-build-profile",
    f"{app_id}/public/wasm/.trunk-lock",
    f"{app_id}/public/wasm/fonts/generate.sh",
}

stems = [s.strip() for s in raw_stems.split(",") if s.strip()]
expected_ttfs = {f"{app_id}/public/wasm/fonts/{stem}.ttf" for stem in stems}
expected_keep_fonts = "all" if variant == "full" else ",".join(dict.fromkeys(stems))

with tarfile.open(archive_path, "r:gz") as tf:
    names = tf.getnames()
    font_ttfs = set()
    manifest_data = None
    for member in tf.getmembers():
        if not member.isfile():
            continue
        name = member.name
        if name.startswith(f"{app_id}/public/wasm/fonts/") and name.endswith(".ttf"):
            font_ttfs.add(name)
        elif name == f"{app_id}/public/wasm/asset-manifest.json":
            manifest_data = json.load(tf.extractfile(member))

for name in names:
    if name != app_id and not name.startswith(prefix):
        raise SystemExit(f"Archive entry outside {prefix}: {name}")
    if any(name == fp.rstrip('/') or name.startswith(fp) for fp in forbidden_prefixes):
        raise SystemExit(f"Forbidden dev path leaked into archive: {name}")
    if name in forbidden_files or name.endswith(".map") or name.endswith(".gitkeep"):
        raise SystemExit(f"Forbidden artifact leaked into archive: {name}")

required_entries = {
    f"{app_id}/.htaccess",
    f"{app_id}/LICENSE",
    f"{app_id}/THIRD_PARTY_NOTICES.md",
    f"{app_id}/appinfo/info.xml",
    f"{app_id}/js/editor-host.js",
    f"{app_id}/js/files-action.js",
    f"{app_id}/js/frame-boot.js",
    f"{app_id}/public/wasm/.htaccess",
    f"{app_id}/public/wasm/asset-manifest.json",
    f"{app_id}/public/wasm/fonts/OFL.txt",
}
missing = required_entries - set(names)
if missing:
    raise SystemExit(f"Missing required entries in archive: {sorted(missing)}")

if font_ttfs != expected_ttfs:
    raise SystemExit(
        f"Unexpected fonts in '{variant}' archive: got {sorted(font_ttfs)}, expected {sorted(expected_ttfs)}"
    )

if not isinstance(manifest_data, dict):
    raise SystemExit("Missing or invalid asset-manifest.json in archive")
if manifest_data.get("releaseVariant") != variant or manifest_data.get("keepFonts") != expected_keep_fonts:
    raise SystemExit(
        f"Unexpected manifest metadata in '{variant}' archive: {manifest_data!r}"
    )
PY

  (cd "$DIST_DIR" && sha256sum "$archive_name" > "${archive_name}.sha256")

  local size_h
  size_h="$(du -h "$archive_path" | awk '{print $1}')"
  echo "Packaged [$variant] $archive_path ($size_h)"
  echo "SHA-256: $(cat "$sha_path")"
}

case "$OCS_RELEASE_VARIANT" in
  all)
    package_variant full
    package_variant slim
    ;;
  full)
    package_variant full
    ;;
  slim)
    package_variant slim
    ;;
esac
