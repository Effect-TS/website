#!/usr/bin/env bash
# Lint GitHub Actions workflows and their scripts, check the workflow
# invariants and run the workflow script tests. Runs the same way locally and
# in CI (the check job of check.yml):
#
#   vp run lint:workflows
#   .github/scripts/lint-workflows.sh -format '{{json .}}'   # extra actionlint flags
#
# actionlint and ShellCheck come from PATH when they are the pinned versions.
# Otherwise the pinned release is downloaded once, verified against its
# SHA-256 and cached under ${XDG_CACHE_HOME:-~/.cache}/website-ci.
set -euo pipefail

actionlint_version=1.7.12
shellcheck_version=0.11.0
cd "$(git rev-parse --show-toplevel)"

os=$(uname -s)
arch=$(uname -m)
case "$os-$arch" in
  Linux-x86_64)
    actionlint_platform=linux_amd64
    actionlint_sha256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
    shellcheck_platform=linux.x86_64
    shellcheck_sha256=8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198
    ;;
  Linux-aarch64 | Linux-arm64)
    actionlint_platform=linux_arm64
    actionlint_sha256=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
    shellcheck_platform=linux.aarch64
    shellcheck_sha256=12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588
    ;;
  Darwin-x86_64)
    actionlint_platform=darwin_amd64
    actionlint_sha256=5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644
    shellcheck_platform=darwin.x86_64
    shellcheck_sha256=3c89db4edcab7cf1c27bff178882e0f6f27f7afdf54e859fa041fca10febe4c6
    ;;
  Darwin-arm64)
    actionlint_platform=darwin_arm64
    actionlint_sha256=aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f
    shellcheck_platform=darwin.aarch64
    shellcheck_sha256=56affdd8de5527894dca6dc3d7e0a99a873b0f004d7aabc30ae407d3f48b0a79
    ;;
  *)
    actionlint_platform=""
    shellcheck_platform=""
    ;;
esac

cache_root="${XDG_CACHE_HOME:-$HOME/.cache}/website-ci"

# fetch <name> <version> <url> <sha256> <path of binary inside the archive>
fetch() {
  local name=$1 version=$2 url=$3 sha256=$4 member=$5
  local directory="$cache_root/$name-$version"
  if [[ ! -x "$directory/$name" ]]; then
    local download actual
    download=$(mktemp -d)
    if ! curl -fsSL \
      --connect-timeout 15 \
      --max-time 120 \
      --retry 3 \
      --retry-delay 2 \
      --retry-max-time 120 \
      -o "$download/archive" "$url"; then
      rm -rf "$download"
      return 1
    fi
    actual=$( (sha256sum "$download/archive" 2>/dev/null || shasum -a 256 "$download/archive") | cut -d ' ' -f 1)
    if [[ "$actual" != "$sha256" ]]; then
      rm -rf "$download"
      echo "error: $name $version checksum mismatch: expected $sha256, received $actual" >&2
      return 1
    fi
    if ! tar -xf "$download/archive" -C "$download" "$member"; then
      rm -rf "$download"
      return 1
    fi
    mkdir -p "$directory"
    mv "$download/$member" "$directory/$name"
    rm -rf "$download"
  fi
  echo "$directory/$name"
}

# resolve <name> <version> <installed version> <url> <sha256> <member>
resolve() {
  local name=$1 version=$2 installed=$3
  if [[ "$installed" == "$version" ]]; then
    command -v "$name"
  elif [[ -n "$4" ]]; then
    fetch "$name" "$version" "$4" "$5" "$6"
  else
    echo "error: no pinned $name $version build for $os-$arch; put $name $version on PATH" >&2
    return 1
  fi
}

installed_actionlint=""
if command -v actionlint >/dev/null; then
  installed_actionlint=$(actionlint -version | head -n 1)
fi
installed_shellcheck=""
if command -v shellcheck >/dev/null; then
  installed_shellcheck=$(shellcheck --version | sed -n 's/^version: //p')
fi

actionlint=$(resolve actionlint "$actionlint_version" "$installed_actionlint" \
  "${actionlint_platform:+https://github.com/rhysd/actionlint/releases/download/v$actionlint_version/actionlint_${actionlint_version}_$actionlint_platform.tar.gz}" \
  "${actionlint_sha256:-}" actionlint)
shellcheck=$(resolve shellcheck "$shellcheck_version" "$installed_shellcheck" \
  "${shellcheck_platform:+https://github.com/koalaman/shellcheck/releases/download/v$shellcheck_version/shellcheck-v$shellcheck_version.$shellcheck_platform.tar.xz}" \
  "${shellcheck_sha256:-}" "shellcheck-v$shellcheck_version/shellcheck")

echo "actionlint $actionlint_version with ShellCheck $shellcheck_version"
"$actionlint" -shellcheck "$shellcheck" "$@"

echo "ShellCheck .github/scripts"
"$shellcheck" .github/scripts/*.sh

echo "workflow invariants"
node .github/scripts/check-workflow-invariants.mjs

echo "workflow script tests"
node --test --test-reporter=dot ".github/scripts/*.test.mjs"
bash .github/scripts/production-plan.test.sh
