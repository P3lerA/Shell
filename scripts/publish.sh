#!/bin/bash
# Copy the published part of the Obsidian vault into this repo and push it;
# Vercel builds on the push. Meant to be the Lobby button on the always-on Mac,
# but it runs anywhere the vault is checked out.
#
#   ./scripts/publish.sh              # vault at iCloud Drive/Obsidian/SoT
#   VAULT=/path/to/SoT ./scripts/publish.sh
#   ./scripts/publish.sh --dry        # only render it into dist/, the way a
#                                     # publish would: no archive, commit or push
#
# The vault's root is the wiki, so every note in it is published except what
# starts with `_` (_miscellaneous, _scripts, ...) or `.` (.obsidian), and what
# .shellignore in the root lists: one path per line, relative to the root.
# Only notes cross over. What they pull in by name is looked up anywhere in
# the vault and comes along: other notes (![[note]], {/random{note}}) into
# SoD/_includes/, images into SoD/_attachments/. Any other file stays put.
#
# Each publish also leaves the whole vault, private parts included, as a
# time-named archive in BACKUPS.
set -euo pipefail

VAULT=${VAULT:-"$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents/SoT"}
BACKUPS=${BACKUPS:-"$HOME/Documents/Time Machine/SoT"}
REPO=$(cd "$(dirname "$0")/.." && pwd)
DRY=; case "${1:-}" in -dry|--dry|--dry-run) DRY=1 ;; esac

# an empty or half-synced folder here would delete the whole site below
[ -d "$VAULT/.obsidian" ] && [ -f "$VAULT/shell.md" ] || { echo "no vault at $VAULT"; exit 1; }

cd "$REPO"
DEST=SoD
if [ -n "$DRY" ]; then DEST=$(mktemp -d); else git pull --rebase -q; fi

ignored() {
  [ -f "$VAULT/.shellignore" ] || return 0
  # awk, not sed: it ends the last line with a newline even when the file does
  # not, and rsync silently drops a rule that has none
  awk '{ sub(/[[:space:]]+$/, "") } /^[[:space:]]*(#|$)/ { next } { sub(/^\/*/, "/"); print }' "$VAULT/.shellignore"
}
mkdir -p "$DEST"
# --delete-excluded: a note added to .shellignore later leaves the repo too
rsync -a --delete --delete-excluded --prune-empty-dirs \
  --exclude '.*' --exclude '_*' --exclude-from=<(ignored) \
  --include '*/' --include '*.md' --exclude '*' "$VAULT/" "$DEST/"

# Notes that the published ones pull in by name, ![[note]] and
# {/random{note}}, wherever they live, and whatever those pull in in turn.
# Naming a note this way publishes all of it.
refs() {
  {
    grep -rhoE '!\[\[[^]|#]+' --include='*.md' "$DEST" | sed 's/^!\[\[//' || true
    grep -rhoiE '\{/random\{[^{}]+' --include='*.md' "$DEST" \
      | sed -E 's/^\{\/[A-Za-z]+\{[[:space:]]*(\[\[)?//; s/[]|#].*$//' || true
  } | sed -E 's|.*/||; s/[[:space:]]+$//' | sort -u
}
rm -rf "$DEST/_includes"
mkdir -p "$DEST/_includes"
more=1
while [ -n "$more" ]; do
  more=
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [ -z "$(find "$DEST" -type f -name "$name.md" -print -quit)" ] || continue   # published, or brought along already
    src=$(find "$VAULT" -path "$VAULT/.obsidian" -prune -o -type f -name "$name.md" -print -quit)
    [ -n "$src" ] || continue                                                      # an image, or a name that is nowhere
    cp "$src" "$DEST/_includes/$name.md"
    more=1
  done < <(refs)
done
rmdir "$DEST/_includes" 2>/dev/null || true

# Embedded images: ![[name.png]] / ![[dir/name.png|alt]] and ![alt](dir/name.png).
rm -rf "$DEST/_attachments"
mkdir -p "$DEST/_attachments"
{
  grep -rhoE '!\[\[[^]|#]+' --include='*.md' "$DEST" | sed 's/^!\[\[//' || true
  grep -rhoE '!\[[^]]*\]\([^)[:space:]]+\)' --include='*.md' "$DEST" \
    | sed -E 's/^!\[[^]]*\]\(<?([^)>]+)>?\)$/\1/' | grep -vE '^(https?:|data:|/)' || true
} | sed 's|.*/||' | sort -u | while IFS= read -r name; do
  case "$(printf %s "$name" | tr '[:upper:]' '[:lower:]')" in
    *.png|*.jpg|*.jpeg|*.gif|*.webp|*.svg|*.avif) ;;
    *) continue ;;
  esac
  name=$(printf '%b' "${name//%/\\x}")           # undo %20 etc. in markdown links
  src=$(find "$VAULT" -path "$VAULT/.obsidian" -prune -o -type f -name "$name" -print -quit)
  [ -n "$src" ] || { echo "  ! embedded image not in vault: $name"; continue; }
  cp "$src" "$DEST/_attachments/$name"
done
rmdir "$DEST/_attachments" 2>/dev/null || true

if [ -n "$DRY" ]; then
  VAULT="$DEST" npm run -s render
  rm -rf "$DEST"
  echo "dry run: nothing archived, committed or pushed"
  exit 0
fi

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
