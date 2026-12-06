#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${DIST_DIR:-$ROOT_DIR/dist}"
SLIM_FONT_STEMS="latin,greek"
SIGN_APP="${OCS_SIGN:-0}"
SIGN_KEY="${OCS_SIGN_KEY:-}"
SIGN_CERT="${OCS_SIGN_CERT:-}"
OCS_OCC_PATH="${OCS_OCC_PATH:-}"
OCS_NC_SIGN_IMAGE="${OCS_NC_SIGN_IMAGE:-nextcloud:35-apache}"

usage() {
  cat <<'EOF'
Usage: package-release.sh [-h|--help] [--sign] [--key=<path>] [--cert=<path>]

Packages the allowlisted slim Nextcloud app release tarball into dist/:
  dist/opencadstudio-<version>.tar.gz (bundled latin + greek fonts, font-catalog.json, and Admin Settings appdata downloader)

Options:
  --sign          Sign the staged app (appinfo/signature.json) and emit a detached base64
                  SHA-512 release signature (dist/opencadstudio-<version>.tar.gz.sig) for
                  apps.nextcloud.com. Defaults to ~/.nextcloud/certificates/<app_id>.{key,crt}.
  --key=<path>    Path to the app's RSA private key (or set OCS_SIGN_KEY).
  --cert=<path>   Path to the signed public certificate (or set OCS_SIGN_CERT).

Environment:
  OCS_OCC_PATH       Optional path to host Nextcloud occ binary for `occ integrity:sign-app`.
  OCS_NC_SIGN_IMAGE  Docker image used when OCS_OCC_PATH is unset (default: nextcloud:35-apache).
EOF
}

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      usage
      exit 0
      ;;
    --sign)
      SIGN_APP=1
      ;;
    --key=*)
      SIGN_KEY="${arg#*=}"
      ;;
    --cert=*)
      SIGN_CERT="${arg#*=}"
      ;;
    *)
      echo "Unknown option: $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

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
  "CHANGELOG.md"
  "LICENSE"
  "THIRD_PARTY_NOTICES.md"
  "README.md"
  "appinfo/info.xml"
  "appinfo/routes.php"
  "css/admin-settings.css"
  "css/editor.css"
  "css/files-action.css"
  "css/frame.css"
  "img/app.svg"
  "js/admin-settings.js"
  "js/files-action.js"
  "js/editor-host.js"
  "js/frame-boot.js"
  "templates/editor.php"
  "templates/frame.php"
  "templates/settings/admin.php"
  "public/wasm/.htaccess"
  "public/wasm/asset-manifest.json"
  "public/wasm/font-catalog.json"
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
TMP_ARCHIVE=""
TMP_SHA=""
TMP_SIG=""
cleanup() {
  rm -rf "$STAGE_PARENT"
  if [[ -n "$TMP_ARCHIVE" ]]; then
    rm -f "$TMP_ARCHIVE"
  fi
  if [[ -n "$TMP_SHA" ]]; then
    rm -f "$TMP_SHA"
  fi
  if [[ -n "$TMP_SIG" ]]; then
    rm -f "$TMP_SIG"
  fi
}
trap cleanup EXIT

STAGE_APP="$STAGE_PARENT/$APP_ID"
mkdir -p "$STAGE_APP" "$DIST_DIR"

# Strictly copy allowlisted runtime files and directories only
cp -p "$ROOT_DIR/.htaccess" "$STAGE_APP/.htaccess"
cp -p "$ROOT_DIR/CHANGELOG.md" "$STAGE_APP/CHANGELOG.md"
cp -p "$ROOT_DIR/LICENSE" "$STAGE_APP/LICENSE"
cp -p "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$STAGE_APP/THIRD_PARTY_NOTICES.md"
cp -p "$ROOT_DIR/README.md" "$STAGE_APP/README.md"

for dir in appinfo config css img lib public resources templates; do
  cp -R "$ROOT_DIR/$dir" "$STAGE_APP/$dir"
done
# Never carry a stale working-tree signature.json into staging
rm -f "$STAGE_APP/appinfo/signature.json"

if [[ -f "$ROOT_DIR/public/wasm/LICENSE" ]]; then
  cp -p "$ROOT_DIR/public/wasm/LICENSE" "$STAGE_APP/public/wasm/LICENSE"
