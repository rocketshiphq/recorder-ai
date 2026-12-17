#!/bin/sh
# A consumer checks in NativeSpeech.swift and keeps native-speech.pin at its repo root.
# --update copies a committed revision. --check reads exactly the pinned revision.
set -eu
usage() { echo "usage: $0 --check <consumer>/.../NativeSpeech.swift | --update <consumer>/.../NativeSpeech.swift <revision>" >&2; exit 2; }
[ "$#" -ge 2 ] && [ "$(basename "$2")" = NativeSpeech.swift ] || usage
source_repo=$(cd "$(dirname "$0")/.." && pwd)
consumer=$(git -C "$(dirname "$2")" rev-parse --show-toplevel)
[ "$source_repo" != "$consumer" ] || usage
pin="$consumer/native-speech.pin"
case "$1" in
  --check) [ "$#" -eq 2 ] || usage; revision=$(cat "$pin") ;;
  --update) [ "$#" -eq 3 ] || usage; revision=$3 ;;
  *) usage ;;
esac
commit=$(git -C "$source_repo" rev-parse --verify --end-of-options "$revision^{commit}")
tmp=$(mktemp)
trap 'rm "$tmp"' EXIT
git -C "$source_repo" show "$commit:Sources/Reel/Processing/NativeSpeech.swift" > "$tmp"
if [ "$1" = --update ]; then
    cp "$tmp" "$2"
    printf '%s\n' "$commit" > "$pin"
else
    [ "$revision" = "$commit" ] || { echo "Expected a full commit pin" >&2; exit 1; }
    cmp "$tmp" "$2"
fi
