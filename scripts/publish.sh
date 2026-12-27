#!/bin/bash
# Copy the published part of the Obsidian vault into this repo and push it;
# Vercel builds on the push. Meant to be the Lobby button on the always-on Mac,
# but it runs anywhere the vault is checked out.
#
#   ./scripts/publish.sh              # vault at iCloud Drive/Obsidian/SoT
#   VAULT=/path/to/SoT ./scripts/publish.sh
#
# The vault's root is the wiki, so everything in it is published except what
# starts with `_` (_miscellaneous, _scripts, ...) or `.` (.obsidian), and what
# .shellignore in the root lists: one path per line, relative to the root.
# There is no whitelist any more, so anything else at the root goes public.
# Images are the one exception: those the published notes embed
# are looked up by file name anywhere in the vault (e.g. _image/attachment/)
# and copied into SoD/_attachments/ -- only the referenced ones.
#
# Each publish also leaves the whole vault, private parts included, as a
# time-named archive in BACKUPS.
set -euo pipefail

VAULT=${VAULT:-"$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents/SoT"}
BACKUPS=${BACKUPS:-"$HOME/Documents/Time Machine/SoT"}
REPO=$(cd "$(dirname "$0")/.." && pwd)

# an empty or half-synced folder here would delete the whole site below
[ -d "$VAULT/.obsidian" ] && [ -f "$VAULT/shell.md" ] || { echo "no vault at $VAULT"; exit 1; }

cd "$REPO"
git pull --rebase -q

ignored() {
  [ -f "$VAULT/.shellignore" ] || return 0
  sed -E '/^[[:space:]]*(#|$)/d; s/[[:space:]]+$//; s|^/*|/|' "$VAULT/.shellignore"
}
mkdir -p SoD
# --delete-excluded: a note added to .shellignore later leaves the repo too
rsync -a --delete --delete-excluded --exclude '.*' --exclude '_*' --exclude-from=<(ignored) "$VAULT/" SoD/

# Embedded images: ![[name.png]] / ![[dir/name.png|alt]] and ![alt](dir/name.png).
rm -rf SoD/_attachments
mkdir -p SoD/_attachments
{
  grep -rhoE '!\[\[[^]|#]+' --include='*.md' SoD | sed 's/^!\[\[//' || true
  grep -rhoE '!\[[^]]*\]\([^)[:space:]]+\)' --include='*.md' SoD \
    | sed -E 's/^!\[[^]]*\]\(<?([^)>]+)>?\)$/\1/' | grep -vE '^(https?:|data:|/)' || true
} | sed 's|.*/||' | sort -u | while IFS= read -r name; do
  case "$(printf %s "$name" | tr '[:upper:]' '[:lower:]')" in
    *.png|*.jpg|*.jpeg|*.gif|*.webp|*.svg|*.avif) ;;
    *) continue ;;
  esac
  name=$(printf '%b' "${name//%/\\x}")           # undo %20 etc. in markdown links
  src=$(find "$VAULT" -path "$VAULT/.obsidian" -prune -o -type f -name "$name" -print -quit)
  [ -n "$src" ] || { echo "  ! embedded image not in vault: $name"; continue; }
  case "/${src#"$VAULT/"}" in */_*|*/.*) ;; *) continue ;; esac   # in a published folder: rsync brought it
  cp "$src" "SoD/_attachments/$name"
done
rmdir SoD/_attachments 2>/dev/null || true

git add -A SoD
if git diff --cached --quiet; then
  echo "vault unchanged, nothing to publish"
  exit 0
fi

mkdir -p "$BACKUPS"
# shortcut: archives are never pruned (~40MB each), add rotation when the folder gets heavy
tar -czf "$BACKUPS/$(date '+%Y-%m-%d_%H%M%S').tar.gz" -C "$(dirname "$VAULT")" "$(basename "$VAULT")"

git commit -q -m "vault: $(date -u '+%Y-%m-%d %H:%M') UTC"
git push -q
echo "pushed $(git rev-parse --short HEAD) -- Vercel takes it from here"