elif [[ -f "$ROOT_DIR/vendor/OpenCADStudio/LICENSE" ]]; then
  cp -p "$ROOT_DIR/vendor/OpenCADStudio/LICENSE" "$STAGE_APP/public/wasm/LICENSE"
else
  echo "ERROR: Missing upstream GPL-3.0 LICENSE (checked public/wasm/LICENSE and vendor/OpenCADStudio/LICENSE)." >&2
  exit 1
fi

rm -f \
  "$STAGE_APP/public/wasm/.gitkeep" \
  "$STAGE_APP/public/wasm/.ocs-build-profile" \
  "$STAGE_APP/public/wasm/.trunk-lock" \
  "$STAGE_APP/public/wasm/index.html" \
  "$STAGE_APP/public/wasm/app-boot.js" \
  "$STAGE_APP/public/wasm/analytics.js" \
  "$STAGE_APP/public/wasm/ocs-control.js" \
  "$STAGE_APP/public/wasm/sw.js" \
  "$STAGE_APP/public/wasm/app.webmanifest" \
  "$STAGE_APP/public/wasm/fonts/generate.sh" \
  "$STAGE_APP/public/wasm"/logo-*.svg \
  "$STAGE_APP/public/wasm"/app-icon-*.png \
  "$STAGE_APP/public/wasm"/worker_pkg/*.d.ts

mkdir -p "$STAGE_APP/js"
for bundle in files-action.js editor-host.js frame-boot.js admin-settings.js; do
  python3 - "$ROOT_DIR/js/$bundle" "$STAGE_APP/js/$bundle" <<'PY'
import re, sys
with open(sys.argv[1], 'r', encoding='utf-8') as src:
    content = src.read()
cleaned = re.sub(r'\n?//# sourceMappingURL=[^\n]+\s*$', '\n', content)
with open(sys.argv[2], 'w', encoding='utf-8') as dst:
    dst.write(cleaned)
PY
done

python3 - "$STAGE_APP/public/wasm" "$SLIM_FONT_STEMS" <<'PY'
import json
import pathlib
import sys

wasm_dir = pathlib.Path(sys.argv[1])
stems = [s.strip() for s in sys.argv[2].split(",") if s.strip()]
keep_files = {f"{stem}.ttf" for stem in stems}

fonts_dir = wasm_dir / "fonts"
if not fonts_dir.is_dir():
    raise SystemExit(f"ERROR: Missing fonts directory in staging: {fonts_dir}")
if not (fonts_dir / "OFL.txt").is_file():
    raise SystemExit(f"ERROR: Missing required font license notice: {fonts_dir / 'OFL.txt'}")
for ttf_name in sorted(keep_files):
    if not (fonts_dir / ttf_name).is_file():
        raise SystemExit(f"ERROR: Missing bundled font {fonts_dir / ttf_name}")

for font_file in sorted(fonts_dir.glob("*.ttf")):
    if font_file.name not in keep_files:
        font_file.unlink()

manifest_path = wasm_dir / "asset-manifest.json"
manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
manifest["releaseVariant"] = "slim"
manifest["keepFonts"] = ",".join(stems)
manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

catalog_path = wasm_dir / "font-catalog.json"
catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
for stem, entry in catalog.get("fonts", {}).items():
    if isinstance(entry, dict):
        entry["bundled"] = stem in stems
catalog_path.write_text(json.dumps(catalog, indent=2) + "\n", encoding="utf-8")
PY

find "$STAGE_APP" -type d -exec chmod 0755 {} +
find "$STAGE_APP" -type f -exec chmod 0644 {} +

if [[ "$SIGN_APP" == "1" ]]; then
  SIGN_KEY="${SIGN_KEY:-$HOME/.nextcloud/certificates/${APP_ID}.key}"
  SIGN_CERT="${SIGN_CERT:-$HOME/.nextcloud/certificates/${APP_ID}.crt}"
  if [[ ! -f "$SIGN_KEY" || ! -r "$SIGN_KEY" ]]; then
    echo "ERROR: Signing private key not found or unreadable: $SIGN_KEY" >&2
    exit 1
  fi
  if [[ ! -f "$SIGN_CERT" || ! -r "$SIGN_CERT" ]]; then
    echo "ERROR: Signing certificate not found or unreadable: $SIGN_CERT" >&2
    exit 1
  fi
  SIGN_KEY="$(readlink -f "$SIGN_KEY")"
  SIGN_CERT="$(readlink -f "$SIGN_CERT")"

  CERT_CN="$(openssl x509 -in "$SIGN_CERT" -noout -subject -nameopt RFC2253 | sed -n 's/^subject=.*CN=\([^,]*\).*/\1/p')"
  if [[ "$CERT_CN" != "$APP_ID" ]]; then
    echo "ERROR: Signing certificate CN '${CERT_CN}' does not match app id '${APP_ID}'." >&2
    exit 1
  fi
  KEY_PUB_HASH="$(openssl pkey -in "$SIGN_KEY" -pubout 2>/dev/null | openssl sha256)"
  CERT_PUB_HASH="$(openssl x509 -in "$SIGN_CERT" -pubkey -noout 2>/dev/null | openssl sha256)"
  if [[ -z "$KEY_PUB_HASH" || "$KEY_PUB_HASH" != "$CERT_PUB_HASH" ]]; then
    echo "ERROR: Private key does not match public certificate ($SIGN_KEY vs $SIGN_CERT)." >&2
    exit 1
  fi

  echo "Signing staged app directory (${APP_ID}) to generate appinfo/signature.json..."
  if [[ -n "$OCS_OCC_PATH" ]]; then
    if [[ ! -f "$OCS_OCC_PATH" ]]; then
      echo "ERROR: OCS_OCC_PATH does not exist: $OCS_OCC_PATH" >&2
      exit 1
    fi
    php "$OCS_OCC_PATH" integrity:sign-app \
      --path="$STAGE_APP" \
      --privateKey="$SIGN_KEY" \
      --certificate="$SIGN_CERT"
  else
    docker run --rm \
      --user "$(id -u):$(id -g)" \
      --entrypoint php \
      -v "$STAGE_APP:/work/app" \
      -v "$SIGN_KEY:/work/app.key:ro" \
      -v "$SIGN_CERT:/work/app.crt:ro" \
      "$OCS_NC_SIGN_IMAGE" -r '
        require "/usr/src/nextcloud/3rdparty/autoload.php";
        use phpseclib3\Crypt\RSA;
        use phpseclib3\File\X509;
        $base = "/work/app";
        $it = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($base, RecursiveDirectoryIterator::SKIP_DOTS),
            RecursiveIteratorIterator::SELF_FIRST
        );
        $hashes = [];
        $baseLen = strlen($base);
        foreach ($it as $filename => $info) {
            if ($info->isDir()) { continue; }
            $rel = ltrim(substr($filename, $baseLen), "/");
            if ($rel === "appinfo/signature.json") { continue; }
            $hashes[$rel] = hash_file("sha512", $filename);
        }
        ksort($hashes);
        $payload = json_encode($hashes);
        if (!is_string($payload)) { fwrite(STDERR, "json_encode failed\n"); exit(1); }
        $rsa = RSA::loadPrivateKey(file_get_contents("/work/app.key"));
        $x509 = new X509();
        if ($x509->loadX509(file_get_contents("/work/app.crt")) === false) {
            fwrite(STDERR, "Failed to parse X.509 certificate\n");
            exit(1);
        }
        $sig = $rsa
            ->withPadding(RSA::SIGNATURE_PSS)
            ->withHash("sha1")
            ->withMGFHash("sha512")
            ->withSaltLength(0)
            ->sign($payload);
        $verified = $rsa->getPublicKey()
            ->withPadding(RSA::SIGNATURE_PSS)
            ->withHash("sha1")
            ->withMGFHash("sha512")
            ->withSaltLength(0)
            ->verify($payload, $sig);
        if (!$verified) {
            fwrite(STDERR, "Self-verification of appinfo/signature.json failed\n");
            exit(1);
        }
        $data = [
            "hashes" => $hashes,
            "signature" => base64_encode($sig),
            "certificate" => $x509->saveX509($x509->getCurrentCert()),
        ];
        $encoded = json_encode($data, JSON_PRETTY_PRINT);
        if (!is_string($encoded) || file_put_contents($base . "/appinfo/signature.json", $encoded) === false) {
            fwrite(STDERR, "Failed to write appinfo/signature.json\n");
            exit(1);
        }
        fwrite(STDOUT, "Signed " . count($hashes) . " files into appinfo/signature.json\n");
      '
  fi
  chmod 0644 "$STAGE_APP/appinfo/signature.json"
