#!/bin/sh
# Copies this repo's Herdr app panels into the app's mods folder. The app
# hot-reloads copies, not symlinks, so re-run this after changing a panel.
set -eu
dest="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods"
here="$(cd "$(dirname "$0")" && pwd)"
# The main checkout, even when run from a worktree, which may be deleted later.
checkout="$(dirname "$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)")"
for mod in "$here"/*/; do
  name="$(basename "$mod")"
  rm -rf "${dest:?}/$name"
  mkdir -p "$dest/$name"
  cp -R "$mod". "$dest/$name/"
  if [ -f "$dest/$name/checkout.js" ]; then
    node -e 'console.log(`export const CHECKOUT = ${JSON.stringify(process.argv[1])}; // written by install.sh`)' "$checkout" > "$dest/$name/checkout.js"
  fi
  herdr-app check "$dest/$name"
done
