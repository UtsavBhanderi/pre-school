'use strict';

const fs = require('fs/promises');
const path = require('path');
const { sameStoragePath } = require('./uploadStorage');

function resolveManagedUploadPath(uploadRoot, candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const root = path.resolve(uploadRoot);
  const folder = path.basename(root);
  const raw = candidate.trim();
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  const prefixes = ['uploads/' + folder + '/', '/uploads/' + folder + '/'];
  const prefix = prefixes.find((value) => normalized.startsWith(value));
  let absolutePath;

  if (prefix) {
    const filename = normalized.slice(prefix.length);
    if (!filename || filename === '.' || filename === '..' || filename.includes('/')) return null;
    absolutePath = path.resolve(root, filename);
  } else if (path.isAbsolute(raw)) {
    absolutePath = path.resolve(raw);
  } else {
    if (!normalized || normalized === '.' || normalized === '..' || normalized.includes('/')) return null;
    absolutePath = path.resolve(root, normalized);
  }

  const relative = path.relative(root, absolutePath);
  if (!relative || relative === '.' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  if (path.dirname(absolutePath) !== root) return null;
  return absolutePath;
}

async function removeManagedUploadFile(uploadRoot, candidate) {
  const absolutePath = resolveManagedUploadPath(uploadRoot, candidate);
  if (!absolutePath) return false;

  try {
    const rootPath = path.resolve(uploadRoot);
    const [rootInfo, realRoot, realParent, fileInfo] = await Promise.all([
      fs.lstat(rootPath),
      fs.realpath(rootPath),
      fs.realpath(path.dirname(absolutePath)),
      fs.lstat(absolutePath),
    ]);
    // Never accept a symlink as the configured root or allow a parent folder
    // to redirect the file operation outside that root. A symlink at the file
    // itself is safe to unlink because lstat is used and unlink never follows it.
    if (rootInfo.isSymbolicLink() || !sameStoragePath(realRoot, rootPath) || realParent !== realRoot || fileInfo.isDirectory()) return false;
    await fs.unlink(absolutePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    return false;
  }
}

module.exports = { resolveManagedUploadPath, removeManagedUploadFile };
