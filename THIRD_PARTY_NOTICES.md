# Third-Party Notices & Complete Corresponding Source (`opencadstudio`)

- **Nextcloud App Integration (`ocs-next`):** [github.com/surfcu/ocs-next](https://github.com/surfcu/ocs-next) (`AGPL-3.0-or-later`, see [LICENSE](LICENSE))

## 1. Open CAD Studio WebAssembly Engine (`public/wasm/`)
- **Upstream Project:** [HakanSeven12/OpenCADStudio](https://github.com/HakanSeven12/OpenCADStudio)
- **License:** GNU General Public License v3.0 (`GPL-3.0`, compatible with `AGPL-3.0-or-later` under GPLv3 §13 / AGPLv3 §13; verbatim license text bundled at [public/wasm/LICENSE](public/wasm/LICENSE))
- **Pinned Upstream Release (`OCS_REF`):** `v2026.46` (`8b4d27046040b27eb07d3faed7b7472bd7bdaea9`, recorded in `public/wasm/asset-manifest.json`)
- **Applied Integration Patch:** None for the `?embed=1` host bridge ([HakanSeven12/OpenCADStudio#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025) merged in `v2026.46`); `patches/0001-upstream-proj4wkt-native-only.patch` backports upstream commit [`23617c62a6`](https://github.com/HakanSeven12/OpenCADStudio/commit/23617c62a62c1aea17c6755e28738f0cd6e9c95c) to fix `v2026.46` `wasm32` linking.

### Obtaining Complete Corresponding Source & Rebuilding
The prebuilt WebAssembly and worker assets under `public/wasm/` are compiled directly from the upstream `HakanSeven12/OpenCADStudio` Rust workspace at the exact commit recorded in `public/wasm/asset-manifest.json`, with only `patches/` applied via `./spike/build-ocs-wasm.sh --install-app` in the [`ocs-next`](https://github.com/surfcu/ocs-next) source repository:

```bash
git clone https://github.com/surfcu/ocs-next.git
cd ocs-next
./spike/build-ocs-wasm.sh --force-build --install-app
```

When redistributing binary archives (`opencadstudio-<version>.tar.gz`), ensure recipients have access to both the `ocs-next` source repository (`https://github.com/surfcu/ocs-next`, containing `spike/build-ocs-wasm.sh` and `patches/`) and the corresponding `HakanSeven12/OpenCADStudio` upstream source commit (`8b4d27046040b27eb07d3faed7b7472bd7bdaea9`) in accordance with GPLv3 §6 and AGPLv3 §13. Written source requests may also be filed at `https://github.com/surfcu/ocs-next/issues`.

---

## 2. Bundled Frontend Libraries (`js/*.js`)
The compiled frontend bundles in `js/` (`files-action.js`, `editor-host.js`, `frame-boot.js`, `admin-settings.js`) are built from `src/` in the `ocs-next` repository using Vite (`scripts/build-js.mjs`) and incorporate Nextcloud ecosystem client helpers from `package.json`:

- `@nextcloud/auth` — GPL-3.0-or-later
- `@nextcloud/axios` (including `axios`) — GPL-3.0-or-later / MIT
- `@nextcloud/event-bus` — GPL-3.0-or-later
- `@nextcloud/files` — AGPL-3.0-or-later
- `@nextcloud/router` — GPL-3.0-or-later
