# Host Bridge Specification (`?embed=1`)

This document defines the vendor-neutral `window.postMessage` protocol between a parent web host (such as Nextcloud's `opencadstudio` app or `spike/host.html`) and Open CAD Studio running inside a same-origin `<iframe>` with `?embed=1`.

Keeping this protocol generic (modeled on Draw.io's `embed=1` mode, adapted for zero-copy binary `ArrayBuffer` transfers) makes it straightforward to propose upstream to `HakanSeven12/OpenCADStudio` so any web host—Nextcloud, Forgejo, Obsidian, or custom PLM portals—can embed it.

---

## 1. Activation & Security Rules

1. **Activation:** Enabled only when the iframe URL query string contains `embed=1` (e.g., `/apps/opencadstudio/frame?embed=1`). Normal standalone behavior is untouched when `embed=1` is absent.
   - In `?embed=1` mode, `?file=` deep-links, local OPFS recent-copy caching (`web_recent`), periodic/recovery OPFS autosaves (`web_autosave`), `navigator.storage.persist()`, standalone `localStorage` session persistence (`web_session`), and first-run donation prompts are disabled so the host owns document storage and lifecycle cleanly even in browsers/contexts where OPFS `getDirectory()` throws `SecurityError`.
   - `window.ocsControl` automation is disabled in `?embed=1` mode unless `?automation=1` is explicitly present (used by the standalone `spike/host.html` verification harness).
2. **Origin & Source Verification:**
   - **Host listener:** Must check `event.origin === window.location.origin` and `event.source === iframe.contentWindow`.
   - **Iframe listener:** Must check `event.origin === window.location.origin` and `event.source === window.parent`.
   - When calling `postMessage(payload, targetOrigin, transfer)`, always pass `window.location.origin` as `targetOrigin` (never `'*'`).
3. **Same-Origin Trust Trade-Off:**
   - Because `event.origin === window.location.origin` and dedicated parser Web Workers / WebGL2 contexts are used, the iframe runs same-origin without a restrictive `sandbox` that strips `allow-same-origin`. Consequently, the bundled Open CAD Studio WASM runtime executes in the Nextcloud origin (treat the pinned upstream release and `public/wasm/` assets as trusted first-party code).
4. **Zero-Copy Binary Transfers:** Drawing payloads (`ArrayBuffer`) are passed in the `transfer` list (`[buffer]`) to avoid copying multi-megabyte DWG files in RAM. On outbound `ocs:save`, the WASM bridge copies serialized bytes into a standalone `Uint8Array` `ArrayBuffer` before transferring so WASM linear memory is never detached.

---

## 2. Message Envelope

Every message is a plain object carrying `source: 'opencadstudio-host'` (parent → iframe) or `source: 'opencadstudio-embed'` (iframe → parent), plus a `type` string.

### Iframe → Host Messages

| `type` | Fields | When emitted |
| :--- | :--- | :--- |
| `ocs:progress` | `{ phase: 'wasm', loaded: number, total: number }` | Emitted by `frame-boot.js` while streaming the `.wasm` binary so slow networks reset the host ready watchdog |
| `ocs:ready` | `{ version: string, capabilities: string[] }` | WASM module initialized and `postMessage` bridge installed (`capabilities` includes `"dwg"`, `"dxf"`, `"readOnly"`, `"save"`, `"saveId"`, `"dirty"`) |
| `ocs:loaded` | `{ name: string }` | Drawing parsed and opened into the active tab |
| `ocs:dirty` | `{ dirty: boolean }` | Document modified state changed (drives host `beforeunload` warning; deduplicated) |
| `ocs:save` | `{ name: string, format: 'dwg' \| 'dxf', saveId: string, buffer: ArrayBuffer }` | Real drawing save (`on_web_save_serialized` with `.dwg`/`.dxf` extension). Non-CAD exports (PDF, PNG, CSV, ZIP) remain normal browser downloads and never emit `ocs:save`. |
| `ocs:error` | `{ code: string, message: string }` | Runtime or CAD error (see error codes below) |

### Host → Iframe Messages

| `type` | Fields | Purpose |
| :--- | :--- | :--- |
| `ocs:open` | `{ name: string, buffer: ArrayBuffer, readOnly?: boolean }` | Load drawing bytes into the editor (replacing prior non-start tabs). **`readOnly` defaults to `true` when omitted (fail-closed).** |
| `ocs:request-save` | `{ format?: 'dwg' \| 'dxf' }` | Ask the editor to serialize the active drawing and emit `ocs:save` |
| `ocs:saved` | `{ ok: boolean, saveId?: string, name?: string, error?: string }` | Acknowledge completion (or failure) of a host save. Clears `dirty` **only** when `ok: true` and `saveId` matches an in-flight `PendingSave` whose `tab_id`, `geometry_epoch`, `edit_revision`, and `camera_generation` are still current. |

### `ocs:error` Codes

| `code` | Origin | Meaning |
| :--- | :--- | :--- |
| `bundle_missing` | `frame-boot.js` | Prebuilt WASM assets missing under `public/wasm/` |
| `wasm_unsupported` | `frame-boot.js` | Browser lacks `WebAssembly` |
| `webgl2_unsupported` | `frame-boot.js` | Browser could not create a `webgl2` context |
| `wasm_init_failed` | `frame-boot.js` | Failed to fetch or instantiate the WASM module |
| `gpu_init_failed` | `frame-boot.js` | `wgpu`/WebGL2 surface/adapter/shader failure or WASM panic during boot |
| `open_failed` | `host_bridge` / `update` | Parser or worker failed to open the supplied drawing bytes |
| `file_too_large` | `host_bridge` | Host `ocs:open` payload exceeded `MAX_HOST_OPEN_BYTES` (`256 MiB`) |
| `invalid_open` | `host_bridge` | Host `ocs:open` `buffer` was neither an `ArrayBuffer` nor a `Uint8Array` |
| `queue_full` | `host_bridge` | Inbound host command queue reached `MAX_HOST_QUEUE` (`32`) |
| `read_only` | `host_bridge` / `file.rs` | Save attempted while `read_only` is `true` |
| `save_failed` | `file.rs` | Serialization worker failed to encode `.dwg`/`.dxf` bytes |
| `host_save_failed` | `host_bridge` / `file.rs` | Host acknowledged `ocs:saved` with `ok: false` |

### Deferred `v1.1` Extension (Evaluated): Sibling Asset Resolution (`ocs:fetch-relative`)
- **Evaluation Finding:** `surfcu/OpenCADStudio` (`6373177bb`, fork of `HakanSeven12/OpenCADStudio` `v2026.46+`) already ships `wasm32` in-session byte registries (`crates/ocs_io/src/io/xref.rs` `register_source` capped at `SOURCE_CAP = 6`, `crates/ocs_model/src/catalog/plot_style.rs` `register_session_table` + 8 built-in `.ctb` tables, `crates/ocs_model/src/text/font_repo.rs` + bundled stroke/Noto fonts) populated via browser drag-and-drop / file picker.
- **Proposed Protocol (if real-drawing dogfooding demonstrates manual drag-and-drop friction):**
  - **Iframe → Host:** `{ type: 'ocs:fetch-relative', requestId: string, name: string, kind: 'xref' | 'shx' | 'ctb' | 'image' }`
  - **Host → Iframe:** `{ type: 'ocs:relative-resource', requestId: string, ok: boolean, name?: string, buffer?: ArrayBuffer, error?: string }` *(with `buffer` transferred in `postMessage` transfer list on success)*
- **Mandatory Host Security & Resource Rules:**
  - Accept bare sibling filenames **only** (`name` must match the open drawing's folder; reject `/`, `\`, `..`, NUL bytes, and control characters to prevent path traversal).
  - Enforce a cumulative session byte ceiling aligned with `large_file_warn_bytes` and `ocs_web_worker` WASM heap limits so multi-XREF loads cannot OOM low-RAM browser tabs.
  - Disable `ocs:fetch-relative` entirely on single-file public share links (fail closed with `{ ok: false }`).
- **Decision:** Deferred out of `v1` (`?embed=1` remains zero-patch on `surfcu/OpenCADStudio@6373177bb`); any future `ocs:fetch-relative` work should land in the engine repository first rather than re-forking `patches/`.

---

## 3. UI Behavior in `?embed=1` Mode

When `embed=1` is active inside Open CAD Studio:
- **Save (`Ctrl+S`, `QSAVE`, and toolbar Save):** Serializes the active drawing to bytes in memory and posts `ocs:save` (with `saveId`) to `window.parent` instead of triggering a browser `<a download>` or File System Access picker. If `readOnly: true`, Save emits `ocs:error` (`read_only`).
- **Non-CAD Exports (PDF, PNG, CSV, ZIP):** Routed through normal `sys::download_bytes` browser downloads and never intercepted as `ocs:save`.
- **Dirty Tracking, Save Feedback & Revision Guard:** Emits `ocs:dirty: { dirty: true }` when edits occur. `finalize_web_save` intentionally leaves `dirty = true` and defers printing `Saved: {filename}` until `ocs:saved: { ok: true, saveId }` arrives **and** the target tab's `(geometry_epoch, edit_revision, camera_generation)` still matches the serialized snapshot (updating `tab.current_path` when `ocs:saved.name` names a newly adopted copy). Any edit performed while a save is in flight keeps `dirty = true`.

---

## 4. Upstream Reference Architecture (`HakanSeven12/OpenCADStudio` `v2026.46+`, PR `#3025`)

Upstream Open CAD Studio already polls web queues every 50 ms via `Message::PollWebControl` in `src/app/view/mod.rs` and `src/app/update/mod.rs`. The `?embed=1` bridge plugs cleanly into that existing architecture:

1. `crates/ocs_io/src/io/host_bridge.rs` installs a `window` `"message"` listener (verifying `ev.origin()`, `ev.source == window.parent`, `data.source == "opencadstudio-host"`, `MAX_HOST_OPEN_BYTES`, and `MAX_HOST_QUEUE`), sanitizes inbound filenames, enqueues `HostCommand::{Open, RequestSave, SaveAck}` into a bounded `Mutex<VecDeque<HostCommand>>`, tracks in-flight `PendingSave` snapshots keyed by monotonic `saveId`, and provides `emit_loaded`, `emit_dirty`, `emit_error`, and `emit_save`.
2. `src/app/mod.rs` (`boot_web()` / `run_web()`), `src/app/recent.rs`, `crates/ocs_io/src/io/web_drop.rs`, `src/app/update/mod.rs`, `src/app/update/dialog.rs`, and `src/app/update/file.rs` suppress startup modals, `?file=` deep-links, OPFS `web_recent`/`web_autosave` access, `navigator.storage.persist()`, and `localStorage` `web_session` persistence in `?embed=1` mode, disable `ocsControl` unless `?automation=1` is set, and call `host_bridge::install()`.
3. `src/app/update/file.rs` (`poll_embed_bridge()`) drains commands from `Message::PollWebControl`, replaces prior non-start tabs on `Open`, routes `.dwg`/`.dxf` saves in `on_web_save_serialized` through `host_bridge::emit_save` (leaving non-CAD exports on `download_bytes`), and verifies `saveId` + snapshot epochs on `SaveAck` before updating `tab.current_path`, clearing `tab.dirty`, and emitting `Saved: {filename}`.
4. `crates/ocs_io/src/io/host_bridge.rs` (`report_unsaved_changes`) forwards unsaved-changes state to `host_bridge::emit_dirty` in `?embed=1` mode and `crates/ocs_base/src/sys.rs` otherwise.
