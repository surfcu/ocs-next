<?php

declare(strict_types=1);

/** @var array $_ */
?><!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <meta name="theme-color" content="#1e1e1e">
    <title>Open CAD Studio</title>
    <?php if (!empty($_['logoUrl'])): ?>
        <link rel="icon" href="<?php p($_['logoUrl']); ?>">
    <?php endif; ?>
    <link rel="stylesheet" href="<?php p($_['frameCssUrl']); ?>">
</head>
<body id="ocs-frame-body"
      data-bundle-missing="<?php p(!empty($_['bundleMissing']) ? '1' : '0'); ?>"
      data-wasm-base="<?php p($_['wasmBaseUrl']); ?>"
      data-wasm-js="<?php p($_['wasmJsUrl']); ?>"
      data-wasm-bg="<?php p($_['wasmBgUrl']); ?>"
      data-worker-ver="<?php p($_['workerVer'] ?? ''); ?>"
      data-meta-url-template="<?php p($_['metaUrlTemplate']); ?>"
      data-font-url-template="<?php p($_['fontUrlTemplate'] ?? ''); ?>">
    <div id="loading">
        <div class="spinner"></div>
        <div class="title">Open <span>CAD</span> Studio</div>
        <div id="loading-sub" class="sub">Loading…</div>
    </div>
    <script type="module" src="<?php p($_['frameBootUrl']); ?>"></script>
</body>
</html>
