#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTAINER_NAME="${OCS_NC_CONTAINER:-ocs-nc-dev}"
BASE_URL="${OCS_NC_URL:-http://127.0.0.1:8088}"
NC_USER="${OCS_NC_USER:-admin}"
NC_PASS="${OCS_NC_PASS:-adminpass123!}"
VIEWER_USER="${OCS_VIEWER_USER:-viewer}"
VIEWER_PASS="${OCS_VIEWER_PASS:-viewerpass123!}"

pass() { printf 'PASS: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

MANIFEST_PATH="${ROOT_DIR}/public/wasm/asset-manifest.json"
[[ -f "${MANIFEST_PATH}" ]] || fail "Missing ${MANIFEST_PATH}"
WASM_BASENAME="$(python3 - "${MANIFEST_PATH}" <<'PY'
import json, sys
w = (json.load(open(sys.argv[1], encoding="utf-8")).get("wasm") or "").strip()
if not w:
    raise SystemExit("Missing wasm entry in asset-manifest.json")
print(w)
PY
)"
[[ -f "${ROOT_DIR}/public/wasm/${WASM_BASENAME}" ]] || fail "Missing manifest WASM file ${ROOT_DIR}/public/wasm/${WASM_BASENAME}"

TMP_DIR="$(mktemp -d /tmp/ocs-verify-XXXXXX)"
trap 'rm -rf "${TMP_DIR}"' EXIT

nc_login() {
    local user="$1"
    local password="$2"
    local jar="$3"
    local login_html="${TMP_DIR}/login_${user}.html"
    curl -sS -c "${jar}" -b "${jar}" "${BASE_URL}/login" -o "${login_html}"
    local token
    token="$(python3 - "${login_html}" <<'PY'
import html, pathlib, re, sys
raw = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
m = re.search(r'data-requesttoken="([^"]+)"', raw) or re.search(r'name="requesttoken"\s+value="([^"]+)"', raw)
if not m:
    sys.exit(1)
print(html.unescape(m.group(1)))
PY
)"
    curl -sS -b "${jar}" -c "${jar}" -o /dev/null \
        -H "Origin: ${BASE_URL}" \
        -H "Referer: ${BASE_URL}/login" \
        -H "requesttoken: ${token}" \
        --data-urlencode "user=${user}" \
        --data-urlencode "password=${password}" \
        --data-urlencode "requesttoken=${token}" \
        --data-urlencode "timezone=UTC" \
        --data-urlencode "timezone_offset=0" \
        "${BASE_URL}/login"
}

get_file_id() {
    local user="$1"
    local pattern="$2"
    docker exec "${CONTAINER_NAME}" php -r '
        $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
        $db = new SQLite3($dbPath);
        $stmt = $db->prepare("SELECT f.fileid FROM oc_filecache f JOIN oc_storages s ON f.storage = s.numeric_id WHERE s.id = :sid AND f.path LIKE :p ORDER BY f.fileid DESC LIMIT 1");
        $stmt->bindValue(":sid", "home::" . $argv[1], SQLITE3_TEXT);
        $stmt->bindValue(":p", $argv[2], SQLITE3_TEXT);
        $res = $stmt->execute()->fetchArray(SQLITE3_ASSOC);
        echo $res ? $res["fileid"] : "";
    ' "${user}" "${pattern}"
}

echo "1. Checking WASM HTTP headers (Content-Type, Content-Encoding: gzip, Cache-Control)..."
WASM_HEADERS="$(curl -sSI -H 'Accept-Encoding: br, gzip' "${BASE_URL}/custom_apps/opencadstudio/public/wasm/${WASM_BASENAME}" | tr -d '\r')"
printf '%s\n' "${WASM_HEADERS}"
grep -qi '^HTTP/.* 200' <<< "${WASM_HEADERS}" || fail "WASM asset did not return 200 OK"
grep -qi '^Content-Type: application/wasm' <<< "${WASM_HEADERS}" || fail "WASM asset missing Content-Type: application/wasm"
grep -qi '^Content-Encoding: gzip' <<< "${WASM_HEADERS}" || fail "WASM asset missing Content-Encoding: gzip"
grep -qi '^Cache-Control:.*max-age=31536000.*immutable' <<< "${WASM_HEADERS}" || fail "WASM asset missing Cache-Control: immutable"
pass "WASM asset headers (${WASM_BASENAME})"

