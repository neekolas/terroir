#!/bin/sh
set -eu
umask 077
test "$1" = 1.17.3
test "$(uname -m)" = x86_64
prefix="terraform_${1}"
zip="${prefix}_linux_amd64.zip"
manifest="${prefix}_SHA256SUMS"
for path in "$manifest" "$manifest.sig" "$zip"; do
  curl --proto '=https' --fail --silent --show-error --max-time 90 --retry 2 \
    --output "$path" "https://releases.hashicorp.com/terraform/$1/$path"
done
gpgv --keyring /opt/runner/hashicorp.gpg "$manifest.sig" "$manifest"
awk -v zip="$zip" '$2 == zip { print }' "$manifest" | sha256sum --check --strict -
unzip -q "$zip" terraform
# Another user runs it but cannot read it. See confinedUser in src/sandbox.ts.
chmod 711 terraform
rm "$zip" "$manifest" "$manifest.sig"
