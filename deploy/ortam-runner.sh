#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || -t 0 ]]; then
  echo "Usage: $0 COMPUTER < agent.key" >&2
  exit 2
fi

install_runner() {
  set -euo pipefail
  umask 077
  local server=$1 key agent arch digest unit
  [[ $server =~ ^(https://[a-zA-Z0-9.-]+|http://127\.0\.0\.1)(:[0-9]+)?$ ]] ||
    { echo "Use a Derive HTTPS origin." >&2; exit 1; }
  key=$(cat)
  [[ $key =~ ^dk_agt_[a-f0-9]{64}$ ]] ||
    { echo "Supply the agent key from Derive." >&2; exit 1; }
  mkdir -p ~/.local/share/derive
  cd ~/.local/share/derive
  exec 9>install.lock
  flock -n 9 || { echo "Another install is running." >&2; exit 1; }
  if ! agent=$(printf 'Authorization: Bearer %s\n' "$key" |
    curl -fsS --max-time 30 -H @- "$server/v1/agent/inbox?limit=1" |
    python3 -c 'import json,sys
agent = json.load(sys.stdin)["agent"]
if agent["machine"] == "owner":
    print(agent["id"])' 2>/dev/null); then
    echo "Could not verify the agent key with $server." >&2
    exit 1
  fi
  [[ $agent =~ ^ag_[a-z0-9]+$ ]] ||
    { echo "Use a key for an owner agent." >&2; exit 1; }

  mkdir -p ~/.config/systemd/user ~/work
  stage=$(mktemp -d .install.XXXXXXXX)
  cache=$(mktemp -d /tmp/derive.XXXXXXXX)
  trap 'rm -rf "$stage" "$cache"' EXIT
  unit=$HOME/.config/systemd/user/derive-runner.service
  cat > "$stage/service" <<UNIT
[Unit]
Description=Derive runner for $agent

[Service]
WorkingDirectory=%h/work
Environment=PATH=%h/.local/share/derive/runtime/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=%h/.local/share/derive/runtime/bin/derive runner serve --agent $agent --server $server --token-file %h/.local/share/derive/key --no-local-login
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
UNIT
  if [[ -e $unit ]] && ! cmp -s "$stage/service" "$unit"; then
    echo "This computer already has a different runner. Use a fresh computer." >&2
    exit 1
  fi
  local prefix=$PWD/runtime
  if [[ ! -d runtime ]]; then
    prefix=$PWD/$stage/runtime
    case $(uname -m) in
      x86_64) arch=x64; digest=2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2 ;;
      aarch64) arch=arm64; digest=5f4ddab610c1ab2016b3c227cebdbf6d9495161487e4739c7b90090595f465f7 ;;
      *) echo "Unsupported CPU" >&2; exit 1 ;;
    esac
    if ! command -v git >/dev/null; then
      sudo -n apt-get update -qq
      echo "Installing Git"
      sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -qq -y --no-install-recommends git >/dev/null
    fi
    echo "Installing Node, Derive, Codex and Claude Code"
    curl -fsS "https://nodejs.org/dist/v24.20.0/node-v24.20.0-linux-$arch.tar.xz" -o "$cache/node.tar.xz"
    printf '%s  %s\n' "$digest" "$cache/node.tar.xz" | sha256sum -c -
    mkdir "$prefix"
    tar -xJf "$cache/node.tar.xz" --strip-components=1 -C "$prefix"
    PATH="$prefix/bin:$PATH" npm install -g --cache "$cache" --prefix "$prefix" --no-fund --no-audit \
      @derive-to/cli@0.8.13 @openai/codex@0.162.1 @anthropic-ai/claude-code@2.1.309
  fi
  PATH="$prefix/bin:$PATH"
  "$prefix/bin/node" --version
  "$prefix/bin/derive" --help >/dev/null 2>&1 || { echo "Derive CLI check failed." >&2; exit 1; }
  "$prefix/bin/codex" --version
  "$prefix/bin/claude" --version
  if [[ ! -d runtime ]]; then mv "$prefix" runtime; fi
  sudo -n loginctl enable-linger "$(id -un)"
  mv "$stage/service" "$unit"
  systemctl --user daemon-reload
  systemctl --user enable derive-runner.service
  printf '%s\n' "$key" > "$stage/key"
  if ! cmp -s "$stage/key" key; then
    systemctl --user stop derive-runner.service
    mv "$stage/key" key
  fi
  systemctl --user start derive-runner.service
  systemctl --user is-active derive-runner.service
  echo "Derive runner for $agent is active."
}

exec ortam exec "$1" -- bash -c "$(declare -f install_runner); install_runner \"\$1\"" \
  install-runner "${DERIVE_SERVER:-https://derive.to}"