echo "2. Checking RegisterMimeTypes config files and oc_mimetypes..."
MIME_CHECK="$(docker exec "${CONTAINER_NAME}" php -r '
    $map = json_decode(@file_get_contents("/var/www/html/config/mimetypemapping.json") ?: "{}", true);
    $alias = json_decode(@file_get_contents("/var/www/html/config/mimetypealiases.json") ?: "{}", true);
    $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
    $db = new SQLite3($dbPath);
    $rows = [];
    $res = $db->query("SELECT mimetype FROM oc_mimetypes WHERE mimetype LIKE \"%dwg%\" OR mimetype LIKE \"%dxf%\" OR mimetype LIKE \"%acad%\"");
    while ($r = $res->fetchArray(SQLITE3_ASSOC)) { $rows[] = $r["mimetype"]; }
    echo json_encode(["mapping" => $map, "aliases" => $alias, "db" => $rows], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
')"
printf '%s\n' "${MIME_CHECK}"
grep -q 'application/acad' <<< "${MIME_CHECK}" || fail "Missing application/acad MIME registration"
grep -q 'application/dxf' <<< "${MIME_CHECK}" || fail "Missing application/dxf MIME registration"
pass "CAD MIME types and aliases registered"

echo "3. Checking unauthenticated auth redirect..."
ANON_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/frame?embed=1")"
[[ "${ANON_CODE}" == "401" || "${ANON_CODE}" == "302" || "${ANON_CODE}" == "303" ]] || fail "Expected 401/302/303 for unauthenticated /frame, got ${ANON_CODE}"
pass "Unauthenticated /frame rejected (${ANON_CODE})"

echo "4. Checking authenticated CSP scoping, /frame HTML, non-CAD PDF guard, and viewer read-only..."
ADMIN_JAR="${TMP_DIR}/admin.cookies"
nc_login "${NC_USER}" "${NC_PASS}" "${ADMIN_JAR}"

curl -sS -D "${TMP_DIR}/frame.hdr" -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/frame?embed=1" -o "${TMP_DIR}/frame.html"
FRAME_HDR="$(tr -d '\r' < "${TMP_DIR}/frame.hdr")"
grep -qi '^HTTP/.* 200' <<< "${FRAME_HDR}" || fail "Authenticated /frame did not return 200"
grep -qi "^Content-Security-Policy:.*'wasm-unsafe-eval'" <<< "${FRAME_HDR}" || fail "/frame CSP missing 'wasm-unsafe-eval'"
grep -qi "^Content-Security-Policy:.*default-src 'none'" <<< "${FRAME_HDR}" || fail "/frame CSP missing default-src 'none'"
grep -qi "^Content-Security-Policy:.*frame-ancestors 'self'" <<< "${FRAME_HDR}" || fail "/frame CSP missing frame-ancestors 'self'"
grep -qi "^Content-Security-Policy:.*form-action 'none'" <<< "${FRAME_HDR}" || fail "/frame CSP missing form-action 'none'"
if grep -qi "'unsafe-eval'" <<< "${FRAME_HDR}"; then
    fail "/frame CSP must not include 'unsafe-eval'"
fi
if grep -q 'ocs-control\.js' "${TMP_DIR}/frame.html"; then
    fail "/frame HTML unexpectedly references ocs-control.js"
fi
pass "/frame returns 200 with scoped 'wasm-unsafe-eval', default-src 'none', frame-ancestors 'self', form-action 'none'"

META_OK_CODE="$(curl -sS -b "${ADMIN_JAR}" -o "${TMP_DIR}/meta_locale.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/meta/locale-labels.json")"
[[ "${META_OK_CODE}" == "200" ]] || fail "/meta/locale-labels.json returned ${META_OK_CODE}"
python3 -c "import json,sys; d=json.load(open(sys.argv[1])); assert isinstance(d, dict) and 'en-US' in d" "${TMP_DIR}/meta_locale.json" || fail "Invalid /meta/locale-labels.json payload"
META_BAD_CODE="$(curl -sS -b "${ADMIN_JAR}" -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/meta/not-allowed.json")"
[[ "${META_BAD_CODE}" == "404" ]] || fail "Expected 404 for /meta/not-allowed.json, got ${META_BAD_CODE}"
pass "/meta allowlist serves valid JSON (200) and rejects unknown files (404)"

