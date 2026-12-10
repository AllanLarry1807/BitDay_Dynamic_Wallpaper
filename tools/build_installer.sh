#!/bin/sh
# Builds the release files in dist/:
#   BitDay-<version>-installer.sh   self-extracting installer (tools/installer.sh + a tar.gz of package/)
#   BitDay-<version>.tar.gz         the bare Plasma package (kpackagetool6 -t Plasma/Wallpaper -i ...)
# Usage: sh tools/build_installer.sh
set -eu
cd "$(dirname "$0")/.."
ver=$(sed -n 's/.*"Version": *"\([^"]*\)".*/\1/p' package/metadata.json)
mkdir -p dist
out="dist/BitDay-$ver-installer.sh"
sed "s/@VERSION@/$ver/g" tools/installer.sh > "$out"
tar --owner=0 --group=0 --sort=name -C package -czf - contents metadata.json >> "$out"
chmod +x "$out"
tar --owner=0 --group=0 --sort=name -C package -czf "dist/BitDay-$ver.tar.gz" contents metadata.json
echo "$out ($(du -h "$out" | cut -f1))"
echo "dist/BitDay-$ver.tar.gz ($(du -h "dist/BitDay-$ver.tar.gz" | cut -f1))"
