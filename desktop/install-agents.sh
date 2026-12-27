#!/bin/bash
# For the isolated Ubuntu lab. Optionally use a directory of downloaded releases.
set -euo pipefail
if [[ $(dpkg --print-architecture) != amd64 ]]; then
  echo "OpenSky and Freefall publish Linux desktop releases for amd64 only." >&2
  exit 1
fi

sky=Opensky-0.9.18-linux-x64.tar.gz
freefall=Freefall-linux-x86_64.AppImage
if [[ $# -eq 0 ]]; then
  downloads=$(mktemp -d)
  trap 'rm -rf -- "$downloads"' EXIT
  cd "$downloads"
  curl -fsSL --retry 3 "https://github.com/saadkamal/opensky/releases/download/v0.9.18/$sky" -o "$sky"
  curl -fsSL --retry 3 "https://github.com/walidboulanouar/freefall/releases/download/v0.3.2/$freefall" -o "$freefall"
else
  cd "$1"
fi

sha256sum -c - <<EOF
2968fecac3e40b1c99edd49fcdfe6d9b1a80025ed48d849ce9ba1de144b7f02c  $sky
8b16a9a75384a7f87decb6bd7c90843ff0e05536f266dc9d13b446c7451266f9  $freefall
EOF

root=/usr/local/lib
mkdir "$root/opensky"
tar -xzf "$sky" -C "$root/opensky" --strip-components=1 --no-same-owner
# SquashFS offset for the pinned AppImage. No FUSE or AppImage runtime needed.
unsquashfs -no-progress -processors 1 -da 4 -fr 4 -offset 944632 -dest "$root/freefall" "$freefall"
ln -s "$root/opensky/opensky" /usr/local/bin/opensky
ln -s "$root/freefall/AppRun" /usr/local/bin/freefall
for executable in "$root/opensky/opensky" "$root/freefall/usr/bin/freefall-linux"; do
  libraries=$(ldd "$executable")
  if grep 'not found' <<<"$libraries" >&2; then exit 1; fi
done
freefall brain --help >/dev/null