fi

ARCHIVE_NAME="${APP_ID}-${APP_VERSION}.tar.gz"
ARCHIVE_PATH="$DIST_DIR/$ARCHIVE_NAME"
SHA_PATH="${ARCHIVE_PATH}.sha256"
SIG_PATH="${ARCHIVE_PATH}.sig"
TMP_ARCHIVE="$DIST_DIR/.${ARCHIVE_NAME}.tmp.$$"
TMP_SHA="$DIST_DIR/.${ARCHIVE_NAME}.sha256.tmp.$$"

GZIP=-n tar -C "$STAGE_PARENT" \
  --sort=name \
  --mtime='@0' \
  --owner=0 \
  --group=0 \
  --numeric-owner \
  -czf "$TMP_ARCHIVE" \
  "$APP_ID"

# Self-verify archive hygiene (allowlist, forbidden paths, byte integrity, workerVersion, determinism, optional signature)
python3 - "$TMP_ARCHIVE" "$APP_ID" "$SLIM_FONT_STEMS" "$SIGN_APP" <<'PY'
import base64
import hashlib
import json
import re
import sys
import tarfile

archive_path, app_id, raw_stems, signed_flag = sys.argv[1:5]
is_signed = signed_flag == "1"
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
    f"{app_id}/public/wasm/index.html",
    f"{app_id}/public/wasm/app-boot.js",
    f"{app_id}/public/wasm/analytics.js",
    f"{app_id}/public/wasm/ocs-control.js",
    f"{app_id}/public/wasm/sw.js",
    f"{app_id}/public/wasm/app.webmanifest",
    f"{app_id}/public/wasm/fonts/generate.sh",
}

