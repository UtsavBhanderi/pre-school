#!/usr/bin/env bash
set -euo pipefail

: "${UPLOAD_STORAGE_ROOT:?Set UPLOAD_STORAGE_ROOT to the mounted persistent upload volume.}"
: "${PRIVATE_DOCUMENT_STORAGE_ROOT:?Set PRIVATE_DOCUMENT_STORAGE_ROOT to the mounted private document volume.}"
: "${STORAGE_MIGRATION_CONFIRM:?Set STORAGE_MIGRATION_CONFIRM=YES after backing up the source and target.}"

[[ "$STORAGE_MIGRATION_CONFIRM" == "YES" ]] || { echo "Migration not confirmed. Set STORAGE_MIGRATION_CONFIRM=YES." >&2; exit 1; }
[[ "$UPLOAD_STORAGE_ROOT" == /* && "$PRIVATE_DOCUMENT_STORAGE_ROOT" == /* ]] || { echo "Both target storage roots must be absolute paths." >&2; exit 1; }

command -v rsync >/dev/null 2>&1 || { echo "rsync is required." >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SOURCE_UPLOAD_ROOT="${LEGACY_UPLOAD_STORAGE_ROOT:-$BACKEND_ROOT/uploads}"
SOURCE_PRIVATE_ROOT="${LEGACY_PRIVATE_DOCUMENT_STORAGE_ROOT:-$BACKEND_ROOT/private-files/student-documents}"

[[ -d "$UPLOAD_STORAGE_ROOT" && -d "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]] || { echo "Target volume roots must already be mounted and exist." >&2; exit 1; }
[[ ! -L "$UPLOAD_STORAGE_ROOT" && ! -L "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]] || { echo "Target volume roots must not be symlinks." >&2; exit 1; }
UPLOAD_STORAGE_ROOT="$(realpath "$UPLOAD_STORAGE_ROOT")"
PRIVATE_DOCUMENT_STORAGE_ROOT="$(realpath "$PRIVATE_DOCUMENT_STORAGE_ROOT")"
case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in "$UPLOAD_STORAGE_ROOT/"*) echo "Private documents cannot be nested inside uploads." >&2; exit 1 ;; esac
case "$UPLOAD_STORAGE_ROOT/" in "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Uploads cannot be nested inside private documents." >&2; exit 1 ;; esac

mkdir -p "$UPLOAD_STORAGE_ROOT" "$PRIVATE_DOCUMENT_STORAGE_ROOT"
chmod 750 "$UPLOAD_STORAGE_ROOT"
chmod 700 "$PRIVATE_DOCUMENT_STORAGE_ROOT"

if [[ -d "$SOURCE_UPLOAD_ROOT" ]]; then
  SOURCE_UPLOAD_ROOT="$(realpath "$SOURCE_UPLOAD_ROOT")"
  if # Old and new roots may not contain each other across the two data classes;
# otherwise private documents could be copied into the normal media volume.
if [[ -d "$SOURCE_UPLOAD_ROOT" ]]; then
  SOURCE_UPLOAD_ROOT="$(realpath "$SOURCE_UPLOAD_ROOT")"
  case "$UPLOAD_STORAGE_ROOT/" in "$SOURCE_UPLOAD_ROOT/"*) echo "Uploads target cannot be nested in the legacy uploads source." >&2; exit 1 ;; esac
  case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in "$SOURCE_UPLOAD_ROOT/"*) echo "Private document target cannot be nested in the legacy uploads source." >&2; exit 1 ;; esac
fi
if [[ -d "$SOURCE_PRIVATE_ROOT" ]]; then
  SOURCE_PRIVATE_ROOT="$(realpath "$SOURCE_PRIVATE_ROOT")"
  case "$UPLOAD_STORAGE_ROOT/" in "$SOURCE_PRIVATE_ROOT/"*) echo "Uploads target cannot be nested in the legacy private documents source." >&2; exit 1 ;; esac
  case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in "$SOURCE_PRIVATE_ROOT/"*) echo "Private document target cannot be nested in the legacy private documents source." >&2; exit 1 ;; esac
fi

[[ "$SOURCE_UPLOAD_ROOT" == "$UPLOAD_STORAGE_ROOT" ]]; then
    echo "Source uploads already point at the configured target. Nothing to migrate."
  else
    case "$UPLOAD_STORAGE_ROOT/" in "$SOURCE_UPLOAD_ROOT/"*) echo "Target uploads cannot be nested inside the legacy uploads source." >&2; exit 1 ;; esac
    case "$SOURCE_UPLOAD_ROOT/" in "$UPLOAD_STORAGE_ROOT/"*) echo "Legacy uploads cannot be nested inside the target volume." >&2; exit 1 ;; esac
    rsync -a --no-links --ignore-existing --itemize-changes --stats "$SOURCE_UPLOAD_ROOT/" "$UPLOAD_STORAGE_ROOT/"
  fi
else
  echo "Legacy upload source not found; skipping: $SOURCE_UPLOAD_ROOT"
fi

if [[ -d "$SOURCE_PRIVATE_ROOT" ]]; then
  SOURCE_PRIVATE_ROOT="$(realpath "$SOURCE_PRIVATE_ROOT")"
  if [[ "$SOURCE_PRIVATE_ROOT" == "$PRIVATE_DOCUMENT_STORAGE_ROOT" ]]; then
    echo "Source private documents already point at the configured target. Nothing to migrate."
  else
    case "$PRIVATE_DOCUMENT_STORAGE_ROOT/" in "$SOURCE_PRIVATE_ROOT/"*) echo "Target private documents cannot be nested inside the legacy private source." >&2; exit 1 ;; esac
    case "$SOURCE_PRIVATE_ROOT/" in "$PRIVATE_DOCUMENT_STORAGE_ROOT/"*) echo "Legacy private documents cannot be nested inside the target volume." >&2; exit 1 ;; esac
    rsync -a --no-links --ignore-existing --itemize-changes --stats "$SOURCE_PRIVATE_ROOT/" "$PRIVATE_DOCUMENT_STORAGE_ROOT/"
  fi
else
  echo "Legacy private document source not found; skipping: $SOURCE_PRIVATE_ROOT"
fi

echo "Storage migration copy finished. Originals were not deleted and existing target files were not overwritten."
echo "Verify file counts and checksums, then configure the application to use the target roots."
