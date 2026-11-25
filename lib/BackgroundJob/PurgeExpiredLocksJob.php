<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\BackgroundJob;

use OCA\OpenCadStudio\Service\LockService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\IJob;
use OCP\BackgroundJob\TimedJob;

class PurgeExpiredLocksJob extends TimedJob {
    public function __construct(
        ITimeFactory $time,
        private LockService $lockService,
    ) {
        parent::__construct($time);
        $this->setInterval(3600);
        $this->setTimeSensitivity(IJob::TIME_INSENSITIVE);
    }

    protected function run($argument): void {
        $this->lockService->purgeExpired($this->time->getTime());
    }
}
