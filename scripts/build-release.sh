#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
target=${1:-linux-arm64}
case "$target" in
  linux-arm64)
    asset=Xray-linux-arm64-v8a.zip
    official=64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be ;;
  linux-x64)
    asset=Xray-linux-64.zip
    official=b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82 ;;
  macos-arm64)
    asset=Xray-macos-arm64-v8a.zip
    official=233f0c66681cd0726f81a6b2b6ed6a5710869e312047b522e46ed53035bebd26 ;;
  *) echo '用法: scripts/build-release.sh [linux-arm64|linux-x64|macos-arm64] [输出目录]' >&2; exit 2 ;;
esac
version=$(node -p "require(process.argv[1]).version" "$root/package.json")
upstream=v26.11.9
out=${2:-"$root/dist"}
mkdir -p "$out"
out=$(CDPATH='' cd -- "$out" && pwd)
cache=${XRAY_ZIP_CACHE:-"$out/.upstream"}
mkdir -p "$cache"
work=$(mktemp -d "$out/.build-xray.XXXXXXXX")
trap 'python3 -c "import shutil,sys; shutil.rmtree(sys.argv[1])" "$work"' EXIT
base="https://github.com/XTLS/Xray-core/releases/download/$upstream/$asset"
for file in "$asset" "$asset.dgst"; do
  if [ -f "$cache/$file" ]; then
    cp "$cache/$file" "$work/$file"
  else
    suffix=${file#"$asset"}
    curl --fail --silent --show-error --location --max-time 150 --retry 2 \
      --proto '=https' --proto-redir '=https' "$base$suffix" -o "$work/$file"
    cp "$work/$file" "$cache/$file"
  fi
done
actual=$(shasum -a 256 "$work/$asset" | cut -d ' ' -f 1)
if [ "$actual" != "$official" ] || ! grep -Eqi "sha(2-)?-?256.*$official|^$official([[:space:]]|$)" "$work/$asset.dgst"; then
  echo '官方 Xray 压缩包或 SHA-256 校验不匹配。' >&2
  exit 1
fi
package="xray-proxy-v$version-$target.tar.gz"
python3 "$root/scripts/package-release.py" "$root" "$work/$asset" "$out/$package" "$upstream"
(cd "$out" && shasum -a 256 "$package" > "$package.sha256")
printf '%s\n' "$out/$package" "$out/$package.sha256"
