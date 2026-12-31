#!/bin/bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
script="$here/start-bridge.sh"
label=com.agentboat.dot-mcp
plist="$HOME/Library/LaunchAgents/$label.plist"
log="$HOME/Library/Logs/agentboat-dot-mcp.log"
origin=https://alayamac-mini.taila6e9ad.ts.net
port=18765 dry=0
while (($#)); do
  case "$1" in
    --external-url) origin=$2; shift ;;
    --port) port=$2; shift ;;
    --allowed-peers) export DOT_MCP_ALLOWED_PEERS="$2"; shift ;;
    --dry-run) dry=1 ;;
    *) echo 'Unknown option' >&2; exit 2 ;;
  esac
  shift
done
args=(--external-url "$origin" --port "$port" --listen-host 127.0.0.1)
if ((dry)); then
  /bin/bash "$script" "${args[@]}" --install-proxy --dry-run
else
  /bin/bash "$script" "${args[@]}" --install-proxy --prepare-only
fi
xml=$(node - "$label" "$log" "$script" "${args[@]}" <<'NODE'
const [label,log,script,...args] = process.argv.slice(2);
const esc = s => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const str = s => "<string>"+esc(s)+"</string>";
const entry = (k,v) => "<key>"+k+"</key>"+v;
const env = { PATH: require("path").dirname(process.execPath)+":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Applications/Orca.app/Contents/Resources/bin" };
for (const k of ["ORCA_CLI_COMMAND","ORCA_USER_DATA_PATH","DOT_MCP_ALLOWED_PEERS","DOT_MCP_CONFIG_FILE","DOT_MCP_OUTBOX_DIR",
  "DOT_MCP_FFMPEG_BIN","DOT_MCP_PYTHON_BIN","DOT_MCP_WEBHOOK_ALLOW_HOSTS","DOT_MCP_EVENTS_POLL_MS","DOT_MCP_PUSH_EVENTS_FILE","DOT_MCP_SUBSCRIPTIONS_FILE"])
  if (k in process.env) env[k]=process.env[k];
console.log('<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>');
console.log(entry("Label",str(label)));
console.log(entry("ProgramArguments","<array>"+["/bin/bash",script,...args,"--background"].map(str).join("")+"</array>"));
console.log(entry("EnvironmentVariables","<dict>"+Object.entries(env).map(([k,v])=>entry(k,str(v))).join("")+"</dict>"));
for (const k of ["RunAtLoad","KeepAlive"]) console.log(entry(k,"<true/>"));
for (const k of ["StandardOutPath","StandardErrorPath"]) console.log(entry(k,str(log)));
console.log("</dict></plist>");
NODE
)
domain="gui/$(id -u)"
if ((dry)); then
  echo "$xml"
  echo "launchctl bootstrap $domain $plist"
  exit 0
fi
mkdir -p "$(dirname "$plist")" "$(dirname "$log")"
printf '%s\n' "$xml" > "$plist"
plutil -lint "$plist"
launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
