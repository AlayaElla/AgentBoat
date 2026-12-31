#!/bin/bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
root="$HOME/.agentboat"
data="$root/dot-mcp-proxy"
secret="$root/dot-mcp-password"
origin=${EXTERNAL_URL:-https://alayamac-mini.taila6e9ad.ts.net}
host=${DOT_MCP_LISTEN_HOST:-127.0.0.1}
port=18765
install=0 rotate=0 reset=0 dry=0 prepare=0 background=0
while (($#)); do
  case "$1" in
    --external-url) origin=$2; shift ;;
    --port) port=$2; shift ;;
    --listen-host) host=$2; shift ;;
    --allowed-peers) export DOT_MCP_ALLOWED_PEERS="$2"; shift ;;
    --install-proxy) install=1 ;;
    --rotate-password) rotate=1 ;;
    --reset-auth) reset=1; rotate=1 ;;
    --prepare-only) prepare=1 ;;
    --background) background=1 ;;
    --dry-run) dry=1 ;;
    *) echo 'Unknown option' >&2; exit 2 ;;
  esac
  shift
done
case $(uname -m) in
  arm64|aarch64) arch=arm64; digest=006816461378f51882791ce8a88aeb47bf43aecd4573c57de73dd46390fa8026 ;;
  x86_64) arch=amd64; digest=0e9838522ab37de5044bd9cf71ce1e11e9c4e30521f4e01a94ba7eb9c489b469 ;;
  *) echo 'Unsupported architecture' >&2; exit 2 ;;
esac
proxy="$root/bin/mcp-auth-proxy-darwin-$arch"
url="https://github.com/sigbit/mcp-auth-proxy/releases/download/v2.11.5/mcp-auth-proxy-darwin-$arch"
node=$(command -v node)
if [[ -z ${ORCA_CLI_COMMAND:-} && -x /Applications/Orca.app/Contents/Resources/bin/orca ]]; then
  export ORCA_CLI_COMMAND=/Applications/Orca.app/Contents/Resources/bin/orca
fi
origin=$("$node" -e '
  const [u,host,port,dry] = process.argv.slice(1);
  const url = new URL(u);
  const [a,b] = host.split(".").map(Number);
  if (+process.versions.node.split(".")[0] < 22 || !/^https:\/\/[a-zA-Z0-9.-]+(:\d+)?\/?$/.test(u) || url.port === "0" ||
      !/^\d{1,5}$/.test(port) || +port > 65535 || (!+port && dry !== "1") ||
      !require("net").isIPv4(host) || !(host === "127.0.0.1" || a===10 || (a===172 && b>=16 && b<=31) ||
      (a===192 && b===168) || (a===100 && b>=64 && b<=127))) throw Error("Check Node 22+, HTTPS origin, private host and port");
  console.log(url.origin)' -- "$origin" "$host" "$port" "$dry")
args=("$here/no-buffer-proxy.mjs" "$host" "$port" "$proxy" --no-auto-tls --external-url "$origin"
  --data-path "$data" --refresh-token-grace-period 0s --consent-title AgentBoat
  --consent-description "Read projects, exchange messages and images, submit feedback and subscribe to events")
if ((dry)); then
  printf 'DryRun %s sha256 %s install=%s rotate=%s reset=%s\n' "$url" "$digest" "$install" "$rotate" "$reset"
  echo 'mcp-auth-proxy --listen 127.0.0.1:<auto> -- http://127.0.0.1:<backend> (http-server.mjs)'
  printf '%q ' "$node" "${args[@]}"; echo
  exit 0
fi
[[ $(uname -s) == Darwin ]] || { echo 'Requires macOS' >&2; exit 2; }
verify() { [[ -f "$1" && $(shasum -a 256 "$1" | awk '{print $1}') == "$digest" ]]; }
if ((install)) && ! verify "$proxy"; then
  mkdir -p "$root/bin"
  temp=$(mktemp "$root/bin/download.XXXXXXXX")
  trap 'rm -f "$temp"' EXIT
  curl --proto '=https' --proto-redir '=https' -fsSL "$url" -o "$temp"
  verify "$temp" || { echo 'Release SHA256 mismatch' >&2; exit 1; }
  chmod 700 "$temp"
  mv "$temp" "$proxy"
fi
verify "$proxy" && [[ -x "$proxy" ]] || { echo 'Missing or unexpected proxy. Use --install-proxy.' >&2; exit 1; }
if ((reset)) && [[ -e "$data" ]]; then mv "$data" "$data.archive-$(uuidgen)"; fi
if ((rotate)) || [[ ! -f "$secret" ]]; then
  temp=$(mktemp "$root/password.XXXXXXXX")
  trap 'rm -f "$temp"' EXIT
  "$node" -e 'process.stdout.write(require("crypto").randomBytes(24).toString("base64url"))' > "$temp"
  mv "$temp" "$secret"
  if ((!background)); then printf 'AgentBoat password (shown once): %s\n' "$(cat "$secret")" >&2; fi
fi
chmod 600 "$secret"
[[ -s "$secret" && $(wc -c < "$secret") -le 72 ]] || exit 1
if ((prepare)); then exit 0; fi
# Do not put the credential on a command line or inherit other proxy/provider settings.
for var in $(compgen -e); do
  case "$var" in
    HOME|PATH|TMPDIR|LANG|USER|ORCA_USER_DATA_PATH|ORCA_CLI_COMMAND|DOT_MCP_CONFIG_FILE|DOT_MCP_ALLOWED_PEERS|DOT_MCP_OUTBOX_DIR|DOT_MCP_FFMPEG_BIN|DOT_MCP_PYTHON_BIN|DOT_MCP_WEBHOOK_ALLOW_HOSTS|DOT_MCP_EVENTS_POLL_MS|DOT_MCP_PUSH_EVENTS_FILE|DOT_MCP_SUBSCRIPTIONS_FILE) ;;
    *) export -n "$var" ;;
  esac
done
export PASSWORD="$(cat "$secret")"
export DOT_MCP_BACKGROUND="$background"
exec "$node" "${args[@]}"
