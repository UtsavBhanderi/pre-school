#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
UPLOADS_DIR="${UPLOADS_DIR:-"$SCRIPT_DIR/../uploads"}"

for command_name in age sha256sum python3; do
  command -v "$command_name" >/dev/null 2>&1 || {
    printf 'Required tool is missing: %s\n' "$command_name" >&2
    exit 1
  }
done

: "${BACKUP_AGE_IDENTITY_FILE:?Set BACKUP_AGE_IDENTITY_FILE to the private age identity for this backup.}"
: "${RESTORE_TARGET_ENV:?Set RESTORE_TARGET_ENV=staging after confirming the destination.}"
: "${RESTORE_UPLOADS_DIR:?Set RESTORE_UPLOADS_DIR to an empty, separate staging uploads directory.}"
: "${RESTORE_APPROVED_BY:?Record the authorized approver for the restore rehearsal.}"
: "${RESTORE_CHANGE_TICKET:?Record the approved change or rehearsal ticket.}"

[[ "$RESTORE_TARGET_ENV" == "staging" ]] || {
  printf 'Refusing uploads restore: RESTORE_TARGET_ENV must be exactly "staging".\n' >&2
  exit 2
}
[[ -r "$BACKUP_AGE_IDENTITY_FILE" ]] || {
  printf 'The age identity file is missing or unreadable.\n' >&2
  exit 2
}
[[ ${#RESTORE_APPROVED_BY} -ge 2 && ${#RESTORE_CHANGE_TICKET} -ge 3 ]] || {
  printf 'Approver name and change-ticket reference must be provided.\n' >&2
  exit 2
}
[[ -n "${1:-}" ]] || {
  printf 'Usage: %s /path/to/uploads.tar.gz.age\n' "$0" >&2
  exit 2
}
archive_path="$(cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")"
[[ -f "$archive_path" && -s "$archive_path" ]] || {
  printf 'Uploads archive is missing or empty.\n' >&2
  exit 2
}
metadata_path="${archive_path}.meta.json"
[[ -f "$metadata_path" && -s "$metadata_path" ]] || {
  printf 'The matching uploads metadata file is missing. Refusing restore.\n' >&2
  exit 2
}

metadata_values="$(python3 - "$metadata_path" "$(basename -- "$archive_path")" <<'PY'
import json
import re
import sys

path, expected_archive = sys.argv[1:]
try:
    with open(path, encoding='utf-8') as handle:
        metadata = json.load(handle)
    if metadata.get('format') != 'preschool-uploads-backup-v1':
        raise ValueError('unsupported uploads backup metadata format')
    if metadata.get('archive') != expected_archive:
        raise ValueError('metadata does not describe the selected uploads archive')
    if metadata.get('encryption') != 'age':
        raise ValueError('uploads backup is not marked as age-encrypted')
    if not re.fullmatch(r'uploads-[0-9]{8}T[0-9]{6}Z[.]tar[.]gz[.]age', expected_archive):
        raise ValueError('invalid uploads archive filename')
    digest = metadata.get('sha256', '')
    size = metadata.get('sizeBytes')
    file_count = metadata.get('fileCount')
    total_bytes = metadata.get('totalFileBytes')
    if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest):
        raise ValueError('invalid uploads archive checksum in metadata')
    if not isinstance(size, int) or size < 1 or size > 25 * 1024 * 1024 * 1024:
        raise ValueError('invalid uploads archive size in metadata')
    if not isinstance(file_count, int) or file_count < 0 or file_count > 1000000:
        raise ValueError('invalid uploads file count in metadata')
    if not isinstance(total_bytes, int) or total_bytes < 0 or total_bytes > 20 * 1024 * 1024 * 1024:
        raise ValueError('invalid uploads file byte count in metadata')
    print('|'.join([digest, str(size), str(file_count), str(total_bytes)]))
except Exception as error:
    print('Invalid uploads backup metadata: ' + str(error), file=sys.stderr)
    raise SystemExit(2)
PY
)" || exit 1
IFS='|' read -r expected_sha256 expected_size expected_file_count expected_total_bytes <<< "$metadata_values"

actual_sha256="$(sha256sum "$archive_path" | awk '{print $1}')"
actual_size="$(wc -c < "$archive_path" | tr -d ' ')"
[[ "$actual_sha256" == "$expected_sha256" ]] || {
  printf 'Uploads archive checksum mismatch. Refusing restore.\n' >&2
  exit 2
}
[[ "$actual_size" == "$expected_size" ]] || {
  printf 'Uploads archive size mismatch. Refusing restore.\n' >&2
  exit 2
}

source_uploads_dir="$(cd -- "$UPLOADS_DIR" 2>/dev/null && pwd -P)" || {
  printf 'The live uploads directory does not exist; refusing restore.\n' >&2
  exit 2
}
python3 - "$source_uploads_dir" "$RESTORE_UPLOADS_DIR" <<'PY'
import os
import sys

