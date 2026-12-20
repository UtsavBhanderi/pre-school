'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UPLOAD_DIRECTORIES = Object.freeze(['students', 'teachers', 'gallery', 'pdf', 'video']);
const DOCUMENT_DIRECTORY = 'student-documents';

function sameStoragePath(left, right) {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function resolveConfiguredDirectory(value, fallback, name, env = process.env) {
  const configured = String(value || '').trim();
  if (!configured) return path.resolve(fallback);
  if (!path.isAbsolute(configured)) {
    if (String(env.NODE_ENV || '').trim() === 'production') {
      throw new Error(name + ' must be an absolute path in production.');
    }
    return path.resolve(process.cwd(), configured);
  }
  return path.resolve(configured);
}

function getUploadStorageRoot(env = process.env) {
  return resolveConfiguredDirectory(
    env.UPLOAD_STORAGE_ROOT,
    path.resolve(__dirname, '../uploads'),
    'UPLOAD_STORAGE_ROOT',
    env,
  );
}

function getUploadDirectory(type, env = process.env) {
  if (!UPLOAD_DIRECTORIES.includes(type)) {
    throw new TypeError('Unsupported managed upload directory.');
  }
  return path.join(getUploadStorageRoot(env), type);
}

function getStudentDocumentStorageRoot(env = process.env) {
  return resolveConfiguredDirectory(
    env.PRIVATE_DOCUMENT_STORAGE_ROOT,
    path.resolve(__dirname, '../private-files/student-documents'),
    'PRIVATE_DOCUMENT_STORAGE_ROOT',
    env,
  );
}

function assertRealDirectory(directory) {
  const resolvedPath = path.resolve(directory);
  const directoryInfo = fs.lstatSync(resolvedPath);
  const realPath = fs.realpathSync(resolvedPath);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory() || !sameStoragePath(realPath, resolvedPath)) {
    throw new Error('Configured storage directory must not be a symlink or pass through a symlinked parent: ' + path.basename(directory));
  }
}

function ensureDirectory(directory, mode) {
  fs.mkdirSync(directory, { recursive: true, mode });
  assertRealDirectory(directory);
  try {
    fs.chmodSync(directory, mode);
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  }
}

function ensureStorageRoot(directory, mode, env = process.env) {
  if (String(env.NODE_ENV || '').trim() === 'production') {
    // Production roots are mount points supplied by the host. Never create a
    // replacement directory if a persistent volume was not mounted.
    assertRealDirectory(directory);
    fs.chmodSync(directory, mode);
    return;
  }
  ensureDirectory(directory, mode);
}

function isSameOrNestedPath(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function ensureUploadDirectoriesSync(env = process.env) {
  const root = getUploadStorageRoot(env);
  const documentRoot = getStudentDocumentStorageRoot(env);
  if (isSameOrNestedPath(root, documentRoot) || isSameOrNestedPath(documentRoot, root)) {
    throw new Error('PRIVATE_DOCUMENT_STORAGE_ROOT and UPLOAD_STORAGE_ROOT must be separate, non-overlapping directories.');
  }
  ensureStorageRoot(root, 0o750, env);
  for (const type of UPLOAD_DIRECTORIES) ensureDirectory(getUploadDirectory(type, env), 0o750);
  ensureStorageRoot(documentRoot, 0o700, env);
  return { uploadRoot: root, privateDocumentRoot: documentRoot };
}

async function checkDirectoryWritable(directory) {
  const resolvedPath = path.resolve(directory);
  const [stat, realPath] = await Promise.all([
    fs.promises.lstat(resolvedPath),
    fs.promises.realpath(resolvedPath),
  ]);
  if (stat.isSymbolicLink() || !stat.isDirectory() || !sameStoragePath(realPath, resolvedPath)) {
    throw new Error('Storage path must not be a symlink or pass through a symlinked parent.');
  }
  await fs.promises.access(resolvedPath, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);

  const probePath = path.join(directory, '.preschool-storage-check-' + crypto.randomUUID());
  let handle;
  try {
    handle = await fs.promises.open(probePath, 'wx', 0o600);
    await handle.writeFile('storage-ready');
    await handle.close();
    handle = null;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.promises.unlink(probePath).catch(() => {});
  }
}

async function checkUploadStorage(env = process.env) {
  const uploadRoot = getUploadStorageRoot(env);
  const privateDocumentRoot = getStudentDocumentStorageRoot(env);
  if (isSameOrNestedPath(uploadRoot, privateDocumentRoot) || isSameOrNestedPath(privateDocumentRoot, uploadRoot)) {
    return {
      ready: false,
      uploadRoot,
      privateDocumentRoot,
      directories: [],
      reason: 'storage_roots_overlap',
    };
  }
  const checks = [
    ...UPLOAD_DIRECTORIES.map((type) => ({ name: type, directory: getUploadDirectory(type, env), private: true })),
    { name: DOCUMENT_DIRECTORY, directory: privateDocumentRoot, private: true },
  ];
  const results = await Promise.all(checks.map(async (item) => {
    try {
      await checkDirectoryWritable(item.directory);
      return { name: item.name, writable: true, private: item.private };
    } catch (error) {
      return { name: item.name, writable: false, private: item.private, reason: error?.code || error?.name || 'storage_error' };
    }
  }));
  let uploadRootReady = false;
  try {
    await checkDirectoryWritable(uploadRoot);
    uploadRootReady = true;
  } catch {
    uploadRootReady = false;
  }
  const ready = uploadRootReady && results.every((item) => item.writable);
  return {
    ready,
    uploadRoot,
    privateDocumentRoot,
    directories: results.map(({ name, writable, private: isPrivate, reason }) => ({
      name, writable, private: isPrivate, ...(reason ? { reason } : {}),
    })),
  };
}

module.exports = {
  UPLOAD_DIRECTORIES,
  sameStoragePath,
  getUploadStorageRoot,
  getUploadDirectory,
  getStudentDocumentStorageRoot,
  ensureUploadDirectoriesSync,
  checkUploadStorage,
};
