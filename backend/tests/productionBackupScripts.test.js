'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const scripts = [
  path.join(__dirname, '../scripts/backup-production.sh'),
  path.join(__dirname, '../scripts/restore-production.sh'),
  path.join(__dirname, '../scripts/migrate-storage-to-volume.sh'),
];

test('production backup and restore scripts have valid Bash syntax', (t) => {
  if (process.platform === 'win32') return t.skip('Production storage scripts are for Linux hosts.');
  for (const script of scripts) {
    const result = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr || 'Bash syntax check failed: ' + path.basename(script));
  }
});

test('volume migration is explicitly confirmed, non-destructive and skips symlinks', () => {
  const migration = fs.readFileSync(scripts[2], 'utf8');
  assert.match(migration, /STORAGE_MIGRATION_CONFIRM=YES/);
  assert.match(migration, /--ignore-existing/);
  assert.match(migration, /--no-links/);
  assert.doesNotMatch(migration, /--delete/);
});
test('migration and restore scripts restrict permissions on existing files', () => {
  for (const index of [1, 2]) {
    const script = fs.readFileSync(scripts[index], 'utf8');
    assert.match(script, /find "\$UPLOAD_STORAGE_ROOT" -type f -exec chmod 600/);
    assert.match(script, /find "\$PRIVATE_DOCUMENT_STORAGE_ROOT" -type f -exec chmod 600/);
  }
});

test('backup requires a consistent point-in-time acknowledgement and rejects symlinked data', () => {
  const backup = fs.readFileSync(scripts[0], 'utf8');
  assert.match(backup, /BACKUP_QUIESCED/);
  assert.match(backup, /BACKUP_QUIESCED.*YES/);
  assert.match(backup, /find "\$UPLOAD_STORAGE_ROOT" "\$PRIVATE_DOCUMENT_STORAGE_ROOT" -type l/);
  assert.match(backup, /tmp\.\$\$\.\$RANDOM/);
});

test('restore requires an existing mount and validates archive paths before extraction', () => {
  const restore = fs.readFileSync(scripts[1], 'utf8');
  assert.match(restore, /BACKUP_FILE\.sha256/);
  assert.match(restore, /Both target persistent volume roots must already exist/);
  assert.match(restore, /find "\$UPLOAD_STORAGE_ROOT" "\$PRIVATE_DOCUMENT_STORAGE_ROOT" -type l/);
  assert.match(restore, /ARCHIVE_MEMBERS/);
  assert.match(restore, /unsafe path/);
  assert.match(restore, /archive contains a link or special file/);
  assert.match(restore, /--no-same-owner --no-same-permissions/);
});

test('encrypted backups include MongoDB and both file-storage volumes', () => {
  const backup = fs.readFileSync(scripts[0], 'utf8');
  assert.match(backup, /mongodump/);
  assert.match(backup, /age -r/);
  assert.match(backup, /UPLOAD_STORAGE_ROOT/);
  assert.match(backup, /PRIVATE_DOCUMENT_STORAGE_ROOT/);
  assert.match(backup, /sha256sum/);
  assert.match(backup, /BACKUP_RETENTION_DAYS/);
  assert.match(backup, /BACKUP_QUIESCED=YES/);
});

test('full restore requires explicit confirmation and replaces the database and both volumes', () => {
  const restore = fs.readFileSync(scripts[1], 'utf8');
  assert.match(restore, /RESTORE_CONFIRM=YES/);
  assert.match(restore, /RESTORE_DROP_DATABASE=YES/);
  assert.match(restore, /mongorestore.*--drop/);
  assert.match(restore, /rsync -a --delete.*UPLOAD_STORAGE_ROOT/);
  assert.match(restore, /rsync -a --delete.*PRIVATE_DOCUMENT_STORAGE_ROOT/);
});
