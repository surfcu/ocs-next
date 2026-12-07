# Open CAD Studio for Nextcloud (`ocs-next`)

[![Nextcloud App Store](https://img.shields.io/badge/Nextcloud_App_Store-opencadstudio-0082c9?logo=nextcloud&logoColor=white)](https://apps.nextcloud.com/apps/opencadstudio)
[![GitHub Release](https://img.shields.io/github/v/release/surfcu/ocs-next?include_prereleases)](https://github.com/surfcu/ocs-next/releases/tag/v0.2.0-beta.1)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue.svg)](LICENSE)

A thin, self-hosted Nextcloud integration (`opencadstudio`) that opens `.dwg` and `.dxf` files from **Nextcloud Files** inside a bundled WebAssembly build of [Open CAD Studio](https://github.com/HakanSeven12/OpenCADStudio) and writes edits back over WebDAV as new file versions—with **no server-side CAD converter or daemon**.

> **Status:** **`v0.2.0-beta.1` is live on the [Nextcloud App Store](https://apps.nextcloud.com/apps/opencadstudio) (Beta) and [GitHub Releases](https://github.com/surfcu/ocs-next/releases/tag/v0.2.0-beta.1)** for **Nextcloud 31–35** (pinned to `HakanSeven12/OpenCADStudio` `main` `23e2b2772` with zero local patches). Editable `.dxf` sessions save in-place over WebDAV with mandatory `If-Match` ETag + pre-`PUT` size/checksum/lock verification, conflict prompts (`412`/`423` -> Save as copy + session target adoption), `900 s` TTL collaborative locks (`180 s` heartbeat, `ocs_file_locks` coordinates Open CAD Studio sessions while WebDAV `If-Match` + `files_versions` protects against external WebDAV writes), `+ New -> New DXF drawing`, configurable large-drawing confirmation (`large_file_warn_bytes`), and `files_versions` recovery; `.dwg` opens keep **Save as copy** locked through the 1-month real-drawing dogfooding gate and also expose a one-click **Save copy as .dxf** escape hatch for lossless in-place editing. Always keep backups of production drawings.

---

## Installation

### Option 1: Nextcloud App Store (Recommended)
Open CAD Studio is published on the [Nextcloud App Store](https://apps.nextcloud.com/apps/opencadstudio) for **Nextcloud 31–35**.

- Because `0.2.0-beta.1` is a **Beta** pre-release, install it from **Apps → Office & text** on instances with beta/pre-release apps enabled, download it directly from the [App Store listing](https://apps.nextcloud.com/apps/opencadstudio), or run:
  ```bash
  php occ app:install opencadstudio
  ```

### Option 2: GitHub Release Archive (Manual / Offline)
Download the signed slim release archive (`opencadstudio-0.2.0-beta.1.tar.gz`) and its `.sha256` checksum from [GitHub Releases](https://github.com/surfcu/ocs-next/releases):

```bash
sha256sum -c opencadstudio-0.2.0-beta.1.tar.gz.sha256
tar -xzf opencadstudio-0.2.0-beta.1.tar.gz -C /path/to/nextcloud/custom_apps/
php occ app:enable opencadstudio
```

### Post-Install Notes
- **Optional Font Packs:** The release bundles Latin and Greek fonts (`latin.ttf`, `greek.ttf`). To support drawings or UI locales with CJK, Cyrillic, Arabic, Hebrew, Devanagari, Thai, Lao, Armenian, or Georgian scripts, open **Administration → Open CAD Studio** in Nextcloud and download optional SHA-256-verified Noto font packs into Nextcloud `appdata` on demand.
- **MIME Type Fallback:** If `.dwg`/`.dxf` MIME types are unmapped in Nextcloud (missing from `mimetypemapping.dist.json`), merge [`config/mimetypemapping.sample.json`](config/mimetypemapping.sample.json) into Nextcloud's `config/mimetypemapping.json` and refresh MIME mappings:
  ```bash
  php occ maintenance:mimetype:update-js
  php occ maintenance:mimetype:update-db --repair-filecache
  ```
- **Nginx Deployments:** Apache `.htaccess` rules do not apply under Nginx—see [Nginx Configuration](#nginx-configuration) below.

---

## Architecture at a Glance

| Layer | Location | Responsibility |
| :--- | :--- | :--- |
| **Nextcloud Host Shell** | `lib/`, `templates/editor.php`, `src/editor-host.js` | Registers `.dwg`/`.dxf` file actions, fetches/writes bytes via WebDAV (`If-Match` ETag), manages locks & conflict UI |
| **Host Bridge (`postMessage`)** | `docs/HOST_BRIDGE_SPEC.md` | Zero-copy transferable `ArrayBuffer` handshake (`ocs:ready`, `ocs:open`, `ocs:save`, `ocs:dirty`) across a same-origin `<iframe>` |
| **Isolated WASM Frame** | `templates/frame.php`, `public/wasm/` | Serves the pinned Open CAD Studio Trunk build under a page-scoped `'wasm-unsafe-eval'` CSP |

Why a same-origin `<iframe>`? Just like Collabora Online and Nextcloud Draw.io, isolating the editor in an iframe prevents Nextcloud's Vue shell and CSS/hotkeys (`Esc`, `Delete`, `Space`, `Ctrl+S`) from colliding with Open CAD Studio's `iced`/`wgpu` canvas, keeps `'wasm-unsafe-eval'` off standard Nextcloud pages, and cleanly frees GPU/WASM memory when closed—without any of Collabora's cross-origin WOPI or WebSocket setup.

---

## Repository Layout

```text
ocs-next/
├── AGENTS.md                  # Project invariants & phase tracker
├── CHANGELOG.md               # Release changelog (Nextcloud App Store & GitHub Releases)
├── docs/
│   ├── APP_STORE_PUBLISH_RUNBOOK.md  # App Store CSR, signing, and release submission runbook
│   ├── DEVELOPMENT_PLAN.md    # Phase 0–4 roadmap, risks, and exit gates
│   ├── HOST_BRIDGE_SPEC.md    # window.postMessage protocol & Rust iced bridge blueprint
│   ├── PHASE_0_REPORT.md      # Pinned v2026.45 build metrics & round-trip audit results
│   ├── PHASE_1_REPORT.md      # Nextcloud 31 view-only integration & CSP report
│   ├── PHASE_2_REPORT.md      # Phase 2 safe save-back, locking & Opus fixes report
│   ├── PHASE_3_REPORT.md      # Phase 3 profiling, hardening, font packs & App Store prep
│   └── PRE_PHASE_2_OPUS_REVIEW.md
├── spike/
│   ├── build-ocs-wasm.sh      # Clones pinned OpenCADStudio, applies patches/, builds WASM
│   └── host.html              # Standalone Phase 0 parent-frame test harness (no Nextcloud needed)
├── patches/                   # Minimal upstreamable Rust host-bridge patch(es)
├── appinfo/                   # Nextcloud manifest (info.xml) & routes
├── lib/                       # PHP controllers, LockService TTL locks, FontPackService & MIME registration
├── resources/                 # Bundled CAD templates (blank.dxf for + New menu)
├── templates/                 # editor.php, frame.php & settings/admin.php
├── src/                       # Vite JS entries (files-action.js, editor-host.js, frame-boot.js, admin-settings.js)
├── scripts/                   # Dev container helpers, verify-phase{1,2}.sh & package-release.sh
└── public/wasm/               # Compiled Open CAD Studio assets, asset-manifest.json & font-catalog.json
```

---

## Phase 0 Quickstart (Standalone Embedding Spike)

### 1. Prerequisites
Ensure Rust's WASM target and Trunk bundler are installed:

```bash
export PATH="$HOME/.cargo/bin:$PATH"
rustup target add wasm32-unknown-unknown
cargo install trunk wasm-bindgen-cli
# Optional, for release binary shrinking:
# sudo apt install binaryen   # provides wasm-opt
```

### 2. Build Open CAD Studio for Web
```bash
./spike/build-ocs-wasm.sh
```
This clones `HakanSeven12/OpenCADStudio` into `vendor/OpenCADStudio`, applies any `patches/*.patch`, compiles the `wasm32-unknown-unknown` bundle via Trunk, and outputs static files into `spike/dist/`.

### 3. Launch the Standalone Host Harness
Serve `spike/` over HTTP so `WebAssembly.instantiateStreaming` (`application/wasm`) and same-origin `postMessage` work:

```bash
python3 -m http.server 8080 --directory spike
```
Then open `http://localhost:8080/host.html`, pick a local `.dxf` or `.dwg`, push its bytes into the iframe over `postMessage`, trigger a save, and verify the returned file with desktop CAD `AUDIT`.

---

## Building from Source (Nextcloud App)

1. Build the WASM bundle directly into `public/wasm/`:
   ```bash
   ./spike/build-ocs-wasm.sh --install-app
   ```
2. Build the Nextcloud frontend scripts:
   ```bash
   npm install
   npm run build
   ```
3. Package the slim release archive (excluding `vendor/`, `node_modules/`, `scripts/`, `spike/`, and `tests/`, and bundling `latin.ttf` + `greek.ttf` + `CHANGELOG.md`) and extract it into Nextcloud's `custom_apps/` directory:
   ```bash
   make dist
   # Or sign for Nextcloud App Store publishing (requires ~/.nextcloud/certificates/opencadstudio.{key,crt}):
   # make dist-signed
   tar -xzf dist/opencadstudio-0.2.0-beta.1.tar.gz -C /path/to/nextcloud/custom_apps/
   php occ app:enable opencadstudio
   ```
   See [docs/APP_STORE_PUBLISH_RUNBOOK.md](docs/APP_STORE_PUBLISH_RUNBOOK.md) for the full Nextcloud App Store certificate, signing, and release submission workflow.
   *(Mounting or symlinking the raw git working tree directly into `custom_apps/opencadstudio` is intended **only** for local development containers via `./scripts/dev-nextcloud.sh`, never production servers.)*
4. For local Nextcloud Docker testing (`OCS_NC_IMAGE=nextcloud:31-apache` through `nextcloud:35-apache`), run `./scripts/dev-nextcloud.sh up` (and `./scripts/verify-phase2.sh` to run the full integration suite, or `./scripts/dev-nextcloud.sh down` to clean up).

### Nginx Configuration
Because [public/wasm/.htaccess](public/wasm/.htaccess) and repo-root [.htaccess](.htaccess) only apply to Apache, Nextcloud deployments behind **Nginx** must serve `.wasm` with `application/wasm`, compress static payloads, mark content-hashed `OpenCADStudio-*` bundles `immutable`, keep unhashed parser workers and app shell `js/`/`css/` assets `no-cache`, and block direct HTTP access to `asset-manifest.json` and `font-catalog.json`:

```nginx
# Adjust the location prefix if Open CAD Studio lives in apps/ instead of custom_apps/
location ~ ^/(?:custom_apps|apps)/opencadstudio/public/wasm/(?:asset-manifest|font-catalog)\.json$ {
    deny all;
    return 404;
}

location ~ ^/(?:custom_apps|apps)/opencadstudio/(?:js|css)/.+\.(?:js|css|mjs|map)$ {
    add_header Cache-Control "no-cache" always;
    try_files $uri =404;
}

location ~ ^/(?:custom_apps|apps)/opencadstudio/public/wasm/OpenCADStudio-[0-9a-f]+(_bg\.wasm|\.js)$ {
    include mime.types;
    types {
        application/wasm wasm;
    }
    gzip on;
    gzip_static on;
    gzip_types application/wasm application/javascript text/javascript;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    try_files $uri =404;
}

location ~ ^/(?:custom_apps|apps)/opencadstudio/public/wasm/(ocs-parse-worker\.js|worker_pkg/.+)$ {
    include mime.types;
    types {
        application/wasm wasm;
    }
    gzip on;
    gzip_static on;
    gzip_types application/wasm application/javascript text/javascript;
    add_header Cache-Control "no-cache" always;
    try_files $uri =404;
}
```
*(Ensure `/etc/nginx/mime.types` or your `http {}` block includes `application/wasm wasm;`, and keep Nextcloud's root PHP fallback for `.json` metadata untouched so `/apps/opencadstudio/meta/{name}` continues serving `locale-labels.json`, `discussions.json`, and `videos.json`. Because Nginx `add_header` inside a nested `location` block drops `add_header` security directives inherited from the parent `server {}` block, repeat Nextcloud's security headers inside those custom `location` blocks or use `more_set_headers`.)*

---

## Licensing

- **Nextcloud integration shell (`ocs-next`):** `AGPL-3.0-or-later` (see [LICENSE](LICENSE))
- **Open CAD Studio engine (`public/wasm/`):** `GPL-3.0-or-later` (built from [HakanSeven12/OpenCADStudio](https://github.com/HakanSeven12/OpenCADStudio); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for pinned commit, Apache-2.0 notices, and Complete Corresponding Source instructions)