stems = [s.strip() for s in raw_stems.split(",") if s.strip()]
expected_ttfs = {f"{app_id}/public/wasm/fonts/{stem}.ttf" for stem in stems}
js_bundle_re = re.compile(rf"^{re.escape(app_id)}/public/wasm/OpenCADStudio-[0-9a-f]+\.js$")
wasm_bundle_re = re.compile(rf"^{re.escape(app_id)}/public/wasm/OpenCADStudio-[0-9a-f]+_bg\.wasm$")
logo_hashed_re = re.compile(rf"^{re.escape(app_id)}/public/wasm/logo-[0-9a-f]+\.svg$")
app_icon_hashed_re = re.compile(rf"^{re.escape(app_id)}/public/wasm/app-icon-[0-9a-f]+\.png$")
snippet_js_re = re.compile(rf"^{re.escape(app_id)}/public/wasm/snippets/[A-Za-z0-9_-]+/web/[A-Za-z0-9_.-]+\.js$")

with tarfile.open(archive_path, "r:gz") as tf:
    members = tf.getmembers()
    names = [m.name for m in members]
    font_ttfs = set()
    js_bundles = set()
    wasm_bundles = set()
    wasm_regular_files = set()
    archived_bytes = {}
    all_regular_sha512 = {}
    manifest_data = None
    catalog_data = None
    signature_data = None

    for member in members:
        if member.mtime != 0 or member.uid != 0 or member.gid != 0:
            raise SystemExit(
                f"Non-deterministic tar metadata on {member.name}: mtime={member.mtime} uid={member.uid} gid={member.gid}"
            )
        if member.isdir() and (member.mode & 0o777) != 0o755:
            raise SystemExit(f"Unexpected directory mode {oct(member.mode)} on {member.name}")
        if member.isfile() and (member.mode & 0o777) != 0o644:
            raise SystemExit(f"Unexpected file mode {oct(member.mode)} on {member.name}")
        if not member.isfile():
            continue
        name = member.name
        file_bytes = tf.extractfile(member).read()
        if is_signed and name.startswith(prefix):
            rel = name[len(prefix):]
            if rel == "appinfo/signature.json":
                signature_data = json.loads(file_bytes.decode("utf-8"))
            else:
                all_regular_sha512[rel] = hashlib.sha512(file_bytes).hexdigest()
        if name.startswith(f"{app_id}/public/wasm/"):
            wasm_regular_files.add(name)
        if name.startswith(f"{app_id}/public/wasm/fonts/") and name.endswith(".ttf"):
            font_ttfs.add(name)
            archived_bytes[name] = file_bytes
        elif js_bundle_re.fullmatch(name):
            js_bundles.add(name)
        elif wasm_bundle_re.fullmatch(name):
            wasm_bundles.add(name)
        elif name == f"{app_id}/public/wasm/asset-manifest.json":
            manifest_data = json.loads(file_bytes.decode("utf-8"))
        elif name == f"{app_id}/public/wasm/font-catalog.json":
            catalog_data = json.loads(file_bytes.decode("utf-8"))
        elif name in {
            f"{app_id}/public/wasm/ocs-parse-worker.js",
            f"{app_id}/public/wasm/worker_pkg/ocs_web_worker.js",
            f"{app_id}/public/wasm/worker_pkg/ocs_web_worker_bg.wasm",
        }:
            archived_bytes[name] = file_bytes

