set -euo pipefail
umask 077
mkdir -p "$HOME/work" "$HOME/.local/share/derive/cli"
cd "$HOME/.local/share/derive"
tar -xzf - -C cli
if ! command -v git >/dev/null; then
  sudo -n apt-get update -qq
  sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -qq -y --no-install-recommends git >/dev/null
fi
cache=$(mktemp -d)
trap 'rm -rf "$cache"' EXIT
case $(uname -m) in
  x86_64) arch=x64; digest=2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2 ;;
  aarch64) arch=arm64; digest=5f4ddab610c1ab2016b3c227cebdbf6d9495161487e4739c7b90090595f465f7 ;;
  *) echo "Unsupported CPU" >&2; exit 1 ;;
esac
curl -fsS "https://nodejs.org/dist/v24.20.0/node-v24.20.0-linux-$arch.tar.xz" -o "$cache/node.tar.xz"
printf '%s  %s\n' "$digest" "$cache/node.tar.xz" | sha256sum -c -
mkdir -p runtime
tar -xJf "$cache/node.tar.xz" --strip-components=1 -C runtime
export PATH="$PWD/runtime/bin:$PATH" npm_config_cache="$cache" npm_config_fund=false npm_config_audit=false
npm install --prefix "$PWD/cli" --omit=dev --ignore-scripts
npm install -g --prefix "$PWD/runtime" @openai/codex@0.162.1 @anthropic-ai/claude-code@2.1.309
node cli/bin/derive.js --help >/dev/null 2>&1
codex --version
claude --version
