#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTAINER_NAME="${OCS_NC_CONTAINER:-ocs-nc-dev}"
BASE_URL="${OCS_NC_URL:-http://127.0.0.1:8088}"
NC_USER="${OCS_NC_USER:-admin}"
NC_PASS="${OCS_NC_PASS:-adminpass123!}"
VIEWER_USER="${OCS_VIEWER_USER:-viewer}"
VIEWER_PASS="${OCS_VIEWER_PASS:-viewerpass123!}"
EDITOR2_USER="${OCS_EDITOR2_USER:-editor2}"
EDITOR2_PASS="${OCS_EDITOR2_PASS:-editorpass123!}"

pass() { printf 'PASS: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

TMP_DIR="$(mktemp -d /tmp/ocs-verify2-XXXXXX)"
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

extract_requesttoken() {
    local html_file="$1"
    python3 - "${html_file}" <<'PY'
import html, pathlib, re, sys
raw = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
m = re.search(r'data-requesttoken="([^"]+)"', raw)
if not m:
    sys.exit(1)
print(html.unescape(m.group(1)))
PY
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

json_field() {
    local json_str="$1"
    local expr="$2"
    python3 - "${json_str}" "${expr}" <<'PY'
import json, sys
data = json.loads(sys.argv[1])
cur = data
for part in sys.argv[2].split("."):
    if isinstance(cur, dict) and part in cur:
        cur = cur[part]
    else:
        cur = None
        break
if isinstance(cur, bool):
    print("true" if cur else "false")
elif cur is None:
    print("")
else:
    print(cur)
PY
}

echo "=== 0. Running Phase 1 baseline checks ==="
docker exec -u www-data "${CONTAINER_NAME}" php occ config:app:delete opencadstudio large_file_warn_bytes >/dev/null 2>&1 || true
"${ROOT_DIR}/scripts/verify-phase1.sh"

echo "=== 1. Checking manifest, pruned standalone files, and worker Cache-Control headers ==="
MANIFEST_PATH="${ROOT_DIR}/public/wasm/asset-manifest.json"
[[ -f "${MANIFEST_PATH}" ]] || fail "Missing ${MANIFEST_PATH}"
WORKER_VER="$(python3 - "${MANIFEST_PATH}" <<'PY'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
assert m.get("js", "").endswith(".js"), m
assert m.get("wasm", "").endswith(".wasm"), m
assert len(m.get("workerVersion", "")) >= 8, m
print(m["workerVersion"])
PY
)"
pass "asset-manifest.json valid (workerVersion=${WORKER_VER})"

for pruned in index.html app-boot.js analytics.js ocs-control.js sw.js app.webmanifest asset-manifest.json font-catalog.json .trunk-lock; do
    code="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/custom_apps/opencadstudio/public/wasm/${pruned}")"
    [[ "${code}" == "404" ]] || fail "Pruned artifact ${pruned} returned ${code}, expected 404"
done
LEAKED_ICONS="$(find "${ROOT_DIR}/public/wasm" -maxdepth 1 \( -name 'logo-*.svg' -o -name 'app-icon-*.png' \))"
[[ -z "${LEAKED_ICONS}" ]] || fail "Found unpruned Trunk icon artifacts in public/wasm: ${LEAKED_ICONS}"
pass "Pruned standalone Trunk artifacts, hashed icons, .trunk-lock, asset-manifest.json, and font-catalog.json return 404"

BAD_PERMS="$(find "${ROOT_DIR}/public/wasm" -perm /022)"
[[ -z "${BAD_PERMS}" ]] || fail "Found group/world-writable paths in public/wasm: ${BAD_PERMS}"
pass "public/wasm permissions strip group/world write bits"

for nc_asset in ocs-parse-worker.js worker_pkg/ocs_web_worker.js worker_pkg/ocs_web_worker_bg.wasm; do
    hdr="$(curl -sSI "${BASE_URL}/custom_apps/opencadstudio/public/wasm/${nc_asset}" | tr -d '\r')"
    grep -qi '^HTTP/.* 200' <<< "${hdr}" || fail "${nc_asset} did not return 200"
    grep -qi '^Cache-Control:.*no-cache' <<< "${hdr}" || fail "${nc_asset} missing Cache-Control: no-cache"
done
pass "Unhashed worker assets serve 200 with Cache-Control: no-cache"

for nc_app_asset in js/files-action.js css/files-action.css js/admin-settings.js css/admin-settings.css; do
    hdr="$(curl -sSI "${BASE_URL}/custom_apps/opencadstudio/${nc_app_asset}?v=cachecheck" | tr -d '\r')"
    grep -qi '^HTTP/.* 200' <<< "${hdr}" || fail "${nc_app_asset}?v=cachecheck did not return 200"
    grep -qi '^Cache-Control:.*no-cache' <<< "${hdr}" || fail "${nc_app_asset}?v=cachecheck missing Cache-Control: no-cache"
    if grep -qi '^Cache-Control:.*immutable' <<< "${hdr}"; then
        fail "${nc_app_asset}?v=cachecheck must not be cached as immutable"
    fi
done
curl -sS "${BASE_URL}/custom_apps/opencadstudio/js/files-action.js?v=cachecheck" -o "${TMP_DIR}/files_action_served.js"
grep -q 'ocs-new-dialog' "${TMP_DIR}/files_action_served.js" || fail "Served js/files-action.js missing ocs-new-dialog"
grep -q 'ocs-new-backdrop' "${TMP_DIR}/files_action_served.js" || fail "Served js/files-action.js missing ocs-new-backdrop"
pass "App JS/CSS serve 200 with Cache-Control: no-cache (no immutable) and modal bundle active"

echo "=== 2. Checking /frame worker-ver, /edit SSR modes, and CSRF/permission lock guards ==="
ADMIN_JAR="${TMP_DIR}/admin.cookies"
VIEWER_JAR="${TMP_DIR}/viewer.cookies"
EDITOR2_JAR="${TMP_DIR}/editor2.cookies"
nc_login "${NC_USER}" "${NC_PASS}" "${ADMIN_JAR}"
nc_login "${VIEWER_USER}" "${VIEWER_PASS}" "${VIEWER_JAR}"
nc_login "${EDITOR2_USER}" "${EDITOR2_PASS}" "${EDITOR2_JAR}"

curl -sS -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/files/" -o "${TMP_DIR}/files.html"
grep -q 'opencadstudio/css/files-action\.css' "${TMP_DIR}/files.html" || fail "/apps/files/ missing files-action.css link"
FILES_ACTION_SRC="$(grep -o 'opencadstudio/js/files-action\.js[^"]*' "${TMP_DIR}/files.html" | head -n 1 || true)"
[[ -n "${FILES_ACTION_SRC}" ]] || fail "/apps/files/ missing files-action.js script"
pass "/apps/files/ loads files-action.css and ${FILES_ACTION_SRC}"

FONT_CAT_VER="$(sha256sum "${ROOT_DIR}/public/wasm/font-catalog.json" | cut -c 1-12)"
FRAME_CSS_VER="$(sha256sum "${ROOT_DIR}/css/frame.css" | cut -c 1-12)"
FRAME_BOOT_VER="$(sha256sum "${ROOT_DIR}/js/frame-boot.js" | cut -c 1-12)"
curl -sS -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/frame?embed=1" -o "${TMP_DIR}/frame.html"
grep -q "data-worker-ver=\"${WORKER_VER}\"" "${TMP_DIR}/frame.html" || fail "/frame missing data-worker-ver=\"${WORKER_VER}\""
grep -qE "data-font-url-template=\"[^\"]*\?v=${FONT_CAT_VER}\"" "${TMP_DIR}/frame.html" || fail "/frame missing versioned data-font-url-template (?v=${FONT_CAT_VER})"
grep -q "css/frame\.css?v=${FRAME_CSS_VER}" "${TMP_DIR}/frame.html" || fail "/frame missing content-hashed frame.css (?v=${FRAME_CSS_VER})"
grep -q "js/frame-boot\.js?v=${FRAME_BOOT_VER}" "${TMP_DIR}/frame.html" || fail "/frame missing content-hashed frame-boot.js (?v=${FRAME_BOOT_VER})"
pass "/frame exposes data-worker-ver=\"${WORKER_VER}\", content-hashed frame-boot.js/frame.css (M1), and versioned fontUrlTemplate"

DXF_ID="$(get_file_id "${NC_USER}" "files/CAD/viewport_associations.dxf")"
DWG_ID="$(get_file_id "${NC_USER}" "files/CAD/page-setups-metric.dwg")"
[[ -n "${DXF_ID}" && -n "${DWG_ID}" ]] || fail "Missing CAD fixture file IDs"

# Ensure no lingering lock on DXF_ID from any earlier test run
docker exec "${CONTAINER_NAME}" php -r '
    $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
    $db = new SQLite3($dbPath);
    $db->exec("DELETE FROM oc_ocs_file_locks WHERE file_id = " . (int)$argv[1]);
' "${DXF_ID}"