source = os.path.realpath(sys.argv[1])
target_input = sys.argv[2]
if os.path.islink(target_input):
    print('Uploads restore destination must not be a symlink.', file=sys.stderr)
    raise SystemExit(2)
os.makedirs(target_input, mode=0o700, exist_ok=True)
target = os.path.realpath(target_input)
if os.path.commonpath([source, target]) in (source, target):
    print('Uploads restore directory must be separate from live uploads storage.', file=sys.stderr)
    raise SystemExit(2)
if not os.path.isdir(target):
    print('Uploads restore destination is not a directory.', file=sys.stderr)
    raise SystemExit(2)
if os.listdir(target):
    print('Uploads restore destination must be empty.', file=sys.stderr)
    raise SystemExit(2)
os.chmod(target, 0o700)
PY

temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/preschool-uploads-restore.XXXXXX")"
chmod 700 -- "$temp_dir"
cleanup() { rm -rf -- "$temp_dir"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
plain_archive="$temp_dir/uploads.tar.gz"

printf 'Decrypting uploads archive for the approved staging restore...\n'
age --decrypt --identity "$BACKUP_AGE_IDENTITY_FILE" --output "$plain_archive" "$archive_path"
[[ -s "$plain_archive" ]] || { printf 'Decrypted uploads archive is empty; refusing restore.\n' >&2; exit 1; }

python3 - "$plain_archive" "$RESTORE_UPLOADS_DIR" "$expected_file_count" "$expected_total_bytes" <<'PY'
import os
import posixpath
import shutil
import sys
import tarfile

archive_path, destination, expected_count_text, expected_bytes_text = sys.argv[1:]
expected_count, expected_bytes = int(expected_count_text), int(expected_bytes_text)
files = []
directories = set()
seen = set()
total_bytes = 0
maximum_bytes = 20 * 1024 * 1024 * 1024

try:
    with tarfile.open(archive_path, 'r:gz') as archive:
        members = archive.getmembers()
        for member in members:
            raw_name = member.name
            if raw_name.startswith('/'):
                raise ValueError('absolute path in uploads archive')
            normalized = posixpath.normpath(raw_name)
            if normalized in ('', '.'):
                if member.isdir():
                    continue
                raise ValueError('invalid root entry in uploads archive')
            parts = normalized.split('/')
            if any(part in ('', '.', '..') for part in parts) or '\\' in normalized:
                raise ValueError('unsafe path in uploads archive')
            if normalized in seen:
                raise ValueError('duplicate path in uploads archive')
            seen.add(normalized)
            if member.isdir():
                directories.add(normalized)
                continue
            if not member.isfile() or member.issym() or member.islnk():
                raise ValueError('symlink or special entry in uploads archive')
            if member.size < 0:
                raise ValueError('invalid file size in uploads archive')
            total_bytes += member.size
            if total_bytes > maximum_bytes:
                raise ValueError('uploads archive exceeds the 20 GB restore limit')
            files.append((member, normalized))
        if len(files) != expected_count or total_bytes != expected_bytes:
            raise ValueError('uploads archive file count or total size does not match metadata')

        # Reject a file that is also used as a directory ancestor.
        file_names = {name for _, name in files}
        for _, name in files:
            parent = posixpath.dirname(name)
            while parent:
                if parent in file_names:
                    raise ValueError('file/directory path conflict in uploads archive')
                parent = posixpath.dirname(parent)

        root = os.path.realpath(destination)
        for directory in sorted(directories, key=lambda value: (value.count('/'), value)):
            target = os.path.realpath(os.path.join(root, *directory.split('/')))
            if os.path.commonpath([root, target]) != root:
                raise ValueError('uploads directory resolves outside staging root')
            os.makedirs(target, mode=0o700, exist_ok=True)
            if os.path.islink(target):
                raise ValueError('symlink encountered in staging uploads directory')
            os.chmod(target, 0o700)

        for member, name in files:
            target = os.path.join(root, *name.split('/'))
            parent = os.path.dirname(target)
            os.makedirs(parent, mode=0o700, exist_ok=True)
            if os.path.commonpath([root, os.path.realpath(parent)]) != root:
                raise ValueError('uploads file resolves outside staging root')
            source_file = archive.extractfile(member)
            if source_file is None:
                raise ValueError('unreadable file in uploads archive')
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            if hasattr(os, 'O_NOFOLLOW'):
                flags |= os.O_NOFOLLOW
            descriptor = os.open(target, flags, 0o600)
            with source_file, os.fdopen(descriptor, 'wb') as output:
                shutil.copyfileobj(source_file, output)
            os.chmod(target, 0o600)

    os.chmod(root, 0o700)
    print('Restored %s uploaded files (%s bytes) into staging.' % (expected_count, total_bytes))
except Exception as error:
    print('Unsafe or unreadable uploads archive: ' + str(error), file=sys.stderr)
    raise SystemExit(2)
PY

printf 'Uploads restore rehearsal completed into staging directory: %s\n' "$RESTORE_UPLOADS_DIR"
