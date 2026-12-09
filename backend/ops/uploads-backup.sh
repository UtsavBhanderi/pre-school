#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
UPLOADS_DIR="${UPLOADS_DIR:-"$SCRIPT_DIR/../uploads"}"
BACKUP_DIR="${BACKUP_DIR:-"$SCRIPT_DIR/../backups"}"
MAX_UPLOAD_BACKUP_BYTES="${MAX_UPLOAD_BACKUP_BYTES:-21474836480}"

for command_name in age sha256sum python3 date stat tar; do
  command -v "$command_name" >/dev/null 2>&1 || {
    printf 'Required tool is missing: %s\n' "$command_name" >&2
    exit 1
  }
done

: "${BACKUP_AGE_RECIPIENT:?Set BACKUP_AGE_RECIPIENT to the age public recipient for encrypted backups.}"
: "${BACKUP_SOURCE_LABEL:?Set BACKUP_SOURCE_LABEL to a non-sensitive name such as production-weekly.}"

if ! [[ "$BACKUP_SOURCE_LABEL" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]]; then
  printf 'BACKUP_SOURCE_LABEL must be 1–80 safe letters, numbers, dots, underscores or hyphens.\n' >&2
  exit 1
fi

mkdir -p -- "$UPLOADS_DIR"
[[ -d "$UPLOADS_DIR" && ! -L "$UPLOADS_DIR" ]] || {
  printf 'UPLOADS_DIR must be a real directory, not a symlink.\n' >&2
  exit 1
}
UPLOADS_DIR="$(cd -- "$UPLOADS_DIR" && pwd -P)"
python3 - "$UPLOADS_DIR" "$BACKUP_DIR" <<'PY'
import os
import sys
uploads = os.path.realpath(sys.argv[1])
backups = os.path.realpath(os.path.abspath(sys.argv[2]))
if os.path.commonpath([uploads, backups]) == uploads:
    print('BACKUP_DIR must be outside UPLOADS_DIR to avoid recursive backups.', file=sys.stderr)
    raise SystemExit(2)
PY
mkdir -p -- "$BACKUP_DIR"
chmod 700 -- "$BACKUP_DIR"
BACKUP_DIR="$(cd -- "$BACKUP_DIR" && pwd -P)"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
archive_name="uploads-${timestamp}.tar.gz.age"
metadata_name="${archive_name}.meta.json"
final_archive="$BACKUP_DIR/$archive_name"
final_metadata="$BACKUP_DIR/$metadata_name"

if [[ -e "$final_archive" || -e "$final_metadata" ]]; then
  printf 'Refusing to overwrite an existing uploads backup artifact.\n' >&2
  exit 1
fi

temp_dir="$(mktemp -d "$BACKUP_DIR/.uploads-backup-tmp.XXXXXX")"
chmod 700 -- "$temp_dir"
cleanup() { rm -rf -- "$temp_dir"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

plain_archive="$temp_dir/uploads.tar.gz"
encrypted_archive="$temp_dir/$archive_name"
metadata_tmp="$temp_dir/$metadata_name"

# Reject symlinks, special files, unsafe path names and oversized volumes before
# tar sees the source tree. This avoids following attacker-controlled filesystem links.
upload_stats="$(python3 - "$UPLOADS_DIR" "$MAX_UPLOAD_BACKUP_BYTES" <<'PY'
import os
import re
import sys

root, max_bytes_text = sys.argv[1:]
try:
    maximum = int(max_bytes_text)
    if maximum < 1:
        raise ValueError('backup size limit must be positive')
    root = os.path.realpath(root)
    if not os.path.isdir(root) or os.path.islink(sys.argv[1]):
        raise ValueError('uploads root must be a real directory')
    file_count = 0
    total_bytes = 0
    for current, directories, filenames in os.walk(root, topdown=True, followlinks=False):
        for name in list(directories):
            path = os.path.join(current, name)
            if os.path.islink(path) or not os.path.isdir(path):
                raise ValueError('symlink or non-directory entry found in uploads storage')
            relative = os.path.relpath(path, root)
            if relative.startswith(os.sep) or any(part in ('', '.', '..') for part in relative.split(os.sep)) or '\\' in relative:
                raise ValueError('unsafe directory path found in uploads storage')
        for name in filenames:
            path = os.path.join(current, name)
            if os.path.islink(path) or not os.path.isfile(path):
                raise ValueError('symlink or special file found in uploads storage')
            relative = os.path.relpath(path, root)
            if relative.startswith(os.sep) or any(part in ('', '.', '..') for part in relative.split(os.sep)) or '\\' in relative:
                raise ValueError('unsafe file path found in uploads storage')
            size = os.stat(path, follow_symlinks=False).st_size
            if size < 0:
                raise ValueError('invalid file size in uploads storage')
            total_bytes += size
            file_count += 1
            if total_bytes > maximum:
                raise ValueError('uploads storage exceeds MAX_UPLOAD_BACKUP_BYTES')
    print(file_count, total_bytes)
except Exception as error:
    print('Unsafe uploads storage; refusing backup: ' + str(error), file=sys.stderr)
    raise SystemExit(2)
PY
)" || exit 1
read -r upload_file_count upload_total_bytes <<< "$upload_stats"

printf 'Archiving %s uploaded files (%s bytes)...\n' "$upload_file_count" "$upload_total_bytes"
tar -czf "$plain_archive" -C "$UPLOADS_DIR" .
[[ -s "$plain_archive" ]] || { printf 'Uploads archive is empty; refusing to continue.\n' >&2; exit 1; }

printf 'Encrypting uploads archive with age...\n'
age --recipient "$BACKUP_AGE_RECIPIENT" --output "$encrypted_archive" "$plain_archive"
[[ -s "$encrypted_archive" ]] || { printf 'Encrypted uploads archive is empty; refusing to continue.\n' >&2; exit 1; }

archive_sha256="$(sha256sum "$encrypted_archive" | awk '{print $1}')"
archive_size="$(stat -c '%s' "$encrypted_archive" 2>/dev/null || stat -f '%z' "$encrypted_archive")"
created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

python3 - "$metadata_tmp" "$archive_name" "$archive_sha256" "$archive_size" "$created_at" "$BACKUP_SOURCE_LABEL" "$upload_file_count" "$upload_total_bytes" <<'PY'
import json
import os
import sys

path, archive, digest, size, created, source_label, file_count, total_bytes = sys.argv[1:]
metadata = {
    'format': 'preschool-uploads-backup-v1',
    'archive': archive,
    'createdAtUtc': created,
    'sourceLabel': source_label,
    'encryption': 'age',
    'sha256': digest,
    'sizeBytes': int(size),
    'fileCount': int(file_count),
    'totalFileBytes': int(total_bytes),
}
with open(path, 'w', encoding='utf-8') as handle:
    json.dump(metadata, handle, indent=2)
    handle.write('\n')
os.chmod(path, 0o600)
PY

chmod 600 -- "$encrypted_archive" "$metadata_tmp"
mv -- "$encrypted_archive" "$final_archive"
mv -- "$metadata_tmp" "$final_metadata"
printf 'Encrypted uploads archive created: %s\n' "$final_archive"
printf 'Metadata: %s\n' "$final_metadata"
printf 'Uploads SHA-256: %s\n' "$archive_sha256"
printf 'Copy both matching files to approved encrypted off-host storage and rehearse restores regularly.\n'
