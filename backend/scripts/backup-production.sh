#!/usr/bin/env bash
set -euo pipefail
umask 077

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

command -v "$MONGODUMP_BIN" >/dev/null 2>&1 || { echo "mongodump is required (MongoDB Database Tools 100.3+)." >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "tar is required." >&2; exit 1; }
command -v age >/dev/null 2>&1 || { echo "age is required for encrypted backups." >&2; exit 1; }
command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is required." >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "python3 is required." >&2; exit 1; }

canonical_existing_directory() {
  local configured="$1"
  local label="$2"
  local canonical
  [[ -d "$configured" ]] || { echo "$label must already exist." >&2; return 1; }
  canonical="$(realpath -e "$configured")" || { echo "$label could not be resolved." >&2; return 1; }
  local expected="${configured%/}"
  if [[ "$canonical" != "$expected" || "$canonical" == "/" ]]; then
    echo "$label must be a canonical, non-symlink directory path (including every parent directory)." >&2
    return 1
  fi
  printf '%s' "$canonical"
}

UPLOAD_STORAGE_ROOT="$(canonical_existing_directory "$UPLOAD_STORAGE_ROOT" "UPLOAD_STORAGE_ROOT")"
PRIVATE_DOCUMENT_STORAGE_ROOT="$(canonical_existing_directory "$PRIVATE_DOCUMENT_STORAGE_ROOT" "PRIVATE_DOCUMENT_STORAGE_ROOT")"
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

BACKUP_OUTPUT_NAME="$(basename "$BACKUP_OUTPUT_DIR")"
BACKUP_OUTPUT_PARENT="$(canonical_existing_directory "$(dirname "$BACKUP_OUTPUT_DIR")" "BACKUP_OUTPUT_PARENT")"
[[ -n "$BACKUP_OUTPUT_NAME" && "$BACKUP_OUTPUT_NAME" != "." && "$BACKUP_OUTPUT_NAME" != ".." ]] || { echo "Choose a valid backup output directory." >&2; exit 1; }
BACKUP_OUTPUT_DIR="$BACKUP_OUTPUT_PARENT/$BACKUP_OUTPUT_NAME"
case "$BACKUP_OUTPUT_DIR/" in
  "$UPLOAD_STORAGE_ROOT/"*) echo "Backup output must be outside the live uploads volume." >&2; exit 1 ;;
  "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Backup output must be outside the private documents volume." >&2; exit 1 ;;
esac
[[ ! -L "$BACKUP_OUTPUT_DIR" ]] || { echo "Backup output directory must not be a symlink." >&2; exit 1; }
if [[ ! -e "$BACKUP_OUTPUT_DIR" ]]; then
  mkdir "$BACKUP_OUTPUT_DIR"
fi
BACKUP_OUTPUT_DIR="$(canonical_existing_directory "$BACKUP_OUTPUT_DIR" "BACKUP_OUTPUT_DIR")"
chmod 700 "$BACKUP_OUTPUT_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_FILE="$BACKUP_OUTPUT_DIR/pre-school-$STAMP.tar.gz.age"
CHECKSUM_FILE="$BACKUP_FILE.sha256"
[[ ! -e "$BACKUP_FILE" && ! -e "$CHECKSUM_FILE" ]] || { echo "A backup with this timestamp already exists; refusing to overwrite it." >&2; exit 1; }

TMP_DIR="$(mktemp -d)"
TEMP_BACKUP=""
TEMP_CHECKSUM=""
trap 'rm -rf "$TMP_DIR"; [[ -z "$TEMP_BACKUP" ]] || rm -f "$TEMP_BACKUP"; [[ -z "$TEMP_CHECKSUM" ]] || rm -f "$TEMP_CHECKSUM"' EXIT

MONGO_CONFIG="$TMP_DIR/mongodump.yml"
python3 - "$MONGO_CONFIG" <<'PY'
import json
import os
import sys

config_path = sys.argv[1]
uri = os.environ.get('MONGO_URI', '')
if not uri:
    raise SystemExit('MONGO_URI is missing')
with open(config_path, 'w', encoding='utf-8') as handle:
    handle.write('uri: ' + json.dumps(uri) + '\n')
os.chmod(config_path, 0o600)
PY

DATABASE_INFO="$(python3 - "$MONGO_CONFIG" <<'PY'
import hashlib
import json
import re
import sys
from urllib.parse import unquote, urlsplit

