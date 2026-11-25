<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Service;

use OCA\OpenCadStudio\AppInfo\Application;
use OCP\AppFramework\Http;
use OCP\Files\IAppData;
use OCP\Files\NotFoundException;
use OCP\Files\SimpleFS\ISimpleFile;
use OCP\Files\SimpleFS\ISimpleFolder;
use OCP\Http\Client\IClientService;
use OCP\IAppConfig;
use OCP\IConfig;
use Psr\Log\LoggerInterface;

class FontPackService {
    public const APP_DATA_FONTS_FOLDER = 'fonts';
    public const CONFIG_FONT_SOURCE_BASE_URL = 'font_source_base_url';

    /**
     * @var array<string, array{name: string, description: string, category: string, stems: list<string>}>
     */
    public const PACK_DEFINITIONS = [
        'cyrillic' => [
            'name' => 'Cyrillic',
            'description' => 'Russian, Bulgarian, Ukrainian, Serbian',
            'category' => 'non_cjk',
            'stems' => ['cyrillic'],
        ],
        'arabic' => [
            'name' => 'Arabic',
            'description' => 'Arabic, Persian, Urdu',
            'category' => 'non_cjk',
            'stems' => ['arabic'],
        ],
        'hebrew' => [
            'name' => 'Hebrew',
            'description' => 'Hebrew',
            'category' => 'non_cjk',
            'stems' => ['hebrew'],
        ],
        'devanagari' => [
            'name' => 'Devanagari',
            'description' => 'Hindi, Marathi, Nepali',
            'category' => 'non_cjk',
            'stems' => ['devanagari'],
        ],
        'southeast_asia' => [
            'name' => 'Thai & Lao',
            'description' => 'Thai and Lao scripts',
            'category' => 'non_cjk',
            'stems' => ['thai', 'lao'],
        ],
        'caucasus' => [
            'name' => 'Armenian & Georgian',
            'description' => 'Armenian and Georgian scripts',
            'category' => 'non_cjk',
            'stems' => ['armenian', 'georgian'],
        ],
        'korean' => [
            'name' => 'Korean (CJK)',
            'description' => 'Hangul and Korean CAD annotations',
            'category' => 'cjk',
            'stems' => ['korean'],
        ],
        'chinese_simplified' => [
            'name' => 'Chinese — Simplified (CJK)',
            'description' => 'Simplified Chinese (zh-CN)',
            'category' => 'cjk',
            'stems' => ['chinese'],
        ],
        'chinese_traditional' => [
            'name' => 'Chinese — Traditional (CJK)',
            'description' => 'Traditional Chinese (zh-TW / zh-HK)',
            'category' => 'cjk',
            'stems' => ['traditional_chinese'],
        ],
        'japanese' => [
            'name' => 'Japanese (CJK)',
            'description' => 'Kanji, Hiragana, Katakana (ja-JP)',
            'category' => 'cjk',
            'stems' => ['japanese'],
        ],
    ];

    private const VALID_FONT_HEADERS = [
        "\x00\x01\x00\x00",
        'OTTO',
        'ttcf',
        'true',
    ];

    /** @var array<string, mixed>|null */
    private ?array $catalogCache = null;

    public function __construct(
        private IAppData $appData,
        private IClientService $clientService,
        private IAppConfig $appConfig,
        private IConfig $systemConfig,
        private LoggerInterface $logger,
    ) {
    }

    public function getCatalogVersion(): string {
        $catalogPath = __DIR__ . '/../../public/wasm/font-catalog.json';
        if (!is_file($catalogPath)) {
            return '';
        }
        $hash = @hash_file('sha256', $catalogPath);
        return is_string($hash) ? substr($hash, 0, 12) : '';
    }

