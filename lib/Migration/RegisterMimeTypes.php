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
        $configDir = \OC::$SERVERROOT . '/config';
        $distPath = \OC::$SERVERROOT . '/resources/config/mimetypemapping.dist.json';
        $dist = is_file($distPath)
            ? (json_decode((string)file_get_contents($distPath), true) ?: [])
            : [];

        $missingExts = [];
        foreach (self::MIME_MAPPINGS as $ext => $mimes) {
            if (!isset($dist[$ext])) {
                $missingExts[$ext] = $mimes;
            }
        }

        if ($missingExts !== []) {
            $this->mergeJsonFile($configDir . '/mimetypemapping.json', $missingExts, $output);
        }
        $this->mergeJsonFile($configDir . '/mimetypealiases.json', self::MIME_ALIASES, $output);
    }

    /**
     * @param array<string, mixed> $additions
     */
    private function mergeJsonFile(string $path, array $additions, IOutput $output): void {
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
        if ((is_file($path) && !is_writable($path)) || (!is_file($path) && !is_writable($targetDir))) {
            $output->info(
                'Skipping automatic write to ' . basename($path) . ' (config directory is read-only); '
                . 'merge config/mimetypemapping.sample.json manually if needed.'
            );
            return;
        }

        $encoded = json_encode($existing, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . PHP_EOL;
        if (file_put_contents($path, $encoded) === false) {
            $output->warning('Failed to update ' . $path);
            return;
        }
        $output->info('Updated ' . basename($path) . ' with Open CAD Studio CAD MIME entries.');
        $output->info(
            'Run `php occ maintenance:mimetype:update-js` (and `php occ maintenance:mimetype:update-db --repair-filecache` '
            . 'for existing files) if Nextcloud clients or filecache still report stale CAD MIME types.'
        );
    }
}
