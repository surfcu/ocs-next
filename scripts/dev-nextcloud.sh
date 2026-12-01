#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTAINER_NAME="${OCS_NC_CONTAINER:-ocs-nc-dev}"
NC_IMAGE="${2:-${OCS_NC_IMAGE:-nextcloud:31-apache}}"
NC_PORT="${OCS_NC_PORT:-8088}"
NC_USER="${OCS_NC_USER:-admin}"
NC_PASS="${OCS_NC_PASS:-adminpass123!}"

usage() {
    echo "Usage: $0 {up|down|status}" >&2
    exit 1
}

assert_managed_container() {
    local label
    label="$(docker inspect -f '{{index .Config.Labels "ocs-next.managed"}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
    if [[ "${label}" != "1" && "${CONTAINER_NAME}" != "ocs-nc-dev" && "${OCS_FORCE_RM:-0}" != "1" ]]; then
        echo "Error: Refusing to remove container '${CONTAINER_NAME}' (missing label ocs-next.managed=1; set OCS_FORCE_RM=1 to override)." >&2
        exit 1
    fi
}

cmd_up() {
    if docker ps -a --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
        assert_managed_container
        echo "Removing existing container ${CONTAINER_NAME}..."
        docker rm -f "${CONTAINER_NAME}" >/dev/null
    fi

    echo "Starting ${NC_IMAGE} container '${CONTAINER_NAME}' on http://127.0.0.1:${NC_PORT}..."
    docker run -d \
        --name "${CONTAINER_NAME}" \
        --label "ocs-next.managed=1" \
        -p "127.0.0.1:${NC_PORT}:80" \
        -e "SQLITE_DATABASE=nextcloud" \
        -e "NEXTCLOUD_ADMIN_USER=${NC_USER}" \
        -e "NEXTCLOUD_ADMIN_PASSWORD=${NC_PASS}" \
        -e "NEXTCLOUD_TRUSTED_DOMAINS=127.0.0.1 localhost" \
        -v "${ROOT_DIR}:/var/www/html/custom_apps/opencadstudio:ro" \
        --entrypoint bash \
        "${NC_IMAGE}" \
        -c 'mkdir -p /var/www/html/custom_apps && chown www-data:www-data /var/www/html/custom_apps && exec /entrypoint.sh apache2-foreground' >/dev/null

    echo "Waiting for Nextcloud initialization to complete..."
    for _ in $(seq 1 90); do
        if docker exec -u www-data "${CONTAINER_NAME}" php occ status --output=json 2>/dev/null | grep -q '"installed":true'; then
            break
        fi
        sleep 2
    done

    if ! docker exec -u www-data "${CONTAINER_NAME}" php occ status --output=json 2>/dev/null | grep -q '"installed":true'; then
        echo "Error: Nextcloud did not finish installing in time." >&2
        docker logs --tail 50 "${CONTAINER_NAME}" >&2 || true
        exit 1
    fi

    echo "Enabling opencadstudio app (runs RegisterMimeTypes repair step)..."
    docker exec -u www-data "${CONTAINER_NAME}" php occ app:enable opencadstudio

    echo "Refreshing MIME JS and filecache..."
    docker exec -u www-data "${CONTAINER_NAME}" php occ maintenance:mimetype:update-js
    docker exec -u www-data "${CONTAINER_NAME}" php occ maintenance:mimetype:update-db --repair-filecache

    echo "Staging test CAD drawings into ${NC_USER}/files/CAD/..."
    docker exec "${CONTAINER_NAME}" bash -lc "
        set -euo pipefail
        CAD_DIR='/var/www/html/data/${NC_USER}/files/CAD'
        SUB_DIR=\"\${CAD_DIR}/Sub Folder\"
        mkdir -p \"\${SUB_DIR}\"
        for f in viewport_associations.dxf page-setups-metric.dwg page-setups-metric.dxf embedded-image-print.dxf; do
            if [[ -f \"/var/www/html/custom_apps/opencadstudio/tests/fixtures/\${f}\" ]]; then
                cp -f \"/var/www/html/custom_apps/opencadstudio/tests/fixtures/\${f}\" \"\${CAD_DIR}/\${f}\"
            fi
        done
        cp -f \"/var/www/html/custom_apps/opencadstudio/tests/fixtures/viewport_associations.dxf\" \"\${SUB_DIR}/plan #1 (2026) 50% ümlaut.dxf\"
        printf 'NOT_A_VALID_DXF_HEADER\n0\nSECTION\nBROKEN_CORRUPT_FILE\n' > \"\${CAD_DIR}/corrupt.dxf\"
        printf '%%PDF-1.4\n%%EOF\n' > \"\${CAD_DIR}/readme.pdf\"
        chown -R www-data:www-data \"/var/www/html/data/${NC_USER}/files/CAD\"
    "
    docker exec -u www-data "${CONTAINER_NAME}" php occ files:scan --all

    echo "Waiting for Apache HTTP endpoint before configuring test users and shares..."
    for _ in $(seq 1 30); do
        if curl -fsS "http://127.0.0.1:${NC_PORT}/status.php" >/dev/null 2>&1; then
            break
        fi
        sleep 1
    done

    echo "Staging Phase 2 test users and shares..."
    if ! docker exec -u www-data "${CONTAINER_NAME}" php occ user:info viewer >/dev/null 2>&1; then
        docker exec -e OC_PASS=viewerpass123! -u www-data "${CONTAINER_NAME}" \
            php occ user:add --password-from-env --display-name="CAD Viewer" viewer >/dev/null
    fi
    if ! docker exec -u www-data "${CONTAINER_NAME}" php occ user:info editor2 >/dev/null 2>&1; then
        docker exec -e OC_PASS=editorpass123! -u www-data "${CONTAINER_NAME}" \
            php occ user:add --password-from-env --display-name="CAD Editor 2" editor2 >/dev/null
    fi

    EXISTING_SHARES=$(curl -fsS -u "${NC_USER}:${NC_PASS}" -H "OCS-APIREQUEST: true" \
        "http://127.0.0.1:${NC_PORT}/ocs/v2.php/apps/files_sharing/api/v1/shares?path=/CAD/viewport_associations.dxf&format=json" || true)
    if ! grep -q '"share_with":"viewer"' <<< "${EXISTING_SHARES}"; then
        curl -fsS -u "${NC_USER}:${NC_PASS}" -H "OCS-APIREQUEST: true" -X POST \
            -d "path=/CAD/viewport_associations.dxf" \
            -d "shareType=0" \
            -d "shareWith=viewer" \
            -d "permissions=1" \
            "http://127.0.0.1:${NC_PORT}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json" >/dev/null
    fi
    if ! grep -q '"share_with":"editor2"' <<< "${EXISTING_SHARES}"; then
        curl -fsS -u "${NC_USER}:${NC_PASS}" -H "OCS-APIREQUEST: true" -X POST \
            -d "path=/CAD/viewport_associations.dxf" \
            -d "shareType=0" \
            -d "shareWith=editor2" \
            -d "permissions=19" \
            "http://127.0.0.1:${NC_PORT}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json" >/dev/null
    fi

    echo "Nextcloud dev instance ready:"
    echo "  URL:     http://127.0.0.1:${NC_PORT}"
    echo "  Admin:   ${NC_USER} / ${NC_PASS}"
    echo "  Viewer:  viewer / viewerpass123! (read-only share)"
    echo "  Editor2: editor2 / editorpass123! (read-write share)"
}

cmd_down() {
    if docker ps -a --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
        assert_managed_container
        docker rm -f "${CONTAINER_NAME}"
        echo "Removed container ${CONTAINER_NAME}."
    else
        echo "Container ${CONTAINER_NAME} is not present."
    fi
}

cmd_status() {
    docker ps -a --filter "name=^/${CONTAINER_NAME}$"
    if docker ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
        docker exec -u www-data "${CONTAINER_NAME}" php occ status
    fi
}

case "${1:-}" in
    up) cmd_up ;;
    down) cmd_down ;;
    status) cmd_status ;;
    *) usage ;;
esac
