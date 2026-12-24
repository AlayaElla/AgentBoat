#!/bin/bash
set -euo pipefail
label=com.agentboat.dot-mcp
plist="$HOME/Library/LaunchAgents/$label.plist"
service="gui/$(id -u)/$label"
if [[ ${1:-} == --dry-run ]]; then
  printf 'launchctl bootout %s\nrm -f %q\n' "$service" "$plist"
  exit 0
fi
[[ $# == 0 && $(uname -s) == Darwin ]] || exit 2
if launchctl print "$service" >/dev/null 2>&1; then launchctl bootout "$service"; fi
rm -f "$plist"
