<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Controller;

use OCA\OpenCadStudio\AppInfo\Application;
use OCA\OpenCadStudio\Service\LockService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\JSONResponse;
use OCP\Constants;
use OCP\Files\File;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\IRequest;
use OCP\IUserSession;

class LockController extends Controller {
    private const ALLOWED_EXTENSIONS = ['dwg', 'dxf'];

    public function __construct(
        IRequest $request,
        private IRootFolder $rootFolder,
        private IUserSession $userSession,
        private LockService $lockService,
    ) {
        parent::__construct(Application::APP_ID, $request);
    }

    #[NoAdminRequired]
    public function acquire(int $fileId): JSONResponse {
        $user = $this->userSession->getUser();
        if ($user === null) {
            return new JSONResponse(['acquired' => false, 'reason' => 'not_authenticated'], Http::STATUS_UNAUTHORIZED);
        }

        $file = $this->resolveCadFile($user->getUID(), $fileId);
        if ($file === null) {
            return new JSONResponse(['acquired' => false, 'reason' => 'not_found'], Http::STATUS_NOT_FOUND);
        }

        if (($file->getPermissions() & Constants::PERMISSION_UPDATE) !== Constants::PERMISSION_UPDATE) {
            return new JSONResponse(
                ['acquired' => false, 'reason' => 'no_write_permission'],
                Http::STATUS_FORBIDDEN
            );
        }

        $tabId = (string)$this->request->getParam('tabId', 'default');
        $rawForce = $this->request->getParam('force', false);
        $force = $rawForce === true || $rawForce === 1 || $rawForce === '1' || $rawForce === 'true';
        $result = $this->lockService->acquire(
            $file->getId(),
            $user->getUID(),
            $user->getDisplayName(),
            $tabId,
            $force
        );

        $status = !empty($result['acquired']) ? Http::STATUS_OK : Http::STATUS_LOCKED;
        return new JSONResponse($result, $status);
    }

    #[NoAdminRequired]
    public function heartbeat(int $fileId): JSONResponse {
        $user = $this->userSession->getUser();
        if ($user === null) {
            return new JSONResponse(['ok' => false, 'reason' => 'not_authenticated'], Http::STATUS_UNAUTHORIZED);
        }

        $file = $this->resolveCadFile($user->getUID(), $fileId);
        if ($file === null) {
            return new JSONResponse(['ok' => false, 'reason' => 'not_found'], Http::STATUS_NOT_FOUND);
        }

        if (($file->getPermissions() & Constants::PERMISSION_UPDATE) !== Constants::PERMISSION_UPDATE) {
            return new JSONResponse(['ok' => false, 'reason' => 'no_write_permission'], Http::STATUS_FORBIDDEN);
        }

        $token = (string)$this->request->getParam('token', '');
        $result = $this->lockService->heartbeat($file->getId(), $user->getUID(), $token);

        if (!empty($result['ok'])) {
            return new JSONResponse($result, Http::STATUS_OK);
        }
        $status = ($result['reason'] ?? '') === 'expired'
            ? Http::STATUS_CONFLICT
            : Http::STATUS_LOCKED;
        return new JSONResponse($result, $status);
    }

    #[NoAdminRequired]
    public function release(int $fileId): JSONResponse {
        $user = $this->userSession->getUser();
        if ($user === null) {
            return new JSONResponse(['ok' => false, 'reason' => 'not_authenticated'], Http::STATUS_UNAUTHORIZED);
        }

        $file = $this->resolveCadFile($user->getUID(), $fileId);
        $canonicalId = $file !== null ? $file->getId() : $fileId;
        $token = (string)$this->request->getParam('token', '');
        $released = $this->lockService->release($canonicalId, $user->getUID(), $token);
        return new JSONResponse(['ok' => true, 'released' => $released], Http::STATUS_OK);
    }

    private function resolveCadFile(string $uid, int $fileId): ?File {
        $userFolder = $this->rootFolder->getUserFolder($uid);
        try {
            $nodes = $userFolder->getById($fileId);
        } catch (NotFoundException) {
            return null;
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

        if (!$file instanceof File) {
            return null;
        }

        $ext = strtolower(pathinfo($file->getName(), PATHINFO_EXTENSION));
        if (!in_array($ext, self::ALLOWED_EXTENSIONS, true)) {
            return null;
        }
        return $file;
    }
}
