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
    /**
     * Resolve a catalog-allowlisted font for serving.
     * When $verifyAndStreamAppData is false (used for If-None-Match 304 checks), avoids
     * reading appdata body bytes while still verifying existence and byte length.
     * When true, reads appdata bytes in a single pass into a SHA-256-verified stream
     * (never double-reading object storage and immune to 1-second mtime/ETag collisions).
     *
     * @return array{source: string, path?: string, file?: ISimpleFile, stream?: resource, size: int, sha256: string}|null
     */
    public function resolveFontForServing(string $fileName, bool $verifyAndStreamAppData = true): ?array {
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
                if (!$verifyAndStreamAppData) {
                    return [
                        'source' => 'appdata',
                        'file' => $simpleFile,
                        'size' => $actualSize,
                        'sha256' => $entry['sha256'],
                    ];
                }
                $verifiedStream = $this->openVerifiedSimpleFileStream($simpleFile, $entry['size'], $entry['sha256']);
                if ($verifiedStream === null) {
                    $this->logger->warning('Ignoring corrupted or hash-mismatched appdata font file', [
                        'app' => Application::APP_ID,
                        'file' => $fileName,
                        'expectedSha256' => $entry['sha256'],
                    ]);
                    return null;
                }
                return [
                    'source' => 'appdata',
                    'file' => $simpleFile,
                    'stream' => $verifiedStream,
                    'size' => $actualSize,
                    'sha256' => $entry['sha256'],
                ];
            } catch (NotFoundException) {
                return null;
            }
        }

        return null;
    }

    /**
     * Single-pass read of an appdata font into a 2 MiB-capped php://temp stream while
     * verifying exact byte length and SHA-256 digest (prevents double-reading S3/object storage).
     *
     * @return resource|null
     */
    private function openVerifiedSimpleFileStream(ISimpleFile $simpleFile, int $expectedSize, string $expectedSha) {
        $src = null;
        $buf = null;
        try {
            $src = $simpleFile->read();
            if (!is_resource($src)) {
                return null;
            }
            $buf = fopen('php://temp/maxmemory:2097152', 'w+b');
            if (!is_resource($buf)) {
                return null;
            }
            $ctx = hash_init('sha256');
            $total = 0;
            while (!feof($src)) {
                $chunk = fread($src, 65536);
                if ($chunk === false) {
                    @fclose($buf);
                    return null;
                }
                $len = strlen($chunk);
                if ($len === 0) {
                    continue;
                }
                $total += $len;
                if ($total > $expectedSize) {
                    @fclose($buf);
                    return null;
                }
                hash_update($ctx, $chunk);
                $written = fwrite($buf, $chunk);
                if ($written !== $len) {
                    @fclose($buf);
                    return null;
                }
            }
            if ($total !== $expectedSize) {
                @fclose($buf);
                return null;
            }
            $actualSha = strtolower(hash_final($ctx));
            if (!hash_equals($expectedSha, $actualSha)) {
                @fclose($buf);
                return null;
            }
            rewind($buf);
            return $buf;
        } catch (\Throwable) {
            if (is_resource($buf)) {
                @fclose($buf);
            }
            return null;
        } finally {
            if (is_resource($src)) {
                @fclose($src);
            }
        }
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
        $this->assertHostAllowed($host, $allowLocal);

        return rtrim($trimmed, '/') . '/';
    }

    /**
     * Validate an IP literal or DNS hostname against metadata/link-local/unspecified blocks
     * (always enforced) and private/loopback/reserved ranges (enforced unless allow_local_remote_servers).
     *
     * @return list<string> Resolved IP addresses (empty if hostname could not be resolved during config save)
     */
    private function assertHostAllowed(string $host, bool $allowLocal): array {
        $cleanHost = rtrim($host, '.');
        if ($cleanHost === '' || $cleanHost === 'metadata.google.internal' || $cleanHost === 'metadata.goog') {
            throw new \InvalidArgumentException(
                'Font source base URL must not target cloud metadata or unspecified hosts.'
            );
        }

        $ips = $this->resolveHostIps($cleanHost);
        foreach ($ips as $ip) {
            if ($this->isBlockedMetadataOrUnspecifiedIp($ip)) {
                throw new \InvalidArgumentException(
                    'Font source base URL must not target link-local or unspecified IP addresses.'
                );
            }
            if (!$allowLocal && $this->isPrivateOrReservedIp($ip)) {
                throw new \InvalidArgumentException(
                    'Font source base URL must target a public host unless allow_local_remote_servers is enabled.'
                );
            }
        }

        return $ips;
    }

    /**
     * @return list<string>
     */
    private function resolveHostIps(string $host): array {
        $stripped = $host;
        $zonePos = strpos($stripped, '%');
        if ($zonePos !== false) {
            $stripped = substr($stripped, 0, $zonePos);
        }
        if (@inet_pton($stripped) !== false) {
            return [$stripped];
        }

        $ips = [];
        $records = @dns_get_record($host, DNS_A | DNS_AAAA);
        if (is_array($records)) {
            foreach ($records as $record) {
                if (isset($record['ip']) && is_string($record['ip'])) {
                    $ips[$record['ip']] = true;
                }
                if (isset($record['ipv6']) && is_string($record['ipv6'])) {
                    $ips[$record['ipv6']] = true;
                }
            }
        }
        if ($ips === []) {
            $fallback = @gethostbynamel($host);
            if (is_array($fallback)) {
                foreach ($fallback as $ip) {
                    if (is_string($ip) && @inet_pton($ip) !== false) {
                        $ips[$ip] = true;
                    }
                }
            }
        }

        return array_keys($ips);
    }

    private function extractEmbeddedIpv4(string $bin16): ?string {
        // ::1 is IPv6 loopback, never IPv4-compatible 0.0.0.1.
        if ($bin16 === str_repeat("\x00", 15) . "\x01") {
            return null;
        }
        // IPv4-mapped (::ffff:a.b.c.d) or deprecated IPv4-compatible (::a.b.c.d)
        if (
            substr($bin16, 0, 10) === str_repeat("\x00", 10)
            && (substr($bin16, 10, 2) === "\xff\xff" || substr($bin16, 10, 2) === "\x00\x00")
        ) {
            return substr($bin16, 12, 4);
        }
        // NAT64 well-known prefix (64:ff9b::/96)
        if (substr($bin16, 0, 12) === "\x00\x64\xff\x9b" . str_repeat("\x00", 8)) {
            return substr($bin16, 12, 4);
        }
        // 6to4 (2002::/16 embeds IPv4 in bytes 2..5)
        if (substr($bin16, 0, 2) === "\x20\x02") {
            return substr($bin16, 2, 4);
        }
        return null;
    }

    private function isPrivateOrReservedIp(string $ip): bool {
        if ($this->isBlockedMetadataOrUnspecifiedIp($ip)) {
            return true;
        }
        $zonePos = strpos($ip, '%');
        if ($zonePos !== false) {
            $ip = substr($ip, 0, $zonePos);
        }
        $bin = @inet_pton($ip);
        if ($bin === false) {
            return true;
        }
        $normalized = $ip;
        if (strlen($bin) === 16) {
            $embeddedV4 = $this->extractEmbeddedIpv4($bin);
            if ($embeddedV4 !== null) {
                $mapped = @inet_ntop($embeddedV4);
                if (is_string($mapped)) {
                    $normalized = $mapped;
                }
            }
        }
        return filter_var(
            $normalized,
            FILTER_VALIDATE_IP,
            FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE
        ) === false;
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
            // ::1 is IPv6 loopback (allowed when allow_local_remote_servers=true; blocked by isPrivateOrReservedIp otherwise).
            if ($bin === str_repeat("\x00", 15) . "\x01") {
                return false;
            }
            // fe80::/10 link-local (including Azure/AWS/GCP IPv6 metadata / link-local)
            if (ord($bin[0]) === 0xFE && (ord($bin[1]) & 0xC0) === 0x80) {
                return true;
            }
            $embeddedV4 = $this->extractEmbeddedIpv4($bin);
            if ($embeddedV4 !== null) {
                $bin = $embeddedV4;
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
     * Download, verify (size + font header + SHA-256), and commit all fonts in a pack into IAppData
     * (with best-effort rollback of newly created files if a multi-font commit fails partway).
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

        $allowLocal = $this->systemConfig->getSystemValueBool('allow_local_remote_servers', false);
        $baseParts = parse_url($baseUrl);
        $baseHost = strtolower(trim((string)($baseParts['host'] ?? ''), '[]'));
        $baseScheme = strtolower((string)($baseParts['scheme'] ?? 'https'));
        $basePort = isset($baseParts['port'])
            ? (int)$baseParts['port']
            : ($baseScheme === 'http' ? 80 : 443);

        $curlOptions = [];
        $hasProxy = trim($this->systemConfig->getSystemValueString('proxy', '')) !== '';
        try {
            $resolvedIps = $this->assertHostAllowed($baseHost, $allowLocal);
        } catch (\InvalidArgumentException $e) {
            throw new FontPackException(
                $e->getMessage(),
                'invalid_base_url',
                Http::STATUS_BAD_REQUEST,
                $e
            );
        }
        // Pin validated DNS answers for non-IP hostnames (when no proxy is configured) to prevent DNS rebinding.
        if (!$hasProxy && @inet_pton($baseHost) === false) {
            if ($resolvedIps === []) {
                throw new FontPackException(
                    "Could not resolve font source host '{$baseHost}'.",
                    'download_failed',
                    Http::STATUS_BAD_GATEWAY
                );
            }
            if (defined('CURLOPT_RESOLVE')) {
                $curlOptions[\CURLOPT_RESOLVE] = [
                    sprintf('%s:%d:%s', $baseHost, $basePort, implode(',', $resolvedIps)),
                ];
            }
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
                    $perRequestCurl = $curlOptions;
                    if (defined('CURLOPT_MAXFILESIZE_LARGE')) {
                        $perRequestCurl[\CURLOPT_MAXFILESIZE_LARGE] = $expectedSize;
                    } elseif (defined('CURLOPT_MAXFILESIZE')) {
                        $perRequestCurl[\CURLOPT_MAXFILESIZE] = $expectedSize;
                    }
                    if (defined('CURLOPT_NOPROGRESS') && defined('CURLOPT_PROGRESSFUNCTION')) {
                        $perRequestCurl[\CURLOPT_NOPROGRESS] = false;
                        $perRequestCurl[\CURLOPT_PROGRESSFUNCTION] = static function (
                            $resource,
                            $downloadTotal,
                            $downloadedBytes
                        ) use (
                            $fileName,
                            $expectedSize,
                            &$abortCode,
                            &$abortMessage,
                            &$abortStatus
                        ): int {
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
                                // Returning non-zero immediately aborts libcurl transfer (CURLE_ABORTED_BY_CALLBACK).
                                return 1;
                            }
                            return 0;
                        };
                    }

                    $requestOptions = [
                        'sink' => $tmpPath,
                        'timeout' => 90,
                        'connect_timeout' => 15,
                        'allow_redirects' => false,
                        'headers' => [
                            // Request uncompressed bytes so Content-Length and byte caps match the raw .ttf size.
                            'Accept-Encoding' => 'identity',
                        ],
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
                    ];
                    if ($perRequestCurl !== []) {
                        $requestOptions['curl'] = $perRequestCurl;
                    }
                    $response = $client->get($url, $requestOptions);
                } catch (\Throwable $e) {
                    if ($abortCode !== null) {
                        throw new FontPackException(
                            (string)$abortMessage,
                            $abortCode,
                            $abortStatus,
                            $e
                        );
                    }
                    if (str_contains($e->getMessage(), 'cURL error 63')) {
                        throw new FontPackException(
                            sprintf(
                                'Download exceeded expected size for %s (expected %d bytes).',
                                $fileName,
                                $expectedSize
                            ),
                            'size_mismatch',
                            Http::STATUS_UNPROCESSABLE_ENTITY,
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
            /** @var list<string> $newlyCreated */
            $newlyCreated = [];
            try {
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
                            $newlyCreated[] = $verified['fileName'];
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
            } catch (\Throwable $commitError) {
                foreach ($newlyCreated as $createdName) {
                    try {
                        if ($folder->fileExists($createdName)) {
                            $folder->getFile($createdName)->delete();
                        }
                    } catch (\Throwable) {
                        // Best-effort rollback of partial multi-font commit
                    }
                }
                throw $commitError;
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
