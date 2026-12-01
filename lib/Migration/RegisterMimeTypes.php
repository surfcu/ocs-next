<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Migration;

use OCP\Migration\IOutput;
use OCP\Migration\IRepairStep;

class RegisterMimeTypes implements IRepairStep {
    private const MIME_MAPPINGS = [
        'dwg' => ['application/acad', 'image/vnd.dwg', 'application/dwg'],
        'dxf' => ['application/dxf', 'image/vnd.dxf'],
    ];

    private const MIME_ALIASES = [
        'application/acad' => 'x-office-drawing',
        'application/dwg' => 'x-office-drawing',
        'image/vnd.dwg' => 'x-office-drawing',
        'application/dxf' => 'x-office-drawing',
        'image/vnd.dxf' => 'x-office-drawing',
    ];

    public function getName(): string {
        return 'Register .dwg and .dxf MIME mappings and icon aliases for Open CAD Studio';
    }

    public function run(IOutput $output): void {
        $rawConfigDir = (property_exists(\OC::class, 'configDir') && is_string(\OC::$configDir) && \OC::$configDir !== '')
            ? \OC::$configDir
            : (\OC::$SERVERROOT . '/config');
        $configDir = rtrim($rawConfigDir, '/\\');
        $distPath = rtrim(\OC::$SERVERROOT, '/\\') . '/resources/config/mimetypemapping.dist.json';
        $distValid = true;
        $dist = [];
        if (is_file($distPath)) {
            $rawDist = @file_get_contents($distPath);
            $decodedDist = is_string($rawDist) ? json_decode($rawDist, true) : null;
            if (!is_string($rawDist) || !is_array($decodedDist) || json_last_error() !== JSON_ERROR_NONE) {
                $distValid = false;
                $output->warning(
                    'Skipping automatic update of mimetypemapping.json because '
                    . basename($distPath) . ' could not be read or parsed.'
                );
            } else {
                $dist = $decodedDist;
            }
        }

        if ($distValid) {
            $missingExts = [];
            foreach (self::MIME_MAPPINGS as $ext => $mimes) {
                if (!isset($dist[$ext])) {
                    $missingExts[$ext] = $mimes;
                }
            }

            if ($missingExts !== []) {
                $this->mergeJsonFile($configDir . '/mimetypemapping.json', $missingExts, $output);
            }
        }
        $this->mergeJsonFile($configDir . '/mimetypealiases.json', self::MIME_ALIASES, $output);
    }

    /**
     * @param array<string, mixed> $additions
     */
    private function mergeJsonFile(string $path, array $additions, IOutput $output): void {
        $lockPath = rtrim(sys_get_temp_dir(), '/\\') . '/ocs-mime-' . hash('sha256', $path) . '.lock';
        $lockHandle = @fopen($lockPath, 'c');
        if (is_resource($lockHandle)) {
            @flock($lockHandle, LOCK_EX);
        }
        try {
            $this->mergeJsonFileLocked($path, $additions, $output);
        } finally {
            if (is_resource($lockHandle)) {
                @flock($lockHandle, LOCK_UN);
                @fclose($lockHandle);
            }
        }
    }

    /**
     * @param array<string, mixed> $additions
     */
    private function mergeJsonFileLocked(string $path, array $additions, IOutput $output): void {
        $existing = [];
        if (is_file($path)) {
            $raw = file_get_contents($path);
            if ($raw === false) {
                $output->warning(
                    'Skipping automatic update of ' . basename($path)
                    . ' because the existing file could not be read; merge config/mimetypemapping.sample.json manually if needed.'
                );
                return;
            }
            if (trim($raw) !== '') {
                $decoded = json_decode($raw, true);
                if (!is_array($decoded) || json_last_error() !== JSON_ERROR_NONE) {
                    $output->warning(
                        'Skipping automatic update of ' . basename($path)
                        . ' because existing JSON could not be parsed (' . json_last_error_msg()
                        . '); merge config/mimetypemapping.sample.json manually.'
                    );
                    return;
                }
                $existing = $decoded;
            }
        }

        $changed = false;
        foreach ($additions as $key => $value) {
            if (!array_key_exists($key, $existing)) {
                $existing[$key] = $value;
                $changed = true;
            }
        }

        if (!$changed) {
            return;
        }

        $targetDir = dirname($path);
        $dirWritable = is_writable($targetDir);
        $fileExists = is_file($path);
        if (($fileExists && !is_writable($path) && !$dirWritable) || (!$fileExists && !$dirWritable)) {
            $output->info(
                'Skipping automatic write to ' . basename($path) . ' (config directory is read-only); '
                . 'merge config/mimetypemapping.sample.json manually if needed.'
            );
            return;
        }

        $encoded = json_encode($existing, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . PHP_EOL;
        $wroteAtomically = false;
        if ($dirWritable) {
            $tmpPath = $targetDir . '/.' . basename($path) . '.ocs-tmp.' . getmypid() . '.' . bin2hex(random_bytes(4));
            $existingPerms = $fileExists ? (@fileperms($path) & 0777) : null;
            if (@file_put_contents($tmpPath, $encoded, LOCK_EX) !== false) {
                if ($existingPerms !== null && $existingPerms > 0) {
                    @chmod($tmpPath, $existingPerms);
                }
                if (@rename($tmpPath, $path)) {
                    $wroteAtomically = true;
                } else {
                    @unlink($tmpPath);
                }
            } else {
                @unlink($tmpPath);
            }
        }

        if (!$wroteAtomically) {
            if (!$fileExists || !is_writable($path) || file_put_contents($path, $encoded, LOCK_EX) === false) {
                $output->warning('Failed to update ' . $path);
                return;
            }
        }
        $output->info('Updated ' . basename($path) . ' with Open CAD Studio CAD MIME entries.');
        $output->info(
            'Run `php occ maintenance:mimetype:update-js` (and `php occ maintenance:mimetype:update-db --repair-filecache` '
            . 'for existing files) if Nextcloud clients or filecache still report stale CAD MIME types.'
        );
    }
}
