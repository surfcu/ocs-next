<?php

declare(strict_types=1);

/** @var array $_ */
?>
<div id="ocs-admin-settings"
     class="section ocs-admin-settings"
     data-initial="<?php p($_['initialDataJson'] ?? '{}'); ?>"
     data-routes="<?php p($_['routesJson'] ?? '{}'); ?>">
    <h2>Open CAD Studio</h2>
    <p class="settings-hint">
        Configure large-drawing confirmation limits and download optional Noto script font packs into Nextcloud
        <code>appdata</code>. Fonts are verified by exact byte size, font header, and SHA-256 checksum before saving.
    </p>

    <div id="ocs-engine-summary" class="ocs-engine-summary" aria-live="polite"></div>

    <form id="ocs-settings-form" class="ocs-settings-form">
        <div class="ocs-field">
            <label for="ocs-warn-mib">Large drawing warning threshold (MiB)</label>
            <input id="ocs-warn-mib" name="largeFileWarnMib" type="number" min="0" max="2048" step="1" value="20" required>
            <p class="ocs-field-help">Prompt users before downloading and parsing drawings at or above this size (0 disables the prompt; default 20 MiB).</p>
        </div>

        <div class="ocs-field">
            <label for="ocs-font-base-url">Custom font source base URL (optional)</label>
            <input id="ocs-font-base-url" name="fontSourceBaseUrl" type="url" autocomplete="off">
            <p class="ocs-field-help">
                Leave empty to use the pinned upstream commit mirror:
                <code id="ocs-default-base-url"></code>
            </p>
        </div>

        <div class="ocs-form-actions">
            <button id="ocs-save-config-btn" type="submit" class="primary">Save settings</button>
            <span id="ocs-config-status" class="ocs-status-msg" role="status" hidden></span>
        </div>
    </form>

    <div class="ocs-packs-header">
        <h3>Optional Script Font Packs</h3>
        <button id="ocs-refresh-packs-btn" type="button">Refresh status</button>
    </div>
    <p class="settings-hint">
        The slim app package ships with <code>latin.ttf</code> (English, Turkish, European) and <code>greek.ttf</code> (Greek &amp; engineering symbols).
        Install extra packs on demand if your drawings contain CJK, Cyrillic, Arabic, or other scripts.
    </p>

    <div id="ocs-fonts-status" class="ocs-banner" role="status" hidden></div>

    <div class="ocs-table-wrap">
        <table id="ocs-font-packs-table" class="ocs-packs-table">
            <thead>
                <tr>
                    <th>Script Pack</th>
                    <th>Files &amp; Verification</th>
                    <th>Size</th>
                    <th>Status</th>
                    <th>Action</th>
                </tr>
            </thead>
            <tbody id="ocs-font-packs-body"></tbody>
        </table>
    </div>
</div>