curl -sS -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${DXF_ID}" -o "${TMP_DIR}/admin_dxf.html"
grep -q 'data-can-write="1"' "${TMP_DIR}/admin_dxf.html" || fail "Admin edit SSR missing data-can-write=\"1\""
grep -q 'data-view-only="0"' "${TMP_DIR}/admin_dxf.html" || fail "Admin edit SSR missing data-view-only=\"0\""
grep -q 'id="ocs-conflict-modal"' "${TMP_DIR}/admin_dxf.html" || fail "Editor template missing #ocs-conflict-modal"
grep -q 'id="ocs-takeover-btn"' "${TMP_DIR}/admin_dxf.html" || fail "Editor template missing #ocs-takeover-btn"
grep -q 'id="ocs-save-copy-label"' "${TMP_DIR}/admin_dxf.html" || fail "Editor template missing #ocs-save-copy-label"
grep -q 'id="ocs-save-dxf-btn"' "${TMP_DIR}/admin_dxf.html" || fail "Editor template missing #ocs-save-dxf-btn"
ADMIN_TOKEN="$(extract_requesttoken "${TMP_DIR}/admin_dxf.html")"
pass "Admin editable DXF SSR and modal markup verified (fileId=${DXF_ID})"

curl -sS -b "${VIEWER_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${DXF_ID}" -o "${TMP_DIR}/viewer_dxf.html"
grep -q 'data-can-write="0"' "${TMP_DIR}/viewer_dxf.html" || fail "Viewer SSR missing data-can-write=\"0\""
grep -q 'data-view-only="1"' "${TMP_DIR}/viewer_dxf.html" || fail "Viewer SSR missing data-view-only=\"1\""
VIEWER_TOKEN="$(extract_requesttoken "${TMP_DIR}/viewer_dxf.html")"

curl -sS -b "${EDITOR2_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${DXF_ID}" -o "${TMP_DIR}/editor2_token.html"
EDITOR2_TOKEN="$(extract_requesttoken "${TMP_DIR}/editor2_token.html")"

CSRF_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' \
    -d '{"tabId":"csrf-test"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${CSRF_CODE}" != "200" && "${CSRF_CODE}" != "201" ]] || fail "Lock acquire unexpectedly succeeded without CSRF token (${CSRF_CODE})"
pass "Lock endpoint rejects missing CSRF token (HTTP ${CSRF_CODE})"

VIEWER_LOCK_CODE="$(curl -sS -o "${TMP_DIR}/viewer_lock.json" -w '%{http_code}' -b "${VIEWER_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${VIEWER_TOKEN}" \
    -d '{"tabId":"viewer-tab"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${VIEWER_LOCK_CODE}" == "403" ]] || fail "Expected 403 for viewer lock acquire, got ${VIEWER_LOCK_CODE}"
pass "Read-only share user lock acquire rejected with HTTP 403"

echo "=== 3. Checking lock acquire, token rotation, stale-release immunity, contention, TTL expiry, and release ==="
ACQ1_CODE="$(curl -sS -o "${TMP_DIR}/acq1.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"tabId":"tab-alpha"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${ACQ1_CODE}" == "200" ]] || fail "Initial lock acquire failed (${ACQ1_CODE}): $(cat "${TMP_DIR}/acq1.json")"
ACQ1_JSON="$(cat "${TMP_DIR}/acq1.json")"
TOKEN_1="$(json_field "${ACQ1_JSON}" "token")"
[[ -n "${TOKEN_1}" ]] || fail "Missing lock token in acquire response"

ACQ2_CODE="$(curl -sS -o "${TMP_DIR}/acq2.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"tabId":"tab-alpha"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${ACQ2_CODE}" == "200" ]] || fail "Same-tab reload re-acquire failed (${ACQ2_CODE})"
TOKEN_2="$(json_field "$(cat "${TMP_DIR}/acq2.json")" "token")"
[[ -n "${TOKEN_2}" && "${TOKEN_2}" != "${TOKEN_1}" ]] || fail "Lock token did not rotate on same-tab re-acquire"
pass "Lock acquired and token rotated on same-tab reload"

STALE_REL_JSON="$(curl -sS -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d "{\"token\":\"${TOKEN_1}\"}" \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/release")"
[[ "$(json_field "${STALE_REL_JSON}" "released")" == "false" ]] || fail "Stale token unexpectedly released lock: ${STALE_REL_JSON}"

HB_CODE="$(curl -sS -o "${TMP_DIR}/hb.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d "{\"token\":\"${TOKEN_2}\"}" \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/heartbeat")"
[[ "${HB_CODE}" == "200" && "$(json_field "$(cat "${TMP_DIR}/hb.json")" "ok")" == "true" ]] || fail "Heartbeat failed with rotated token (${HB_CODE})"
pass "Stale pagehide release blocked; heartbeat succeeded with rotated token"

TAB2_CODE="$(curl -sS -o "${TMP_DIR}/tab2.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"tabId":"tab-beta"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${TAB2_CODE}" == "423" && "$(json_field "$(cat "${TMP_DIR}/tab2.json")" "sameUserOtherTab")" == "true" ]] || fail "Second tab expected 423 sameUserOtherTab=true, got ${TAB2_CODE}: $(cat "${TMP_DIR}/tab2.json")"
pass "Second browser tab rejected with HTTP 423 (sameUserOtherTab=true)"

ED2_CODE="$(curl -sS -o "${TMP_DIR}/ed2.json" -w '%{http_code}' -b "${EDITOR2_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${EDITOR2_TOKEN}" \
    -d '{"tabId":"ed2-tab"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${ED2_CODE}" == "423" && "$(json_field "$(cat "${TMP_DIR}/ed2.json")" "sameUserOtherTab")" == "false" ]] || fail "Cross-user acquire expected 423, got ${ED2_CODE}: $(cat "${TMP_DIR}/ed2.json")"

curl -sS -b "${EDITOR2_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${DXF_ID}" -o "${TMP_DIR}/ed2_locked.html"
grep -q 'data-view-only="1"' "${TMP_DIR}/ed2_locked.html" || fail "Cross-user locked SSR missing data-view-only=\"1\""
grep -qE 'data-locked-by="[^"]+"' "${TMP_DIR}/ed2_locked.html" || fail "Cross-user locked SSR missing non-empty data-locked-by"
pass "Cross-user acquire returns 423 and SSR renders locked view-only notice"

ED2_FORCE_CODE="$(curl -sS -o "${TMP_DIR}/ed2_force.json" -w '%{http_code}' -b "${EDITOR2_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${EDITOR2_TOKEN}" \
    -d '{"tabId":"ed2-tab","force":true}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${ED2_FORCE_CODE}" == "423" ]] || fail "Cross-user forced acquire unexpectedly succeeded (${ED2_FORCE_CODE}): $(cat "${TMP_DIR}/ed2_force.json")"

TAKEOVER_CODE="$(curl -sS -o "${TMP_DIR}/takeover.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"tabId":"tab-beta","force":true}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${TAKEOVER_CODE}" == "200" ]] || fail "Same-user forced takeover expected 200, got ${TAKEOVER_CODE}: $(cat "${TMP_DIR}/takeover.json")"
TOKEN_3="$(json_field "$(cat "${TMP_DIR}/takeover.json")" "token")"
[[ -n "${TOKEN_3}" && "${TOKEN_3}" != "${TOKEN_2}" ]] || fail "Same-user takeover did not rotate lock_token"

OLD_HB_CODE="$(curl -sS -o "${TMP_DIR}/old_hb.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d "{\"token\":\"${TOKEN_2}\"}" \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/heartbeat")"
[[ "${OLD_HB_CODE}" == "423" && "$(json_field "$(cat "${TMP_DIR}/old_hb.json")" "sameUserOtherTab")" == "true" ]] || fail "Displaced tab heartbeat expected 423 sameUserOtherTab=true, got ${OLD_HB_CODE}: $(cat "${TMP_DIR}/old_hb.json")"
pass "Cross-user force rejected (423); same-user force takeover rotated token and displaced old tab"

# Expire lock in SQLite to verify read-only GET skips purge while heartbeat returns 409 and purges
docker exec "${CONTAINER_NAME}" php -r '
    $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
    $db = new SQLite3($dbPath);
    $db->exec("UPDATE oc_ocs_file_locks SET expires_at = 1 WHERE file_id = " . (int)$argv[1]);
' "${DXF_ID}"

curl -sS -b "${EDITOR2_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${DXF_ID}" -o "${TMP_DIR}/ed2_exp_get.html"
grep -q 'data-locked-by=""' "${TMP_DIR}/ed2_exp_get.html" || fail "GET /edit did not ignore expired lock"
EXP_ROW_COUNT="$(docker exec "${CONTAINER_NAME}" php -r '
    $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
    $db = new SQLite3($dbPath);
    echo (int)$db->querySingle("SELECT COUNT(*) FROM oc_ocs_file_locks WHERE file_id = " . (int)$argv[1]);
' "${DXF_ID}")"
[[ "${EXP_ROW_COUNT}" == "1" ]] || fail "GET /edit unexpectedly wrote/deleted expired lock row (count=${EXP_ROW_COUNT})"

EXP_HB_CODE="$(curl -sS -o "${TMP_DIR}/exp_hb.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d "{\"token\":\"${TOKEN_3}\"}" \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/heartbeat")"
[[ "${EXP_HB_CODE}" == "409" ]] || fail "Expired lock heartbeat expected 409, got ${EXP_HB_CODE}: $(cat "${TMP_DIR}/exp_hb.json")"

REACQ_ED2_CODE="$(curl -sS -o "${TMP_DIR}/ed2_reacq.json" -w '%{http_code}' -b "${EDITOR2_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${EDITOR2_TOKEN}" \
    -d '{"tabId":"ed2-tab"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/acquire")"
