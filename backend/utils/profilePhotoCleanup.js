'use strict';

const path = require('path');
const { parsePrivateMediaReference } = require('./privateMedia');
const { removeManagedUploadFile } = require('./uploadFileStorage');
const { getUploadDirectory } = require('./uploadStorage');

async function removeUnreferencedProfilePhotos({
  Model,
  profileId,
  oldRecord,
  newRecord = null,
  fields = [],
  type,
} = {}) {
  if (!Model || !profileId || !oldRecord || !Array.isArray(fields) || !fields.length || !['students', 'teachers'].includes(type)) {
    return { checked: 0, removed: 0 };
  }

  const root = getUploadDirectory(type);
  const candidates = new Set();
  for (const field of fields) {
    const oldValue = oldRecord[field];
    if (typeof oldValue !== 'string' || !oldValue.trim()) continue;
    if (fields.some((candidateField) => newRecord?.[candidateField] === oldValue)) continue;
    const reference = parsePrivateMediaReference(oldValue);
    if (!reference || reference.type !== type) continue;
    const canonicalReference = 'uploads/' + type + '/' + reference.filename;
    if (oldValue === canonicalReference || oldValue === '/' + canonicalReference) {
      candidates.add(reference.filename);
    }
  }

  let removed = 0;
  for (const filename of candidates) {
    const referenceValues = [
      'uploads/' + type + '/' + filename,
      '/uploads/' + type + '/' + filename,
    ];
    const stillReferenced = await Model.exists({
      _id: { $ne: profileId },
      $or: fields.map((field) => ({ [field]: { $in: referenceValues } })),
    });
    if (stillReferenced) continue;

    const didRemove = await removeManagedUploadFile(root, path.join(root, filename));
    if (didRemove) removed += 1;
  }

  return { checked: candidates.size, removed };
}

module.exports = { removeUnreferencedProfilePhotos };
