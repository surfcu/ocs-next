<?php

declare(strict_types=1);

/** @var array $_ */
?>
<?php if (!empty($_['error'])): ?>
    <div id="ocs-error-page" class="ocs-error-page">
        <div id="ocs-error-card" class="ocs-error-card" role="alert">
            <h2><?php p($_['error']); ?></h2>
            <?php if (!empty($_['errorDetail'])): ?>
                <p><?php p($_['errorDetail']); ?></p>
            <?php endif; ?>
            <a class="ocs-btn-link" href="<?php p($_['backToFilesUrl']); ?>">← Back to Files</a>
        </div>
    </div>
<?php else: ?>
    <div id="ocs-host-root"
         class="ocs-host-root"
         data-file-id="<?php p((string)$_['fileId']); ?>"
         data-file-name="<?php p($_['fileName']); ?>"
         data-relative-path="<?php p($_['relativePath']); ?>"
         data-user-id="<?php p($_['userId']); ?>"
         data-can-write="<?php p($_['canWrite'] ? '1' : '0'); ?>"
         data-view-only="<?php p(!empty($_['viewOnly']) ? '1' : '0'); ?>"
         data-frame-url="<?php p($_['frameUrl']); ?>"
         data-files-url="<?php p($_['backToFilesUrl']); ?>">
        <div id="ocs-toolbar" class="ocs-toolbar">
            <a id="ocs-back-link" class="ocs-back-link" href="<?php p($_['backToFilesUrl']); ?>">← Files</a>
            <strong id="ocs-filename" class="ocs-filename" title="<?php p($_['fileName']); ?>"><?php p($_['fileName']); ?></strong>
            <span id="ocs-mode-badge" class="ocs-mode-badge">View-only</span>
            <span id="ocs-status" class="ocs-status">Loading drawing…</span>
            <label id="ocs-save-copy-wrap" class="ocs-save-copy-wrap" hidden>
                <input type="checkbox" id="ocs-save-as-copy">
                Save as copy (recommended for .dwg)
            </label>
            <button id="ocs-save-btn" class="primary ocs-save-btn" disabled hidden>Save</button>
        </div>
        <div id="ocs-workspace" class="ocs-workspace">
            <iframe id="ocs-editor-frame"
                    class="ocs-editor-frame"
                    src="<?php p($_['frameUrl']); ?>"
                    title="Open CAD Studio"
                    allow="fullscreen"></iframe>
            <div id="ocs-host-error" class="ocs-host-error" role="alert" hidden>
                <div class="ocs-host-error-card">
                    <h2 id="ocs-host-error-title">Unable to open drawing</h2>
                    <p id="ocs-host-error-message"></p>
                    <p id="ocs-host-error-code" class="ocs-host-error-code" hidden></p>
                    <div class="ocs-host-error-actions">
                        <button id="ocs-error-retry-btn" type="button" class="primary" hidden>Retry</button>
                        <button id="ocs-error-dismiss-btn" type="button" hidden>Dismiss</button>
                        <a class="ocs-btn-link" href="<?php p($_['backToFilesUrl']); ?>">← Back to Files</a>
                    </div>
                </div>
            </div>
        </div>
    </div>
<?php endif; ?>