[[ "${REACQ_ED2_CODE}" == "200" ]] || fail "Editor2 lock acquire after TTL expiry failed (${REACQ_ED2_CODE})"
ED2_LOCK_TOKEN="$(json_field "$(cat "${TMP_DIR}/ed2_reacq.json")" "token")"

REL_ED2_CODE="$(curl -sS -o "${TMP_DIR}/ed2_rel.json" -w '%{http_code}' -b "${EDITOR2_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${EDITOR2_TOKEN}" \
    -d "{\"token\":\"${ED2_LOCK_TOKEN}\"}" \
    "${BASE_URL}/index.php/apps/opencadstudio/lock/${DXF_ID}/release")"
[[ "${REL_ED2_CODE}" == "200" && "$(json_field "$(cat "${TMP_DIR}/ed2_rel.json")" "released")" == "true" ]] || fail "Clean release failed (${REL_ED2_CODE})"

docker exec -u www-data "${CONTAINER_NAME}" php -r '
    require_once "/var/www/html/lib/base.php";
    $svc = \OC::$server->get(\OCA\OpenCadStudio\Service\LockService::class);
    $fileId = (int)$argv[1];
    $longEmojiName = str_repeat("\u{1F600}", 40);
    $longEmojiTab = str_repeat("\u{1F600}", 20);
    $res = $svc->acquire($fileId, "utf8test", $longEmojiName, $longEmojiTab);
    if (empty($res["acquired"]) || empty($res["token"])) {
        fwrite(STDERR, "UTF-8 lock acquire failed\n");
        exit(1);
    }
    $lock = $svc->getActiveLock($fileId);
    if ($lock === null || !mb_check_encoding($lock["holderDisplayName"], "UTF-8") || strlen($lock["holderDisplayName"]) > 128 || !mb_check_encoding($lock["tabId"], "UTF-8") || strlen($lock["tabId"]) > 64) {
        fwrite(STDERR, "Invalid UTF-8 truncation in LockService\n");
        exit(1);
    }
    $svc->release($fileId, "utf8test", $res["token"]);

    $tmp = tempnam(sys_get_temp_dir(), "ocs-mime-");
    file_put_contents($tmp, "{broken json");
    $warnings = [];
    $out = new class($warnings) implements \OCP\Migration\IOutput {
        public function __construct(private array &$warnings) {}
        public function debug(string $message): void {}
        public function info($message) {}
        public function warning($message) { $this->warnings[] = $message; }
        public function startProgress($max = 0) {}
        public function advance($step = 1, $description = "") {}
        public function finishProgress() {}
    };
    $step = new \OCA\OpenCadStudio\Migration\RegisterMimeTypes();
    $ref = new ReflectionMethod($step, "mergeJsonFile");
    $ref->setAccessible(true);
    $ref->invoke($step, $tmp, ["dxf" => ["application/dxf"]], $out);
    $after = file_get_contents($tmp);
    @unlink($tmp);
    if ($after !== "{broken json" || count($warnings) !== 1) {
        fwrite(STDERR, "RegisterMimeTypes overwrote malformed JSON or missed warning\n");
        exit(1);
    }

    $customCfgDir = sys_get_temp_dir() . "/ocs-cfgdir-" . bin2hex(random_bytes(4));
    mkdir($customCfgDir, 0750, true);
    $origCfgDir = \OC::$configDir;
    try {
        \OC::$configDir = $customCfgDir;
        $step->run($out);
        $customMap = json_decode(@file_get_contents($customCfgDir . "/mimetypemapping.json") ?: "{}", true);
        $customAlias = json_decode(@file_get_contents($customCfgDir . "/mimetypealiases.json") ?: "{}", true);
        $leftoverTmp = glob($customCfgDir . "/.*.tmp.*");
        if (empty($customMap["dwg"]) || empty($customAlias["application/dxf"]) || !empty($leftoverTmp)) {
            fwrite(STDERR, "RegisterMimeTypes failed custom OC::\$configDir or left temp files\n");
            exit(1);
        }
    } finally {
        \OC::$configDir = $origCfgDir;
        @unlink($customCfgDir . "/mimetypemapping.json");
        @unlink($customCfgDir . "/mimetypealiases.json");
        @rmdir($customCfgDir);
    }
' "${DXF_ID}"
pass "Read-only GET expired lock check, heartbeat 409 purge, UTF-8 lock truncation, malformed MIME guard, and clean release verified"

echo "=== 4. Checking POST /new (explicit name, 409 duplicate, 400 validation, Untitled fallback, read-only 403) ==="
curl -sS -u "${NC_USER}:${NC_PASS}" -X DELETE "${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_verify_new" >/dev/null 2>&1 || true
curl -fsS -u "${NC_USER}:${NC_PASS}" -X MKCOL "${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_verify_new"

NEW_CSRF_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' \
    -d '{"dir":"/CAD/_verify_new","name":"nocsrf"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW_CSRF_CODE}" != "200" && "${NEW_CSRF_CODE}" != "201" ]] || fail "POST /new unexpectedly succeeded without CSRF token (${NEW_CSRF_CODE})"

NEW_EXP_CODE="$(curl -sS -o "${TMP_DIR}/new_exp.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"dir":"/CAD/_verify_new","name":"floorplan"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW_EXP_CODE}" == "201" ]] || fail "POST /new explicit expected 201, got ${NEW_EXP_CODE}: $(cat "${TMP_DIR}/new_exp.json")"
NEW_EXP_NAME="$(json_field "$(cat "${TMP_DIR}/new_exp.json")" "fileName")"
[[ "${NEW_EXP_NAME}" == "floorplan.dxf" ]] || fail "Expected floorplan.dxf, got ${NEW_EXP_NAME}"
curl -fsS -u "${NC_USER}:${NC_PASS}" "${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_verify_new/floorplan.dxf" -o "${TMP_DIR}/dl_floorplan.dxf"
cmp -s "${TMP_DIR}/dl_floorplan.dxf" "${ROOT_DIR}/resources/blank.dxf" || fail "Created floorplan.dxf bytes differ from resources/blank.dxf"

# V2: case-insensitive collision must reject Floorplan.dxf even when Storage/filecache is case-sensitive
NEW_CI_CODE="$(curl -sS -o "${TMP_DIR}/new_ci.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"dir":"/CAD/_verify_new","name":"Floorplan.dxf"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW_CI_CODE}" == "409" && -n "$(json_field "$(cat "${TMP_DIR}/new_ci.json")" "error")" ]] || fail "Expected 409 JSON error on case-variant POST /new Floorplan.dxf, got ${NEW_CI_CODE}: $(cat "${TMP_DIR}/new_ci.json")"

NEW_DUP_CODE="$(curl -sS -o "${TMP_DIR}/new_dup.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"dir":"/CAD/_verify_new","name":"floorplan.dxf"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW_DUP_CODE}" == "409" && -n "$(json_field "$(cat "${TMP_DIR}/new_dup.json")" "error")" ]] || fail "Expected 409 JSON error on duplicate POST /new, got ${NEW_DUP_CODE}: $(cat "${TMP_DIR}/new_dup.json")"

for bad_name in '../evil' 'drawing.dwg' ''; do
    BAD_NAME_CODE="$(curl -sS -o "${TMP_DIR}/new_bad_name.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
        -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
        -d "{\"dir\":\"/CAD/_verify_new\",\"name\":\"${bad_name}\"}" \
        "${BASE_URL}/index.php/apps/opencadstudio/new")"
    [[ "${BAD_NAME_CODE}" == "400" && -n "$(json_field "$(cat "${TMP_DIR}/new_bad_name.json")" "error")" ]] || fail "Expected 400 JSON error on invalid name '${bad_name}', got ${BAD_NAME_CODE}: $(cat "${TMP_DIR}/new_bad_name.json")"
done

NEW1_CODE="$(curl -sS -o "${TMP_DIR}/new1.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"dir":"/CAD/_verify_new"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW1_CODE}" == "201" ]] || fail "POST /new #1 expected 201, got ${NEW1_CODE}: $(cat "${TMP_DIR}/new1.json")"
NEW1_NAME="$(json_field "$(cat "${TMP_DIR}/new1.json")" "fileName")"
[[ "${NEW1_NAME}" == "Untitled.dxf" ]] || fail "Expected Untitled.dxf, got ${NEW1_NAME}"

NEW2_CODE="$(curl -sS -o "${TMP_DIR}/new2.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"dir":"/CAD/_verify_new"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW2_CODE}" == "201" ]] || fail "POST /new #2 expected 201, got ${NEW2_CODE}: $(cat "${TMP_DIR}/new2.json")"
NEW2_NAME="$(json_field "$(cat "${TMP_DIR}/new2.json")" "fileName")"
[[ "${NEW2_NAME}" == "Untitled (2).dxf" ]] || fail "Expected Untitled (2).dxf, got ${NEW2_NAME}"

# Verify created file bytes match resources/blank.dxf
curl -fsS -u "${NC_USER}:${NC_PASS}" "${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_verify_new/Untitled.dxf" -o "${TMP_DIR}/dl_untitled.dxf"
cmp -s "${TMP_DIR}/dl_untitled.dxf" "${ROOT_DIR}/resources/blank.dxf" || fail "Created Untitled.dxf bytes differ from resources/blank.dxf"

