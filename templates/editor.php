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
         data-locked-by="<?php p($_['lockedBy'] ?? ''); ?>"
         data-file-size="<?php p((string)($_['fileSize'] ?? 0)); ?>"
         data-warn-size-bytes="<?php p((string)($_['warnSizeBytes'] ?? 20971520)); ?>"
         data-frame-url="<?php p($_['frameUrl']); ?>"
         data-files-url="<?php p($_['backToFilesUrl']); ?>">
        <div id="ocs-toolbar" class="ocs-toolbar">
            <a id="ocs-back-link" class="ocs-back-link" href="<?php p($_['backToFilesUrl']); ?>">← Files</a>
            <strong id="ocs-filename" class="ocs-filename" title="<?php p($_['fileName']); ?>"><?php p($_['fileName']); ?></strong>
            <span id="ocs-mode-badge" class="ocs-mode-badge">View-only</span>
            <span id="ocs-status" class="ocs-status"><?php p(!empty($_['requiresSizeConfirm']) ? 'Large drawing — confirmation required' : 'Loading drawing…'); ?></span>
            <button id="ocs-takeover-btn" type="button" class="ocs-takeover-btn" hidden>Take over editing</button>
            <label id="ocs-save-copy-wrap" class="ocs-save-copy-wrap" hidden>
                <input type="checkbox" id="ocs-save-as-copy">
                <span id="ocs-save-copy-label">Save as copy (recommended for .dwg)</span>
            </label>
            <button id="ocs-save-dxf-btn" type="button" class="ocs-save-dxf-btn" disabled hidden>Save copy as .dxf</button>
            <button id="ocs-save-btn" class="primary ocs-save-btn" disabled hidden>Save</button>
        </div>
        <div id="ocs-workspace" class="ocs-workspace">
            <iframe id="ocs-editor-frame"
                    class="ocs-editor-frame"
                    <?php if (!empty($_['requiresSizeConfirm'])): ?>data-deferred-src="1"<?php else: ?>src="<?php p($_['frameUrl']); ?>"<?php endif; ?>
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
            <div id="ocs-conflict-modal" class="ocs-host-error" role="dialog" aria-modal="true" aria-labelledby="ocs-conflict-title" hidden>
                <div class="ocs-host-error-card">
                    <h2 id="ocs-conflict-title">File modified on server</h2>
                    <p id="ocs-conflict-message">This drawing changed in Nextcloud since you opened it. Save your edits as a separate copy so nothing is overwritten.</p>
                    <div class="ocs-host-error-actions">
                        <button id="ocs-conflict-save-copy-btn" type="button" class="primary">Save as copy</button>
                        <button id="ocs-conflict-cancel-btn" type="button">Keep editing</button>
                    </div>
                </div>
            </div>
            <div id="ocs-size-modal" class="ocs-host-error" role="dialog" aria-modal="true" aria-labelledby="ocs-size-title"<?php if (empty($_['requiresSizeConfirm'])): ?> hidden<?php endif; ?>>
                <div class="ocs-host-error-card">
                    <h2 id="ocs-size-title">Large CAD drawing</h2>
                    <p id="ocs-size-message">This drawing is large and will be downloaded and parsed in browser WebAssembly memory. Opening very large files may take several seconds and use significant RAM.</p>
                    <div class="ocs-host-error-actions">
                        <button id="ocs-size-continue-btn" type="button" class="primary">Open drawing</button>
                        <a id="ocs-size-cancel-link" class="ocs-btn-link" href="<?php p($_['backToFilesUrl']); ?>">← Back to Files</a>
                    </div>
                </div>
            </div>
        </div>
    </div>
<?php endif; ?>
