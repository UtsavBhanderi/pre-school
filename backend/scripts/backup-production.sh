#!/usr/bin/env bash
set -euo pipefail

: "${MONGO_URI:?Set MONGO_URI to the production database that must be backed up.}"
: "${UPLOAD_STORAGE_ROOT:?Set UPLOAD_STORAGE_ROOT to the persistent upload volume.}"
: "${PRIVATE_DOCUMENT_STORAGE_ROOT:?Set PRIVATE_DOCUMENT_STORAGE_ROOT to the private document volume.}"
: "${BACKUP_AGE_RECIPIENT:?Set BACKUP_AGE_RECIPIENT to the age public recipient key.}"
: "${BACKUP_QUIESCED:?Set BACKUP_QUIESCED=YES after pausing school writes or taking consistent filesystem snapshots.}"
[[ "$BACKUP_QUIESCED" == "YES" ]] || { echo "Backup requires BACKUP_QUIESCED=YES." >&2; exit 1; }

BACKUP_OUTPUT_DIR="${BACKUP_OUTPUT_DIR:-$HOME/pre-school-backups}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
BACKUP_MAX_UPLOAD_BYTES="${BACKUP_MAX_UPLOAD_BYTES:-21474836480}"
MONGODUMP_BIN="${MONGODUMP_BIN:-mongodump}"

DATABASE_NAME="$(python3 - "$MONGO_URI" <<'PY'
import re
import sys
from urllib.parse import unquote, urlsplit

try:
    parsed = urlsplit(sys.argv[1])
    if parsed.scheme not in ('mongodb', 'mongodb+srv'):
        raise ValueError('unsupported MongoDB URI scheme')
    name = unquote(parsed.path.lstrip('/').split('/', 1)[0])
    if not name or not re.fullmatch(r'[A-Za-z0-9_-]{1,63}', name):
        raise ValueError('MONGO_URI must name one database with letters, numbers, underscores or hyphens')
    if name.lower() in {'admin', 'config', 'local'}:
        raise ValueError('backing up a MongoDB system database is not supported')
    print(name)
except Exception as error:
    print('Invalid MONGO_URI: ' + str(error), file=sys.stderr)
    raise SystemExit(2)
PY
)" || exit 1



command -v "$MONGODUMP_BIN" >/dev/null 2>&1 || { echo "mongodump is required (MongoDB Database Tools)." >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "tar is required." >&2; exit 1; }
command -v age >/dev/null 2>&1 || { echo "age is required for encrypted backups." >&2; exit 1; }
command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is required." >&2; exit 1; }