try:
    line = open(sys.argv[1], encoding='utf-8').read().strip()
    if not line.startswith('uri: '):
        raise ValueError('MongoDB config file is invalid')
    uri = json.loads(line[5:])
    parsed = urlsplit(uri)
    if parsed.scheme not in ('mongodb', 'mongodb+srv'):
        raise ValueError('unsupported MongoDB URI scheme')
    database = unquote(parsed.path.lstrip('/').split('/', 1)[0])
    if not database or not re.fullmatch(r'[A-Za-z0-9_-]{1,63}', database):
        raise ValueError('MONGO_URI must name one database using letters, numbers, underscores or hyphens')
    if database.lower() in {'admin', 'config', 'local'}:
        raise ValueError('backing up a MongoDB system database is not supported')
    authority = parsed.netloc.rsplit('@', 1)[-1].lower()
    endpoint = ','.join(sorted(authority.split(',')))
    endpoint_sha256 = hashlib.sha256(endpoint.encode('utf-8')).hexdigest()
    print(database + '|' + endpoint_sha256)
except Exception as error:
    print('Invalid MongoDB backup configuration: ' + str(error), file=sys.stderr)
    raise SystemExit(2)
PY
)" || exit 1
IFS='|' read -r DATABASE_NAME SOURCE_ENDPOINT_SHA256 <<< "$DATABASE_INFO"

mkdir -p "$TMP_DIR/bundle/uploads" "$TMP_DIR/bundle/private-documents"
"$MONGODUMP_BIN" --config "$MONGO_CONFIG" --db "$DATABASE_NAME" --archive="$TMP_DIR/bundle/mongo.archive.gz" --gzip --readPreference=primary
[[ -s "$TMP_DIR/bundle/mongo.archive.gz" ]] || { echo "MongoDB backup archive is empty." >&2; exit 1; }

# Validate both storage trees before copying or archiving them. Upload files can
# be nested under type folders; private student documents must be flat UUIDs.
python3 - "$UPLOAD_STORAGE_ROOT" "$PRIVATE_DOCUMENT_STORAGE_ROOT" "$BACKUP_MAX_UPLOAD_BYTES" <<'PY'
import os
import re
import sys

uploads_root, documents_root, max_upload_bytes_text = sys.argv[1:]
try:
    max_upload_bytes = int(max_upload_bytes_text)
    if max_upload_bytes < 1:
        raise ValueError('BACKUP_MAX_UPLOAD_BYTES must be positive')

    def safe_relative(root, full_path):
        relative = os.path.relpath(full_path, root)
        parts = relative.split(os.sep)
        if relative.startswith(os.sep) or '\\' in relative or any(part in ('', '.', '..') for part in parts):
            raise ValueError('unsafe path in persistent storage')
        return relative

    allowed_upload_directories = {
        'students', 'teachers', 'gallery', 'pdf', 'video',
    }
    allowed_extensions = {
        'students': {'.jpg', '.jpeg', '.png', '.webp', '.gif'},
        'teachers': {'.jpg', '.jpeg', '.png', '.webp', '.gif'},
        'gallery': {'.jpg', '.jpeg', '.png', '.webp', '.gif'},
        'pdf': {'.pdf'},
        'video': {'.mp4', '.webm', '.mov', '.m4v', '.ogv'},
    }
    upload_bytes = 0
    for directory_entry in os.scandir(uploads_root):
        if directory_entry.is_symlink() or not directory_entry.is_dir(follow_symlinks=False):
            raise ValueError('uploads root contains an unexpected file or symlink')
        category = directory_entry.name
        if category not in allowed_upload_directories:
            raise ValueError('unexpected directory in uploads root: ' + category)
        for entry in os.scandir(directory_entry.path):
            if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                raise ValueError('managed upload folders must contain only regular files')
            if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,239}', entry.name):
                raise ValueError('unsafe managed upload filename')
            extension = os.path.splitext(entry.name)[1].lower()
            if extension not in allowed_extensions[category]:
                raise ValueError('unsupported file extension in uploads/' + category)
            file_stat = entry.stat(follow_symlinks=False)
            if file_stat.st_nlink > 1:
                raise ValueError('hard-linked file in upload storage')
            if file_stat.st_size < 0:
                raise ValueError('invalid upload file size')
            upload_bytes += file_stat.st_size
            if upload_bytes > max_upload_bytes:
                raise ValueError('upload storage exceeds BACKUP_MAX_UPLOAD_BYTES')
    document_pattern = re.compile(
        r'[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(pdf|jpg|jpeg|png|webp)',
        re.I,
    )
    document_bytes = 0
    for entry in os.scandir(documents_root):
        if not entry.is_file(follow_symlinks=False) or entry.is_symlink() or not document_pattern.fullmatch(entry.name):
            raise ValueError('unexpected file or folder in private student-document storage')
        document_stat = entry.stat(follow_symlinks=False)
        if document_stat.st_nlink > 1:
            raise ValueError('hard-linked private student document')
        if document_stat.st_size < 1 or document_stat.st_size > 10 * 1024 * 1024:
            raise ValueError('private student document size is outside the allowed range')
        document_bytes += document_stat.st_size
        if document_bytes > 5 * 1024 * 1024 * 1024:
            raise ValueError('private student documents exceed 5 GB')
    print('validated upload bytes:', upload_bytes, 'private document bytes:', document_bytes)
