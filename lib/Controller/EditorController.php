<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Controller;

use OCA\OpenCadStudio\AppInfo\Application;
use OCA\OpenCadStudio\Service\FontPackService;
use OCA\OpenCadStudio\Service\LockService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\DataDisplayResponse;
use OCP\AppFramework\Http\EmptyContentSecurityPolicy;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Http\StreamResponse;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\Constants;
use OCP\Files\AlreadyExistsException;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\ForbiddenException;
use OCP\Files\InvalidCharacterInPathException;
use OCP\Files\InvalidPathException;
use OCP\Files\IRootFolder;
use OCP\Files\NotEnoughSpaceException;
use OCP\Files\NotFoundException;
use OCP\Files\NotPermittedException;
use OCP\Files\StorageNotAvailableException;
use OCP\IAppConfig;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;
use OCP\Lock\ILockingProvider;
use OCP\Lock\LockedException;
use OCP\Util;
use Psr\Log\LoggerInterface;

class EditorController extends Controller {
    private const ALLOWED_META_FILES = [
        'locale-labels.json',
        'discussions.json',
        'videos.json',
    ];

    private const ALLOWED_EXTENSIONS = ['dwg', 'dxf'];
    private const DEFAULT_LARGE_FILE_WARN_BYTES = 20_971_520;

    public function __construct(
        IRequest $request,
        private IRootFolder $rootFolder,
        private IUserSession $userSession,
        private IURLGenerator $urlGenerator,
        private LockService $lockService,
        private FontPackService $fontPackService,
        private IAppConfig $appConfig,
        private ILockingProvider $lockingProvider,
        private LoggerInterface $logger,
    ) {
        parent::__construct(Application::APP_ID, $request);
    }

