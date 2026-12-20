'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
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

test('embedded backup and restore Python blocks parse without syntax errors', (t) => {
  if (process.platform === 'win32') return t.skip('Production backup scripts run on Linux hosts.');
  const python = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: '', encoding: 'utf8' });
  assert.equal(python.error, undefined, python.error?.message);
  for (const scriptPath of scripts.slice(0, 2)) {
    const source = fs.readFileSync(scriptPath, 'utf8');
    const newline = String.fromCharCode(10);
    const blocks = source.split("<<'PY'" + newline).slice(1).map((part) => part.split(newline + 'PY', 1)[0]);
    assert.ok(blocks.length > 0, 'Expected embedded Python blocks in ' + path.basename(scriptPath));
    for (const block of blocks) {
      const result = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: block, encoding: 'utf8' });
      assert.equal(result.error, undefined, result.error?.message);
      assert.equal(result.status, 0, result.stderr || 'Embedded Python syntax check failed in ' + path.basename(scriptPath));
    }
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

test('backup output destination is checked against live volumes before it is created', () => {
  const backup = fs.readFileSync(scripts[0], 'utf8');
  const outputParent = backup.indexOf('BACKUP_OUTPUT_PARENT="$(canonical_existing_directory');
  const uploadsGuard = backup.indexOf('Backup output must be outside the live uploads volume.');
  const privateGuard = backup.indexOf('Backup output must be outside the private documents volume.');
  const createOutput = backup.indexOf('mkdir "$BACKUP_OUTPUT_DIR"');
  assert.ok(outputParent >= 0);
  assert.ok(uploadsGuard > outputParent);
  assert.ok(privateGuard > outputParent);
  assert.ok(createOutput > uploadsGuard && createOutput > privateGuard);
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
  assert.ok(restore.includes('canonical_existing_directory "$UPLOAD_STORAGE_ROOT" "UPLOAD_STORAGE_ROOT"'));
  assert.ok(restore.includes('canonical_existing_directory "$PRIVATE_DOCUMENT_STORAGE_ROOT" "PRIVATE_DOCUMENT_STORAGE_ROOT"'));
  assert.ok(restore.indexOf('canonical_existing_directory()') < restore.indexOf('canonical_existing_directory "$UPLOAD_STORAGE_ROOT"'));
  assert.match(restore, /find "\$UPLOAD_STORAGE_ROOT" "\$PRIVATE_DOCUMENT_STORAGE_ROOT" -type l/);
  assert.match(restore, /ARCHIVE_MEMBERS/);
  assert.match(restore, /unsafe path/);
  assert.match(restore, /archive contains a link or special file/);
  assert.match(restore, /--no-same-owner --no-same-permissions/);
});

function runRestoreDatabaseValidation(configPath, manifestPath, options = {}) {
  const restore = fs.readFileSync(scripts[1], 'utf8');
  const newline = String.fromCharCode(10);
  const marker = 'DATABASE_NAME="$(python3 - "$MONGO_CONFIG" "$TMP_DIR/restore/manifest.json" <<\'PY\'' + newline;
  const start = restore.indexOf(marker);
  const end = start >= 0 ? restore.indexOf(newline + 'PY', start + marker.length) : -1;
  assert.ok(start >= 0 && end >= 0, 'The restore database validation Python block must exist.');
  const pythonSource = restore.slice(start + marker.length, end);
  return spawnSync('python3', ['-c', pythonSource, configPath, manifestPath], {
    encoding: 'utf8',
    env: { ...process.env, ...options.env },
  });
}

