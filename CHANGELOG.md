# Changelog

All notable changes to **Open CAD Studio for Nextcloud (`opencadstudio`)** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the [Nextcloud App Store changelog rules](https://nextcloudappstore.readthedocs.io/en/latest/developer.html#changelog).

## [Unreleased]

### Added
- Client-side WebAssembly 2D/3D `.dwg` and `.dxf` CAD viewer and editor powered by upstream [Open CAD Studio](https://github.com/HakanSeven12/OpenCADStudio) (`23e2b2772`, zero local patches, worker wire protocol `v7`) running inside an isolated same-origin iframe with zero server-side conversion daemons.
- Nextcloud Files integration supporting **Nextcloud 31–35** (`@nextcloud/files` v3 and v4.0), including `.dwg`/`.dxf` MIME registration and **+ New → New DXF drawing**.
- Safe WebDAV save-back with conditional `If-Match` ETag + pre-`PUT` size/checksum checks, conflict resolution (`412`/`423` → Save as copy with session target adoption), Nextcloud `files_versions` history, and `900 s` TTL collaborative locks (`ocs_file_locks`) with `180 s` heartbeat renewal and bfcache recovery.
- Conservative `.dwg` beta handling: original `.dwg` files enforce **Save as copy** by default and provide a one-click **Save copy as .dxf** escape hatch for lossless in-place editing.
- Nextcloud Admin Settings page (**Settings → Administration → Open CAD Studio**) for configuring `large_file_warn_bytes` (`20 MiB` default warning gate) and installing/removing optional SHA-256-verified Noto script font packs into Nextcloud `IAppData` alongside the bundled `latin.ttf` and `greek.ttf` slim release.

### Changed
- Added `touch-action: none` on the editor iframe canvas so touch pan and pinch gestures work cleanly inside Nextcloud.
- Enabled content-hashed cache-busting on iframe shell assets (`frame-boot.js`, `frame.css`) and immutable caching on content-hashed WASM bundles.

### Security
- Scoped `'wasm-unsafe-eval'` CSP strictly to `/apps/opencadstudio/frame`, keeping standard Nextcloud pages unaffected.
- Hardened optional font-pack downloads against SSRF (private/loopback/metadata IP blocking, NAT64/6to4 IPv4 unwrapping, `CURLOPT_RESOLVE` pinning, redirect blocking, bounded `CURLOPT_MAXFILESIZE_LARGE` aborts, exact byte-size, font-header, and SHA-256 verification).
- Bound `ocs:save` payloads to host-opened session filenames and validated non-empty DWG/DXF headers before WebDAV writes.

## 0.2.0-beta.1 – 2026-12-06

### Added
- Initial Nextcloud App Store beta release (`0.2.0-beta.1`) bundling `HakanSeven12/OpenCADStudio@23e2b2772` (ThinLTO `opt-level = "s"`, slim Latin + Greek bundle with on-demand Noto font packs), verified on Nextcloud 31 and Nextcloud 35 and across `R14`–`2018` `.dwg` round-trip audits (`ODAFileConverter v27.10.0.0` + `ezdxf 1.4.5`).
