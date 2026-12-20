'use strict';

const path = require('path');
const { parsePrivateMediaReference } = require('./privateMedia');
const { removeManagedUploadFile } = require('./uploadFileStorage');

async function removeUnreferencedManagedMediaFile({
  Model,
  fields = [],
  uploadRoot,
  reference,
  type,
} = {}) {
  if (!Model || typeof Model.exists !== 'function' || !Array.isArray(fields) ||
      !fields.length || typeof uploadRoot !== 'string' || !uploadRoot ||
      !['gallery', 'pdf', 'video'].includes(type)) {
    return false;
  }

  const parsed = parsePrivateMediaReference(reference);
  if (!parsed || parsed.type !== type || !parsed.serveable) return false;
  const canonicalReference = 'uploads/' + type + '/' + parsed.filename;
  if (reference !== canonicalReference && reference !== '/' + canonicalReference) return false;

  const storedReferences = [
    'uploads/' + type + '/' + parsed.filename,
    '/uploads/' + type + '/' + parsed.filename,
  ];
  const query = {
    $or: fields.map((field) => ({
      [field]: { $in: storedReferences },
    })),
  };

  let stillReferenced;
  try {
    stillReferenced = await Model.exists(query);
  } catch {
    // A database lookup failure must never cause us to delete a file that
    // might still be referenced by a live resource record.
    return false;
  }
  if (stillReferenced) return false;

  return removeManagedUploadFile(uploadRoot, path.join(uploadRoot, parsed.filename));
}

module.exports = { removeUnreferencedManagedMediaFile };
