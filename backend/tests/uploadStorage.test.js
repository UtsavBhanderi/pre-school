'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const {
  UPLOAD_DIRECTORIES,
  getUploadStorageRoot,
  getUploadDirectory,
  getStudentDocumentStorageRoot,
  ensureUploadDirectoriesSync,
  checkUploadStorage,
  sameStoragePath,
} = require('../utils/uploadStorage');

test('canonical storage paths compare consistently with the current platform', () => {
  assert.equal(sameStoragePath('/tmp/school/storage', '/tmp/school/storage'), true);
  assert.equal(sameStoragePath('/tmp/school/storage', '/tmp/school/other'), false);
  assert.equal(sameStoragePath('/tmp/school/storage', '/tmp/school/Storage'), process.platform === 'win32');
});

test('resolves configured media and private document roots without depending on the launch directory', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'school-storage-config-'));
  try {
    const env = {
      NODE_ENV: 'test',
      UPLOAD_STORAGE_ROOT: path.join(base, 'persistent', 'uploads'),
      PRIVATE_DOCUMENT_STORAGE_ROOT: path.join(base, 'persistent', 'private-documents'),
    };
    assert.equal(getUploadStorageRoot(env), env.UPLOAD_STORAGE_ROOT);
    assert.equal(getUploadDirectory('gallery', env), path.join(env.UPLOAD_STORAGE_ROOT, 'gallery'));
    assert.equal(getStudentDocumentStorageRoot(env), env.PRIVATE_DOCUMENT_STORAGE_ROOT);
    assert.throws(() => getUploadDirectory('unknown', env), TypeError);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('creates all upload directories and a separate private document directory with restrictive permissions', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'school-storage-init-'));
  const env = {
    NODE_ENV: 'test',
    UPLOAD_STORAGE_ROOT: path.join(base, 'media'),
    PRIVATE_DOCUMENT_STORAGE_ROOT: path.join(base, 'private', 'student-documents'),
  };
  try {
    const created = ensureUploadDirectoriesSync(env);
    assert.equal(created.uploadRoot, env.UPLOAD_STORAGE_ROOT);
    assert.equal(created.privateDocumentRoot, env.PRIVATE_DOCUMENT_STORAGE_ROOT);
    for (const folder of UPLOAD_DIRECTORIES) {
      const stat = await fs.stat(path.join(env.UPLOAD_STORAGE_ROOT, folder));
      assert.equal(stat.isDirectory(), true);
    }
    if (process.platform !== 'win32') {
      const privateStat = await fs.stat(env.PRIVATE_DOCUMENT_STORAGE_ROOT);
      assert.equal(privateStat.mode & 0o777, 0o700);
    }
    const readiness = await checkUploadStorage(env);
    assert.equal(readiness.ready, true);
    assert.equal(readiness.directories.length, UPLOAD_DIRECTORIES.length + 1);
    assert.ok(readiness.directories.every((item) => item.writable));
    assert.ok(readiness.directories.every((item) => item.private));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('private student documents cannot share or nest inside either storage root', () => {
  const base = path.join(os.tmpdir(), 'school-storage-overlap');
  assert.throws(() => ensureUploadDirectoriesSync({
    NODE_ENV: 'test',
    UPLOAD_STORAGE_ROOT: path.join(base, 'uploads'),
    PRIVATE_DOCUMENT_STORAGE_ROOT: base,
  }), /separate, non-overlapping directories/);
});

test('production startup requires pre-mounted volume roots and readiness never creates replacements', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'school-storage-missing-volume-'));
  const uploadRoot = path.join(base, 'not-mounted', 'uploads');
  const privateRoot = path.join(base, 'not-mounted', 'private-documents');
  const env = {
    NODE_ENV: 'production',
    UPLOAD_STORAGE_ROOT: uploadRoot,
    PRIVATE_DOCUMENT_STORAGE_ROOT: privateRoot,
  };
  try {
    assert.throws(() => ensureUploadDirectoriesSync(env), /ENOENT|no such file/i);
    assert.equal(await fs.stat(uploadRoot).then(() => true).catch(() => false), false);
    const missingReadiness = await checkUploadStorage(env);
    assert.equal(missingReadiness.ready, false);
    assert.equal(await fs.stat(uploadRoot).then(() => true).catch(() => false), false);

    await fs.mkdir(uploadRoot, { recursive: true });
    await fs.mkdir(privateRoot, { recursive: true });
    ensureUploadDirectoriesSync(env);
    const ready = await checkUploadStorage(env);
    assert.equal(ready.ready, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('storage roots cannot be reached through symlinked parent directories', async (t) => {
  if (process.platform === 'win32') return t.skip('Symlink permission varies across Windows runners.');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'school-storage-parent-link-'));
  const realParent = path.join(base, 'real-parent');
  const aliasParent = path.join(base, 'alias-parent');
  const uploadRoot = path.join(aliasParent, 'uploads');
  const privateRoot = path.join(base, 'private-documents');
  try {
    await fs.mkdir(realParent, { recursive: true });
    await fs.symlink(realParent, aliasParent, 'dir');
    assert.throws(() => ensureUploadDirectoriesSync({
      NODE_ENV: 'test',
      UPLOAD_STORAGE_ROOT: uploadRoot,
      PRIVATE_DOCUMENT_STORAGE_ROOT: privateRoot,
    }), /symlinked parent/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('production storage configuration rejects relative and overlapping directories', () => {
  assert.throws(
    () => getUploadStorageRoot({ NODE_ENV: 'production', UPLOAD_STORAGE_ROOT: 'uploads' }),
    /absolute path in production/,
  );
  const base = path.join(os.tmpdir(), 'school-storage-overlap');
  assert.throws(
    () => ensureUploadDirectoriesSync({
      NODE_ENV: 'test',
      UPLOAD_STORAGE_ROOT: path.join(base, 'uploads'),
      PRIVATE_DOCUMENT_STORAGE_ROOT: path.join(base, 'uploads', 'private'),
    }),
    /separate, non-overlapping directories/,
  );
});