    /**
     * @return array<string, mixed>
     */
    public function getCatalog(): array {
        if ($this->catalogCache !== null) {
            return $this->catalogCache;
        }

        $catalogPath = __DIR__ . '/../../public/wasm/font-catalog.json';
        if (!is_file($catalogPath)) {
            throw new FontPackException(
                'Bundled font catalog metadata is missing.',
                'catalog_missing',
                Http::STATUS_INTERNAL_SERVER_ERROR
            );
        }

        $raw = file_get_contents($catalogPath);
        $decoded = $raw === false ? null : json_decode($raw, true);
        if (
            !is_array($decoded)
            || ($decoded['schemaVersion'] ?? null) !== 1
            || !is_string($decoded['defaultBaseUrl'] ?? null)
            || !is_array($decoded['fonts'] ?? null)
        ) {
            throw new FontPackException(
                'Bundled font catalog metadata is invalid.',
                'catalog_invalid',
                Http::STATUS_INTERNAL_SERVER_ERROR
            );
        }

        foreach ($decoded['fonts'] as $stem => $entry) {
            if (
                !is_string($stem)
                || !is_array($entry)
                || !is_string($entry['file'] ?? null)
                || preg_match('/^[a-z0-9_]+\.ttf$/', $entry['file']) !== 1
                || !is_int($entry['size'] ?? null)
                || $entry['size'] <= 0
                || !is_string($entry['sha256'] ?? null)
                || preg_match('/^[0-9a-f]{64}$/', $entry['sha256']) !== 1
            ) {
                throw new FontPackException(
                    'Bundled font catalog contains an invalid font entry.',
                    'catalog_invalid',
                    Http::STATUS_INTERNAL_SERVER_ERROR
                );
            }
        }

        $this->catalogCache = $decoded;
        return $this->catalogCache;
    }

    /**
     * @return array{file: string, size: int, sha256: string, bundled: bool}|null
     */
    public function getFontEntryByFilename(string $fileName): ?array {
        if (preg_match('/^[a-z0-9_]+\.ttf$/', $fileName) !== 1) {
            return null;
        }
        $catalog = $this->getCatalog();
        $stem = substr($fileName, 0, -4);
        $entry = $catalog['fonts'][$stem] ?? null;
        if (!is_array($entry) || $entry['file'] !== $fileName) {
            return null;
        }
        return [
            'file' => $entry['file'],
            'size' => (int)$entry['size'],
            'sha256' => (string)$entry['sha256'],
            'bundled' => !empty($entry['bundled']),
        ];
    }

    /**
     * @return array{source: string, path?: string, file?: ISimpleFile, size: int, sha256: string}|null
     */
    public function resolveFontForServing(string $fileName): ?array {
        $entry = $this->getFontEntryByFilename($fileName);
        if ($entry === null) {
            return null;
        }

        $bundledPath = __DIR__ . '/../../public/wasm/fonts/' . $fileName;
        if (is_file($bundledPath)) {
            $bundledSize = @filesize($bundledPath);
            $bundledSha = $bundledSize === $entry['size']
                ? strtolower((string)@hash_file('sha256', $bundledPath))
                : '';
            if ($bundledSize === $entry['size'] && hash_equals($entry['sha256'], $bundledSha)) {
                return [
                    'source' => 'bundled',
                    'path' => $bundledPath,
                    'size' => $bundledSize,
                    'sha256' => $entry['sha256'],
                ];
            }
            $this->logger->warning('Ignoring corrupted or size-mismatched bundled font file', [
                'app' => Application::APP_ID,
                'file' => $fileName,
                'expectedSize' => $entry['size'],
                'actualSize' => is_int($bundledSize) ? $bundledSize : null,
            ]);
        }

        $folder = $this->getFontsFolderIfExists();
        if ($folder !== null && $folder->fileExists($fileName)) {
            try {
                $simpleFile = $folder->getFile($fileName);
                $actualSize = (int)$simpleFile->getSize();
                if ($actualSize !== $entry['size']) {
                    $this->logger->warning('Ignoring size-mismatched appdata font file', [
                        'app' => Application::APP_ID,
                        'file' => $fileName,
                        'expectedSize' => $entry['size'],
                        'actualSize' => $actualSize,
                    ]);
                    return null;
                }
                return [
                    'source' => 'appdata',
                    'file' => $simpleFile,
                    'size' => $actualSize,
                    'sha256' => $entry['sha256'],
                ];
            } catch (NotFoundException) {
                return null;
            }
        }

        return null;
    }