    /**
     * Outer Nextcloud page hosting WebDAV integration and the isolated editor iframe.
     */
    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function editor(int $fileId): TemplateResponse {
        $filesIndexUrl = $this->urlGenerator->linkToRoute('files.view.index');
        $outerCsp = new ContentSecurityPolicy();
        $outerCsp->addAllowedFrameDomain("'self'");
        Util::addStyle(Application::APP_ID, 'editor');

        $renderError = function (string $title, string $detail) use ($filesIndexUrl, $outerCsp): TemplateResponse {
            $response = new TemplateResponse(
                Application::APP_ID,
                'editor',
                [
                    'error' => $title,
                    'errorDetail' => $detail,
                    'backToFilesUrl' => $filesIndexUrl,
                ],
                'user'
            );
            $response->setContentSecurityPolicy($outerCsp);
            return $response;
        };

        $user = $this->userSession->getUser();
        if ($user === null) {
            return $renderError('Not authenticated', 'Sign in to Nextcloud to view CAD drawings.');
        }

        try {
            $userFolder = $this->rootFolder->getUserFolder($user->getUID());
            $nodes = $userFolder->getById($fileId);

            if ($nodes === []) {
                return $renderError(
                    'Drawing not found',
                    'This file does not exist or you do not have permission to access it.'
                );
            }

            $file = null;
            foreach ($nodes as $candidate) {
                if (!$candidate instanceof File) {
                    continue;
                }
                if ($file === null) {
                    $file = $candidate;
                }
                if (($candidate->getPermissions() & Constants::PERMISSION_UPDATE) === Constants::PERMISSION_UPDATE) {
                    $file = $candidate;
                    break;
                }
            }

            if (!($file instanceof File)) {
                return $renderError(
                    'Not a CAD file',
                    'Only individual .dwg and .dxf files can be opened in Open CAD Studio.'
                );
            }

            $fileName = $file->getName();
            $ext = strtolower(pathinfo($fileName, PATHINFO_EXTENSION));
            if (!in_array($ext, self::ALLOWED_EXTENSIONS, true)) {
                return $renderError(
                    'Not a CAD file',
                    'Only individual .dwg and .dxf files can be opened in Open CAD Studio.'
                );
            }

            $relativePath = ltrim((string)$userFolder->getRelativePath($file->getPath()), '/');
            $parentDir = dirname('/' . $relativePath);
            if ($parentDir === '.' || $parentDir === '\\') {
                $parentDir = '/';
            }
            $backToFilesUrl = $this->urlGenerator->linkToRoute('files.view.index', ['dir' => $parentDir]);
            $canWrite = ($file->getPermissions() & Constants::PERMISSION_UPDATE) === Constants::PERMISSION_UPDATE;

            $canonicalFileId = $file->getId();
            $fileSize = max(0, (int)$file->getSize());
        } catch (NotFoundException | InvalidPathException | InvalidCharacterInPathException) {
            return $renderError(
                'Drawing not found',
                'This file does not exist or you do not have permission to access it.'
            );
        } catch (ForbiddenException | NotPermittedException) {
            return $renderError(
                'Permission denied',
                'You do not have permission to open this drawing.'
            );
        } catch (StorageNotAvailableException) {
            return $renderError(
                'Storage unavailable',
                'The file storage for this drawing is temporarily unavailable.'
            );
        }

        $activeLock = null;
        $lockLookupFailed = false;
        try {
            $activeLock = $this->lockService->getActiveLock($canonicalFileId);
        } catch (\Throwable $e) {
            $this->logger->error('Failed to look up active edit lock in editor', [
                'app' => Application::APP_ID,
                'fileId' => $canonicalFileId,
                'exception' => $e,
            ]);
            $activeLock = null;
            $lockLookupFailed = true;
        }
        $lockedByOther = ($activeLock !== null && $activeLock['holderUid'] !== $user->getUID());
        $lockedBy = $lockedByOther ? ($activeLock['holderDisplayName'] ?: $activeLock['holderUid']) : '';
        $rawWarnBytes = (string)self::DEFAULT_LARGE_FILE_WARN_BYTES;
        try {
            $valType = $this->appConfig->getValueType(Application::APP_ID, 'large_file_warn_bytes');
            if ($valType === IAppConfig::VALUE_INT) {
                $rawWarnBytes = (string)$this->appConfig->getValueInt(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    self::DEFAULT_LARGE_FILE_WARN_BYTES
                );
            } elseif ($valType === IAppConfig::VALUE_FLOAT) {
                $rawWarnBytes = (string)(int)round($this->appConfig->getValueFloat(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    (float)self::DEFAULT_LARGE_FILE_WARN_BYTES
                ));
            } else {
                $rawWarnBytes = trim($this->appConfig->getValueString(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    (string)self::DEFAULT_LARGE_FILE_WARN_BYTES
                ));
            }
        } catch (\Throwable) {
            $rawWarnBytes = (string)self::DEFAULT_LARGE_FILE_WARN_BYTES;
        }
        $warnSizeBytes = (is_numeric($rawWarnBytes) && (int)$rawWarnBytes >= 0)
            ? (int)$rawWarnBytes
            : self::DEFAULT_LARGE_FILE_WARN_BYTES;
        $requiresSizeConfirm = ($warnSizeBytes > 0 && $fileSize >= $warnSizeBytes);

        Util::addScript(Application::APP_ID, 'editor-host');

        $frameParams = ['embed' => '1'];
        if ($this->request->getParam('disableWebgl2') === '1') {
            $frameParams['disableWebgl2'] = '1';
        }

        $response = new TemplateResponse(
            Application::APP_ID,
            'editor',
            [
                'fileId' => $canonicalFileId,
                'fileName' => $file->getName(),
                'relativePath' => $relativePath,
                'userId' => $user->getUID(),
                'canWrite' => $canWrite,
                'viewOnly' => (!$canWrite || $lockedByOther || $lockLookupFailed),
                'lockedBy' => $lockedBy,
                'fileSize' => $fileSize,
                'warnSizeBytes' => $warnSizeBytes,
                'requiresSizeConfirm' => $requiresSizeConfirm,
                'frameUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.editor.frame', $frameParams),
                'backToFilesUrl' => $backToFilesUrl,
            ],
            'user'
        );
        $response->setContentSecurityPolicy($outerCsp);
        return $response;
    }

    /**
     * Create a new blank DXF drawing from the Files "+ New" menu.
     */
    #[NoAdminRequired]
    public function createNew(): JSONResponse {
        $user = $this->userSession->getUser();
        if ($user === null) {
            return new JSONResponse(['error' => 'Not authenticated'], Http::STATUS_UNAUTHORIZED);
        }

        $rawDirParam = $this->request->getParam('dir', '/');
        if (!is_string($rawDirParam)) {
            return new JSONResponse(['error' => 'Invalid target directory'], Http::STATUS_BAD_REQUEST);
        }
        $rawDir = $rawDirParam;
        if (str_contains($rawDir, "\0") || preg_match('#(^|/)\.\.(/|$)#', str_replace('\\', '/', $rawDir)) === 1) {
            return new JSONResponse(['error' => 'Invalid target directory'], Http::STATUS_BAD_REQUEST);
        }

        $trimmedDir = trim($rawDir, '/');
        $userFolder = $this->rootFolder->getUserFolder($user->getUID());

        try {
            $folder = $trimmedDir === '' ? $userFolder : $userFolder->get('/' . $trimmedDir);
        } catch (NotFoundException) {
            return new JSONResponse(['error' => 'Target folder not found'], Http::STATUS_NOT_FOUND);
        } catch (InvalidPathException | InvalidCharacterInPathException) {
            return new JSONResponse(['error' => 'Invalid target directory'], Http::STATUS_BAD_REQUEST);
        } catch (NotPermittedException | ForbiddenException) {
            return new JSONResponse(['error' => 'Permission denied'], Http::STATUS_FORBIDDEN);
        } catch (StorageNotAvailableException) {
            return new JSONResponse(['error' => 'Storage temporarily unavailable'], Http::STATUS_SERVICE_UNAVAILABLE);
        } catch (\Throwable $e) {
            $this->logger->error('Failed to resolve target directory in createNew', [
                'app' => Application::APP_ID,
                'exception' => $e,
            ]);
            return new JSONResponse(['error' => 'Could not access target directory'], Http::STATUS_INTERNAL_SERVER_ERROR);
        }

        if (!$folder instanceof Folder) {
            return new JSONResponse(['error' => 'Target path is not a folder'], Http::STATUS_BAD_REQUEST);
        }

        if (($folder->getPermissions() & Constants::PERMISSION_CREATE) !== Constants::PERMISSION_CREATE) {
            return new JSONResponse(['error' => 'Permission denied'], Http::STATUS_FORBIDDEN);
        }

        $rawName = $this->request->getParam('name');
        $explicitName = null;
        if ($rawName !== null) {
            if (!is_string($rawName)) {
                return new JSONResponse(['error' => 'Invalid file name'], Http::STATUS_BAD_REQUEST);
            }
            $explicitName = trim($rawName);
            if (
                $explicitName === '' ||
                $explicitName === '.' ||
                $explicitName === '..' ||
                str_contains($explicitName, '/') ||
                str_contains($explicitName, '\\') ||
                preg_match('/[\x00-\x1f\x7f]/', $explicitName) === 1
            ) {
                return new JSONResponse(['error' => 'Invalid file name'], Http::STATUS_BAD_REQUEST);
            }
            if (preg_match('/\.dwg$/i', $explicitName) === 1) {
                return new JSONResponse(
                    ['error' => 'New drawings must use the .dxf extension'],
                    Http::STATUS_BAD_REQUEST
                );
            }
            if (preg_match('/\.dxf$/i', $explicitName) !== 1) {
                $explicitName .= '.dxf';
            }
            if (strtolower($explicitName) === '.dxf') {
                return new JSONResponse(['error' => 'Invalid file name'], Http::STATUS_BAD_REQUEST);
            }
        }

        $templatePath = __DIR__ . '/../../resources/blank.dxf';
        $bytes = is_file($templatePath) ? file_get_contents($templatePath) : false;
        if ($bytes === false) {
            return new JSONResponse(['error' => 'Blank DXF template missing'], Http::STATUS_INTERNAL_SERVER_ERROR);
        }

        $createExclusively = function (string $targetName) use ($folder, $bytes): File {
            $targetLower = mb_strtolower($targetName, 'UTF-8');
            // Must fit within Nextcloud's oc_file_locks.key VARCHAR(64) column on PostgreSQL/MySQL/MariaDB.
            $lockKey = 'ocs/new/' . substr(hash('sha256', $folder->getId() . '/' . $targetLower), 0, 48);
            $this->lockingProvider->acquireLock($lockKey, ILockingProvider::LOCK_EXCLUSIVE, $targetName);
            try {
                if ($folder->nodeExists($targetName)) {
                    throw new AlreadyExistsException('File already exists');
                }
                foreach ($folder->getDirectoryListing() as $existing) {
                    if (mb_strtolower($existing->getName(), 'UTF-8') === $targetLower) {
                        throw new AlreadyExistsException('File already exists');
                    }
                }
                return $folder->newFile($targetName, $bytes);
            } finally {
                try {
                    $this->lockingProvider->releaseLock($lockKey, ILockingProvider::LOCK_EXCLUSIVE);
                } catch (\Throwable) {
                    // Best-effort lock release
                }
            }
        };

        $newFile = null;
        try {
            if ($explicitName !== null) {
                $newFile = $createExclusively($explicitName);
            } else {
                $existingLower = [];
                foreach ($folder->getDirectoryListing() as $existing) {
                    $existingLower[mb_strtolower($existing->getName(), 'UTF-8')] = true;
                }
                for ($attempt = 1; $attempt <= 50; $attempt++) {
                    $candidate = $attempt === 1 ? 'Untitled.dxf' : "Untitled ({$attempt}).dxf";
                    if (isset($existingLower[mb_strtolower($candidate, 'UTF-8')]) || $folder->nodeExists($candidate)) {
                        continue;
                    }
                    try {
                        $newFile = $createExclusively($candidate);
                        break;
                    } catch (AlreadyExistsException | LockedException) {
                        continue;
                    }
                }
            }
        } catch (AlreadyExistsException | LockedException) {
            return new JSONResponse(
                ['error' => 'A file with that name already exists'],
                Http::STATUS_CONFLICT
            );
        } catch (InvalidPathException | InvalidCharacterInPathException) {
            return new JSONResponse(['error' => 'Invalid file name'], Http::STATUS_BAD_REQUEST);
        } catch (NotEnoughSpaceException) {
            return new JSONResponse(['error' => 'Insufficient storage quota'], Http::STATUS_INSUFFICIENT_STORAGE);
        } catch (NotPermittedException | ForbiddenException) {
            return new JSONResponse(['error' => 'Permission denied'], Http::STATUS_FORBIDDEN);
        } catch (StorageNotAvailableException) {
            return new JSONResponse(['error' => 'Storage temporarily unavailable'], Http::STATUS_SERVICE_UNAVAILABLE);
        } catch (\Throwable $e) {
            $this->logger->error('Failed to create blank DXF drawing', [
                'app' => Application::APP_ID,
                'exception' => $e,
            ]);
            return new JSONResponse(['error' => 'Failed to create DXF drawing'], Http::STATUS_INTERNAL_SERVER_ERROR);
        }

        if (!$newFile instanceof File) {
            return new JSONResponse(
                ['error' => 'Could not allocate an unused Untitled.dxf filename'],
                Http::STATUS_CONFLICT
            );
        }

        $relativePath = ltrim((string)$userFolder->getRelativePath($newFile->getPath()), '/');
        $editUrl = $this->urlGenerator->linkToRoute(
            Application::APP_ID . '.editor.editor',
            ['fileId' => $newFile->getId()]
        );

        return new JSONResponse([
            'fileId' => $newFile->getId(),
            'fileName' => $newFile->getName(),
            'relativePath' => $relativePath,
            'editUrl' => $editUrl,
        ], Http::STATUS_CREATED);
    }

    /**
     * Isolated iframe endpoint mounting the Open CAD Studio WASM canvas.
     * Scopes 'wasm-unsafe-eval' and blob worker rules strictly to this frame.
     */
    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function frame(): TemplateResponse {
        $wasmDir = __DIR__ . '/../../public/wasm';
        [$bundleMissing, $jsFile, $wasmFile, $workerVer] = $this->resolveWasmBundle($wasmDir);

        $wasmJsUrl = $bundleMissing
            ? ''
            : $this->urlGenerator->linkTo(Application::APP_ID, 'public/wasm/' . $jsFile);
        $wasmBgUrl = $bundleMissing
            ? ''
            : $this->urlGenerator->linkTo(Application::APP_ID, 'public/wasm/' . $wasmFile);
        $wasmBaseUrl = $bundleMissing ? '' : rtrim(dirname($wasmJsUrl), '/') . '/';
        $logoUrl = is_file($wasmDir . '/logo.svg')
            ? $this->urlGenerator->linkTo(Application::APP_ID, 'public/wasm/logo.svg')
            : '';

        $appRoot = __DIR__ . '/../..';
        // Hash file contents (not filemtime, which is normalized to @0 in deterministic release tarballs).
        $cssVer = substr((string)(@hash_file('sha256', $appRoot . '/css/frame.css') ?: '0'), 0, 12);
        $bootVer = substr((string)(@hash_file('sha256', $appRoot . '/js/frame-boot.js') ?: '0'), 0, 12);
        $fontVer = $this->fontPackService->getCatalogVersion();
        $fontUrlTemplate = $this->urlGenerator->linkToRoute(
            Application::APP_ID . '.editor.font',
            ['name' => '__OCS_FONT__']
        ) . ($fontVer !== '' ? ('?v=' . $fontVer) : '');

        $response = new TemplateResponse(
            Application::APP_ID,
            'frame',
            [
                'bundleMissing' => $bundleMissing,
                'frameCssUrl' => $this->urlGenerator->linkTo(Application::APP_ID, 'css/frame.css') . '?v=' . $cssVer,
                'frameBootUrl' => $this->urlGenerator->linkTo(Application::APP_ID, 'js/frame-boot.js') . '?v=' . $bootVer,
                'wasmBaseUrl' => $wasmBaseUrl,
                'wasmJsUrl' => $wasmJsUrl,
                'wasmBgUrl' => $wasmBgUrl,
                'workerVer' => $workerVer,
                'logoUrl' => $logoUrl,
                'metaUrlTemplate' => $this->urlGenerator->linkToRoute(
                    Application::APP_ID . '.editor.meta',
                    ['name' => '__OCS_META__']
                ),
                'fontUrlTemplate' => $fontUrlTemplate,
            ],
            TemplateResponse::RENDER_AS_BLANK
        );

        $csp = new EmptyContentSecurityPolicy();
        $csp->addAllowedScriptDomain("'self'");
        $csp->allowEvalWasm(true);
        $csp->addAllowedConnectDomain("'self'");
        $csp->addAllowedWorkerSrcDomain("'self'");
        $csp->addAllowedWorkerSrcDomain('blob:');
        if (method_exists($csp, 'addAllowedChildSrcDomain')) {
            $csp->addAllowedChildSrcDomain("'self'");
            $csp->addAllowedChildSrcDomain('blob:');
        }
        $csp->addAllowedStyleDomain("'self'");
        $csp->allowInlineStyle(true);
        $csp->addAllowedImageDomain("'self'");
        $csp->addAllowedImageDomain('data:');
        $csp->addAllowedImageDomain('blob:');
        $csp->addAllowedFontDomain("'self'");
        $csp->addAllowedFontDomain('data:');
        if (method_exists($csp, 'addAllowedFrameAncestorDomain')) {
            $csp->addAllowedFrameAncestorDomain("'self'");
        }
        if (method_exists($csp, 'addAllowedFormActionDomain')) {
            $csp->addAllowedFormActionDomain("'none'");
        }

        $response->setContentSecurityPolicy($csp);
        return $response;
    }

    /**
     * Serve bundled JSON metadata assets required by Open CAD Studio WASM.
     */
    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function meta(string $name): JSONResponse {
        if (!in_array($name, self::ALLOWED_META_FILES, true)) {
            return new JSONResponse(['error' => 'Metadata file not found'], Http::STATUS_NOT_FOUND);
        }

        $path = __DIR__ . '/../../public/wasm/' . $name;
        if (!is_file($path)) {
            return new JSONResponse(['error' => 'Metadata file missing'], Http::STATUS_NOT_FOUND);
        }

        $raw = file_get_contents($path);
        $decoded = $raw === false ? null : json_decode($raw, true);
        if (!is_array($decoded)) {
            return new JSONResponse(['error' => 'Invalid metadata JSON'], Http::STATUS_INTERNAL_SERVER_ERROR);
        }

        return new JSONResponse($decoded);
    }

    /**
     * Serve bundled or admin-installed appdata Noto script fonts by catalog allowlist.
     */
    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function font(string $name): Response {
        if ($this->userSession->getUser() === null) {
            return new DataDisplayResponse('', Http::STATUS_UNAUTHORIZED, [
                'Cache-Control' => 'no-store',
            ]);
        }

        $ifNoneMatch = trim($this->request->getHeader('If-None-Match'));
        if ($ifNoneMatch !== '') {
            $meta = $this->fontPackService->resolveFontForServing($name, false);
            if ($meta === null) {
                return new DataDisplayResponse('', Http::STATUS_NOT_FOUND, [
                    'Cache-Control' => 'no-store',
                ]);
            }
            $etag = '"' . $meta['sha256'] . '"';
            $candidates = array_map('trim', explode(',', $ifNoneMatch));
            foreach ($candidates as $candidate) {
                if ($candidate === '*' || $candidate === $etag || $candidate === ('W/' . $etag)) {
                    return new DataDisplayResponse('', Http::STATUS_NOT_MODIFIED, [
                        'ETag' => $etag,
                        'Cache-Control' => 'private, max-age=31536000, immutable',
                    ]);
                }
            }
        }

        $resolved = $this->fontPackService->resolveFontForServing($name, true);
        if ($resolved === null) {
            return new DataDisplayResponse('', Http::STATUS_NOT_FOUND, [
                'Cache-Control' => 'no-store',
            ]);
        }

        $etag = '"' . $resolved['sha256'] . '"';
        $headers = [
            'Content-Type' => 'font/ttf',
            'Content-Length' => (string)$resolved['size'],
            'ETag' => $etag,
            'Cache-Control' => 'private, max-age=31536000, immutable',
            'X-Content-Type-Options' => 'nosniff',
        ];

        if ($resolved['source'] === 'bundled' && isset($resolved['path'])) {
            return new StreamResponse($resolved['path'], Http::STATUS_OK, $headers);
        }

        if (isset($resolved['stream']) && is_resource($resolved['stream'])) {
            return new StreamResponse($resolved['stream'], Http::STATUS_OK, $headers);
        }

        if (isset($resolved['file'])) {
            try {
                $stream = $resolved['file']->read();
            } catch (\Throwable $e) {
                $this->logger->error('Failed to read font file from appdata', [
                    'app' => Application::APP_ID,
                    'file' => $name,
                    'exception' => $e,
                ]);
                return new DataDisplayResponse('', Http::STATUS_INTERNAL_SERVER_ERROR, [
                    'Cache-Control' => 'no-store',
                ]);
            }
            if (!is_resource($stream)) {
                return new DataDisplayResponse('', Http::STATUS_INTERNAL_SERVER_ERROR, [
                    'Cache-Control' => 'no-store',
                ]);
            }
            return new StreamResponse($stream, Http::STATUS_OK, $headers);
        }

        return new DataDisplayResponse('', Http::STATUS_NOT_FOUND, [
            'Cache-Control' => 'no-store',
        ]);
    }

    /**
     * Pair Trunk JS glue and WASM binaries deterministically via asset-manifest.json,
     * failing closed if a manifest-less folder contains ambiguous multiples.
     *
     * @return array{0: bool, 1: string, 2: string, 3: string}
     */
    private function resolveWasmBundle(string $wasmDir): array {
        $manifestPath = $wasmDir . '/asset-manifest.json';
        if (is_file($manifestPath)) {
            $raw = file_get_contents($manifestPath);
            $manifest = $raw === false ? null : json_decode($raw, true);
            if (is_array($manifest)) {
                $js = $manifest['js'] ?? '';
                $wasm = $manifest['wasm'] ?? '';
                $workerVer = $manifest['workerVersion'] ?? '';
                $validJs = is_string($js) && preg_match('/^OpenCADStudio-[0-9a-f]+\.js$/', $js) === 1;
                $validWasm = is_string($wasm) && preg_match('/^OpenCADStudio-[0-9a-f]+_bg\.wasm$/', $wasm) === 1;
                if ($validJs && $validWasm && is_file($wasmDir . '/' . $js) && is_file($wasmDir . '/' . $wasm)) {
                    $safeWorkerVer = (is_string($workerVer) && preg_match('/^[0-9a-f]+$/i', $workerVer) === 1)
                        ? $workerVer
                        : '';
                    return [false, $js, $wasm, $safeWorkerVer];
                }
            }
            return [true, '', '', ''];
        }

        $jsMatches = glob($wasmDir . '/OpenCADStudio-*.js') ?: [];
        $wasmMatches = glob($wasmDir . '/OpenCADStudio-*_bg.wasm') ?: [];
        if (count($jsMatches) !== 1 || count($wasmMatches) !== 1) {
            return [true, '', '', ''];
        }

        $workerVer = is_file($wasmDir . '/ocs-parse-worker.js')
            ? substr(md5((string)@filemtime($wasmDir . '/ocs-parse-worker.js')), 0, 8)
            : '';
        return [false, basename($jsMatches[0]), basename($wasmMatches[0]), $workerVer];
    }
}
