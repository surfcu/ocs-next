<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Service;

use OCP\DB\Exception\UniqueConstraintViolationException;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;

class LockService {
    public const TTL_SECONDS = 900;
    public const HEARTBEAT_SECONDS = 180;
    private const TABLE = 'ocs_file_locks';

    public function __construct(
        private IDBConnection $db,
    ) {
    }

    public function purgeExpired(int $now): int {
        $qb = $this->db->getQueryBuilder();
        $qb->delete(self::TABLE)
            ->where($qb->expr()->lte('expires_at', $qb->createNamedParameter($now, IQueryBuilder::PARAM_INT)));
        return $qb->executeStatement();
    }

    private function purgeExpiredForFile(int $fileId, int $now): void {
        $qb = $this->db->getQueryBuilder();
        $qb->delete(self::TABLE)
            ->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->lte('expires_at', $qb->createNamedParameter($now, IQueryBuilder::PARAM_INT)));
        $qb->executeStatement();
    }

    private static function truncateUtf8(string $value, int $maxBytes): string {
        $trimmed = trim($value);
        if ($trimmed === '' || $maxBytes <= 0) {
            return '';
        }
        if (function_exists('mb_check_encoding') && !mb_check_encoding($trimmed, 'UTF-8')) {
            if (function_exists('mb_scrub')) {
                $trimmed = mb_scrub($trimmed, 'UTF-8');
            } elseif (function_exists('iconv')) {
                $scrubbed = @iconv('UTF-8', 'UTF-8//IGNORE', $trimmed);
                $trimmed = $scrubbed === false ? '' : $scrubbed;
            }
        }
        if (strlen($trimmed) <= $maxBytes) {
            return $trimmed;
        }
        if (function_exists('mb_strcut')) {
            return mb_strcut($trimmed, 0, $maxBytes, 'UTF-8');
        }
        $cut = substr($trimmed, 0, $maxBytes);
        $len = strlen($cut);
        $pos = $len - 1;
        while ($pos >= 0 && (ord($cut[$pos]) & 0xC0) === 0x80) {
            $pos--;
        }
        if ($pos < 0) {
            return '';
        }
        $lead = ord($cut[$pos]);
        if (($lead & 0x80) === 0) {
            return $cut;
        }
        $expected = match (true) {
            ($lead & 0xE0) === 0xC0 => 2,
            ($lead & 0xF0) === 0xE0 => 3,
            ($lead & 0xF8) === 0xF0 => 4,
            default => 1,
        };
        if (($len - $pos) < $expected) {
            return substr($cut, 0, $pos);
        }
        return $cut;
    }

    /**
     * @return array{fileId: int, holderUid: string, holderDisplayName: string, tabId: string, expiresAt: int, ttlSeconds: int}|null
     */
    public function getActiveLock(int $fileId): ?array {
        $now = time();
        $row = $this->fetchRow($fileId);
        if ($row === null || (int)$row['expires_at'] <= $now) {
            return null;
        }
        return [
            'fileId' => (int)$row['file_id'],
            'holderUid' => (string)$row['owner_uid'],
            'holderDisplayName' => (string)$row['owner_display_name'],
            'tabId' => (string)$row['tab_id'],
            'expiresAt' => (int)$row['expires_at'],
            'ttlSeconds' => self::TTL_SECONDS,
        ];
    }

    /**
     * Acquire, re-acquire (same user + same tab_id with fresh token rotation), or
     * force-takeover (same user + force=true) a TTL lock.
     *
     * @return array<string, mixed>
     */
    public function acquire(int $fileId, string $uid, string $displayName, string $tabId, bool $force = false): array {
        $now = time();
        $this->purgeExpiredForFile($fileId, $now);

        $safeTabId = self::truncateUtf8($tabId, 64) ?: 'default';
        $safeDisplayName = self::truncateUtf8($displayName, 128) ?: self::truncateUtf8($uid, 128);
        $expiresAt = $now + self::TTL_SECONDS;

        $existing = $this->fetchRow($fileId);
        if ($existing !== null) {
            $sameUser = (string)$existing['owner_uid'] === $uid;
            $sameTab = (string)$existing['tab_id'] === $safeTabId;
            if ($sameUser && ($sameTab || $force)) {
                // Rotate lock_token on same-tab re-acquire (e.g. F5 reload) or same-user forced
                // takeover so an out-of-order pagehide release or superseded tab cannot delete it.
                $token = bin2hex(random_bytes(16));
                $qb = $this->db->getQueryBuilder();
                $qb->update(self::TABLE)
                    ->set('tab_id', $qb->createNamedParameter($safeTabId))
                    ->set('lock_token', $qb->createNamedParameter($token))
                    ->set('owner_display_name', $qb->createNamedParameter($safeDisplayName))
                    ->set('expires_at', $qb->createNamedParameter($expiresAt, IQueryBuilder::PARAM_INT))
                    ->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
                    ->andWhere($qb->expr()->eq('owner_uid', $qb->createNamedParameter($uid)))
                    ->andWhere($qb->expr()->eq('lock_token', $qb->createNamedParameter((string)$existing['lock_token'])));
                if (!$force) {
                    $qb->andWhere($qb->expr()->eq('tab_id', $qb->createNamedParameter($safeTabId)));
                }
                if ($qb->executeStatement() > 0) {
                    return $this->acquiredPayload($token, $expiresAt);
                }
                $raced = $this->fetchRow($fileId);
                if ($raced !== null) {
                    return $this->contendedPayload($raced, $uid);
                }
            } else {
                return $this->contendedPayload($existing, $uid);
            }
        }

        $token = bin2hex(random_bytes(16));
        try {
            $qb = $this->db->getQueryBuilder();
            $qb->insert(self::TABLE)
                ->values([
                    'file_id' => $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT),
                    'owner_uid' => $qb->createNamedParameter($uid),
                    'owner_display_name' => $qb->createNamedParameter($safeDisplayName),
                    'tab_id' => $qb->createNamedParameter($safeTabId),
                    'lock_token' => $qb->createNamedParameter($token),
                    'acquired_at' => $qb->createNamedParameter($now, IQueryBuilder::PARAM_INT),
                    'expires_at' => $qb->createNamedParameter($expiresAt, IQueryBuilder::PARAM_INT),
                ]);
            $qb->executeStatement();
            return $this->acquiredPayload($token, $expiresAt);
        } catch (UniqueConstraintViolationException) {
            $winner = $this->fetchRow($fileId);
            if ($winner !== null) {
                return $this->contendedPayload($winner, $uid);
            }
            return [
                'acquired' => false,
                'holderUid' => '',
                'holderDisplayName' => '',
                'sameUserOtherTab' => false,
                'expiresAt' => $now,
            ];
        }
    }

    /**
     * Refresh lock TTL for the active lock token holder.
     *
     * @return array<string, mixed>
     */
    public function heartbeat(int $fileId, string $uid, string $token): array {
        $now = time();
        $row = $this->fetchRow($fileId);
        if ($row === null || (int)$row['expires_at'] <= $now) {
            if ($row !== null) {
                $this->purgeExpiredForFile($fileId, $now);
            }
            return [
                'ok' => false,
                'reason' => 'expired',
            ];
        }

        if (
            (string)$row['owner_uid'] === $uid
            && $token !== ''
            && hash_equals((string)$row['lock_token'], $token)
        ) {
            $expiresAt = $now + self::TTL_SECONDS;
            $qb = $this->db->getQueryBuilder();
            $qb->update(self::TABLE)
                ->set('expires_at', $qb->createNamedParameter($expiresAt, IQueryBuilder::PARAM_INT))
                ->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
                ->andWhere($qb->expr()->eq('owner_uid', $qb->createNamedParameter($uid)))
                ->andWhere($qb->expr()->eq('lock_token', $qb->createNamedParameter($token)))
                ->andWhere($qb->expr()->gt('expires_at', $qb->createNamedParameter($now, IQueryBuilder::PARAM_INT)));
            $affected = $qb->executeStatement();
            if ($affected > 0) {
                return [
                    'ok' => true,
                    'expiresAt' => $expiresAt,
                ];
            }

            // MySQL returns 0 affected rows when expires_at already equals $expiresAt
            // (same Unix second). Re-read to distinguish same-second refresh from takeover/expiry.
            $after = $this->fetchRow($fileId);
            if ($after === null || (int)$after['expires_at'] <= $now) {
                if ($after !== null) {
                    $this->purgeExpiredForFile($fileId, $now);
                }
                return [
                    'ok' => false,
                    'reason' => 'expired',
                ];
            }
            if (
                (string)$after['owner_uid'] === $uid
                && hash_equals((string)$after['lock_token'], $token)
            ) {
                return [
                    'ok' => true,
                    'expiresAt' => (int)$after['expires_at'],
                ];
            }
            $row = $after;
        }

        return [
            'ok' => false,
            'reason' => 'locked_by_other',
            'holderUid' => (string)$row['owner_uid'],
            'holderDisplayName' => (string)$row['owner_display_name'],
            'sameUserOtherTab' => ((string)$row['owner_uid'] === $uid),
            'expiresAt' => (int)$row['expires_at'],
        ];
    }

    public function release(int $fileId, string $uid, string $token): bool {
        if ($token === '') {
            return false;
        }
        $qb = $this->db->getQueryBuilder();
        $qb->delete(self::TABLE)
            ->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
            ->andWhere($qb->expr()->eq('owner_uid', $qb->createNamedParameter($uid)))
            ->andWhere($qb->expr()->eq('lock_token', $qb->createNamedParameter($token)));
        return $qb->executeStatement() > 0;
    }

    /**
     * @return array<string, mixed>|null
     */
    private function fetchRow(int $fileId): ?array {
        $qb = $this->db->getQueryBuilder();
        $qb->select('*')
            ->from(self::TABLE)
            ->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
            ->setMaxResults(1);
        $result = $qb->executeQuery();
        $row = $result->fetch();
        $result->closeCursor();
        return $row === false ? null : $row;
    }

    /**
     * @return array<string, mixed>
     */
    private function acquiredPayload(string $token, int $expiresAt): array {
        return [
            'acquired' => true,
            'token' => $token,
            'expiresAt' => $expiresAt,
            'ttlSeconds' => self::TTL_SECONDS,
            'heartbeatSeconds' => self::HEARTBEAT_SECONDS,
        ];
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function contendedPayload(array $row, string $uid): array {
        $holderUid = (string)$row['owner_uid'];
        return [
            'acquired' => false,
            'holderUid' => $holderUid,
            'holderDisplayName' => (string)$row['owner_display_name'],
            'sameUserOtherTab' => ($holderUid === $uid),
            'expiresAt' => (int)$row['expires_at'],
        ];
    }
}