# Opus H1: Verify DBLockingProvider lock keys created by POST /new stay within oc_file_locks.key VARCHAR(64)
docker exec "${CONTAINER_NAME}" php -r '
    $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
    $db = new SQLite3($dbPath);
    $res = $db->query("SELECT key FROM oc_file_locks WHERE key LIKE \"ocs/new/%\" OR key LIKE \"opencadstudio/%\"");
    $count = 0;
    while ($row = $res->fetchArray(SQLITE3_ASSOC)) {
        $count++;
        if (strlen($row["key"]) > 64) {
            fwrite(STDERR, "oc_file_locks.key exceeds VARCHAR(64): " . strlen($row["key"]) . " (" . $row["key"] . ")\n");
            exit(1);
        }
    }
    if ($count === 0) {
        fwrite(STDERR, "Expected at least one ocs/new/* row in oc_file_locks after POST /new\n");
        exit(1);
    }
'

# Verify read-only folder /new returns 403 for viewer
curl -fsS -u "${NC_USER}:${NC_PASS}" -X MKCOL "${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_ro_new_test" || true
RO_SHARE_JSON="$(curl -fsS -u "${NC_USER}:${NC_PASS}" -H "OCS-APIREQUEST: true" -X POST \
    -d "path=/CAD/_ro_new_test" -d "shareType=0" -d "shareWith=${VIEWER_USER}" -d "permissions=1" \
    "${BASE_URL}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json")"
NEW_RO_CODE="$(curl -sS -o "${TMP_DIR}/new_ro.json" -w '%{http_code}' -b "${VIEWER_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${VIEWER_TOKEN}" \
    -d '{"dir":"/_ro_new_test"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW_RO_CODE}" == "403" ]] || fail "Expected 403 on read-only POST /new, got ${NEW_RO_CODE}: $(cat "${TMP_DIR}/new_ro.json")"

NEW_BAD_CODE="$(curl -sS -o "${TMP_DIR}/new_bad.json" -w '%{http_code}' -b "${ADMIN_JAR}" -X POST \
    -H 'Content-Type: application/json' -H "requesttoken: ${ADMIN_TOKEN}" \
    -d '{"dir":"/../../etc"}' \
    "${BASE_URL}/index.php/apps/opencadstudio/new")"
[[ "${NEW_BAD_CODE}" == "400" && -n "$(json_field "$(cat "${TMP_DIR}/new_bad.json")" "error")" ]] || fail "Expected 400 JSON error on traversal POST /new, got ${NEW_BAD_CODE}: $(cat "${TMP_DIR}/new_bad.json")"

curl -fsS -u "${NC_USER}:${NC_PASS}" -X DELETE "${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_verify_new"
curl -fsS -u "${NC_USER}:${NC_PASS}" -X DELETE "${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_ro_new_test"
pass "POST /new supports explicit names, 409 conflict, 400 validation, numbered Untitled fallback, and 403"

echo "=== 5. Checking WebDAV If-Match ETag PUT, 412 conflict protection, and files_versions MOVE restore ==="
VER_URL="${BASE_URL}/remote.php/dav/files/${NC_USER}/CAD/_versions_verify.dxf"
V1_FILE="${TMP_DIR}/v1.dxf"
V2_FILE="${TMP_DIR}/v2.dxf"
cp "${ROOT_DIR}/resources/blank.dxf" "${V1_FILE}"
cp "${ROOT_DIR}/tests/fixtures/viewport_associations.dxf" "${V2_FILE}"
V1_SHA="$(sha256sum "${V1_FILE}" | awk '{print $1}')"

curl -sS -u "${NC_USER}:${NC_PASS}" -X DELETE "${VER_URL}" >/dev/null 2>&1 || true
curl -fsS -u "${NC_USER}:${NC_PASS}" -T "${V1_FILE}" -H "If-None-Match: *" "${VER_URL}" >/dev/null
VER_META_XML="$(curl -fsS -u "${NC_USER}:${NC_PASS}" -X PROPFIND -H "Depth: 0" -H "Content-Type: application/xml" \
    --data '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:getetag/><oc:fileid/></d:prop></d:propfind>' \
    "${VER_URL}")"
read -r ETAG_1 VER_FILE_ID <<<"$(python3 - "${VER_META_XML}" <<'PY'
import html, re, sys
xml = sys.argv[1]
em = re.search(r'<(?:[a-zA-Z0-9_-]+:)?getetag[^>]*>([^<]+)</', xml)
fm = re.search(r'<(?:[a-zA-Z0-9_-]+:)?fileid[^>]*>([0-9]+)</', xml)
assert em and fm, xml
print(html.unescape(em.group(1).strip()), fm.group(1).strip())
PY
)"

sleep 1
PUT_V2_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -u "${NC_USER}:${NC_PASS}" -T "${V2_FILE}" -H "If-Match: ${ETAG_1}" "${VER_URL}")"
[[ "${PUT_V2_CODE}" == "200" || "${PUT_V2_CODE}" == "204" ]] || fail "In-place If-Match PUT expected 200/204, got ${PUT_V2_CODE}"

STALE_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -u "${NC_USER}:${NC_PASS}" -T "${V1_FILE}" -H "If-Match: ${ETAG_1}" "${VER_URL}")"
[[ "${STALE_CODE}" == "412" ]] || fail "Stale If-Match PUT expected 412 Precondition Failed, got ${STALE_CODE}"
pass "WebDAV If-Match PUT succeeded and stale ETag returned 412 Precondition Failed"

VERS_XML="$(curl -fsS -u "${NC_USER}:${NC_PASS}" -X PROPFIND -H "Depth: 1" "${BASE_URL}/remote.php/dav/versions/${NC_USER}/versions/${VER_FILE_ID}")"
RESTORE_SRC="$(python3 - "${VERS_XML}" "${BASE_URL}" <<'PY'
import re, sys
xml, base = sys.argv[1], sys.argv[2].rstrip("/")
hrefs = re.findall(r'<(?:[a-zA-Z0-9_-]+:)?href>([^<]+)</', xml)
v_hrefs = sorted(
    [h for h in hrefs if re.search(r'/versions/\d+/\d+$', h)],
    key=lambda h: int(h.rsplit("/", 1)[-1]),
)
assert len(v_hrefs) >= 2, f"Expected >=2 versions (stored + current), got: {v_hrefs}"
target = v_hrefs[0]
print(base + target if target.startswith("/") else target)
PY
)"

MOVE_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -u "${NC_USER}:${NC_PASS}" -X MOVE \
    -H "Destination: ${BASE_URL}/remote.php/dav/versions/${NC_USER}/restore/target" -H "Overwrite: T" \
    "${RESTORE_SRC}")"
[[ "${MOVE_CODE}" == "201" || "${MOVE_CODE}" == "204" ]] || fail "Version MOVE restore expected 201/204, got ${MOVE_CODE}"

curl -fsS -u "${NC_USER}:${NC_PASS}" "${VER_URL}" -o "${TMP_DIR}/restored.dxf"
RESTORED_SHA="$(sha256sum "${TMP_DIR}/restored.dxf" | awk '{print $1}')"
[[ "${RESTORED_SHA}" == "${V1_SHA}" ]] || fail "Restored DXF SHA-256 (${RESTORED_SHA}) != V1 (${V1_SHA})"
curl -fsS -u "${NC_USER}:${NC_PASS}" -X DELETE "${VER_URL}" >/dev/null
pass "files_versions WebDAV MOVE restore recovered exact V1 bytes"

echo "=== 6. Checking JS bundle freshness and running compiled frontend host + worker integration checks ==="
for bundle in files-action.js editor-host.js frame-boot.js admin-settings.js; do
    [[ -f "${ROOT_DIR}/js/${bundle}" ]] || fail "Missing built bundle js/${bundle}"
    for dep in "${ROOT_DIR}/src/${bundle}" "${ROOT_DIR}/package.json" "${ROOT_DIR}/scripts/build-js.mjs"; do
        if [[ "${dep}" -nt "${ROOT_DIR}/js/${bundle}" ]]; then
            fail "Stale built bundle: ${dep} is newer than js/${bundle} (run npm run build)"
        fi
    done
done
pass "Built js/*.js bundles are up to date with src/*.js, package.json, and scripts/build-js.mjs"

docker exec "${CONTAINER_NAME}" php -r '
    $dbPath = is_file("/var/www/html/data/nextcloud.db") ? "/var/www/html/data/nextcloud.db" : "/var/www/html/data/owncloud.db";
    $db = new SQLite3($dbPath);
    $db->exec("DELETE FROM oc_ocs_file_locks WHERE file_id IN (" . (int)$argv[1] . ", " . (int)$argv[2] . ")");
' "${DXF_ID}" "${DWG_ID}"
NODE_BIN="${OCS_NODE_BIN:-}"
if [[ -z "${NODE_BIN}" ]]; then
    if command -v node >/dev/null 2>&1; then
        NODE_BIN="$(command -v node)"
    elif [[ -x "${HOME}/.local/node/bin/node" ]]; then
        NODE_BIN="${HOME}/.local/node/bin/node"
    else
        fail "node binary not found; set OCS_NODE_BIN"
    fi