    public function getDefaultBaseUrl(): string {
        $catalog = $this->getCatalog();
        return rtrim((string)$catalog['defaultBaseUrl'], '/') . '/';
    }

    public function getCustomBaseUrl(): string {
        return trim($this->appConfig->getValueString(
            Application::APP_ID,
            self::CONFIG_FONT_SOURCE_BASE_URL,
            ''
        ));
    }

    public function getEffectiveBaseUrl(): string {
        $custom = $this->getCustomBaseUrl();
        if ($custom === '') {
            return $this->validateBaseUrl($this->getDefaultBaseUrl());
        }
        return $this->validateBaseUrl($custom);
    }

    public function validateBaseUrl(string $rawUrl): string {
        $trimmed = trim($rawUrl);
        if ($trimmed === '') {
            return $this->getDefaultBaseUrl();
        }
        if (preg_match('/[\s\x00-\x1f\x7f]/', $trimmed) === 1) {
            throw new \InvalidArgumentException('Font source base URL must not contain spaces or control characters.');
        }

        $parts = parse_url($trimmed);
        if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            throw new \InvalidArgumentException('Font source base URL must be an absolute URL.');
        }
        if (isset($parts['user']) || isset($parts['pass']) || isset($parts['query']) || isset($parts['fragment'])) {
            throw new \InvalidArgumentException('Font source base URL must not include credentials, query parameters, or fragments.');
        }

        $scheme = strtolower((string)$parts['scheme']);
        $allowLocal = $this->systemConfig->getSystemValueBool('allow_local_remote_servers', false);
        $allowedSchemes = $allowLocal ? ['https', 'http'] : ['https'];
        if (!in_array($scheme, $allowedSchemes, true)) {
            throw new \InvalidArgumentException('Font source base URL must use HTTPS.');
        }

        $host = strtolower(trim((string)$parts['host'], '[]'));
        if ($this->isBlockedMetadataOrUnspecifiedIp($host)) {
            throw new \InvalidArgumentException(
                'Font source base URL must not target link-local or unspecified IP addresses.'
            );
        }

