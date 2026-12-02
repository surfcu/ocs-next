# Third-Party Notices & Complete Corresponding Source (`opencadstudio`)

- **Nextcloud App Integration (`ocs-next`):** [github.com/surfcu/ocs-next](https://github.com/surfcu/ocs-next) (`AGPL-3.0-or-later`, see [LICENSE](LICENSE))

## 1. Open CAD Studio WebAssembly Engine (`public/wasm/`)
- **Source Repository (`OCS_REPO`):** [surfcu/OpenCADStudio](https://github.com/surfcu/OpenCADStudio) (fork of [HakanSeven12/OpenCADStudio](https://github.com/HakanSeven12/OpenCADStudio))
- **License:** GNU General Public License v3.0 or later (`GPL-3.0-or-later`, compatible with `AGPL-3.0-or-later` under GPLv3 §13 / AGPLv3 §13; verbatim GPLv3 license text bundled at [public/wasm/LICENSE](public/wasm/LICENSE))
- **Pinned Commit (`OCS_REF`):** `6373177bb22c460ad73211db601412006b17edfc` (`surfcu/OpenCADStudio` `main`, recorded in `public/wasm/asset-manifest.json`)
- **Applied Integration Patch:** None (`0` local patches — both the `?embed=1` host bridge from [HakanSeven12/OpenCADStudio#3025](https://github.com/HakanSeven12/OpenCADStudio/pull/3025) and the `proj4wkt` `wasm32` link fix [`23617c62a6`](https://github.com/HakanSeven12/OpenCADStudio/commit/23617c62a62c1aea17c6755e28738f0cd6e9c95c) are merged)

### Upstream Apache-2.0 Attribution (`solidcore` / `step-export`)
The bundled `OpenCADStudio` WebAssembly engine incorporates `solidcore` and `step-export` (`Apache-2.0`). Per Apache License, Version 2.0 §4(d), the upstream `NOTICE` (`crates/step-export/NOTICE`) is reproduced below:

> solidcore  
> Copyright (c) 2026 The solidcore contributors
>
> This product is a Rust port (a derivative work) of the SMLib and SM_API components of USD BRep, `https://github.com/NVIDIA-Omniverse/usd-brep` (v1.0.1, commit `3fd5b95`), licensed under the Apache License, Version 2.0.
>
> The upstream work carries the following notice:
>
> `USD BRep is Copyright (c) 2020-2026, NVIDIA CORPORATION & AFFILIATES. All rights reserved. NVIDIA-authored portions of this product are licensed under the Apache License, Version 2.0, except where otherwise noted.`
>
> The upstream SMLib and SM_API source files carry the SPDX header:
>
> `SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.`  
> `SPDX-License-Identifier: Apache-2.0`

### Obtaining Complete Corresponding Source & Rebuilding
The prebuilt WebAssembly and worker assets under `public/wasm/` are compiled directly from the `surfcu/OpenCADStudio` Rust workspace (fork of `HakanSeven12/OpenCADStudio`) at the exact commit recorded in `public/wasm/asset-manifest.json`, with only `patches/` applied via `./spike/build-ocs-wasm.sh --install-app` in the [`ocs-next`](https://github.com/surfcu/ocs-next) source repository:

```bash
git clone https://github.com/surfcu/ocs-next.git
cd ocs-next
./spike/build-ocs-wasm.sh --force-build --install-app
```

When redistributing binary archives (`opencadstudio-<version>.tar.gz`), ensure recipients have access to both the `ocs-next` source repository (`https://github.com/surfcu/ocs-next`, containing `spike/build-ocs-wasm.sh` and `patches/`) and the corresponding `surfcu/OpenCADStudio` source commit (`https://github.com/surfcu/OpenCADStudio/commit/6373177bb22c460ad73211db601412006b17edfc`) in accordance with GPLv3 §6 and AGPLv3 §13. Written source requests may also be filed at `https://github.com/surfcu/ocs-next/issues`.

---

## 2. Bundled Noto Fonts (`public/wasm/fonts/`)
- **Bundled Subsets:** `latin.ttf`, `greek.ttf` (with optional on-demand subsets installed into Nextcloud `IAppData` via Admin Settings, pinned by SHA-256 in `public/wasm/font-catalog.json`)
- **License:** SIL Open Font License 1.1 (`OFL-1.1`; verbatim license text bundled at [public/wasm/fonts/OFL.txt](public/wasm/fonts/OFL.txt))

---

## 3. Bundled Frontend Libraries (`js/*.js`)
The compiled frontend bundles in `js/` (`files-action.js`, `editor-host.js`, `frame-boot.js`, `admin-settings.js`) are built from `src/` in the `ocs-next` repository using Vite (`scripts/build-js.mjs`) and incorporate the following direct and transitive runtime dependencies from `package.json` / `package-lock.json`:

- `@nextcloud/auth` — `GPL-3.0-or-later`
- `@nextcloud/axios` — `GPL-3.0-or-later`
- `@nextcloud/files` — `AGPL-3.0-or-later`
- `@nextcloud/router` — `GPL-3.0-or-later`
- Transitive bundled helpers (via `@nextcloud/*`): `@nextcloud/capabilities` (`GPL-3.0-or-later`), `@nextcloud/initial-state` (`GPL-3.0-or-later`), `@nextcloud/l10n` (`GPL-3.0-or-later`), `@nextcloud/logger` (`GPL-3.0-or-later`), `@nextcloud/paths` (`GPL-3.0-or-later`), `@nextcloud/sharing` (`GPL-3.0-or-later`), `axios` (`MIT`), `escape-html` (`MIT`), `is-svg` (`MIT`), `semver` (`ISC`)

> **MIT License Notice (`axios`, `escape-html`, `is-svg`) / ISC License Notice (`semver`):** Permission is hereby granted, free of charge, to any person obtaining a copy of these libraries, to deal in them without restriction under the MIT / ISC licenses, provided their copyright and permission notices are preserved (exact versions and upstream package URLs are recorded in `package-lock.json` in the `ocs-next` source repository).