if names != sorted(names):
    raise SystemExit("Tar archive entries are not deterministically sorted by name")

for name in names:
    if name != app_id and not name.startswith(prefix):
        raise SystemExit(f"Archive entry outside {prefix}: {name}")
    if any(name == fp.rstrip('/') or name.startswith(fp) for fp in forbidden_prefixes):
        raise SystemExit(f"Forbidden dev path leaked into archive: {name}")
    if (
        name in forbidden_files
        or name.endswith((".map", ".gitkeep", ".d.ts", ".orig", ".rej", ".swp", ".swo", "~"))
        or name.rsplit("/", 1)[-1] == ".DS_Store"
        or logo_hashed_re.fullmatch(name)
        or app_icon_hashed_re.fullmatch(name)
    ):
        raise SystemExit(f"Forbidden artifact leaked into archive: {name}")

required_entries = {
    f"{app_id}/.htaccess",
    f"{app_id}/CHANGELOG.md",
    f"{app_id}/LICENSE",
    f"{app_id}/THIRD_PARTY_NOTICES.md",
    f"{app_id}/appinfo/info.xml",
    f"{app_id}/css/admin-settings.css",
    f"{app_id}/css/editor.css",
    f"{app_id}/css/files-action.css",
    f"{app_id}/css/frame.css",
    f"{app_id}/img/app.svg",
    f"{app_id}/js/admin-settings.js",
    f"{app_id}/js/editor-host.js",
    f"{app_id}/js/files-action.js",
    f"{app_id}/js/frame-boot.js",
    f"{app_id}/templates/editor.php",
    f"{app_id}/templates/frame.php",
    f"{app_id}/templates/settings/admin.php",
    f"{app_id}/public/wasm/.htaccess",
    f"{app_id}/public/wasm/LICENSE",
    f"{app_id}/public/wasm/asset-manifest.json",
    f"{app_id}/public/wasm/font-catalog.json",
    f"{app_id}/public/wasm/fonts/OFL.txt",
    f"{app_id}/public/wasm/ocs-parse-worker.js",
    f"{app_id}/public/wasm/worker_pkg/ocs_web_worker.js",
    f"{app_id}/public/wasm/worker_pkg/ocs_web_worker_bg.wasm",
}
missing = required_entries - set(names)
if missing:
    raise SystemExit(f"Missing required entries in archive: {sorted(missing)}")

if font_ttfs != expected_ttfs:
    raise SystemExit(
        f"Unexpected fonts in slim archive: got {sorted(font_ttfs)}, expected {sorted(expected_ttfs)}"
    )

if not isinstance(manifest_data, dict):
    raise SystemExit("Missing or invalid asset-manifest.json in archive")
if manifest_data.get("releaseVariant") != "slim" or manifest_data.get("keepFonts") != ",".join(stems):
    raise SystemExit(f"Unexpected manifest metadata in archive: {manifest_data!r}")

expected_js = {f"{app_id}/public/wasm/{manifest_data.get('js', '')}"}
expected_wasm = {f"{app_id}/public/wasm/{manifest_data.get('wasm', '')}"}
if js_bundles != expected_js or wasm_bundles != expected_wasm:
    raise SystemExit(
        f"Mismatched or duplicate WASM bundles in archive: js={sorted(js_bundles)} expected={sorted(expected_js)}; "
        f"wasm={sorted(wasm_bundles)} expected={sorted(expected_wasm)}"
    )

