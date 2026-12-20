'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { removeUnreferencedProfilePhotos } = require('../utils/profilePhotoCleanup');

test('replaced profile photos are removed only after no other profile references them', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-photo-cleanup-'));
  const root = path.join(base, 'students');
  const previousUploadRoot = process.env.UPLOAD_STORAGE_ROOT;
  const profileId = crypto.randomUUID();
  const filename = 'old-' + crypto.randomUUID() + '.jpg';
  const storedReference = 'uploads/students/' + filename;
  const file = path.join(root, filename);
  try {
    process.env.UPLOAD_STORAGE_ROOT = base;
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(file, 'photo');

    const result = await removeUnreferencedProfilePhotos({
      Model: { exists: async () => null },
      profileId,
      oldRecord: { studentPhoto: storedReference },
      newRecord: { studentPhoto: 'uploads/students/new.jpg' },
      fields: ['studentPhoto', 'motherPhoto', 'fatherPhoto'],
      type: 'students',
    });
    assert.deepEqual(result, { checked: 1, removed: 1 });
    await assert.rejects(fs.access(file));
  } finally {
    if (previousUploadRoot === undefined) delete process.env.UPLOAD_STORAGE_ROOT;
    else process.env.UPLOAD_STORAGE_ROOT = previousUploadRoot;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('a shared profile photo is retained while another profile references it', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-photo-shared-'));
  const root = path.join(base, 'teachers');
  const previousUploadRoot = process.env.UPLOAD_STORAGE_ROOT;
  const filename = 'shared-' + crypto.randomUUID() + '.webp';
  const storedReference = 'uploads/teachers/' + filename;
  const file = path.join(root, filename);
  try {
    process.env.UPLOAD_STORAGE_ROOT = base;
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(file, 'photo');

    const result = await removeUnreferencedProfilePhotos({
      Model: { exists: async (query) => ({ _id: 'another-teacher', query }) },
      profileId: crypto.randomUUID(),
      oldRecord: { selfPhoto: storedReference },
      newRecord: { selfPhoto: 'uploads/teachers/new.webp' },
      fields: ['selfPhoto', 'motherPhoto', 'fatherPhoto'],
      type: 'teachers',
    });
    assert.deepEqual(result, { checked: 1, removed: 0 });
    assert.equal(await fs.readFile(file, 'utf8'), 'photo');
  } finally {
    if (previousUploadRoot === undefined) delete process.env.UPLOAD_STORAGE_ROOT;
    else process.env.UPLOAD_STORAGE_ROOT = previousUploadRoot;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('external URLs that contain an uploads-looking path are never removed', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-photo-external-'));
  const root = path.join(base, 'students');
  const previousUploadRoot = process.env.UPLOAD_STORAGE_ROOT;
  const filename = 'cdn-' + crypto.randomUUID() + '.jpg';
  const file = path.join(root, filename);
  try {
    process.env.UPLOAD_STORAGE_ROOT = base;
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(file, 'photo');
    const result = await removeUnreferencedProfilePhotos({
      Model: { exists: async () => { throw new Error('External URL must not trigger a database reference check'); } },
      profileId: crypto.randomUUID(),
      oldRecord: { studentPhoto: 'https://cdn.example.test/uploads/students/' + filename },
      newRecord: null,
      fields: ['studentPhoto', 'motherPhoto', 'fatherPhoto'],
      type: 'students',
    });
    assert.deepEqual(result, { checked: 0, removed: 0 });
    assert.equal(await fs.readFile(file, 'utf8'), 'photo');
  } finally {
    if (previousUploadRoot === undefined) delete process.env.UPLOAD_STORAGE_ROOT;
    else process.env.UPLOAD_STORAGE_ROOT = previousUploadRoot;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('photos still used by the updated profile and unrelated paths are never removed', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'profile-photo-still-used-'));
  const root = path.join(base, 'students');
  const previousUploadRoot = process.env.UPLOAD_STORAGE_ROOT;
  const filename = 'same-' + crypto.randomUUID() + '.png';
  const storedReference = 'uploads/students/' + filename;
  const file = path.join(root, filename);
  try {
    process.env.UPLOAD_STORAGE_ROOT = base;
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(file, 'photo');

    const result = await removeUnreferencedProfilePhotos({
      Model: { exists: async () => { throw new Error('Should not search other profiles'); } },
      profileId: crypto.randomUUID(),
      oldRecord: { studentPhoto: storedReference },
      newRecord: { motherPhoto: storedReference },
      fields: ['studentPhoto', 'motherPhoto', 'fatherPhoto'],
      type: 'students',
    });
    assert.deepEqual(result, { checked: 0, removed: 0 });

    const unrelated = await removeUnreferencedProfilePhotos({
      Model: { exists: async () => null },
      profileId: crypto.randomUUID(),
      oldRecord: { studentPhoto: 'uploads/gallery/not-a-student.jpg' },
      newRecord: null,
      fields: ['studentPhoto', 'motherPhoto', 'fatherPhoto'],
      type: 'students',
    });
    assert.deepEqual(unrelated, { checked: 0, removed: 0 });
    assert.equal(await fs.readFile(file, 'utf8'), 'photo');
  } finally {
    if (previousUploadRoot === undefined) delete process.env.UPLOAD_STORAGE_ROOT;
    else process.env.UPLOAD_STORAGE_ROOT = previousUploadRoot;
    await fs.rm(base, { recursive: true, force: true });
  }
});