fi
OCS_NC_URL="${BASE_URL}" OCS_NC_USER="${NC_USER}" OCS_NC_PASS="${NC_PASS}" \
    OCS_EDITOR2_USER="${EDITOR2_USER}" OCS_EDITOR2_PASS="${EDITOR2_PASS}" \
    "${NODE_BIN}" "${ROOT_DIR}/scripts/verify-frontend-host.mjs"

echo "=== 7. Checking *D dimension block fixtures and large_file_warn_bytes SSR config ==="
"${NODE_BIN}" "${ROOT_DIR}/scripts/verify-dim-blocks.mjs"

restore_warn_threshold() {
    docker exec -u www-data "${CONTAINER_NAME}" php occ config:app:delete opencadstudio large_file_warn_bytes >/dev/null 2>&1 || true
}
trap 'restore_warn_threshold; rm -rf "${TMP_DIR}"' EXIT

wait_for_warn_ssr() {
    local expected="$1"
    local out_file="$2"
    for _ in 1 2 3 4 5; do
        curl -sS -b "${ADMIN_JAR}" "${BASE_URL}/index.php/apps/opencadstudio/edit/${DXF_ID}" -o "${out_file}"
        if grep -q "data-warn-size-bytes=\"${expected}\"" "${out_file}"; then
            return 0
        fi
        sleep 1
    done
    fail "Expected data-warn-size-bytes=\"${expected}\" in SSR output"
}

restore_warn_threshold
docker exec -u www-data "${CONTAINER_NAME}" php occ config:app:set -n opencadstudio large_file_warn_bytes --type=string --value="1024" >/dev/null
wait_for_warn_ssr "1024" "${TMP_DIR}/edit_warn.html"
grep -q 'data-deferred-src="1"' "${TMP_DIR}/edit_warn.html" || fail "Expected data-deferred-src=\"1\" on iframe above warn threshold"
if grep -q 'id="ocs-size-modal"[^>]*hidden' "${TMP_DIR}/edit_warn.html"; then
    fail "Expected #ocs-size-modal without hidden when above warn threshold"
fi
restore_warn_threshold

docker exec -u www-data "${CONTAINER_NAME}" php occ config:app:set -n opencadstudio large_file_warn_bytes --type=integer --value="2048" >/dev/null
wait_for_warn_ssr "2048" "${TMP_DIR}/edit_warn_int.html"
restore_warn_threshold

wait_for_warn_ssr "20971520" "${TMP_DIR}/edit_default.html"
grep -q 'id="ocs-size-modal"[^>]*hidden' "${TMP_DIR}/edit_default.html" || fail "Expected #ocs-size-modal hidden under default threshold"
pass "large_file_warn_bytes SSR config (string & integer) toggles warning gate and deferred iframe cleanly"

echo "=== 8. Checking App Store metadata and allowlisted slim release tarball packaging (scripts/package-release.sh) ==="
APP_VERSION="$(python3 - "${ROOT_DIR}/appinfo/info.xml" "${ROOT_DIR}/package.json" "${ROOT_DIR}/CHANGELOG.md" <<'PY'
import json, pathlib, sys, xml.etree.ElementTree as ET
root = ET.parse(sys.argv[1]).getroot()
ver = (root.findtext("version") or "").strip()
if not ver:
    raise SystemExit("Missing <version> in appinfo/info.xml")