# Verify strict allowlist for every file under public/wasm/
allowed_wasm_static = {
    f"{app_id}/public/wasm/.htaccess",
    f"{app_id}/public/wasm/LICENSE",
    f"{app_id}/public/wasm/asset-manifest.json",
    f"{app_id}/public/wasm/font-catalog.json",
    f"{app_id}/public/wasm/ocs-parse-worker.js",
    f"{app_id}/public/wasm/logo.svg",
    f"{app_id}/public/wasm/locale-labels.json",
    f"{app_id}/public/wasm/discussions.json",
    f"{app_id}/public/wasm/videos.json",
    f"{app_id}/public/wasm/fonts/OFL.txt",
    f"{app_id}/public/wasm/worker_pkg/ocs_web_worker.js",
    f"{app_id}/public/wasm/worker_pkg/ocs_web_worker_bg.wasm",
} | expected_js | expected_wasm | expected_ttfs
unexpected_wasm_files = [
    f for f in sorted(wasm_regular_files)
    if f not in allowed_wasm_static and not snippet_js_re.fullmatch(f)
]
if unexpected_wasm_files:
    raise SystemExit(f"Unexpected files under public/wasm/ in archive: {unexpected_wasm_files}")

# Recompute workerVersion from archived worker files and verify ocs-parse-worker.js cache-busting tags
expected_worker_ver = manifest_data.get("workerVersion", "")
if not re.fullmatch(r"[0-9a-f]{12}", str(expected_worker_ver)):
    raise SystemExit(f"Invalid workerVersion in asset-manifest.json: {expected_worker_ver!r}")
worker_js_text = archived_bytes[f"{app_id}/public/wasm/ocs-parse-worker.js"].decode("utf-8")
patched_refs = re.findall(
    rf"\./worker_pkg/ocs_web_worker(?:_bg\.wasm|\.js)\?v=\d+&b={re.escape(expected_worker_ver)}",
    worker_js_text,
)
if len(patched_refs) != 2:
    raise SystemExit(
        f"Expected 2 worker_pkg URLs tagged with &b={expected_worker_ver} in archived ocs-parse-worker.js, found {len(patched_refs)}"
    )
unpatched_worker_js = re.sub(
    r"(\./worker_pkg/ocs_web_worker(?:_bg\.wasm|\.js)\?v=\d+)&b=[0-9a-f]+",
    r"\1",
    worker_js_text,
).encode("utf-8")
worker_hasher = hashlib.sha256()
for rel, data in (
    ("ocs-parse-worker.js", unpatched_worker_js),
    ("worker_pkg/ocs_web_worker.js", archived_bytes[f"{app_id}/public/wasm/worker_pkg/ocs_web_worker.js"]),
    ("worker_pkg/ocs_web_worker_bg.wasm", archived_bytes[f"{app_id}/public/wasm/worker_pkg/ocs_web_worker_bg.wasm"]),
):
    worker_hasher.update(rel.encode("utf-8"))
    worker_hasher.update(b"\0")
    worker_hasher.update(data)
computed_worker_ver = worker_hasher.hexdigest()[:12]
if computed_worker_ver != expected_worker_ver:
    raise SystemExit(
        f"Archived worker bytes do not match manifest workerVersion: computed={computed_worker_ver} manifest={expected_worker_ver}"
    )

if not isinstance(catalog_data, dict) or not isinstance(catalog_data.get("fonts"), dict):
    raise SystemExit("Missing or invalid font-catalog.json in archive")
fonts = catalog_data["fonts"]
if len(fonts) < 14:
    raise SystemExit(f"Expected >= 14 entries in font-catalog.json, got {len(fonts)}")
ocs_commit = catalog_data.get("ocsCommit", "")
if not ocs_commit or ocs_commit not in catalog_data.get("defaultBaseUrl", ""):
    raise SystemExit(f"font-catalog.json defaultBaseUrl not pinned to ocsCommit: {catalog_data!r}")
if manifest_data.get("ocsCommit") != ocs_commit:
    raise SystemExit(
        f"asset-manifest.json ocsCommit ({manifest_data.get('ocsCommit')!r}) != font-catalog.json ocsCommit ({ocs_commit!r})"
    )