curl -sSI -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/files/" -o "${TMP_DIR}/files.hdr"
FILES_HDR="$(tr -d '\r' < "${TMP_DIR}/files.hdr")"
if grep -qi 'wasm-unsafe-eval' <<< "${FILES_HDR}"; then
    fail "/apps/files/ CSP leaked 'wasm-unsafe-eval'"
fi
pass "/apps/files/ CSP does not contain 'wasm-unsafe-eval'"

PDF_ID="$(get_file_id "${NC_USER}" "files/CAD/readme.pdf")"
[[ -n "${PDF_ID}" ]] || fail "Could not find readme.pdf file ID"
curl -sS -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${PDF_ID}" -o "${TMP_DIR}/pdf_edit.html"
grep -q 'Not a CAD file' "${TMP_DIR}/pdf_edit.html" || fail "PDF route did not render 'Not a CAD file'"
if grep -q 'id="ocs-editor-frame"' "${TMP_DIR}/pdf_edit.html"; then
    fail "PDF route must not render ocs-editor-frame"
fi
pass "Server-side .dwg/.dxf guard rejects readme.pdf (fileId=${PDF_ID})"

DXF_ID="$(get_file_id "${NC_USER}" "files/CAD/viewport_associations.dxf")"
curl -sS -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${DXF_ID}?disableWebgl2=1" -o "${TMP_DIR}/dxf_nowebgl.html"
grep -q 'disableWebgl2=1' "${TMP_DIR}/dxf_nowebgl.html" || fail "edit route did not forward disableWebgl2=1 to frameUrl"
pass "disableWebgl2=1 forwarded to frame URL (fileId=${DXF_ID})"

VIEWER_HAS_SHARE="$(docker exec "${CONTAINER_NAME}" php -r '
    $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
    $db = new SQLite3($dbPath);
    $stmt = $db->prepare("SELECT item_source FROM oc_share WHERE share_with = :u AND item_source = :id LIMIT 1");
    $stmt->bindValue(":u", $argv[1], SQLITE3_TEXT);
    $stmt->bindValue(":id", (int)$argv[2], SQLITE3_INTEGER);
    $res = $stmt->execute()->fetchArray(SQLITE3_ASSOC);
    echo $res ? $res["item_source"] : "";
' "${VIEWER_USER}" "${DXF_ID}")"
if [[ -n "${VIEWER_HAS_SHARE}" ]]; then
    VIEWER_JAR="${TMP_DIR}/viewer.cookies"
    nc_login "${VIEWER_USER}" "${VIEWER_PASS}" "${VIEWER_JAR}"
    curl -sS -b "${VIEWER_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${VIEWER_HAS_SHARE}" -o "${TMP_DIR}/viewer_edit.html"
    grep -q 'data-can-write="0"' "${TMP_DIR}/viewer_edit.html" || fail "Viewer share missing data-can-write=\"0\""
    grep -q 'data-view-only="1"' "${TMP_DIR}/viewer_edit.html" || fail "Viewer share missing data-view-only=\"1\""
    pass "Viewer read-only share enforces data-can-write=\"0\" (fileId=${VIEWER_HAS_SHARE})"
elif [[ "${OCS_ALLOW_SKIP_VIEWER:-0}" == "1" ]]; then
    echo "INFO: No shared file found for user '${VIEWER_USER}'; skipping viewer read-only check (OCS_ALLOW_SKIP_VIEWER=1)."
else
    fail "No shared file found for user '${VIEWER_USER}' (set OCS_ALLOW_SKIP_VIEWER=1 to bypass)"
fi

echo "ALL PHASE 1 CLI CHECKS PASSED"