pkg_ver = (json.loads(pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")).get("version") or "").strip()
if pkg_ver != ver:
    raise SystemExit(f"Version mismatch: appinfo/info.xml={ver!r} package.json={pkg_ver!r}")
bugs = (root.findtext("bugs") or "").strip()
if not bugs.startswith(("https://", "http://")):
    raise SystemExit(f"Missing or invalid <bugs> URL in appinfo/info.xml: {bugs!r}")
licence = (root.findtext("licence") or "").strip()
if licence != "AGPL-3.0-or-later":
    raise SystemExit(f"Unexpected <licence> in appinfo/info.xml: {licence!r}")
top_tags = [child.tag for child in root]
for earlier, later in (("dependencies", "background-jobs"), ("background-jobs", "repair-steps"), ("repair-steps", "settings")):
    if earlier in top_tags and later in top_tags and top_tags.index(earlier) > top_tags.index(later):
        raise SystemExit(f"appinfo/info.xml XSD order violation: <{earlier}> must precede <{later}>")
repair = root.find("repair-steps")
if repair is not None:
    r_tags = [child.tag for child in repair]
    if "post-migration" in r_tags and "install" in r_tags and r_tags.index("post-migration") > r_tags.index("install"):
        raise SystemExit("appinfo/info.xml XSD order violation: <post-migration> must precede <install>")
changelog = pathlib.Path(sys.argv[3]).read_text(encoding="utf-8")
if "## [Unreleased]" not in changelog or ver not in changelog:
    raise SystemExit(f"CHANGELOG.md must contain '## [Unreleased]' and version {ver!r}")
print(ver)
PY
)"
INFO_XSD_PATH="${OCS_INFO_XSD:-/tmp/nc-info.xsd}"
if [[ -f "${INFO_XSD_PATH}" ]]; then
    docker exec -i "${CONTAINER_NAME}" php -r '
        libxml_use_internal_errors(true);
        $xsd = stream_get_contents(STDIN);
        $dom = new DOMDocument();
        if (!$dom->load("/var/www/html/custom_apps/opencadstudio/appinfo/info.xml")) {
            fwrite(STDERR, "Failed to parse info.xml\n");
            exit(1);
        }
        if (!$dom->schemaValidateSource($xsd)) {
            foreach (libxml_get_errors() as $err) {
                fwrite(STDERR, trim($err->message) . " (line " . $err->line . ")\n");
            }
            exit(1);
        }
    ' < "${INFO_XSD_PATH}" || fail "appinfo/info.xml failed live info.xsd validation"
    pass "appinfo/info.xml validated against info.xsd (${INFO_XSD_PATH})"
fi
ARCHIVE_NAME="opencadstudio-${APP_VERSION}.tar.gz"
"${ROOT_DIR}/scripts/package-release.sh" >/dev/null
(cd "${ROOT_DIR}/dist" && sha256sum -c "${ARCHIVE_NAME}.sha256" >/dev/null)
TAR_ENTRIES="$(tar -tzf "${ROOT_DIR}/dist/${ARCHIVE_NAME}")"
grep -qx 'opencadstudio/public/wasm/LICENSE' <<< "${TAR_ENTRIES}" || fail "Release tarball missing public/wasm/LICENSE"
grep -qx 'opencadstudio/CHANGELOG.md' <<< "${TAR_ENTRIES}" || fail "Release tarball missing CHANGELOG.md"
pass "Release tarball dist/${ARCHIVE_NAME} packaged and verified (including GPL-3.0 LICENSE and CHANGELOG.md)"

echo "=== 9. Checking Admin Settings UI, SHA-256 font pack downloader, and IAppData font serving ==="
MOCK_FONT_DIR="/tmp/ocs-mock-fonts-$$"
ORIG_ALLOW_LOCAL="$(docker exec -u www-data "${CONTAINER_NAME}" php occ config:system:get allow_local_remote_servers 2>/dev/null || echo "__UNSET__")"
cleanup_phase2() {
    restore_warn_threshold
    docker exec -u www-data "${CONTAINER_NAME}" php occ config:app:delete opencadstudio font_source_base_url >/dev/null 2>&1 || true
    if [[ "${ORIG_ALLOW_LOCAL}" == "__UNSET__" || -z "${ORIG_ALLOW_LOCAL}" ]]; then
        docker exec -u www-data "${CONTAINER_NAME}" php occ config:system:delete allow_local_remote_servers >/dev/null 2>&1 || true
    elif [[ "${ORIG_ALLOW_LOCAL}" == "true" || "${ORIG_ALLOW_LOCAL}" == "1" ]]; then
        docker exec -u www-data "${CONTAINER_NAME}" php occ config:system:set allow_local_remote_servers --value=true --type=boolean >/dev/null 2>&1 || true
    else
        docker exec -u www-data "${CONTAINER_NAME}" php occ config:system:set allow_local_remote_servers --value=false --type=boolean >/dev/null 2>&1 || true
    fi
    docker exec "${CONTAINER_NAME}" bash -lc "
        if [[ -f '${MOCK_FONT_DIR}/server.pid' ]]; then
            kill \$(cat '${MOCK_FONT_DIR}/server.pid') >/dev/null 2>&1 || true
        fi
        rm -rf '${MOCK_FONT_DIR}'
    " >/dev/null 2>&1 || true
    rm -rf "${TMP_DIR}"
}
trap 'cleanup_phase2' EXIT

ADMIN_SETTINGS_CODE="$(curl -sS -b "${ADMIN_JAR}" -o "${TMP_DIR}/admin_settings.html" -w '%{http_code}' \
    "${BASE_URL}/index.php/settings/admin/opencadstudio")"
[[ "${ADMIN_SETTINGS_CODE}" == "200" ]] || fail "Admin settings page returned ${ADMIN_SETTINGS_CODE}"
grep -q 'id="ocs-admin-settings"' "${TMP_DIR}/admin_settings.html" || fail "Admin settings HTML missing #ocs-admin-settings"
grep -q 'opencadstudio/js/admin-settings\.js' "${TMP_DIR}/admin_settings.html" || fail "Admin settings HTML missing admin-settings.js"
SETTINGS_TOKEN="$(extract_requesttoken "${TMP_DIR}/admin_settings.html")"
pass "Admin settings page renders cleanly with #ocs-admin-settings"

VIEWER_SETTINGS_CODE="$(curl -sS -b "${VIEWER_JAR}" -o /dev/null -w '%{http_code}' \
    "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts")"
[[ "${VIEWER_SETTINGS_CODE}" == "403" ]] || fail "Expected 403 for non-admin settings/fonts, got ${VIEWER_SETTINGS_CODE}"
VIEWER_CFG_CODE="$(curl -sS -b "${VIEWER_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${VIEWER_TOKEN}" \
    -d '{"largeFileWarnMib":"20"}' -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
[[ "${VIEWER_CFG_CODE}" == "403" ]] || fail "Expected 403 for non-admin POST /settings/config, got ${VIEWER_CFG_CODE}"
NOCSRF_CFG_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' \
    -d '{"largeFileWarnMib":"20"}' -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
[[ "${NOCSRF_CFG_CODE}" != "200" ]] || fail "Expected CSRF rejection for POST /settings/config without requesttoken (${NOCSRF_CFG_CODE})"
pass "Non-admin access (403) and missing CSRF rejection verified on settings endpoints"

ADMIN_LIST_CODE="$(curl -sS -b "${ADMIN_JAR}" -o "${TMP_DIR}/font_packs.json" -w '%{http_code}' \
    "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts")"
[[ "${ADMIN_LIST_CODE}" == "200" ]] || fail "Admin GET /settings/fonts failed (${ADMIN_LIST_CODE})"
python3 - "${TMP_DIR}/font_packs.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
bundled_files = sorted(f["file"] for f in data.get("bundled", []))
assert bundled_files == ["greek.ttf", "latin.ttf"], bundled_files
packs = data.get("packs", [])
assert len(packs) == 10, len(packs)
PY
pass "Admin GET /settings/fonts reports bundled latin+greek and 10 optional packs"

# Ensure cyrillic/arabic start clean if container was reused
curl -sS -b "${ADMIN_JAR}" -X POST -H "requesttoken: ${SETTINGS_TOKEN}" \
    "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/cyrillic/remove" >/dev/null 2>&1 || true
curl -sS -b "${ADMIN_JAR}" -X POST -H "requesttoken: ${SETTINGS_TOKEN}" \
    "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/arabic/remove" >/dev/null 2>&1 || true

ANON_FONT_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/font/latin.ttf")"
[[ "${ANON_FONT_CODE}" == "401" || "${ANON_FONT_CODE}" == "302" || "${ANON_FONT_CODE}" == "303" ]] || fail "Expected 401/302/303 for unauthenticated /font/latin.ttf, got ${ANON_FONT_CODE}"

for stem in latin greek; do
    curl -sS -D "${TMP_DIR}/font_${stem}.hdr" -b "${ADMIN_JAR}" \
        "${BASE_URL}/index.php/apps/opencadstudio/font/${stem}.ttf" -o "${TMP_DIR}/font_${stem}.ttf"
    FONT_HDR="$(tr -d '\r' < "${TMP_DIR}/font_${stem}.hdr")"
    grep -qi '^HTTP/.* 200' <<< "${FONT_HDR}" || fail "Bundled font ${stem}.ttf did not return 200"
    grep -qi '^Content-Type: font/ttf' <<< "${FONT_HDR}" || fail "Bundled font ${stem}.ttf missing Content-Type: font/ttf"
    grep -qi '^Cache-Control:.*private, max-age=31536000, immutable' <<< "${FONT_HDR}" || fail "Bundled font ${stem}.ttf missing private immutable Cache-Control"
    if grep -qi '^Cache-Control:.*public' <<< "${FONT_HDR}"; then
        fail "Bundled font ${stem}.ttf must NOT emit Cache-Control: public"
    fi
    FONT_ETAG="$(grep -i '^ETag:' "${TMP_DIR}/font_${stem}.hdr" | head -n 1 | cut -d':' -f2- | tr -d ' \r')"
    [[ -n "${FONT_ETAG}" ]] || fail "Bundled font ${stem}.ttf missing ETag"
    EXP_SHA="$(python3 - "${ROOT_DIR}/public/wasm/font-catalog.json" "${stem}" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding="utf-8"))["fonts"][sys.argv[2]]["sha256"])
PY
)"
    ACT_SHA="$(sha256sum "${TMP_DIR}/font_${stem}.ttf" | awk '{print $1}')"
    [[ "${ACT_SHA}" == "${EXP_SHA}" ]] || fail "Served ${stem}.ttf SHA-256 mismatch (${ACT_SHA} != ${EXP_SHA})"
    NOT_MOD_CODE="$(curl -sS -b "${ADMIN_JAR}" -H "If-None-Match: ${FONT_ETAG}" -o /dev/null -w '%{http_code}' \
        "${BASE_URL}/index.php/apps/opencadstudio/font/${stem}.ttf")"
    [[ "${NOT_MOD_CODE}" == "304" ]] || fail "Expected 304 for ${stem}.ttf with If-None-Match ${FONT_ETAG}, got ${NOT_MOD_CODE}"
done
pass "Bundled latin.ttf and greek.ttf serve 200/304 with private immutable Cache-Control and exact SHA-256 ETags"

MISSING_FONT_CODE="$(curl -sS -D "${TMP_DIR}/missing_font.hdr" -b "${ADMIN_JAR}" -o /dev/null -w '%{http_code}' \
    "${BASE_URL}/index.php/apps/opencadstudio/font/cyrillic.ttf")"
[[ "${MISSING_FONT_CODE}" == "404" ]] || fail "Expected 404 for uninstalled cyrillic.ttf, got ${MISSING_FONT_CODE}"
grep -qi '^Cache-Control:.*no-store' <<< "$(tr -d '\r' < "${TMP_DIR}/missing_font.hdr")" || fail "404 font response missing Cache-Control: no-store"

TRAV_FONT_CODE="$(curl -sS -b "${ADMIN_JAR}" -o /dev/null -w '%{http_code}' \
    "${BASE_URL}/index.php/apps/opencadstudio/font/..%2F..%2Fetc%2Fpasswd")"
[[ "${TRAV_FONT_CODE}" == "404" || "${TRAV_FONT_CODE}" == "400" ]] || fail "Expected 404/400 for font traversal path, got ${TRAV_FONT_CODE}"
pass "Uninstalled and invalid font requests return 404 with Cache-Control: no-store"

# Stage mock upstream font server inside container: router handles direct/, redir/, and oversize/
docker exec "${CONTAINER_NAME}" mkdir -p "${MOCK_FONT_DIR}/direct"
cat "${ROOT_DIR}/vendor/OpenCADStudio/web/fonts/cyrillic.ttf" | docker exec -i "${CONTAINER_NAME}" tee "${MOCK_FONT_DIR}/direct/cyrillic.ttf" >/dev/null
cat "${ROOT_DIR}/vendor/OpenCADStudio/web/fonts/arabic.ttf" | docker exec -i "${CONTAINER_NAME}" tee "${MOCK_FONT_DIR}/direct/arabic.ttf" >/dev/null
docker exec "${CONTAINER_NAME}" php -r '
    $p = $argv[1] . "/direct/arabic.ttf";
    $data = file_get_contents($p);
    // Flip a byte after the header so size and TTF magic match, forcing a SHA-256 mismatch
    $pos = strlen($data) - 10;
    $data[$pos] = chr(ord($data[$pos]) ^ 0xFF);
    file_put_contents($p, $data);

    $router = <<<'\''PHP'\''
<?php
$uri = parse_url($_SERVER["REQUEST_URI"] ?? "/", PHP_URL_PATH) ?: "/";
if (str_starts_with($uri, "/redir/")) {
    $file = basename($uri);
    header("Location: http://127.0.0.1:18089/direct/" . rawurlencode($file), true, 302);
    exit;
}
if (str_starts_with($uri, "/oversize/")) {
    $payload = "\x00\x01\x00\x00" . str_repeat("A", 300000);
    header("Content-Type: font/ttf");
    header("Content-Length: " . strlen($payload));
    echo $payload;
    exit;
}
if (str_starts_with($uri, "/oversize-chunked/")) {
    header("Content-Type: font/ttf");
    header("Transfer-Encoding: chunked");
    $chunk = str_repeat("B", 32768);
    for ($i = 0; $i < 16; $i++) {
        $data = ($i === 0 ? "\x00\x01\x00\x00" : "") . $chunk;
        echo dechex(strlen($data)) . "\r\n" . $data . "\r\n";
        flush();
    }
    echo "0\r\n\r\n";
    exit;
}
if (str_starts_with($uri, "/direct/")) {
    $target = __DIR__ . "/direct/" . basename($uri);
    if (is_file($target)) {
        header("Content-Type: font/ttf");
        header("Content-Length: " . filesize($target));
        readfile($target);
        exit;
    }
}
http_response_code(404);
PHP;
    file_put_contents($argv[1] . "/router.php", $router);
' "${MOCK_FONT_DIR}"
docker exec -d "${CONTAINER_NAME}" bash -lc "php -S 127.0.0.1:18089 -t '${MOCK_FONT_DIR}' '${MOCK_FONT_DIR}/router.php' >/dev/null 2>&1 & echo \$! > '${MOCK_FONT_DIR}/server.pid'"
for _ in $(seq 1 20); do
    if docker exec "${CONTAINER_NAME}" curl -fsS "http://127.0.0.1:18089/direct/cyrillic.ttf" -o /dev/null 2>/dev/null; then
        break
    fi
    sleep 0.25
done
docker exec "${CONTAINER_NAME}" curl -fsS "http://127.0.0.1:18089/direct/cyrillic.ttf" -o /dev/null || fail "Mock font HTTP server did not become ready"

# S1-H1 & Opus ::1 nit: Private/loopback literal IPv4 and IPv6 must be rejected when allow_local_remote_servers=false
docker exec -u www-data "${CONTAINER_NAME}" php occ config:system:set allow_local_remote_servers --value=false --type=boolean >/dev/null
for local_url in 'https://127.0.0.1:8443/fonts/' 'https://[::1]:8443/fonts/'; do
    PRIV_IP_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
        -d "{\"largeFileWarnMib\":\"20\",\"fontSourceBaseUrl\":\"${local_url}\"}" \
        -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
    [[ "${PRIV_IP_CODE}" == "400" ]] || fail "Expected 400 for ${local_url} with allow_local_remote_servers=false, got ${PRIV_IP_CODE}"
done

docker exec -u www-data "${CONTAINER_NAME}" php occ config:system:set allow_local_remote_servers --value=true --type=boolean >/dev/null

# Opus ::1 nit: IPv6 loopback must be allowed when allow_local_remote_servers=true (not misclassified as 0.0.0.1)
IPV6_LOCAL_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{"largeFileWarnMib":"20","fontSourceBaseUrl":"http://[::1]:18089/direct/"}' \
    -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
[[ "${IPV6_LOCAL_CODE}" == "200" ]] || fail "Expected 200 for http://[::1]:18089/ with allow_local_remote_servers=true, got ${IPV6_LOCAL_CODE}"

# Opus L9: Saving config over a string-typed large_file_warn_bytes key must not throw AppConfigTypeConflictException (500)
docker exec -u www-data "${CONTAINER_NAME}" php occ config:app:set -n opencadstudio large_file_warn_bytes --type=string --value="10485760" >/dev/null
STR_CONFLICT_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{"largeFileWarnMib":"25","fontSourceBaseUrl":""}' \
    -o "${TMP_DIR}/str_conflict_cfg.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
[[ "${STR_CONFLICT_CODE}" == "200" && "$(json_field "$(cat "${TMP_DIR}/str_conflict_cfg.json")" "largeFileWarnBytes")" == "26214400" ]] || fail "Expected 200 overwriting string-typed large_file_warn_bytes (L9), got ${STR_CONFLICT_CODE}: $(cat "${TMP_DIR}/str_conflict_cfg.json")"
restore_warn_threshold

BAD_CFG_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{"largeFileWarnMib":"20","fontSourceBaseUrl":"ftp://example.com/fonts/"}' \
    -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
[[ "${BAD_CFG_CODE}" == "400" ]] || fail "Expected 400 for ftp:// fontSourceBaseUrl, got ${BAD_CFG_CODE}"

for meta_url in 'http://169.254.169.254/' 'http://[::ffff:169.254.169.254]/' 'http://metadata.google.internal/'; do
    META_IP_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
        -d "{\"largeFileWarnMib\":\"20\",\"fontSourceBaseUrl\":\"${meta_url}\"}" \
        -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
    [[ "${META_IP_CODE}" == "400" ]] || fail "Expected 400 for metadata/link-local URL ${meta_url}, got ${META_IP_CODE}"
done

# V9: preserve sub-MiB large_file_warn_bytes when largeFileWarnMib is omitted from saveConfig
docker exec -u www-data "${CONTAINER_NAME}" php occ config:app:set -n opencadstudio large_file_warn_bytes --type=integer --value="1024" >/dev/null
wait_for_warn_ssr "1024" "${TMP_DIR}/preserve_wait.html"
PRESERVE_CFG_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{"fontSourceBaseUrl":"http://127.0.0.1:18089/redir/"}' \
    -o "${TMP_DIR}/preserve_cfg.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
[[ "${PRESERVE_CFG_CODE}" == "200" ]] || fail "Expected 200 preserving sub-MiB config, got ${PRESERVE_CFG_CODE}: $(cat "${TMP_DIR}/preserve_cfg.json")"
[[ "$(json_field "$(cat "${TMP_DIR}/preserve_cfg.json")" "largeFileWarnBytes")" == "1024" ]] || fail "Sub-MiB large_file_warn_bytes was clobbered: $(cat "${TMP_DIR}/preserve_cfg.json")"
[[ "$(json_field "$(cat "${TMP_DIR}/preserve_cfg.json")" "largeFileWarnSubMib")" == "true" ]] || fail "Expected largeFileWarnSubMib=true: $(cat "${TMP_DIR}/preserve_cfg.json")"
restore_warn_threshold

# V0: HTTP redirect must be refused
REDIR_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{}' -o "${TMP_DIR}/redir_install.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/cyrillic/install")"
[[ "${REDIR_CODE}" == "502" && "$(json_field "$(cat "${TMP_DIR}/redir_install.json")" "errorCode")" == "download_failed" ]] || fail "Expected 502 download_failed on 302 redirect, got ${REDIR_CODE}: $(cat "${TMP_DIR}/redir_install.json")"
AFTER_REDIR_FONT="$(curl -sS -b "${ADMIN_JAR}" -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/font/cyrillic.ttf")"
[[ "${AFTER_REDIR_FONT}" == "404" ]] || fail "Redirected font unexpectedly persisted (HTTP ${AFTER_REDIR_FONT})"