for stem, entry in fonts.items():
    if not isinstance(entry, dict):
        raise SystemExit(f"Invalid font-catalog entry for {stem}")
    if not re.fullmatch(r"[0-9a-f]{64}", entry.get("sha256", "")):
        raise SystemExit(f"Invalid sha256 in font-catalog.json for {stem}: {entry!r}")
    if not isinstance(entry.get("size"), int) or entry["size"] <= 0:
        raise SystemExit(f"Invalid size in font-catalog.json for {stem}: {entry!r}")
    if entry.get("bundled") != (stem in stems):
        raise SystemExit(f"Unexpected bundled flag in font-catalog.json for {stem}: {entry!r}")
    if stem in stems:
        font_member = f"{app_id}/public/wasm/fonts/{stem}.ttf"
        font_data = archived_bytes[font_member]
        if len(font_data) != entry["size"]:
            raise SystemExit(f"Bundled {font_member} size mismatch: {len(font_data)} != {entry['size']}")
        actual_sha = hashlib.sha256(font_data).hexdigest()
        if actual_sha != entry["sha256"]:
            raise SystemExit(f"Bundled {font_member} SHA-256 mismatch: {actual_sha} != {entry['sha256']}")

sig_member = f"{app_id}/appinfo/signature.json"
if is_signed:
    if sig_member not in names or not isinstance(signature_data, dict):
        raise SystemExit(f"Signed archive missing valid {sig_member}")
    hashes = signature_data.get("hashes")
    sig_b64 = signature_data.get("signature")
    cert_pem = signature_data.get("certificate")
    if not isinstance(hashes, dict) or not hashes:
        raise SystemExit(f"Invalid hashes map in {sig_member}")
    if not isinstance(sig_b64, str) or not sig_b64:
        raise SystemExit(f"Missing signature in {sig_member}")
    base64.b64decode(sig_b64, validate=True)
    if not isinstance(cert_pem, str) or "-----BEGIN CERTIFICATE-----" not in cert_pem:
        raise SystemExit(f"Missing PEM certificate in {sig_member}")
    if set(hashes.keys()) != set(all_regular_sha512.keys()):
        missing_h = sorted(set(all_regular_sha512.keys()) - set(hashes.keys()))
        extra_h = sorted(set(hashes.keys()) - set(all_regular_sha512.keys()))
        raise SystemExit(f"signature.json file set mismatch: missing={missing_h}, extra={extra_h}")
    for rel, actual_512 in sorted(all_regular_sha512.items()):
        if hashes[rel] != actual_512:
            raise SystemExit(f"signature.json SHA-512 mismatch for {rel}")
else:
    if sig_member in names:
        raise SystemExit(f"Unsigned archive must not contain {sig_member}")
PY

ARCHIVE_SHA="$(sha256sum "$TMP_ARCHIVE" | awk '{print $1}')"
printf '%s  %s\n' "$ARCHIVE_SHA" "$ARCHIVE_NAME" > "$TMP_SHA"

if [[ "$SIGN_APP" == "1" ]]; then
  TMP_SIG="$DIST_DIR/.${ARCHIVE_NAME}.sig.tmp.$$"
  openssl dgst -sha512 -sign "$SIGN_KEY" "$TMP_ARCHIVE" | openssl base64 > "$TMP_SIG"
  openssl x509 -in "$SIGN_CERT" -pubkey -noout > "$STAGE_PARENT/pub.pem"
  openssl base64 -d -in "$TMP_SIG" -out "$STAGE_PARENT/archive.sig.bin"
  openssl dgst -sha512 -verify "$STAGE_PARENT/pub.pem" -signature "$STAGE_PARENT/archive.sig.bin" "$TMP_ARCHIVE" >/dev/null
fi

mv -f "$TMP_ARCHIVE" "$ARCHIVE_PATH"
TMP_ARCHIVE=""
mv -f "$TMP_SHA" "$SHA_PATH"
TMP_SHA=""
if [[ "$SIGN_APP" == "1" ]]; then
  mv -f "$TMP_SIG" "$SIG_PATH"
  TMP_SIG=""
fi

SIZE_H="$(du -h "$ARCHIVE_PATH" | awk '{print $1}')"
echo "Packaged $ARCHIVE_PATH ($SIZE_H)"
echo "SHA-256: $(cat "$SHA_PATH")"
if [[ "$SIGN_APP" == "1" ]]; then
  echo "App Store signature: $SIG_PATH"
fi
