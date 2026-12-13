#!/bin/sh
# Copies this repo's Herdr app panels into the app's mods folder. The app
# hot-reloads copies, not symlinks, so re-run this after changing a panel.
set -eu
dest="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods"
here="$(cd "$(dirname "$0")" && pwd)"
for mod in "$here"/*/; do
  name="$(basename "$mod")"
  rm -rf "${dest:?}/$name"
  mkdir -p "$dest/$name"
  cp -R "$mod". "$dest/$name/"
  herdr-app check "$dest/$name"
done
