<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Settings;

use OCA\OpenCadStudio\AppInfo\Application;
use OCA\OpenCadStudio\Service\FontPackException;
use OCA\OpenCadStudio\Service\FontPackService;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IAppConfig;
use OCP\IURLGenerator;
use OCP\Settings\ISettings;
use OCP\Util;

class Admin implements ISettings {
    private const DEFAULT_LARGE_FILE_WARN_BYTES = 20_971_520;

    public function __construct(
        private FontPackService $fontPackService,
        private IAppConfig $appConfig,
        private IURLGenerator $urlGenerator,
    ) {
    }

    public function getForm(): TemplateResponse {
        Util::addScript(Application::APP_ID, 'admin-settings');
        Util::addStyle(Application::APP_ID, 'admin-settings');

        $manifestPath = __DIR__ . '/../../public/wasm/asset-manifest.json';
        $manifestRaw = is_file($manifestPath) ? file_get_contents($manifestPath) : false;
        $manifest = is_string($manifestRaw) ? json_decode($manifestRaw, true) : null;
        if (!is_array($manifest)) {
            $manifest = [];
        }

        $warnBytes = self::DEFAULT_LARGE_FILE_WARN_BYTES;
        try {
            $valType = $this->appConfig->getValueType(Application::APP_ID, 'large_file_warn_bytes');
            if ($valType === IAppConfig::VALUE_INT) {
                $rawWarn = (string)$this->appConfig->getValueInt(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    self::DEFAULT_LARGE_FILE_WARN_BYTES
                );
            } elseif ($valType === IAppConfig::VALUE_FLOAT) {
                $rawWarn = (string)(int)round($this->appConfig->getValueFloat(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    (float)self::DEFAULT_LARGE_FILE_WARN_BYTES
                ));
            } else {
                $rawWarn = trim($this->appConfig->getValueString(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    (string)self::DEFAULT_LARGE_FILE_WARN_BYTES
                ));
            }
            if (is_numeric($rawWarn) && (int)$rawWarn >= 0) {
                $warnBytes = (int)$rawWarn;
            }
        } catch (\Throwable) {
            $warnBytes = self::DEFAULT_LARGE_FILE_WARN_BYTES;
        }

        try {
            $fontPacksState = $this->fontPackService->listPacks();
        } catch (FontPackException $e) {
            $fontPacksState = [
                'bundled' => [],
                'packs' => [],
                'summary' => [
                    'installedPackCount' => 0,
                    'totalPackCount' => count(FontPackService::PACK_DEFINITIONS),
                    'appdataBytes' => 0,
                ],
                'defaultBaseUrl' => '',
                'customBaseUrl' => $this->fontPackService->getCustomBaseUrl(),
                'ocsRef' => '',
                'ocsCommit' => '',
                'catalogError' => $e->getMessage(),
            ];
        }
        $subMib = ($warnBytes > 0 && $warnBytes < 1048576);
        $displayMib = $subMib ? 1 : (int)round($warnBytes / 1048576);
        $initialData = [
            'engine' => [
                'ocsRef' => (string)($manifest['ocsRef'] ?? $fontPacksState['ocsRef'] ?? ''),
                'ocsCommit' => (string)($manifest['ocsCommit'] ?? $fontPacksState['ocsCommit'] ?? ''),
                'optLevel' => (string)($manifest['optLevel'] ?? ''),
                'lto' => (string)($manifest['lto'] ?? ''),
                'workerVersion' => (string)($manifest['workerVersion'] ?? ''),
            ],
            'config' => [
                'largeFileWarnBytes' => $warnBytes,
                'largeFileWarnMib' => $displayMib,
                'largeFileWarnSubMib' => $subMib,
                'fontSourceBaseUrl' => (string)$fontPacksState['customBaseUrl'],
                'defaultBaseUrl' => (string)$fontPacksState['defaultBaseUrl'],
            ],
            'fontState' => $fontPacksState,
        ];

        $routes = [
            'listUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.settings.listfontpacks'),
            'installUrlTemplate' => $this->urlGenerator->linkToRoute(
                Application::APP_ID . '.settings.installfontpack',
                ['packId' => '__OCS_PACK__']
            ),
            'removeUrlTemplate' => $this->urlGenerator->linkToRoute(
                Application::APP_ID . '.settings.removefontpack',
                ['packId' => '__OCS_PACK__']
            ),
            'saveConfigUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.settings.saveconfig'),
        ];

        return new TemplateResponse(
            Application::APP_ID,
            'settings/admin',
            [
                'initialDataJson' => (string)json_encode($initialData, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_HEX_AMP),
                'routesJson' => (string)json_encode($routes, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_HEX_AMP),
            ],
            TemplateResponse::RENDER_AS_BLANK
        );
    }

    public function getSection(): string {
        return Application::APP_ID;
    }

    public function getPriority(): int {
        return 10;
    }
}
