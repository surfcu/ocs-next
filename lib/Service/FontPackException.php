<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Service;

use OCP\AppFramework\Http;

class FontPackException extends \RuntimeException {
    public function __construct(
        string $message,
        private string $errorCode,
        private int $httpStatus = Http::STATUS_INTERNAL_SERVER_ERROR,
        ?\Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    public function getErrorCode(): string {
        return $this->errorCode;
    }

    public function getHttpStatus(): int {
        return $this->httpStatus;
    }
}
