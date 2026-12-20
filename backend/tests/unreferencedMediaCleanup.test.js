'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { removeUnreferencedManagedMediaFile } = require('../utils/unreferencedMediaCleanup');

async function createMediaFixture(type, extension) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'school-shared-media-'));
  const filename = crypto.randomUUID() + extension;
  const root = path.join(base, type);
  await fs.mkdir(root, { recursive: true });
  const filePath = path.join(root, filename);
  await fs.writeFile(filePath, 'private media');
  return {
    base,
    root,
    filename,
    filePath,
    reference: 'uploads/' + type + '/' + filename,
  };
}

test('shared gallery photos are retained while another record still references the file', async () => {
  const fixture = await createMediaFixture('gallery', '.jpg');
  try {
    let receivedQuery;
    const removed = await removeUnreferencedManagedMediaFile({
      Model: { exists: async (query) => { receivedQuery = query; return { _id: 'other-photo' }; } },
      fields: ['url'],
      uploadRoot: fixture.root,
      reference: fixture.reference,
      type: 'gallery',
    });
    assert.equal(removed, false);
    assert.deepEqual(receivedQuery, {
      $or: [{ url: { $in: [fixture.reference, '/' + fixture.reference] } }],
    });
    assert.equal(await fs.readFile(fixture.filePath, 'utf8'), 'private media');
  } finally {
    await fs.rm(fixture.base, { recursive: true, force: true });
  }
});

test('unreferenced PDF and video files are removed after their final record is deleted', async () => {
  for (const [type, extension, fields] of [
    ['pdf', '.pdf', ['filePath']],
    ['video', '.mp4', ['filePath', 'url']],
  ]) {
    const fixture = await createMediaFixture(type, extension);
    try {
      const removed = await removeUnreferencedManagedMediaFile({
        Model: { exists: async () => null },
        fields,
        uploadRoot: fixture.root,
        reference: '/' + fixture.reference,
        type,
      });
      assert.equal(removed, true);
      await assert.rejects(fs.access(fixture.filePath), { code: 'ENOENT' });
    } finally {
      await fs.rm(fixture.base, { recursive: true, force: true });
    }
  }
});

test('a failed reference lookup never deletes a learning-resource file', async () => {
  const fixture = await createMediaFixture('pdf', '.pdf');
  try {
    const removed = await removeUnreferencedManagedMediaFile({
      Model: { exists: async () => { throw new Error('database unavailable'); } },
      fields: ['filePath'],
      uploadRoot: fixture.root,
      reference: fixture.reference,
      type: 'pdf',
    });
    assert.equal(removed, false);
    assert.equal(await fs.readFile(fixture.filePath, 'utf8'), 'private media');
  } finally {
    await fs.rm(fixture.base, { recursive: true, force: true });
  }
});

test('external, malformed and wrong-category paths are never removed', async () => {
  const fixture = await createMediaFixture('gallery', '.png');
  try {
    const Model = { exists: async () => { throw new Error('Reference lookup must not run'); } };
    for (const [reference, type] of [
      ['https://cdn.example.test/image.png', 'gallery'],
      ['https://cdn.example.test/uploads/gallery/' + fixture.filename, 'gallery'],
      ['uploads/gallery/../secret.png', 'gallery'],
      [fixture.reference, 'pdf'],
    ]) {
      const removed = await removeUnreferencedManagedMediaFile({
        Model,
        fields: ['url'],
        uploadRoot: fixture.root,
        reference,
        type,
      });
      assert.equal(removed, false);
    }
    assert.equal(await fs.readFile(fixture.filePath, 'utf8'), 'private media');
  } finally {
    await fs.rm(fixture.base, { recursive: true, force: true });
  }
});
