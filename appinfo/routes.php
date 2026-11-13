<?php

declare(strict_types=1);

return [
    'routes' => [
        // Outer Nextcloud host page (toolbar, WebDAV GET/PUT, conflict modal, iframe host)
        ['name' => 'editor#editor', 'url' => '/edit/{fileId}', 'verb' => 'GET', 'requirements' => ['fileId' => '\d+']],

        // Isolated same-origin iframe serving the Open CAD Studio WASM bundle with scoped CSP
        ['name' => 'editor#frame', 'url' => '/frame', 'verb' => 'GET'],

        // Metadata JSON assets needed by the WASM frame (bypasses Nextcloud .htaccess .json rewrite)
        ['name' => 'editor#meta', 'url' => '/meta/{name}', 'verb' => 'GET', 'requirements' => ['name' => '[a-z0-9._-]+']],

        // Create a blank DXF drawing in the current Nextcloud Files directory (+ New menu)
        ['name' => 'editor#createNew', 'url' => '/new', 'verb' => 'POST'],

        // Bounded-TTL collaborative edit locks (CSRF-enforced POST endpoints)
        ['name' => 'lock#acquire', 'url' => '/lock/{fileId}/acquire', 'verb' => 'POST', 'requirements' => ['fileId' => '\d+']],
        ['name' => 'lock#heartbeat', 'url' => '/lock/{fileId}/heartbeat', 'verb' => 'POST', 'requirements' => ['fileId' => '\d+']],
        ['name' => 'lock#release', 'url' => '/lock/{fileId}/release', 'verb' => 'POST', 'requirements' => ['fileId' => '\d+']],
    ],
];
