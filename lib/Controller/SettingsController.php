<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Controller;

use OCA\OpenCadStudio\AppInfo\Application;
use OCA\OpenCadStudio\Service\FontPackException;
use OCA\OpenCadStudio\Service\FontPackService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\JSONResponse;
use OCP\Exceptions\AppConfigTypeConflictException;
use OCP\IAppConfig;
use OCP\IRequest;
use Psr\Log\LoggerInterface;

class SettingsController extends Controller {
    public function __construct(
        IRequest $request,
        private FontPackService $fontPackService,
        private IAppConfig $appConfig,
        private LoggerInterface $logger,
    ) {
        parent::__construct(Application::APP_ID, $request);
    }

    #[NoCSRFRequired]
    public function listFontPacks(): JSONResponse {
        try {
            return new JSONResponse($this->fontPackService->listPacks(), Http::STATUS_OK);
        } catch (FontPackException $e) {
            return new JSONResponse([
                'error' => $e->getMessage(),
                'errorCode' => $e->getErrorCode(),
            ], $e->getHttpStatus());
        }
    }

    public function installFontPack(string $packId): JSONResponse {
        try {
            return new JSONResponse($this->fontPackService->installPack($packId), Http::STATUS_OK);
        } catch (FontPackException $e) {
            return new JSONResponse([
                'error' => $e->getMessage(),
                'errorCode' => $e->getErrorCode(),
            ], $e->getHttpStatus());
        } catch (\Throwable $e) {
            $this->logger->error('Unexpected error installing font pack', [
                'app' => Application::APP_ID,
                'packId' => $packId,
                'exception' => $e,
            ]);
            return new JSONResponse([
                'error' => 'Unexpected error while installing font pack.',
                'errorCode' => 'unexpected_error',
            ], Http::STATUS_INTERNAL_SERVER_ERROR);
        }
    }

    public function removeFontPack(string $packId): JSONResponse {
        try {
            return new JSONResponse($this->fontPackService->removePack($packId), Http::STATUS_OK);
        } catch (FontPackException $e) {
            return new JSONResponse([
                'error' => $e->getMessage(),
                'errorCode' => $e->getErrorCode(),
            ], $e->getHttpStatus());
        } catch (\Throwable $e) {
            $this->logger->error('Unexpected error removing font pack', [
                'app' => Application::APP_ID,
                'packId' => $packId,
                'exception' => $e,
            ]);
            return new JSONResponse([
                'error' => 'Unexpected error while removing font pack.',
                'errorCode' => 'unexpected_error',
            ], Http::STATUS_INTERNAL_SERVER_ERROR);
        }
    }

    public function saveConfig(): JSONResponse {
        $rawMib = $this->request->getParam('largeFileWarnMib');
        $keepExistingWarnBytes = ($rawMib === null);
        $warnMib = 0;
        if (!$keepExistingWarnBytes) {
            if (is_int($rawMib)) {
                $warnMib = $rawMib;
            } elseif (is_string($rawMib) && preg_match('/^\d+$/', trim($rawMib)) === 1) {
                $warnMib = (int)trim($rawMib);
            } else {
                return new JSONResponse([
                    'error' => 'Large drawing warning threshold must be a whole number of MiB (0–2048).',
                ], Http::STATUS_BAD_REQUEST);
            }

            if ($warnMib < 0 || $warnMib > 2048) {
                return new JSONResponse([
                    'error' => 'Large drawing warning threshold must be between 0 and 2048 MiB.',
                ], Http::STATUS_BAD_REQUEST);
            }
        }

        $rawBaseUrl = $this->request->getParam('fontSourceBaseUrl', '');
        if ($rawBaseUrl === null) {
            $rawBaseUrl = '';
        }
        if (!is_string($rawBaseUrl)) {
            return new JSONResponse([
                'error' => 'Font source base URL must be a string.',
            ], Http::STATUS_BAD_REQUEST);
        }

        $trimmedUrl = trim($rawBaseUrl);
        if ($trimmedUrl === '') {
            $this->appConfig->deleteKey(Application::APP_ID, FontPackService::CONFIG_FONT_SOURCE_BASE_URL);
            $savedBaseUrl = '';
        } else {
            try {
                $savedBaseUrl = $this->fontPackService->validateBaseUrl($trimmedUrl);
            } catch (\InvalidArgumentException $e) {
                return new JSONResponse([
                    'error' => $e->getMessage(),
                ], Http::STATUS_BAD_REQUEST);
            }
            $this->writeStringConfig(FontPackService::CONFIG_FONT_SOURCE_BASE_URL, $savedBaseUrl);
        }

        if ($keepExistingWarnBytes) {
            $warnBytes = $this->readStoredWarnBytes();
            $warnMib = ($warnBytes > 0 && $warnBytes < 1048576) ? 1 : (int)round($warnBytes / 1048576);
        } else {
            $warnBytes = $warnMib * 1048576;
            $this->writeIntConfig('large_file_warn_bytes', $warnBytes);
        }

        $defaultBaseUrl = '';
        try {
            $defaultBaseUrl = $this->fontPackService->getDefaultBaseUrl();
        } catch (FontPackException) {
            $defaultBaseUrl = '';
        }

        return new JSONResponse([
            'ok' => true,
            'largeFileWarnBytes' => $warnBytes,
            'largeFileWarnMib' => $warnMib,
            'largeFileWarnSubMib' => ($warnBytes > 0 && $warnBytes < 1048576),
            'fontSourceBaseUrl' => $savedBaseUrl,
            'defaultBaseUrl' => $defaultBaseUrl,
        ], Http::STATUS_OK);
    }

    private function writeIntConfig(string $key, int $value): void {
        try {
            $this->appConfig->setValueInt(Application::APP_ID, $key, $value);
        } catch (AppConfigTypeConflictException) {
            $this->appConfig->deleteKey(Application::APP_ID, $key);
            $this->appConfig->setValueInt(Application::APP_ID, $key, $value);
        }
    }

    private function writeStringConfig(string $key, string $value): void {
        try {
            $this->appConfig->setValueString(Application::APP_ID, $key, $value);
        } catch (AppConfigTypeConflictException) {
            $this->appConfig->deleteKey(Application::APP_ID, $key);
            $this->appConfig->setValueString(Application::APP_ID, $key, $value);
        }
    }

    private function readStoredWarnBytes(): int {
        $default = 20_971_520;
        try {
            $valType = $this->appConfig->getValueType(Application::APP_ID, 'large_file_warn_bytes');
            if ($valType === IAppConfig::VALUE_INT) {
                $rawWarn = (string)$this->appConfig->getValueInt(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    $default
                );
            } elseif ($valType === IAppConfig::VALUE_FLOAT) {
                $rawWarn = (string)(int)round($this->appConfig->getValueFloat(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    (float)$default
                ));
            } else {
                $rawWarn = trim($this->appConfig->getValueString(
                    Application::APP_ID,
                    'large_file_warn_bytes',
                    (string)$default
                ));
            }
            if (is_numeric($rawWarn) && (int)$rawWarn >= 0) {
                return (int)$rawWarn;
            }
        } catch (\Throwable) {
            // fall back to default
        }
        return $default;
    }
}
