<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Controller;

use OCA\OpenCadStudio\AppInfo\Application;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\EmptyContentSecurityPolicy;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\Constants;
use OCP\Files\File;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;
use OCP\Util;

class EditorController extends Controller {
    private const ALLOWED_META_FILES = [
        'locale-labels.json',
        'discussions.json',
        'videos.json',
    ];

    private const ALLOWED_EXTENSIONS = ['dwg', 'dxf'];

    public function __construct(
        IRequest $request,
        private IRootFolder $rootFolder,
        private IUserSession $userSession,
        private IURLGenerator $urlGenerator,
    ) {
        parent::__construct(Application::APP_ID, $request);
    }

    /**
     * Outer Nextcloud page hosting WebDAV integration and the isolated editor iframe.
     *
     * @NoAdminRequired
     * @NoCSRFRequired
     */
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

        $userFolder = $this->rootFolder->getUserFolder($user->getUID());
        try {
            $nodes = $userFolder->getById($fileId);
        } catch (NotFoundException) {
            $nodes = [];
        }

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

        $ext = strtolower(pathinfo($file->getName(), PATHINFO_EXTENSION));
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

        Util::addScript(Application::APP_ID, 'editor-host');

        $frameParams = ['embed' => '1'];
        if ($this->request->getParam('disableWebgl2') === '1') {
            $frameParams['disableWebgl2'] = '1';
        }

        $response = new TemplateResponse(
            Application::APP_ID,
            'editor',
            [
                'fileId' => $fileId,
                'fileName' => $file->getName(),
                'relativePath' => $relativePath,
                'userId' => $user->getUID(),
                'canWrite' => $canWrite,
                'viewOnly' => true,
                'frameUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.editor.frame', $frameParams),
                'backToFilesUrl' => $backToFilesUrl,
            ],
            'user'
        );
        $response->setContentSecurityPolicy($outerCsp);
        return $response;
    }

    /**
     * Isolated iframe endpoint mounting the Open CAD Studio WASM canvas.
     * Scopes 'wasm-unsafe-eval' and blob worker rules strictly to this frame.
     *
     * @NoAdminRequired
     * @NoCSRFRequired
     */
    public function frame(): TemplateResponse {
        $wasmDir = __DIR__ . '/../../public/wasm';
        $jsMatches = glob($wasmDir . '/OpenCADStudio-*.js') ?: [];
        $wasmMatches = glob($wasmDir . '/OpenCADStudio-*_bg.wasm') ?: [];
        sort($jsMatches);
        sort($wasmMatches);

        $bundleMissing = ($jsMatches === [] || $wasmMatches === []);
        $wasmJsUrl = $bundleMissing
            ? ''
            : $this->urlGenerator->linkTo(Application::APP_ID, 'public/wasm/' . basename($jsMatches[0]));
        $wasmBgUrl = $bundleMissing
            ? ''
            : $this->urlGenerator->linkTo(Application::APP_ID, 'public/wasm/' . basename($wasmMatches[0]));
        $wasmBaseUrl = $bundleMissing ? '' : rtrim(dirname($wasmJsUrl), '/') . '/';
        $logoUrl = is_file($wasmDir . '/logo.svg')
            ? $this->urlGenerator->linkTo(Application::APP_ID, 'public/wasm/logo.svg')
            : '';

        $appRoot = __DIR__ . '/../..';
        $cssVer = substr(md5((string)@filemtime($appRoot . '/css/frame.css')), 0, 8);
        $bootVer = substr(md5((string)@filemtime($appRoot . '/js/frame-boot.js')), 0, 8);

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
                'logoUrl' => $logoUrl,
                'metaUrlTemplate' => $this->urlGenerator->linkToRoute(
                    Application::APP_ID . '.editor.meta',
                    ['name' => '__OCS_META__']
                ),
            ],
            TemplateResponse::RENDER_AS_BLANK
        );

        $csp = new EmptyContentSecurityPolicy();
        $csp->addAllowedScriptDomain("'self'");
        $csp->allowEvalWasm(true);
        $csp->addAllowedConnectDomain("'self'");
        $csp->addAllowedWorkerSrcDomain("'self'");
        $csp->addAllowedWorkerSrcDomain('blob:');
        $csp->addAllowedChildSrcDomain("'self'");
        $csp->addAllowedChildSrcDomain('blob:');
        $csp->addAllowedStyleDomain("'self'");
        $csp->allowInlineStyle(true);
        $csp->addAllowedImageDomain("'self'");
        $csp->addAllowedImageDomain('data:');
        $csp->addAllowedImageDomain('blob:');
        $csp->addAllowedFontDomain("'self'");
        $csp->addAllowedFontDomain('data:');
        $csp->addAllowedFrameAncestorDomain("'self'");

        $response->setContentSecurityPolicy($csp);
        return $response;
    }

    /**
     * Serve bundled JSON metadata assets required by Open CAD Studio WASM.
     *
     * @NoAdminRequired
     * @NoCSRFRequired
     */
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
}