except Exception as error:
    print('Unsafe persistent storage; refusing backup: ' + str(error), file=sys.stderr)
    raise SystemExit(2)
PY

cp -a "$UPLOAD_STORAGE_ROOT/." "$TMP_DIR/bundle/uploads/"
cp -a "$PRIVATE_DOCUMENT_STORAGE_ROOT/." "$TMP_DIR/bundle/private-documents/"

FIRST_BUNDLE_SYMLINK="$(find "$TMP_DIR/bundle" -type l -print -quit)"
if [[ -n "$FIRST_BUNDLE_SYMLINK" ]]; then
  echo "Backup stopped because a copied storage entry is a symlink." >&2
  exit 1
fi

python3 - "$TMP_DIR/bundle/manifest.json" "$DATABASE_NAME" "$SOURCE_ENDPOINT_SHA256" "$STAMP" <<'PY'
import json
import os
import sys

path, database, endpoint_sha256, created = sys.argv[1:]
with open(path, 'w', encoding='utf-8') as handle:
    json.dump({
        'format': 'pre-school-full-backup-v1',
        'databaseName': database,
        'sourceEndpointSha256': endpoint_sha256,
        'createdAtUtc': created,
        'contents': ['mongo.archive.gz', 'uploads/', 'private-documents/'],
    }, handle, indent=2)
    handle.write('\n')
os.chmod(path, 0o600)
PY

tar -czf "$TMP_DIR/pre-school-backup.tar.gz" -C "$TMP_DIR/bundle" .
BACKUP_FILE="$BACKUP_OUTPUT_DIR/pre-school-$STAMP.tar.gz.age"
CHECKSUM_FILE="$BACKUP_FILE.sha256"
TEMP_BACKUP="$BACKUP_OUTPUT_DIR/.pre-school-$STAMP.tar.gz.age.tmp.$$.$RANDOM"
TEMP_CHECKSUM="$BACKUP_OUTPUT_DIR/.pre-school-$STAMP.tar.gz.age.sha256.tmp.$$.$RANDOM"
age -r "$BACKUP_AGE_RECIPIENT" -o "$TEMP_BACKUP" "$TMP_DIR/pre-school-backup.tar.gz"
chmod 600 "$TEMP_BACKUP"
DIGEST="$(sha256sum "$TEMP_BACKUP" | awk '{print $1}')"
printf '%s  %s\n' "$DIGEST" "$(basename "$BACKUP_FILE")" > "$TEMP_CHECKSUM"
chmod 600 "$TEMP_CHECKSUM"
mv "$TEMP_CHECKSUM" "$CHECKSUM_FILE"
TEMP_CHECKSUM=""
mv "$TEMP_BACKUP" "$BACKUP_FILE"
TEMP_BACKUP=""

if [[ "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]] && (( BACKUP_RETENTION_DAYS > 0 )); then
  find "$BACKUP_OUTPUT_DIR" -maxdepth 1 -type f \
    \( -name 'pre-school-*.tar.gz.age' -o -name 'pre-school-*.tar.gz.age.sha256' \) \
    -mtime "+$BACKUP_RETENTION_DAYS" -delete
fi

echo "Encrypted preschool backup created: $BACKUP_FILE"
echo "Checksum: $CHECKSUM_FILE"
echo "Store a second copy off-host. Keep the age identity key separately from the backup files."