test('same-source MongoDB restore is rejected by default and requires exact disaster-recovery confirmation', () => {
  if (process.platform === 'win32') return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'preschool-restore-target-'));
  const configPath = path.join(base, 'mongorestore.yml');
  const manifestPath = path.join(base, 'manifest.json');
  const sourceUri = 'mongodb+srv://production.example.test/preschool';
  const sourceEndpointSha256 = crypto.createHash('sha256').update('production.example.test').digest('hex');
  fs.writeFileSync(configPath, 'uri: ' + JSON.stringify(sourceUri) + String.fromCharCode(10));
  fs.writeFileSync(manifestPath, JSON.stringify({
    format: 'pre-school-full-backup-v1',
    databaseName: 'preschool',
    sourceEndpointSha256,
    contents: ['mongo.archive.gz', 'uploads/', 'private-documents/'],
  }));
  try {
    const defaultResult = runRestoreDatabaseValidation(configPath, manifestPath);
    assert.notEqual(defaultResult.status, 0);
    assert.match(defaultResult.stderr, /restore target matches the source MongoDB endpoint/);

    const missingExactConfirmation = runRestoreDatabaseValidation(configPath, manifestPath, {
      env: { RESTORE_ALLOW_SAME_SOURCE_ENDPOINT: 'YES', RESTORE_SAME_SOURCE_ENDPOINT_CONFIRM: 'YES' },
    });
    assert.notEqual(missingExactConfirmation.status, 0);

    const confirmed = runRestoreDatabaseValidation(configPath, manifestPath, {
      env: {
        RESTORE_ALLOW_SAME_SOURCE_ENDPOINT: 'YES',
        RESTORE_SAME_SOURCE_ENDPOINT_CONFIRM: 'RESTORE SAME SOURCE DATABASE preschool',
      },
    });
    assert.equal(confirmed.status, 0, confirmed.stderr || confirmed.stdout);
    assert.equal(confirmed.stdout.trim(), 'preschool');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('restore to a different MongoDB endpoint does not need the same-source override', () => {
  if (process.platform === 'win32') return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'preschool-restore-staging-'));
  const configPath = path.join(base, 'mongorestore.yml');
  const manifestPath = path.join(base, 'manifest.json');
  const sourceEndpointSha256 = crypto.createHash('sha256').update('production.example.test').digest('hex');
  fs.writeFileSync(configPath, 'uri: ' + JSON.stringify('mongodb+srv://staging.example.test/preschool') + String.fromCharCode(10));
  fs.writeFileSync(manifestPath, JSON.stringify({
    format: 'pre-school-full-backup-v1',
    databaseName: 'preschool',
    sourceEndpointSha256,
    contents: ['mongo.archive.gz', 'uploads/', 'private-documents/'],
  }));
  try {
    const result = runRestoreDatabaseValidation(configPath, manifestPath);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stdout.trim(), 'preschool');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function runBackupStorageValidation(uploadRoot, privateRoot, maximumBytes = 1024 * 1024) {
  const backup = fs.readFileSync(scripts[0], 'utf8');
  const newline = String.fromCharCode(10);
  const marker = "python3 - \"$UPLOAD_STORAGE_ROOT\" \"$PRIVATE_DOCUMENT_STORAGE_ROOT\" \"$BACKUP_MAX_UPLOAD_BYTES\" <<'PY'" + newline;
  const start = backup.indexOf(marker);
  const end = start >= 0 ? backup.indexOf(newline + 'PY', start + marker.length) : -1;
  assert.ok(start >= 0 && end >= 0, 'The backup preflight Python block must exist.');
  const pythonSource = backup.slice(start + marker.length, end);
  return spawnSync('python3', ['-c', pythonSource, uploadRoot, privateRoot, String(maximumBytes)], { encoding: 'utf8' });
}

test('backup preflight accepts valid upload files and UUID student documents', (t) => {
  if (process.platform === 'win32') return t.skip('Production backup scripts run on Linux hosts.');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'preschool-backup-valid-'));
  const uploads = path.join(base, 'uploads');
  const privateDocs = path.join(base, 'private-documents');
  fs.mkdirSync(path.join(uploads, 'gallery'), { recursive: true });
  fs.mkdirSync(privateDocs);
  fs.writeFileSync(path.join(uploads, 'gallery', 'class-photo.jpg'), 'photo');
  fs.writeFileSync(path.join(privateDocs, crypto.randomUUID() + '.pdf'), '%PDF-1.7');
  try {
    const result = runBackupStorageValidation(uploads, privateDocs);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('backup preflight rejects invalid private document names, unsafe paths and oversized volumes', (t) => {
  if (process.platform === 'win32') return t.skip('Production backup scripts run on Linux hosts.');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'preschool-backup-invalid-'));
  const uploads = path.join(base, 'uploads');
  const privateDocs = path.join(base, 'private-documents');
  fs.mkdirSync(uploads);
  fs.mkdirSync(privateDocs);
  try {
    fs.writeFileSync(path.join(privateDocs, 'not-a-uuid.pdf'), '%PDF-1.7');
    assert.notEqual(runBackupStorageValidation(uploads, privateDocs).status, 0);
    fs.rmSync(path.join(privateDocs, 'not-a-uuid.pdf'));

    fs.mkdirSync(path.join(uploads, 'gallery'), { recursive: true });
    fs.mkdirSync(path.join(uploads, 'unexpected'), { recursive: true });
    assert.notEqual(runBackupStorageValidation(uploads, privateDocs).status, 0, 'Unknown upload folders must be rejected.');
    fs.rmdirSync(path.join(uploads, 'unexpected'));

    fs.writeFileSync(path.join(uploads, 'gallery', 'not-an-image.txt'), 'text');
    assert.notEqual(runBackupStorageValidation(uploads, privateDocs).status, 0, 'Mismatched extensions must be rejected.');
    fs.rmSync(path.join(uploads, 'gallery', 'not-an-image.txt'));

    const unsafeRelativeName = 'back' + String.fromCharCode(92) + 'slash.jpg';
    fs.writeFileSync(path.join(uploads, 'gallery', unsafeRelativeName), 'photo');
    assert.notEqual(runBackupStorageValidation(uploads, privateDocs).status, 0);
    fs.rmSync(path.join(uploads, 'gallery', unsafeRelativeName));

    fs.writeFileSync(path.join(uploads, 'gallery', 'large.jpg'), '0123456789');
    assert.notEqual(runBackupStorageValidation(uploads, privateDocs, 4).status, 0, 'Upload size ceiling must be enforced.');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('backup and restore keep MongoDB credentials out of command-line arguments', () => {
  const backup = fs.readFileSync(scripts[0], 'utf8');
  const restore = fs.readFileSync(scripts[1], 'utf8');
  assert.match(backup, /\$MONGODUMP_BIN" --config/);
  assert.match(restore, /mongorestore --config/);
  const dumpCommand = backup.split(String.fromCharCode(10)).find((line) => line.includes('$MONGODUMP_BIN') && line.includes('--archive=')) || '';
  const restoreCommand = restore.split(String.fromCharCode(10)).find((line) => line.startsWith('mongorestore ')) || '';
  assert.doesNotMatch(dumpCommand, /--uri=/);
  assert.doesNotMatch(restoreCommand, /--uri=/);
  assert.match(backup, /sourceEndpointSha256/);
  assert.match(restore, /target_endpoint_sha256 == source_endpoint_sha256/);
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
