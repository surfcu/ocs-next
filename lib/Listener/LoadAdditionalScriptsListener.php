<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Listener;

use OCA\Files\Event\LoadAdditionalScriptsEvent;
use OCA\OpenCadStudio\AppInfo\Application;
use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\Util;

/**
 * @implements IEventListener<LoadAdditionalScriptsEvent>
 */
class LoadAdditionalScriptsListener implements IEventListener {
    public function handle(Event $event): void {
        if (!$event instanceof LoadAdditionalScriptsEvent) {
            return;
        }
        Util::addInitScript(Application::APP_ID, 'files-action');
        Util::addStyle(Application::APP_ID, 'files-action');
    }
}