# V5 & Opus L8: Oversized Content-Length AND chunked oversized responses without Content-Length must abort with 422 size_mismatch
for ov_path in '/oversize/' '/oversize-chunked/'; do
    OVERSIZE_CFG_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
        -d "{\"largeFileWarnMib\":\"20\",\"fontSourceBaseUrl\":\"http://127.0.0.1:18089${ov_path}\"}" \
        -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
    [[ "${OVERSIZE_CFG_CODE}" == "200" ]] || fail "Expected 200 setting oversize fontSourceBaseUrl (${ov_path}), got ${OVERSIZE_CFG_CODE}"
    OVERSIZE_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
        -d '{}' -o "${TMP_DIR}/oversize_install.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/cyrillic/install")"
    [[ "${OVERSIZE_CODE}" == "422" && "$(json_field "$(cat "${TMP_DIR}/oversize_install.json")" "errorCode")" == "size_mismatch" ]] || fail "Expected 422 size_mismatch on oversized font (${ov_path}), got ${OVERSIZE_CODE}: $(cat "${TMP_DIR}/oversize_install.json")"
done

SAVE_CFG_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{"largeFileWarnMib":"20","fontSourceBaseUrl":"http://127.0.0.1:18089/direct/"}' \
    -o "${TMP_DIR}/save_cfg.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/config")"
[[ "${SAVE_CFG_CODE}" == "200" ]] || fail "Admin POST /settings/config failed (${SAVE_CFG_CODE}): $(cat "${TMP_DIR}/save_cfg.json")"
pass "Metadata IP block (V10), sub-MiB config preservation (V9), redirect block (V0), and bounded size abort (V5) verified"

VIEWER_INSTALL_CODE="$(curl -sS -b "${VIEWER_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${VIEWER_TOKEN}" \
    -d '{}' -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/cyrillic/install")"
[[ "${VIEWER_INSTALL_CODE}" == "403" ]] || fail "Expected 403 for non-admin pack install, got ${VIEWER_INSTALL_CODE}"

NOCSRF_INSTALL_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' \
    -d '{}' -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/cyrillic/install")"
[[ "${NOCSRF_INSTALL_CODE}" != "200" ]] || fail "Expected CSRF rejection for install without requesttoken"

CORRUPT_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{}' -o "${TMP_DIR}/corrupt_install.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/arabic/install")"
[[ "${CORRUPT_CODE}" == "422" ]] || fail "Expected 422 for corrupted arabic.ttf, got ${CORRUPT_CODE}: $(cat "${TMP_DIR}/corrupt_install.json")"
[[ "$(json_field "$(cat "${TMP_DIR}/corrupt_install.json")" "errorCode")" == "sha256_mismatch" ]] || fail "Expected sha256_mismatch errorCode, got: $(cat "${TMP_DIR}/corrupt_install.json")"
AFTER_CORRUPT_FONT="$(curl -sS -b "${ADMIN_JAR}" -o /dev/null -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/font/arabic.ttf")"
[[ "${AFTER_CORRUPT_FONT}" == "404" ]] || fail "Corrupted arabic.ttf was persisted into appdata (HTTP ${AFTER_CORRUPT_FONT})"
pass "Corrupted same-size font rejected with 422 (sha256_mismatch) and never saved to appdata"

CYR_INSTALL_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{}' -o "${TMP_DIR}/cyr_install.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/cyrillic/install")"
[[ "${CYR_INSTALL_CODE}" == "200" ]] || fail "Valid cyrillic pack install failed (${CYR_INSTALL_CODE}): $(cat "${TMP_DIR}/cyr_install.json")"
[[ "$(json_field "$(cat "${TMP_DIR}/cyr_install.json")" "summary.installedPackCount")" == "1" ]] || fail "Expected installedPackCount=1: $(cat "${TMP_DIR}/cyr_install.json")"

