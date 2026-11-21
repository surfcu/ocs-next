#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${DIST_DIR:-$ROOT_DIR/dist}"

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

STAGE_PARENT="$(mktemp -d)"
cleanup() {
  rm -rf "$STAGE_PARENT"
}
trap cleanup EXIT

STAGE_APP="$STAGE_PARENT/$APP_ID"
mkdir -p "$STAGE_APP" "$DIST_DIR"

# Strictly copy allowlisted runtime files and directories only
cp -p "$ROOT_DIR/.htaccess" "$STAGE_APP/.htaccess"
cp -p "$ROOT_DIR/LICENSE" "$STAGE_APP/LICENSE"
cp -p "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$STAGE_APP/THIRD_PARTY_NOTICES.md"
cp -p "$ROOT_DIR/README.md" "$STAGE_APP/README.md"

for dir in appinfo config css lib public resources templates; do
  cp -R "$ROOT_DIR/$dir" "$STAGE_APP/$dir"
done

rm -f "$STAGE_APP/public/wasm/.gitkeep"

mkdir -p "$STAGE_APP/js"
for bundle in files-action.js editor-host.js frame-boot.js; do
  python3 - "$ROOT_DIR/js/$bundle" "$STAGE_APP/js/$bundle" <<'PY'
import re, sys
with open(sys.argv[1], 'r', encoding='utf-8') as src:
    content = src.read()
cleaned = re.sub(r'\n?//# sourceMappingURL=[^\n]+\s*$', '\n', content)
with open(sys.argv[2], 'w', encoding='utf-8') as dst:
    dst.write(cleaned)
PY
done

find "$STAGE_APP" -type d -exec chmod 0755 {} +
find "$STAGE_APP" -type f -exec chmod 0644 {} +

ARCHIVE_NAME="${APP_ID}-${APP_VERSION}.tar.gz"
ARCHIVE_PATH="$DIST_DIR/$ARCHIVE_NAME"
SHA_PATH="${ARCHIVE_PATH}.sha256"

tar -C "$STAGE_PARENT" \
  --owner=0 \
  --group=0 \
  --numeric-owner \
  -czf "$ARCHIVE_PATH" \
  "$APP_ID"

# Self-verify archive hygiene (allowlist + forbidden paths check)
python3 - "$ARCHIVE_PATH" "$APP_ID" <<'PY'
import sys, tarfile

archive_path, app_id = sys.argv[1], sys.argv[2]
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

with tarfile.open(archive_path, "r:gz") as tf:
    names = tf.getnames()

for name in names:
    if name != app_id and not name.startswith(prefix):
        raise SystemExit(f"Archive entry outside {prefix}: {name}")
    if any(name == fp.rstrip('/') or name.startswith(fp) for fp in forbidden_prefixes):
        raise SystemExit(f"Forbidden dev path leaked into archive: {name}")
    if name.endswith(".map") or name.endswith(".gitkeep"):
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
}
missing = required_entries - set(names)
if missing:
    raise SystemExit(f"Missing required entries in archive: {sorted(missing)}")
PY

(cd "$DIST_DIR" && sha256sum "$ARCHIVE_NAME" > "${ARCHIVE_NAME}.sha256")

SIZE_H="$(du -h "$ARCHIVE_PATH" | awk '{print $1}')"
echo "Packaged $ARCHIVE_PATH ($SIZE_H)"
echo "SHA-256: $(cat "$SHA_PATH")"