        return rtrim($trimmed, '/') . '/';
    }

    private function isBlockedMetadataOrUnspecifiedIp(string $host): bool {
        $zonePos = strpos($host, '%');
        if ($zonePos !== false) {
            $host = substr($host, 0, $zonePos);
        }
        $bin = @inet_pton($host);
        if ($bin === false) {
            return false;
        }
        if (strlen($bin) === 16) {
            if ($bin === str_repeat("\x00", 16)) {
                return true;
            }
            // fe80::/10 link-local (including Azure/AWS/GCP IPv6 metadata / link-local)
            if (ord($bin[0]) === 0xFE && (ord($bin[1]) & 0xC0) === 0x80) {
                return true;
            }
            // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
            if (substr($bin, 0, 10) === str_repeat("\x00", 10) && (substr($bin, 10, 2) === "\xff\xff" || substr($bin, 10, 2) === "\x00\x00")) {
                $bin = substr($bin, 12, 4);
            } else {
                return false;
            }
        }
        if (strlen($bin) === 4) {
            $b0 = ord($bin[0]);
            $b1 = ord($bin[1]);
            return $b0 === 0 || ($b0 === 169 && $b1 === 254);
        }
        return false;
    }

    /**
     * @return array<string, mixed>
     */
    public function listPacks(): array {
        $catalog = $this->getCatalog();
        $fonts = $catalog['fonts'];
        $folder = $this->getFontsFolderIfExists();

        $bundled = [];
        foreach ($fonts as $stem => $entry) {
            $bundledPath = __DIR__ . '/../../public/wasm/fonts/' . $entry['file'];
            $expectedSize = (int)($entry['size']);
            if (is_file($bundledPath) && @filesize($bundledPath) === $expectedSize) {
                $bundled[] = [
                    'stem' => $stem,
                    'file' => $entry['file'],
                    'size' => $expectedSize,
                    'sha256' => (string)($entry['sha256']),
                ];
            }
        }

        $packs = [];
        $installedPackCount = 0;
        $appdataBytes = 0;

        foreach (self::PACK_DEFINITIONS as $packId => $def) {
            $packFiles = [];
            $totalSize = 0;
            $allInstalled = true;
            $allBundled = true;

            foreach ($def['stems'] as $stem) {
                $entry = $fonts[$stem] ?? null;
                if (!is_array($entry)) {
                    throw new FontPackException(
                        "Catalog is missing font '{$stem}' required by pack '{$packId}'.",
                        'catalog_invalid',
                        Http::STATUS_INTERNAL_SERVER_ERROR
                    );
                }

                $fileName = (string)$entry['file'];
                $expectedSize = (int)$entry['size'];
                $bundledPath = __DIR__ . '/../../public/wasm/fonts/' . $fileName;
                $isBundled = is_file($bundledPath) && @filesize($bundledPath) === $expectedSize;
                $inAppData = false;

                if (!$isBundled) {
                    $allBundled = false;
                    if ($folder !== null && $folder->fileExists($fileName)) {
                        try {
                            $fileNode = $folder->getFile($fileName);
                            if ((int)$fileNode->getSize() === $expectedSize) {
                                $inAppData = true;
                                $appdataBytes += $expectedSize;
                            }
                        } catch (NotFoundException) {
                            $inAppData = false;
                        }
                    }
                    if (!$inAppData) {
                        $allInstalled = false;
                    }
                }

                $totalSize += $expectedSize;
                $packFiles[] = [
                    'stem' => $stem,
                    'file' => $fileName,
                    'size' => $expectedSize,
                    'sha256' => (string)$entry['sha256'],
                    'bundled' => $isBundled,
                    'inAppData' => $inAppData,
                ];
            }

            if ($allInstalled && !$allBundled) {
                $installedPackCount++;
            }

            $packs[] = [
                'id' => $packId,
                'name' => $def['name'],
                'description' => $def['description'],
                'category' => $def['category'],
                'files' => $packFiles,
                'totalSize' => $totalSize,
                'bundled' => $allBundled,
                'installed' => $allInstalled,
            ];
        }

        return [
            'bundled' => $bundled,
            'packs' => $packs,
            'summary' => [
                'installedPackCount' => $installedPackCount,
                'totalPackCount' => count(self::PACK_DEFINITIONS),
                'appdataBytes' => $appdataBytes,
            ],
            'defaultBaseUrl' => $this->getDefaultBaseUrl(),
            'customBaseUrl' => $this->getCustomBaseUrl(),
            'ocsRef' => (string)($catalog['ocsRef'] ?? ''),
            'ocsCommit' => (string)($catalog['ocsCommit'] ?? ''),
        ];
    }

    /**
     * Download, verify (size + font header + SHA-256), and atomically commit all fonts in a pack into IAppData.
     *
     * @return array<string, mixed>
     */
    public function installPack(string $packId): array {
        $def = self::PACK_DEFINITIONS[$packId] ?? null;
        if ($def === null) {
            throw new FontPackException(
                "Unknown font pack '{$packId}'.",
                'unknown_pack',
                Http::STATUS_NOT_FOUND
            );
        }

        $catalog = $this->getCatalog();
        $fonts = $catalog['fonts'];

        try {
            $baseUrl = $this->getEffectiveBaseUrl();
        } catch (\InvalidArgumentException $e) {
            throw new FontPackException(
                $e->getMessage(),
                'invalid_base_url',
                Http::STATUS_BAD_REQUEST,
                $e
            );
        }

        $client = $this->clientService->newClient();

        /** @var list<array{fileName: string, tmpPath: string, size: int, sha256: string}> $verifiedFiles */
        $verifiedFiles = [];
        /** @var list<string> $tempPaths */
        $tempPaths = [];

        try {
            foreach ($def['stems'] as $stem) {
                $entry = $fonts[$stem] ?? null;
                if (!is_array($entry)) {
                    throw new FontPackException(
                        "Catalog is missing font '{$stem}'.",
                        'catalog_invalid',
                        Http::STATUS_INTERNAL_SERVER_ERROR
                    );
                }

                $fileName = (string)$entry['file'];
                $expectedSize = (int)$entry['size'];
                $expectedSha = (string)$entry['sha256'];
                $url = $baseUrl . rawurlencode($fileName);

                $tmpPath = tempnam(sys_get_temp_dir(), 'ocs-font-');
                if ($tmpPath === false) {
                    throw new FontPackException(
                        'Could not allocate temporary file for font download.',
                        'storage_failed',
                        Http::STATUS_INTERNAL_SERVER_ERROR
                    );
                }
                $tempPaths[] = $tmpPath;

                $abortCode = null;
                $abortMessage = null;
                $abortStatus = Http::STATUS_UNPROCESSABLE_ENTITY;

                try {
                    $response = $client->get($url, [
                        'sink' => $tmpPath,
                        'timeout' => 90,
                        'connect_timeout' => 15,
                        'allow_redirects' => false,
                        'on_headers' => static function ($headerResponse) use (
                            $fileName,
                            $expectedSize,
                            &$abortCode,
                            &$abortMessage,
                            &$abortStatus
                        ): void {
                            $code = $headerResponse->getStatusCode();
                            if ($code !== Http::STATUS_OK) {
                                $abortCode = 'download_failed';
                                $abortStatus = Http::STATUS_BAD_GATEWAY;
                                $abortMessage = "Font server returned HTTP {$code} for {$fileName}.";
                                throw new \RuntimeException($abortMessage);
                            }
                            $rawLength = trim($headerResponse->getHeaderLine('Content-Length'));
                            if ($rawLength !== '' && ctype_digit($rawLength)) {
                                $contentLength = (int)$rawLength;
                                if ($contentLength !== $expectedSize) {
                                    $abortCode = 'size_mismatch';
                                    $abortStatus = Http::STATUS_UNPROCESSABLE_ENTITY;
                                    $abortMessage = sprintf(
                                        'Byte size verification failed for %s (expected %d, got %d).',
                                        $fileName,
                                        $expectedSize,
                                        $contentLength
                                    );
                                    throw new \RuntimeException($abortMessage);
                                }
                            }
                        },
                        'progress' => static function ($downloadTotal, $downloadedBytes) use (
                            $fileName,
                            $expectedSize,
                            &$abortCode,
                            &$abortMessage,
                            &$abortStatus
                        ): void {
                            $total = (int)$downloadTotal;
                            $downloaded = (int)$downloadedBytes;
                            if (($total > 0 && $total > $expectedSize) || $downloaded > $expectedSize) {
                                $abortCode = 'size_mismatch';
                                $abortStatus = Http::STATUS_UNPROCESSABLE_ENTITY;
                                $abortMessage = sprintf(
                                    'Download exceeded expected size for %s (expected %d bytes).',
                                    $fileName,
                                    $expectedSize
                                );
                                throw new \RuntimeException($abortMessage);
                            }
                        },
                    ]);
                } catch (\Throwable $e) {
                    if ($abortCode !== null) {
                        throw new FontPackException(
                            (string)$abortMessage,
                            $abortCode,
                            $abortStatus,
                            $e
                        );
                    }
                    throw new FontPackException(
                        "Failed to download {$fileName}: {$e->getMessage()}",
                        'download_failed',
                        Http::STATUS_BAD_GATEWAY,
                        $e
                    );
                }

                $statusCode = $response->getStatusCode();
                if ($statusCode !== Http::STATUS_OK) {
                    throw new FontPackException(
                        "Font server returned HTTP {$statusCode} for {$fileName}.",
                        'download_failed',
                        Http::STATUS_BAD_GATEWAY
                    );
                }

                clearstatcache(true, $tmpPath);
                $actualSize = @filesize($tmpPath);
                if (!is_int($actualSize) || $actualSize !== $expectedSize) {
                    throw new FontPackException(
                        sprintf(
                            'Byte size verification failed for %s (expected %d, got %s).',
                            $fileName,
                            $expectedSize,
                            is_int($actualSize) ? (string)$actualSize : 'unknown'
                        ),
                        'size_mismatch',
                        Http::STATUS_UNPROCESSABLE_ENTITY
                    );
                }

                $header = '';
                $fh = @fopen($tmpPath, 'rb');
                if ($fh !== false) {
                    $read = fread($fh, 4);
                    $header = is_string($read) ? $read : '';
                    fclose($fh);
                }
                if (!in_array($header, self::VALID_FONT_HEADERS, true)) {
                    throw new FontPackException(
                        "Invalid TrueType/OpenType font header in {$fileName}.",
                        'invalid_font_header',
                        Http::STATUS_UNPROCESSABLE_ENTITY
                    );
                }

                $actualSha = strtolower((string)@hash_file('sha256', $tmpPath));
                if (!hash_equals($expectedSha, $actualSha)) {
                    throw new FontPackException(
                        "SHA-256 checksum verification failed for {$fileName}.",
                        'sha256_mismatch',
                        Http::STATUS_UNPROCESSABLE_ENTITY
                    );
                }

                $verifiedFiles[] = [
                    'fileName' => $fileName,
                    'tmpPath' => $tmpPath,
                    'size' => $actualSize,
                    'sha256' => $actualSha,
                ];
            }

            $folder = $this->getOrCreateFontsFolder();
            foreach ($verifiedFiles as $verified) {
                $stream = @fopen($verified['tmpPath'], 'rb');
                if ($stream === false) {
                    throw new FontPackException(
                        "Failed to open verified temp file for {$verified['fileName']}.",
                        'storage_failed',
                        Http::STATUS_INTERNAL_SERVER_ERROR
                    );
                }
                try {
                    if ($folder->fileExists($verified['fileName'])) {
                        $folder->getFile($verified['fileName'])->putContent($stream);
                    } else {
                        $folder->newFile($verified['fileName'], $stream);
                    }
                } catch (\Throwable $e) {
                    throw new FontPackException(
                        "Failed to store {$verified['fileName']} in Nextcloud appdata: {$e->getMessage()}",
                        'storage_failed',
                        Http::STATUS_INTERNAL_SERVER_ERROR,
                        $e
                    );
                } finally {
                    if (is_resource($stream)) {
                        fclose($stream);
                    }
                }
            }
        } finally {
            foreach ($tempPaths as $tmpPath) {
                if (is_file($tmpPath)) {
                    @unlink($tmpPath);
                }
            }
        }

        $this->logger->info('Installed verified Open CAD Studio font pack into appdata', [
            'app' => Application::APP_ID,
            'packId' => $packId,
            'files' => array_column($verifiedFiles, 'fileName'),
        ]);

        return $this->listPacks();
    }

    /**
     * Remove optional pack fonts from IAppData (never touches bundled fonts).
     *
     * @return array<string, mixed>
     */
    public function removePack(string $packId): array {
        $def = self::PACK_DEFINITIONS[$packId] ?? null;
        if ($def === null) {
            throw new FontPackException(
                "Unknown font pack '{$packId}'.",
                'unknown_pack',
                Http::STATUS_NOT_FOUND
            );
        }

        $catalog = $this->getCatalog();
        $fonts = $catalog['fonts'];
        $folder = $this->getFontsFolderIfExists();

        if ($folder !== null) {
            foreach ($def['stems'] as $stem) {
                $entry = $fonts[$stem] ?? null;
                if (!is_array($entry)) {
                    continue;
                }
                $fileName = (string)$entry['file'];
                if ($folder->fileExists($fileName)) {
                    try {
                        $folder->getFile($fileName)->delete();
                    } catch (NotFoundException) {
                        // Already gone
                    }
                }
            }
        }

        $this->logger->info('Removed Open CAD Studio font pack from appdata', [
            'app' => Application::APP_ID,
            'packId' => $packId,
        ]);

        return $this->listPacks();
    }

    private function getFontsFolderIfExists(): ?ISimpleFolder {
        try {
            return $this->appData->getFolder(self::APP_DATA_FONTS_FOLDER);
        } catch (NotFoundException) {
            return null;
        }
    }

    private function getOrCreateFontsFolder(): ISimpleFolder {
        try {
            return $this->appData->getFolder(self::APP_DATA_FONTS_FOLDER);
        } catch (NotFoundException) {
            try {
                return $this->appData->newFolder(self::APP_DATA_FONTS_FOLDER);
            } catch (\Throwable) {
                return $this->appData->getFolder(self::APP_DATA_FONTS_FOLDER);
            }
        }
    }
}
