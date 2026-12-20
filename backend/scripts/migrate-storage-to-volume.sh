#!/usr/bin/env bash
set -euo pipefail

: "${UPLOAD_STORAGE_ROOT:?Set UPLOAD_STORAGE_ROOT to the mounted persistent upload volume.}"
: "${PRIVATE_DOCUMENT_STORAGE_ROOT:?Set PRIVATE_DOCUMENT_STORAGE_ROOT to the mounted private document volume.}"
: "${STORAGE_MIGRATION_CONFIRM:?Set STORAGE_MIGRATION_CONFIRM=YES after backing up the source and target.}"

[[ "$STORAGE_MIGRATION_CONFIRM" == "YES" ]] || { echo "Migration not confirmed. Set STORAGE_MIGRATION_CONFIRM=YES." >&2; exit 1; }
[[ "$UPLOAD_STORAGE_ROOT" == /* && "$PRIVATE_DOCUMENT_STORAGE_ROOT" == /* ]] || { echo "Both target storage roots must be absolute paths." >&2; exit 1; }
command -v rsync >/dev/null 2>&1 || { echo "rsync is required." >&2; exit 1; }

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

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SOURCE_UPLOAD_ROOT="${LEGACY_UPLOAD_STORAGE_ROOT:-$BACKEND_ROOT/uploads}"
SOURCE_PRIVATE_ROOT="${LEGACY_PRIVATE_DOCUMENT_STORAGE_ROOT:-$BACKEND_ROOT/private-files/student-documents}"

UPLOAD_STORAGE_ROOT="$(canonical_existing_directory "$UPLOAD_STORAGE_ROOT" "UPLOAD_STORAGE_ROOT")"
PRIVATE_DOCUMENT_STORAGE_ROOT="$(canonical_existing_directory "$PRIVATE_DOCUMENT_STORAGE_ROOT" "PRIVATE_DOCUMENT_STORAGE_ROOT")"
FIRST_TARGET_SYMLINK="$(find "$UPLOAD_STORAGE_ROOT" "$PRIVATE_DOCUMENT_STORAGE_ROOT" -type l -print -quit)"
if [[ -n "$FIRST_TARGET_SYMLINK" ]]; then
  echo "Migration stopped because a target volume already contains a symbolic link: $FIRST_TARGET_SYMLINK" >&2
  exit 1
fi

case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in
  "$UPLOAD_STORAGE_ROOT/"*) echo "Private documents cannot be nested inside uploads." >&2; exit 1 ;;
esac
case "$UPLOAD_STORAGE_ROOT/" in
  "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Uploads cannot be nested inside private documents." >&2; exit 1 ;;
esac

# Canonicalize existing sources once and reject symlinks. The source tree is
# expected to be the original app folders, not a link to unrelated data.
if [[ -d "$SOURCE_UPLOAD_ROOT" ]]; then
  [[ ! -L "$SOURCE_UPLOAD_ROOT" ]] || { echo "Legacy uploads source must not be a symlink." >&2; exit 1; }
  SOURCE_UPLOAD_ROOT="$(realpath "$SOURCE_UPLOAD_ROOT")"
fi
if [[ -d "$SOURCE_PRIVATE_ROOT" ]]; then
  [[ ! -L "$SOURCE_PRIVATE_ROOT" ]] || { echo "Legacy private-document source must not be a symlink." >&2; exit 1; }
  SOURCE_PRIVATE_ROOT="$(realpath "$SOURCE_PRIVATE_ROOT")"
fi

# The two legacy source trees must not overlap, or private documents could be
# included in the ordinary upload copy.
if [[ -d "$SOURCE_UPLOAD_ROOT" && -d "$SOURCE_PRIVATE_ROOT" ]]; then
  case "$SOURCE_PRIVATE_ROOT/" in
    "$SOURCE_UPLOAD_ROOT/"*) echo "Legacy private documents cannot be nested inside legacy uploads." >&2; exit 1 ;;
  esac
  case "$SOURCE_UPLOAD_ROOT/" in
    "$SOURCE_PRIVATE_ROOT/"*) echo "Legacy uploads cannot be nested inside legacy private documents." >&2; exit 1 ;;
  esac
fi

if [[ -d "$SOURCE_UPLOAD_ROOT" && "$SOURCE_UPLOAD_ROOT" != "$UPLOAD_STORAGE_ROOT" ]]; then
  case "$UPLOAD_STORAGE_ROOT/" in
    "$SOURCE_UPLOAD_ROOT/"*) echo "Uploads target cannot be nested inside the legacy uploads source." >&2; exit 1 ;;
  esac
  case "$SOURCE_UPLOAD_ROOT/" in
    "$UPLOAD_STORAGE_ROOT/"*) echo "Legacy uploads cannot be nested inside the target volume." >&2; exit 1 ;;
  esac
  case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in
    "$SOURCE_UPLOAD_ROOT/"*) echo "Private document target cannot be nested inside legacy uploads." >&2; exit 1 ;;
  esac
  case "$SOURCE_UPLOAD_ROOT/" in
    "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Legacy uploads cannot be nested inside the private document target." >&2; exit 1 ;;
  esac
fi

if [[ -d "$SOURCE_PRIVATE_ROOT" && "$SOURCE_PRIVATE_ROOT" != "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]]; then
  case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in
    "$SOURCE_PRIVATE_ROOT/"*) echo "Private document target cannot be nested inside the legacy private source." >&2; exit 1 ;;
  esac
  case "$SOURCE_PRIVATE_ROOT/" in
    "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Legacy private documents cannot be nested inside the target volume." >&2; exit 1 ;;
  esac
  case "$UPLOAD_STORAGE_ROOT/" in
    "$SOURCE_PRIVATE_ROOT/"*) echo "Uploads target cannot be nested inside legacy private documents." >&2; exit 1 ;;
  esac
  case "$SOURCE_PRIVATE_ROOT/" in
    "$UPLOAD_STORAGE_ROOT/"*) echo "Legacy private documents cannot be nested inside the uploads target." >&2; exit 1 ;;
  esac
fi

if [[ -d "$SOURCE_UPLOAD_ROOT" ]]; then
  if [[ "$SOURCE_UPLOAD_ROOT" == "$UPLOAD_STORAGE_ROOT" ]]; then
    echo "Source uploads already point at the configured target. Nothing to migrate."
  else
    rsync -a --no-links --ignore-existing --itemize-changes --stats "$SOURCE_UPLOAD_ROOT/" "$UPLOAD_STORAGE_ROOT/"
  fi
else
  echo "Legacy upload source not found; skipping: $SOURCE_UPLOAD_ROOT"
fi

if [[ -d "$SOURCE_PRIVATE_ROOT" ]]; then
  if [[ "$SOURCE_PRIVATE_ROOT" == "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]]; then
    echo "Source private documents already point at the configured target. Nothing to migrate."
  else
    rsync -a --no-links --ignore-existing --itemize-changes --stats "$SOURCE_PRIVATE_ROOT/" "$PRIVATE_DOCUMENT_STORAGE_ROOT/"
  fi
else
  echo "Legacy private document source not found; skipping: $SOURCE_PRIVATE_ROOT"
fi

chmod 750 "$UPLOAD_STORAGE_ROOT"
chmod 700 "$PRIVATE_DOCUMENT_STORAGE_ROOT"
find "$UPLOAD_STORAGE_ROOT" -type d -exec chmod 750 {} +
find "$PRIVATE_DOCUMENT_STORAGE_ROOT" -type d -exec chmod 700 {} +
find "$UPLOAD_STORAGE_ROOT" -type f -exec chmod 600 {} +
find "$PRIVATE_DOCUMENT_STORAGE_ROOT" -type f -exec chmod 600 {} +

echo "Storage migration copy finished. Originals were not deleted and existing target files were not overwritten."
echo "Verify file counts and checksums, then configure the application to use the target roots."
