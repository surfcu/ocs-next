<?php

declare(strict_types=1);

namespace OCA\OpenCadStudio\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

class Version000200Date20261113213000 extends SimpleMigrationStep {
    public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
        /** @var ISchemaWrapper $schema */
        $schema = $schemaClosure();

        if (!$schema->hasTable('ocs_file_locks')) {
            $table = $schema->createTable('ocs_file_locks');
            $table->addColumn('file_id', Types::BIGINT, [
                'notnull' => true,
            ]);
            $table->addColumn('owner_uid', Types::STRING, [
                'notnull' => true,
                'length' => 64,
            ]);
            $table->addColumn('owner_display_name', Types::STRING, [
                'notnull' => true,
                'length' => 128,
            ]);
            $table->addColumn('tab_id', Types::STRING, [
                'notnull' => true,
                'length' => 64,
            ]);
            $table->addColumn('lock_token', Types::STRING, [
                'notnull' => true,
                'length' => 64,
            ]);
            $table->addColumn('acquired_at', Types::BIGINT, [
                'notnull' => true,
            ]);
            $table->addColumn('expires_at', Types::BIGINT, [
                'notnull' => true,
            ]);
            $table->setPrimaryKey(['file_id']);
            $table->addIndex(['expires_at'], 'ocs_fl_expires_idx');
        }

        return $schema;
    }
}