[[ -d "$UPLOAD_STORAGE_ROOT" && -d "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]] || { echo "Both persistent storage roots must already exist." >&2; exit 1; }
[[ ! -L "$UPLOAD_STORAGE_ROOT" && ! -L "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]] || { echo "Persistent storage roots must not be symlinks." >&2; exit 1; }
UPLOAD_STORAGE_ROOT="$(realpath "$UPLOAD_STORAGE_ROOT")"
PRIVATE_DOCUMENT_STORAGE_ROOT="$(realpath "$PRIVATE_DOCUMENT_STORAGE_ROOT")"
[[ "$UPLOAD_STORAGE_ROOT" != "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]] || { echo "Upload and private document roots must be separate." >&2; exit 1; }
case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in
  "$UPLOAD_STORAGE_ROOT/"*) echo "Private documents cannot be nested inside the uploads volume." >&2; exit 1 ;;
esac
case "$UPLOAD_STORAGE_ROOT/" in
  "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Uploads cannot be nested inside the private documents volume." >&2; exit 1 ;;
esac

FIRST_STORAGE_SYMLINK="$(find "$UPLOAD_STORAGE_ROOT" "$PRIVATE_DOCUMENT_STORAGE_ROOT" -type l -print -quit)"
if [[ -n "$FIRST_STORAGE_SYMLINK" ]]; then
  echo "Backup stopped because a storage volume contains a symbolic link: $FIRST_STORAGE_SYMLINK" >&2
  exit 1
fi

mkdir -p "$BACKUP_OUTPUT_DIR"
[[ ! -L "$BACKUP_OUTPUT_DIR" ]] || { echo "Backup output directory must not be a symlink." >&2; exit 1; }
BACKUP_OUTPUT_DIR="$(realpath "$BACKUP_OUTPUT_DIR")"
chmod 700 "$BACKUP_OUTPUT_DIR"
case "$BACKUP_OUTPUT_DIR/" in
  "$UPLOAD_STORAGE_ROOT/"*) echo "Backup output must be outside the live uploads volume." >&2; exit 1 ;;
  "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Backup output must be outside the private documents volume." >&2; exit 1 ;;
esac
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_DIR="$(mktemp -d)"
TEMP_BACKUP=""
trap 'rm -rf "$TMP_DIR"; [[ -z "$TEMP_BACKUP" ]] || rm -f "$TEMP_BACKUP"' EXIT

mkdir -p "$TMP_DIR/bundle/uploads" "$TMP_DIR/bundle/private-documents"
MONGO_CONFIG="$TMP_DIR/mongodump.yml"
python3 - "$MONGO_CONFIG" "$MONGO_URI" <<'PY'
import json
import os
import sys

config_path, uri = sys.argv[1:]
with open(config_path, 'w', encoding='utf-8') as handle:
    handle.write('uri: ' + json.dumps(uri) + '\n')
os.chmod(config_path, 0o600)
PY
"$MONGODUMP_BIN" --config "$MONGO_CONFIG" --db "$DATABASE_NAME" --archive="$TMP_DIR/bundle/mongo.archive.gz" --gzip --readPreference=primary

python3 - "$TMP_DIR/bundle/manifest.json" "$DATABASE_NAME" "$STAMP" <<'PY'
import json
import os
import sys

path, database, created = sys.argv[1:]
with open(path, 'w', encoding='utf-8') as handle:
    json.dump({
        'format': 'pre-school-full-backup-v1',
        'databaseName': database,
        'createdAtUtc': created,
        'contents': ['mongo.archive.gz', 'uploads/', 'private-documents/'],
    }, handle, indent=2)
    handle.write('\n')
os.chmod(path, 0o600)
PY

# Validate both storage trees before copying or archiving them. The regular
# uploads volume has a configurable total size ceiling; private student docs
# must match the UUID-only names produced by the student-document route.
python3 - "$UPLOAD_STORAGE_ROOT" "$PRIVATE_DOCUMENT_STORAGE_ROOT" "$BACKUP_MAX_UPLOAD_BYTES" <<'PY'
import os
import re
import sys

uploads_root, documents_root, max_upload_bytes_text = sys.argv[1:]
max_upload_bytes = int(max_upload_bytes_text)
if max_upload_bytes < 1:
    raise ValueError('BACKUP_MAX_UPLOAD_BYTES must be positive')

def safe_relative(root, full_path):
    relative = os.path.relpath(full_path, root)
    parts = relative.split(os.sep)
    if relative.startswith(os.sep) or '\\\\' in relative or any(part in ('', '.', '..') for part in parts):
        raise ValueError('unsafe path in persistent storage')
    return relative

upload_bytes = 0
for current, directories, filenames in os.walk(uploads_root, topdown=True, followlinks=False):
    for name in list(directories):
        candidate = os.path.join(current, name)
        if os.path.islink(candidate) or not os.path.isdir(candidate):
            raise ValueError('symlink or special directory in upload storage')
        safe_relative(uploads_root, candidate)
    for name in filenames:
        candidate = os.path.join(current, name)
        if os.path.islink(candidate) or not os.path.isfile(candidate):
            raise ValueError('symlink or special file in upload storage')
        safe_relative(uploads_root, candidate)
        size = os.stat(candidate, follow_symlinks=False).st_size
        if size < 0:
            raise ValueError('invalid upload file size')
        upload_bytes += size
        if upload_bytes > max_upload_bytes:
            raise ValueError('upload storage exceeds BACKUP_MAX_UPLOAD_BYTES')

document_pattern = re.compile(
    r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\\.(pdf|jpg|jpeg|png|webp)',
    re.I,
)
document_bytes = 0
for entry in os.scandir(documents_root):
    if not entry.is_file(follow_symlinks=False) or entry.is_symlink() or not document_pattern.fullmatch(entry.name):
        raise ValueError('unexpected file or folder in private student-document storage')
    size = entry.stat(follow_symlinks=False).st_size
    if size < 1 or size > 10 * 1024 * 1024:
        raise ValueError('private student document size is outside the allowed range')
    document_bytes += size
    if document_bytes > 5 * 1024 * 1024 * 1024:
        raise ValueError('private student documents exceed 5 GB')
print('validated upload bytes:', upload_bytes, 'private document bytes:', document_bytes)
PY

# Preserve the relative layout while keeping private student documents outside
# the normal upload tree and inside the encrypted archive.
cp -a "$UPLOAD_STORAGE_ROOT/." "$TMP_DIR/bundle/uploads/"
cp -a "$PRIVATE_DOCUMENT_STORAGE_ROOT/." "$TMP_DIR/bundle/private-documents/"

tar -czf "$TMP_DIR/pre-school-backup.tar.gz" -C "$TMP_DIR/bundle" .
BACKUP_FILE="$BACKUP_OUTPUT_DIR/pre-school-$STAMP.tar.gz.age"
TEMP_BACKUP="$BACKUP_OUTPUT_DIR/.pre-school-$STAMP.tar.gz.age.tmp.$$.$RANDOM"
age -r "$BACKUP_AGE_RECIPIENT" -o "$TEMP_BACKUP" "$TMP_DIR/pre-school-backup.tar.gz"
chmod 600 "$TEMP_BACKUP"
mv -f "$TEMP_BACKUP" "$BACKUP_FILE"
TEMP_BACKUP=""
(
  cd "$BACKUP_OUTPUT_DIR"
  sha256sum "$(basename "$BACKUP_FILE")" > "$(basename "$BACKUP_FILE").sha256"
  chmod 600 "$(basename "$BACKUP_FILE").sha256"
)

if [[ "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]] && (( BACKUP_RETENTION_DAYS > 0 )); then
  find "$BACKUP_OUTPUT_DIR" -maxdepth 1 -type f \
    \( -name 'pre-school-*.tar.gz.age' -o -name 'pre-school-*.tar.gz.age.sha256' \) \
    -mtime "+$BACKUP_RETENTION_DAYS" -delete
fi

echo "Encrypted preschool backup created: $BACKUP_FILE"
echo "Store a second copy off-host. Keep the age identity key separately from the backup files."