curl -sS -D "${TMP_DIR}/cyr_served.hdr" -b "${ADMIN_JAR}" \
    "${BASE_URL}/index.php/apps/opencadstudio/font/cyrillic.ttf" -o "${TMP_DIR}/cyr_served.ttf"
CYR_HDR="$(tr -d '\r' < "${TMP_DIR}/cyr_served.hdr")"
grep -qi '^HTTP/.* 200' <<< "${CYR_HDR}" || fail "Installed appdata cyrillic.ttf did not return 200"
grep -qi '^Content-Type: font/ttf' <<< "${CYR_HDR}" || fail "Installed appdata cyrillic.ttf missing Content-Type: font/ttf"
CYR_EXP_SHA="$(python3 - "${ROOT_DIR}/public/wasm/font-catalog.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1], encoding="utf-8"))["fonts"]["cyrillic"]["sha256"])
PY
)"
CYR_ACT_SHA="$(sha256sum "${TMP_DIR}/cyr_served.ttf" | awk '{print $1}')"
[[ "${CYR_ACT_SHA}" == "${CYR_EXP_SHA}" ]] || fail "Appdata cyrillic.ttf SHA-256 mismatch (${CYR_ACT_SHA} != ${CYR_EXP_SHA})"
CYR_ETAG="$(grep -i '^ETag:' "${TMP_DIR}/cyr_served.hdr" | head -n 1 | cut -d':' -f2- | tr -d ' \r')"
CYR_304="$(curl -sS -b "${ADMIN_JAR}" -H "If-None-Match: ${CYR_ETAG}" -o /dev/null -w '%{http_code}' \
    "${BASE_URL}/index.php/apps/opencadstudio/font/cyrillic.ttf")"
[[ "${CYR_304}" == "304" ]] || fail "Expected 304 for appdata cyrillic.ttf If-None-Match, got ${CYR_304}"
pass "Verified cyrillic pack installs into IAppData and serves 200/304 with exact SHA-256"

# S1-M1: Same-size byte corruption of appdata font must be rejected (404, never served with catalog ETag)
docker exec -u www-data "${CONTAINER_NAME}" php -r '
    require_once "/var/www/html/lib/base.php";
    $svc = \OC::$server->get(\OCA\OpenCadStudio\Service\FontPackService::class);
    $resolved = $svc->resolveFontForServing("cyrillic.ttf");
    if (!is_array($resolved) || !isset($resolved["file"])) {
        fwrite(STDERR, "Expected installed appdata cyrillic.ttf before tamper test\n");
        exit(1);
    }
    $file = $resolved["file"];
    $raw = $file->getContent();
    $pos = strlen($raw) - 10;
    $raw[$pos] = chr(ord($raw[$pos]) ^ 0xFF);
    $file->putContent($raw);
'
TAMPERED_FONT_CODE="$(curl -sS -D "${TMP_DIR}/tampered_font.hdr" -b "${ADMIN_JAR}" -o /dev/null -w '%{http_code}' \
    "${BASE_URL}/index.php/apps/opencadstudio/font/cyrillic.ttf")"
[[ "${TAMPERED_FONT_CODE}" == "404" ]] || fail "Tampered same-size appdata cyrillic.ttf was served (HTTP ${TAMPERED_FONT_CODE})"
grep -qi '^Cache-Control:.*no-store' <<< "$(tr -d '\r' < "${TMP_DIR}/tampered_font.hdr")" || fail "404 on tampered appdata font missing Cache-Control: no-store"
pass "Same-size corrupted appdata font rejected with 404 Cache-Control: no-store (S1-M1)"

CYR_REM_CODE="$(curl -sS -b "${ADMIN_JAR}" -X POST -H 'Content-Type: application/json' -H "requesttoken: ${SETTINGS_TOKEN}" \
    -d '{}' -o "${TMP_DIR}/cyr_remove.json" -w '%{http_code}' "${BASE_URL}/index.php/apps/opencadstudio/settings/fonts/cyrillic/remove")"
[[ "${CYR_REM_CODE}" == "200" ]] || fail "Cyrillic pack removal failed (${CYR_REM_CODE})"
[[ "$(json_field "$(cat "${TMP_DIR}/cyr_remove.json")" "summary.installedPackCount")" == "0" ]] || fail "Expected installedPackCount=0 after remove"
AFTER_REM_CODE="$(curl -sS -D "${TMP_DIR}/after_rem.hdr" -b "${ADMIN_JAR}" -o /dev/null -w '%{http_code}' \
    "${BASE_URL}/index.php/apps/opencadstudio/font/cyrillic.ttf")"
[[ "${AFTER_REM_CODE}" == "404" ]] || fail "Expected 404 after removing cyrillic pack, got ${AFTER_REM_CODE}"
grep -qi '^Cache-Control:.*no-store' <<< "$(tr -d '\r' < "${TMP_DIR}/after_rem.hdr")" || fail "404 after removal missing Cache-Control: no-store"
pass "Removed cyrillic pack from IAppData and confirmed 404 Cache-Control: no-store"

# V11 & V13: PurgeExpiredLocksJob reaps expired lock rows; RegisterMimeTypes skips corrupt dist JSON with warning
docker exec -u www-data "${CONTAINER_NAME}" php -r '
    require_once "/var/www/html/lib/base.php";
    $db = \OC::$server->get(\OCP\IDBConnection::class);
    $testFileId = 999999123;
    $qb = $db->getQueryBuilder();
    $qb->delete("ocs_file_locks")->where($qb->expr()->eq("file_id", $qb->createNamedParameter($testFileId, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))->executeStatement();

    $qb = $db->getQueryBuilder();
    $qb->insert("ocs_file_locks")->values([
        "file_id" => $qb->createNamedParameter($testFileId, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
        "owner_uid" => $qb->createNamedParameter("jobtest"),
        "owner_display_name" => $qb->createNamedParameter("Job Test"),
        "tab_id" => $qb->createNamedParameter("tab-expired"),
        "lock_token" => $qb->createNamedParameter("tok-expired"),
        "acquired_at" => $qb->createNamedParameter(1, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
        "expires_at" => $qb->createNamedParameter(2, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
    ])->executeStatement();

    $job = \OC::$server->get(\OCA\OpenCadStudio\BackgroundJob\PurgeExpiredLocksJob::class);
    $ref = new ReflectionMethod($job, "run");
    $ref->setAccessible(true);
    $ref->invoke($job, null);

    $lockSvc = \OC::$server->get(\OCA\OpenCadStudio\Service\LockService::class);
    if ($lockSvc->getActiveLock($testFileId) !== null) {
        fwrite(STDERR, "PurgeExpiredLocksJob failed to clean up expired row\n");
        exit(1);
    }
    $qb = $db->getQueryBuilder();
    $cnt = (int)$qb->select($qb->func()->count("*"))->from("ocs_file_locks")
        ->where($qb->expr()->eq("file_id", $qb->createNamedParameter($testFileId, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))
        ->executeQuery()->fetchOne();
    if ($cnt !== 0) {
        fwrite(STDERR, "Expired row still present after PurgeExpiredLocksJob (cnt=$cnt)\n");
        exit(1);
    }

    $tmpDist = tempnam(sys_get_temp_dir(), "ocs-dist-");
    file_put_contents($tmpDist, "{bad dist json");
    $warnings = [];
    $out = new class($warnings) implements \OCP\Migration\IOutput {
        public function __construct(private array &$warnings) {}
        public function debug(string $message): void {}
        public function info($message) {}
        public function warning($message) { $this->warnings[] = $message; }
        public function startProgress($max = 0) {}
        public function advance($step = 1, $description = "") {}
        public function finishProgress() {}
    };
    $origSrv = \OC::$SERVERROOT;
    $fakeRoot = sys_get_temp_dir() . "/ocs-fakeroot-" . bin2hex(random_bytes(4));
    mkdir($fakeRoot . "/resources/config", 0750, true);
    file_put_contents($fakeRoot . "/resources/config/mimetypemapping.dist.json", "{bad dist json");
    $fakeCfg = sys_get_temp_dir() . "/ocs-fakecfg-" . bin2hex(random_bytes(4));
    mkdir($fakeCfg, 0750, true);
    $origCfg = \OC::$configDir;
    try {
        \OC::$SERVERROOT = $fakeRoot;
        \OC::$configDir = $fakeCfg;
        $step = new \OCA\OpenCadStudio\Migration\RegisterMimeTypes();
        $step->run($out);
        if (is_file($fakeCfg . "/mimetypemapping.json") || count($warnings) !== 1) {
            fwrite(STDERR, "RegisterMimeTypes did not warn/skip on malformed mimetypemapping.dist.json\n");
            exit(1);
        }
    } finally {
        \OC::$SERVERROOT = $origSrv;
        \OC::$configDir = $origCfg;
        @unlink($tmpDist);
        @unlink($fakeRoot . "/resources/config/mimetypemapping.dist.json");
        @rmdir($fakeRoot . "/resources/config");
        @rmdir($fakeRoot . "/resources");
        @rmdir($fakeRoot);
        @unlink($fakeCfg . "/mimetypealiases.json");
        @rmdir($fakeCfg);
    }
'
pass "PurgeExpiredLocksJob (V11) and RegisterMimeTypes malformed dist JSON guard (V13) verified"

echo "ALL PHASE 2 CLI CHECKS PASSED"
