# Open CAD Studio for Nextcloud (`ocs-next`)

A thin, self-hosted Nextcloud integration (`opencadstudio`) that opens `.dwg` and `.dxf` files from **Nextcloud Files** inside a bundled WebAssembly build of [Open CAD Studio](https://github.com/HakanSeven12/OpenCADStudio) and writes edits back over WebDAV as new file versions—with **no server-side CAD converter or daemon**.

> **Status:** Early development — **Phase 1 (View-Only Nextcloud App) complete**, entering **Phase 2 (Read/Write Editing + Conflict-Safe Saving)**. Always keep backups of production DWG drawings.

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
├── docs/
│   ├── DEVELOPMENT_PLAN.md    # Phase 0–4 roadmap, risks, and exit gates
│   └── HOST_BRIDGE_SPEC.md    # window.postMessage protocol & Rust iced bridge blueprint
├── spike/
│   ├── build-ocs-wasm.sh      # Clones pinned OpenCADStudio, applies patches/, builds WASM
│   └── host.html              # Standalone Phase 0 parent-frame test harness (no Nextcloud needed)
├── patches/                   # Minimal upstreamable Rust host-bridge patch(es)
├── appinfo/                   # Nextcloud manifest (info.xml) & routes
├── lib/                       # Nextcloud PHP bootstrap & EditorController (scoped WASM CSP)
├── templates/                 # Outer host template (editor.php) & inner iframe template (frame.php)
├── src/                       # Vite JS entries (files-action.js & editor-host.js)
└── public/wasm/               # Compiled Open CAD Studio assets packaged with the Nextcloud app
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

## Phase 1+ Quickstart (Nextcloud App)

1. Build the WASM bundle directly into `public/wasm/`:
   ```bash
   ./spike/build-ocs-wasm.sh --install-app
   ```
2. Build the Nextcloud frontend scripts:
   ```bash
   npm install
   npm run build
   ```
3. Symlink or mount this directory into your Nextcloud `custom_apps/opencadstudio` folder and enable it:
   ```bash
   php occ app:enable opencadstudio
   ```
4. If `.dwg`/`.dxf` MIME types are unmapped in Nextcloud (missing from `mimetypemapping.dist.json`), merge [`config/mimetypemapping.sample.json`](config/mimetypemapping.sample.json) into Nextcloud's `config/mimetypemapping.json` and refresh MIME mappings:
   ```bash
   php occ maintenance:mimetype:update-js
   php occ maintenance:mimetype:update-db --repair-filecache
   ```
   For local Nextcloud 31 Docker testing, run `./scripts/dev-nextcloud.sh up` (and `./scripts/dev-nextcloud.sh down` to clean up).

---

## Licensing

- **Nextcloud integration shell (`ocs-next`):** `AGPL-3.0-or-later`
- **Open CAD Studio engine (`public/wasm/`):** `GPL-3.0` (upstream [HakanSeven12/OpenCADStudio](https://github.com/HakanSeven12/OpenCADStudio))
