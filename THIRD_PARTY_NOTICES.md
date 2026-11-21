# Third-Party Notices & Complete Corresponding Source (`opencadstudio`)

## 1. Open CAD Studio WebAssembly Engine (`public/wasm/`)
- **Upstream Project:** [HakanSeven12/OpenCADStudio](https://github.com/HakanSeven12/OpenCADStudio)
- **License:** GNU General Public License v3.0 (`GPL-3.0`, compatible with `AGPL-3.0-or-later` under GPLv3 §13 / AGPLv3 §13)
- **Pinned Upstream Release (`OCS_REF`):** `v2026.45` (`fb0a667e269b6c924233ecd450a11dd7cba40eea`, recorded in `public/wasm/asset-manifest.json`)
- **Applied Integration Patch:** `patches/0001-web-embed-bridge.patch` in the `ocs-next` source repository (submitted upstream as [HakanSeven12/OpenCADStudio#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025))

### Obtaining Complete Corresponding Source & Rebuilding
The prebuilt WebAssembly and worker assets under `public/wasm/` are compiled directly from the upstream `HakanSeven12/OpenCADStudio` Rust workspace at the exact commit recorded in `public/wasm/asset-manifest.json`, with only `patches/0001-web-embed-bridge.patch` applied via `./spike/build-ocs-wasm.sh --install-app` in the `ocs-next` source repository:

```bash
./spike/build-ocs-wasm.sh --force-build --install-app
```

When redistributing binary archives (`opencadstudio-<version>.tar.gz`), ensure recipients have access to both the `ocs-next` source repository (containing `spike/build-ocs-wasm.sh` and `patches/`) and the corresponding `HakanSeven12/OpenCADStudio` upstream source commit in accordance with GPLv3 §6 and AGPLv3 §13.

---

## 2. Bundled Frontend Libraries (`js/*.js`)
The compiled frontend bundles in `js/` (`files-action.js`, `editor-host.js`, `frame-boot.js`) are built from `src/` in the `ocs-next` repository using Vite (`scripts/build-js.mjs`) and incorporate Nextcloud ecosystem client helpers from `package.json`:

- `@nextcloud/auth` — GPL-3.0-or-later
- `@nextcloud/axios` (including `axios`) — GPL-3.0-or-later / MIT
- `@nextcloud/event-bus` — GPL-3.0-or-later
- `@nextcloud/files` — AGPL-3.0-or-later
- `@nextcloud/router` — GPL-3.0-or-later
