#!/bin/sh

# Installation: sh <(curl -fsSL https://getconduit.dev/bootstrap)

set -eu

if [ "${1:-}" = "--no-deploy" ]; then
  deploy="false"
else
  deploy="true"
fi

uname=$(uname -a)
website="https://getconduit.dev"

# Detect Platform
if echo "$uname" | grep -q "Linux"; then
  platform="linux"
elif echo "$uname" | grep -q "Darwin"; then
  platform="darwin"
else
  echo "Could not automatically detect your platform."
  echo "Please follow the installation instructions in ${website}"
  exit 1
fi

# Detect Architecture
if echo "$uname" | grep -q "arm64" || echo "$uname" | grep -q "aarch64"; then
  arch="arm"
elif echo "$uname" | grep -q "x86_64"; then
  arch="x64"
else
  echo "Could not automatically detect your system's architecture."
  echo "Please follow the installation instructions in ${website}"
  exit 1
fi

# Locate Latest CLI Release
release_json=$(curl -fsSL 'https://api.github.com/repos/ConduitPlatform/CLI/releases/latest')
target_line=$(echo "$release_json" | grep '"name": "conduit-v' | grep ${platform} | grep ${arch} | head -n 1)
file=$(echo "${target_line}" | sed -e 's/.*"name": "\(.*\)",.*/\1/')
if [ -z "${file}" ]; then
  echo "Could not locate a CLI release for ${platform}/${arch}."
  echo "Please follow the installation instructions in ${website}"
  exit 1
fi
tag=$(echo "${file}" | cut -d '-' -f 2)
base_url="https://github.com/ConduitPlatform/CLI/releases/download/${tag}"
download_url="${base_url}/${file}"

# Pick a SHA-256 tool
if command -v sha256sum >/dev/null 2>&1; then
  sha256_of() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256_of() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else
  echo "sha256sum or shasum is required to verify the download."
  exit 1
fi

# Download and verify the release archive
workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
echo "Downloading Conduit CLI..."
curl -fsSL -o "${workdir}/conduit-cli.tar.gz" "${download_url}"

# Expected checksum: release checksum file first, then the asset digest from the release metadata
expected=""
checksum_name=$(echo "$release_json" | grep '"name": ' | grep -i -E 'checksums|sha256' | head -n 1 | sed -e 's/.*"name": "\(.*\)",.*/\1/')
if [ -n "${checksum_name}" ]; then
  curl -fsSL -o "${workdir}/checksums.txt" "${base_url}/${checksum_name}"
  expected=$(grep -F "${file}" "${workdir}/checksums.txt" | head -n 1 | cut -d ' ' -f 1)
fi
if [ -z "${expected}" ]; then
  expected=$(echo "$release_json" | awk -v f="${file}" '
    index($0, "\"name\": \"" f "\"") { found = 1; next }
    found && /"name": "/ { found = 0 }
    found && /"digest": "sha256:/ { sub(/.*sha256:/, ""); sub(/".*/, ""); print; exit }
  ')
fi
if [ -z "${expected}" ]; then
  echo "No checksum published for ${file}; aborting."
  exit 1
fi
actual=$(sha256_of "${workdir}/conduit-cli.tar.gz")
if [ "${actual}" != "${expected}" ]; then
  echo "Checksum mismatch for ${file}; aborting."
  exit 1
fi

# Install Conduit
rm -rf ~/.conduit
mkdir ~/.conduit
echo "Extracting Archive..."
tar xf "${workdir}/conduit-cli.tar.gz" --strip-components=1 -C ~/.conduit
chmod a+x ~/.conduit/bin/conduit

# Add To Executable Path
shell_detected='false'
already_installed='false'
if command -v zsh >/dev/null 2>&1; then
  shell_detected='true'
  if ! grep 'export PATH=$PATH:~/.conduit/bin' ~/.zshrc >> /dev/null 2>&1; then
    echo "Adding Conduit CLI to Zsh"
    printf '\n# Add Conduit CLI to executable PATH\nexport PATH=$PATH:~/.conduit/bin\n' >> ~/.zshrc
  else
    already_installed='true'
  fi
fi
if command -v bash >/dev/null 2>&1; then
  shell_detected='true'
  if ! grep 'export PATH=$PATH:~/.conduit/bin' ~/.bashrc >> /dev/null 2>&1; then
    echo "Adding Conduit CLI to Bash"
    printf '\n# Add Conduit CLI to executable PATH\nexport PATH=$PATH:~/.conduit/bin\n' >> ~/.bashrc
  else
      already_installed='true'
  fi
fi
if [ "$shell_detected" = "false" ]; then
  printf '\nShell auto-detection failed. Could not update executable $PATH.\n';
  echo "Conduit CLI located in ~/.conduit/bin/conduit"
elif [ "$already_installed" = "false" ]; then
  printf "\nTo ensure that 'conduit' is available, please open a new terminal window.\n"
fi

# Bootstrap Local Deployment
if [ "$deploy" = "true" ]; then
  printf "\n"
  ~/.conduit/bin/conduit deploy setup --config
fi
