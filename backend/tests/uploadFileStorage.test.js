'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs/promises');
const { resolveManagedUploadPath, removeManagedUploadFile } = require('../utils/uploadFileStorage');

test('resolves stored and multer upload paths only inside their upload folder', async () => {
  const root = path.join(os.tmpdir(), 'school-media-test', 'gallery');
  const stored = resolveManagedUploadPath(root, '/uploads/gallery/image.jpg');
  assert.equal(stored, path.join(root, 'image.jpg'));
  assert.equal(resolveManagedUploadPath(root, path.join(root, 'new-image.jpg')), path.join(root, 'new-image.jpg'));
  assert.equal(resolveManagedUploadPath(root, '../secret.txt'), null);
  assert.equal(resolveManagedUploadPath(root, '/uploads/video/video.mp4'), null);
  assert.equal(resolveManagedUploadPath(root, path.join(path.dirname(root), 'outside.jpg')), null);
  assert.equal(resolveManagedUploadPath(root, 'nested/image.jpg'), null);
});

test('does not follow a symlinked upload directory when removing files', async (t) => {
  if (process.platform === 'win32') return t.skip('Symlink permission varies across Windows runners.');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'school-upload-symlink-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'school-upload-outside-'));
  const target = path.join(outside, 'important.jpg');
  const linkedFolder = path.join(root, 'gallery');
  try {
    await fs.writeFile(target, 'keep');
    await fs.symlink(outside, linkedFolder, 'dir');
    assert.equal(await removeManagedUploadFile(linkedFolder, path.join(linkedFolder, 'important.jpg')), false);
    assert.equal(await fs.readFile(target, 'utf8'), 'keep');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('rejects a configured storage root that is itself a symlink', async (t) => {
  if (process.platform === 'win32') return t.skip('Symlink permission varies across Windows runners.');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'school-upload-root-link-'));
  const target = path.join(base, 'real');
  const alias = path.join(base, 'alias');
  try {
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'private.jpg'), 'keep');
    await fs.symlink(target, alias, 'dir');
    assert.equal(await removeManagedUploadFile(alias, path.join(alias, 'private.jpg')), false);
    assert.equal(await fs.readFile(path.join(target, 'private.jpg'), 'utf8'), 'keep');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('does not remove files through a symlinked parent of the upload root', async (t) => {
  if (process.platform === 'win32') return t.skip('Symlink permission varies across Windows runners.');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'school-upload-parent-link-'));
  const realParent = path.join(base, 'real-parent');
  const aliasParent = path.join(base, 'alias-parent');
  const root = path.join(aliasParent, 'gallery');
  const realRoot = path.join(realParent, 'gallery');
  const file = path.join(realRoot, 'keep.jpg');
  try {
    await fs.mkdir(realRoot, { recursive: true });
    await fs.writeFile(file, 'keep');
    await fs.symlink(realParent, aliasParent, 'dir');
    assert.equal(await removeManagedUploadFile(root, path.join(root, 'keep.jpg')), false);
    assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('removes a managed file safely and treats a missing file as already cleaned', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'school-upload-'));
  const file = path.join(root, 'image.jpg');
  try {
    await fs.writeFile(file, 'test');
    assert.equal(await removeManagedUploadFile(root, file), true);
    await assert.rejects(fs.access(file));
    assert.equal(await removeManagedUploadFile(root, file), false);
    assert.equal(await removeManagedUploadFile(root, '../outside.jpg'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
