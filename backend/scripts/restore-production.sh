#!/usr/bin/env bash
set -euo pipefail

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

: "${MONGO_URI:?Set MONGO_URI to the target database for this restore.}"
: "${UPLOAD_STORAGE_ROOT:?Set UPLOAD_STORAGE_ROOT to the persistent upload volume.}"
: "${PRIVATE_DOCUMENT_STORAGE_ROOT:?Set PRIVATE_DOCUMENT_STORAGE_ROOT to the private document volume.}"
: "${BACKUP_AGE_IDENTITY_FILE:?Set BACKUP_AGE_IDENTITY_FILE to the age private identity file.}"
: "${BACKUP_FILE:?Set BACKUP_FILE to the encrypted pre-school backup file.}"
: "${RESTORE_CONFIRM:?Set RESTORE_CONFIRM=YES to confirm that this restore is intentional.}"
: "${RESTORE_DROP_DATABASE:?Set RESTORE_DROP_DATABASE=YES to replace the target database.}"

[[ "$RESTORE_CONFIRM" == "YES" ]] || { echo "Restore not confirmed. Set RESTORE_CONFIRM=YES." >&2; exit 1; }
[[ "$RESTORE_DROP_DATABASE" == "YES" ]] || { echo "Full restore requires RESTORE_DROP_DATABASE=YES. The selected MongoDB database will be replaced." >&2; exit 1; }
[[ -f "$BACKUP_FILE" && -f "$BACKUP_AGE_IDENTITY_FILE" ]] || { echo "Backup file and age identity file must exist." >&2; exit 1; }
[[ ! -L "$BACKUP_FILE" && ! -L "$BACKUP_AGE_IDENTITY_FILE" ]] || { echo "Backup and age identity inputs must not be symlinks." >&2; exit 1; }
[[ -f "$BACKUP_FILE.sha256" && ! -L "$BACKUP_FILE.sha256" ]] || { echo "A non-symlink SHA-256 sidecar is required for restore." >&2; exit 1; }
EXPECTED_BACKUP_SHA256="$(awk 'NR == 1 { print $1 }' "$BACKUP_FILE.sha256")"
[[ "$EXPECTED_BACKUP_SHA256" =~ ^[A-Fa-f0-9]{64}$ ]] || { echo "Backup checksum sidecar is malformed." >&2; exit 1; }
ACTUAL_BACKUP_SHA256="$(sha256sum "$BACKUP_FILE")"
ACTUAL_BACKUP_SHA256="${ACTUAL_BACKUP_SHA256%% *}"
[[ "$ACTUAL_BACKUP_SHA256" == "$EXPECTED_BACKUP_SHA256" ]] || { echo "Backup checksum verification failed." >&2; exit 1; }
chmod 600 "$BACKUP_AGE_IDENTITY_FILE"
[[ "$UPLOAD_STORAGE_ROOT" == /* && "$PRIVATE_DOCUMENT_STORAGE_ROOT" == /* ]] || { echo "Both restore storage roots must be absolute paths." >&2; exit 1; }
UPLOAD_STORAGE_ROOT="$(canonical_existing_directory "$UPLOAD_STORAGE_ROOT" "UPLOAD_STORAGE_ROOT")"
PRIVATE_DOCUMENT_STORAGE_ROOT="$(canonical_existing_directory "$PRIVATE_DOCUMENT_STORAGE_ROOT" "PRIVATE_DOCUMENT_STORAGE_ROOT")"

command -v age >/dev/null 2>&1 || { echo "age is required." >&2; exit 1; }
command -v tar >/dev/null 2>&1 || { echo "tar is required." >&2; exit 1; }
command -v mongorestore >/dev/null 2>&1 || { echo "mongorestore is required (MongoDB Database Tools)." >&2; exit 1; }
command -v rsync >/dev/null 2>&1 || { echo "rsync is required." >&2; exit 1; }

[[ "$UPLOAD_STORAGE_ROOT" != "/" && "$PRIVATE_DOCUMENT_STORAGE_ROOT" != "/" ]] || { echo "A storage root cannot be the filesystem root." >&2; exit 1; }
[[ "$UPLOAD_STORAGE_ROOT" != "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]] || { echo "Upload and private document roots must be separate." >&2; exit 1; }
case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in "$UPLOAD_STORAGE_ROOT/"*) echo "Private documents cannot be nested inside uploads." >&2; exit 1 ;; esac
case "$UPLOAD_STORAGE_ROOT/" in "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Uploads cannot be nested inside private documents." >&2; exit 1 ;; esac
FIRST_TARGET_SYMLINK="$(find "$UPLOAD_STORAGE_ROOT" "$PRIVATE_DOCUMENT_STORAGE_ROOT" -type l -print -quit)"
if [[ -n "$FIRST_TARGET_SYMLINK" ]]; then
  echo "Restore stopped because a target volume already contains a symbolic link: $FIRST_TARGET_SYMLINK" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$TMP_DIR/restore"

age -d -i "$BACKUP_AGE_IDENTITY_FILE" -o "$TMP_DIR/backup.tar.gz" "$BACKUP_FILE"

# Archives are produced by this application, but validate members before
# extraction because the age public recipient is not a trust boundary.
ARCHIVE_MEMBERS="$TMP_DIR/archive-members.txt"
ARCHIVE_TYPES="$TMP_DIR/archive-types.txt"
tar -tzf "$TMP_DIR/backup.tar.gz" > "$ARCHIVE_MEMBERS"
while IFS= read -r member; do
  normalized="${member#./}"
  case "$normalized" in
    ""|.) ;;
    /*|..|../*|*/../*|*/..) echo "Backup archive contains an unsafe path." >&2; exit 1 ;;
    mongo.archive.gz|manifest.json|uploads|uploads/*|private-documents|private-documents/*) ;;
    *) echo "Backup archive contains an unexpected path: $normalized" >&2; exit 1 ;;
  esac
done < "$ARCHIVE_MEMBERS"
tar -tvzf "$TMP_DIR/backup.tar.gz" > "$ARCHIVE_TYPES"
if awk 'substr($0, 1, 1) ~ /[lhbcp]/ { found = 1 } END { exit found ? 0 : 1 }' "$ARCHIVE_TYPES"; then
  echo "Backup archive contains a link or special file. Restore was stopped." >&2
  exit 1
fi
tar --no-same-owner --no-same-permissions -xzf "$TMP_DIR/backup.tar.gz" -C "$TMP_DIR/restore"

[[ -s "$TMP_DIR/restore/mongo.archive.gz" && -s "$TMP_DIR/restore/manifest.json" ]] || { echo "Backup does not contain a MongoDB archive and manifest." >&2; exit 1; }
[[ -d "$TMP_DIR/restore/uploads" && -d "$TMP_DIR/restore/private-documents" ]] || { echo "Backup does not contain both file-storage volumes." >&2; exit 1; }

MONGO_CONFIG="$TMP_DIR/mongorestore.yml"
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

DATABASE_NAME="$(python3 - "$MONGO_CONFIG" "$TMP_DIR/restore/manifest.json" <<'PY'
import hashlib
import json
import os
import re
import sys
from urllib.parse import unquote, urlsplit

try:
    line = open(sys.argv[1], encoding='utf-8').read().strip()
    if not line.startswith('uri: '):
        raise ValueError('MongoDB restore config file is invalid')
    uri = json.loads(line[5:])
    parsed = urlsplit(uri)
    if parsed.scheme not in ('mongodb', 'mongodb+srv'):
        raise ValueError('unsupported MongoDB URI scheme')
    target_name = unquote(parsed.path.lstrip('/').split('/', 1)[0])
    if not target_name or not re.fullmatch(r'[A-Za-z0-9_-]{1,63}', target_name):
        raise ValueError('MONGO_URI must name one database')
    authority = parsed.netloc.rsplit('@', 1)[-1].lower()
    endpoint = ','.join(sorted(authority.split(',')))
    target_endpoint_sha256 = hashlib.sha256(endpoint.encode('utf-8')).hexdigest()
    with open(sys.argv[2], encoding='utf-8') as handle:
        manifest = json.load(handle)
    if manifest.get('format') != 'pre-school-full-backup-v1':
        raise ValueError('unsupported full-backup manifest format')
    source_name = manifest.get('databaseName')
    if not isinstance(source_name, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,63}', source_name):
        raise ValueError('manifest database name is invalid')
    if target_name != source_name:
        raise ValueError('MONGO_URI database name must match the database recorded in the backup manifest')
    source_endpoint_sha256 = manifest.get('sourceEndpointSha256')
    if not isinstance(source_endpoint_sha256, str) or not re.fullmatch(r'[a-f0-9]{64}', source_endpoint_sha256):
        raise ValueError('manifest source endpoint fingerprint is invalid')
    if target_endpoint_sha256 == source_endpoint_sha256:
        same_endpoint_enabled = os.environ.get('RESTORE_ALLOW_SAME_SOURCE_ENDPOINT', '') == 'YES'
        expected_confirmation = 'RESTORE SAME SOURCE DATABASE ' + target_name
        same_endpoint_confirmation = os.environ.get('RESTORE_SAME_SOURCE_ENDPOINT_CONFIRM', '')
        if not same_endpoint_enabled or same_endpoint_confirmation != expected_confirmation:
            raise ValueError(
                'restore target matches the source MongoDB endpoint; set RESTORE_ALLOW_SAME_SOURCE_ENDPOINT=YES '
                + 'and RESTORE_SAME_SOURCE_ENDPOINT_CONFIRM="' + expected_confirmation + '" only for an approved disaster recovery'
            )
    if manifest.get('contents') != ['mongo.archive.gz', 'uploads/', 'private-documents/']:
        raise ValueError('backup manifest contents are incomplete or unsupported')
    print(target_name)
except Exception as error:
    print('Backup manifest or target database is invalid: ' + str(error), file=sys.stderr)
    raise SystemExit(2)
PY
)" || exit 1
if [[ "${RESTORE_ALLOW_SAME_SOURCE_ENDPOINT:-NO}" == "YES" ]]; then
  echo "WARNING: restoring database \"$DATABASE_NAME\" back to the source MongoDB deployment. This is an explicitly confirmed disaster-recovery operation."
else
  echo "Restoring MongoDB database \"$DATABASE_NAME\" to a separate endpoint. The target database will be dropped and recreated from the backup."
fi
mongorestore --config "$MONGO_CONFIG" --archive="$TMP_DIR/restore/mongo.archive.gz" --gzip --drop --objcheck --stopOnError

# --delete is intentional: the restored file volumes must match the same
# point-in-time snapshot as the database records.
rsync -a --delete "$TMP_DIR/restore/uploads/" "$UPLOAD_STORAGE_ROOT/"
rsync -a --delete "$TMP_DIR/restore/private-documents/" "$PRIVATE_DOCUMENT_STORAGE_ROOT/"
chmod 750 "$UPLOAD_STORAGE_ROOT"
chmod 700 "$PRIVATE_DOCUMENT_STORAGE_ROOT"
find "$UPLOAD_STORAGE_ROOT" -type d -exec chmod 750 {} +
find "$PRIVATE_DOCUMENT_STORAGE_ROOT" -type d -exec chmod 700 {} +
find "$UPLOAD_STORAGE_ROOT" -type f -exec chmod 600 {} +
find "$PRIVATE_DOCUMENT_STORAGE_ROOT" -type f -exec chmod 600 {} +

echo "Restore completed. Verify /api/ready and test student photos, private documents, PDFs and videos before reopening the school portal."
