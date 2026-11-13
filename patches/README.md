# Upstream Patches (`patches/`)

This directory holds minimal, rebaseable `git diff` patches applied onto a pinned release or commit of `HakanSeven12/OpenCADStudio` by `spike/build-ocs-wasm.sh`.

## Rules for Patches Here
1. **Keep the diff focused and upstreamable:** Touch only the `wasm32` `boot_web()` hook, `PollWebControl` / `on_web_save_serialized` Save/Open routing, `set_unsaved_changes_warning`, and `src/io/host_bridge.rs` described in `../docs/HOST_BRIDGE_SPEC.md`. (Phase 3 exit gate targets keeping the upstreamable diff concise and cleanly factored; currently ~260 lines in `src/io/host_bridge.rs` plus small hooks across 6 files.)
2. **Gate behind `?embed=1`:** Never break standalone `trunk serve` behavior so the exact same code can be submitted upstream as a clean PR.
3. **Exporting a patch after editing `vendor/OpenCADStudio`:**
   ```bash
   git -C vendor/OpenCADStudio add -N src/io/host_bridge.rs
   git -C vendor/OpenCADStudio diff > patches/0001-web-embed-bridge.patch
   git -C vendor/OpenCADStudio reset src/io/host_bridge.rs
   ```
   *(Make sure `.cargo/config.toml` has no temporary build-script edits before exporting.)*
4. **Testing clean application:**
   ```bash
   ./spike/build-ocs-wasm.sh --force-build
   ```
