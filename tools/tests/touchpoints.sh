#!/bin/bash
# Copyright 2026 Tocharian OÜ
# SPDX-License-Identifier: Elastic-2.0
#
# What changed in the Kibana APIs the plugin uses between two Kibana versions (see
# kibana_touchpoints.md). Needs a full git clone of elastic/kibana with both tags.
# usage: tools/tests/touchpoints.sh <kibana clone> <from tag> <to tag>
set -euo pipefail
REPO=${1:?kibana git clone}; FROM=${2:?from tag, e.g. v8.17.3}; TO=${3:?to tag, e.g. v8.18.8}
g() { git -C "$REPO" "$@"; }
g cat-file -e "$FROM^{commit}" 2>/dev/null || { echo "tag $FROM not in $REPO (git fetch --tags)"; exit 2; }
g cat-file -e "$TO^{commit}" 2>/dev/null || { echo "tag $TO not in $REPO (git fetch --tags)"; exit 2; }

# module: its path before and after the 8.18 move
MODULES="chrome:packages/core/chrome:src/core/packages/chrome
dashboard:src/plugins/dashboard:src/platform/plugins/shared/dashboard
embeddable:src/plugins/embeddable:src/platform/plugins/shared/embeddable
ui_actions:src/plugins/ui_actions:src/platform/plugins/shared/ui_actions
data:src/plugins/data:src/platform/plugins/shared/data
expressions:src/plugins/expressions:src/platform/plugins/shared/expressions
chart_expressions:src/plugins/chart_expressions:src/platform/plugins/shared/chart_expressions
lens:x-pack/plugins/lens:x-pack/platform/plugins/shared/lens
unified_doc_viewer:src/plugins/unified_doc_viewer:src/platform/plugins/shared/unified_doc_viewer
index_management:x-pack/plugins/index_management:x-pack/platform/plugins/shared/index_management
features:x-pack/plugins/features:x-pack/platform/plugins/shared/features
encrypted_saved_objects:x-pack/plugins/encrypted_saved_objects:x-pack/platform/plugins/shared/encrypted_saved_objects
cases:x-pack/plugins/cases:x-pack/platform/plugins/shared/cases
alerting:x-pack/plugins/alerting:x-pack/platform/plugins/shared/alerting
actions:x-pack/plugins/actions:x-pack/platform/plugins/shared/actions"

SYMBOLS="chrome:navControls registerRight aiButton
dashboard:DashboardRenderer onApiAvailable validateLoadedSavedObject getInitialInput setTimeRange isEmbeddedExternally getCreationOptions
embeddable:VALUE_CLICK_TRIGGER MULTI_VALUE_CLICK_TRIGGER SELECT_RANGE_TRIGGER CONTEXT_MENU_TRIGGER
ui_actions:getTrigger executeTriggerActions registerAction registerActionAsync attachAction getTriggerCompatibleActions PANEL_NOTIFICATION_TRIGGER PANEL_BADGE_TRIGGER
data:FILTER_TRIGGER
lens:EmbeddableComponent onBrushEnd onFilter onTableRowClick navigateToPrefilledEditor hasCompatibleActions formBased textBased adHocDataViews internalReferences
unified_doc_viewer:DocViewsRegistry
index_management:extensionsService
features:registerKibanaFeature
encrypted_saved_objects:registerType
cases:getCasesClientWithRequest
alerting:getRulesClientWithRequest
actions:getActionsClientWithRequest ensureUriAllowed getProxySettings"

path_at() { # <tag> <old path> <new path>: the one that exists at that tag
  if g cat-file -e "$1:$3" 2>/dev/null; then echo "$3"; elif g cat-file -e "$1:$2" 2>/dev/null; then echo "$2"; fi
}
count() { { g grep -c -w "$2" "$1" -- "$3" 2>/dev/null || true; } | awk -F: '{s+=$NF} END {print s+0}'; }

echo "Kibana API touchpoints: $FROM → $TO"
echo
printf '%-24s %-8s %s\n' module files moved
while IFS=: read -r mod old new; do
  a=$(path_at "$FROM" "$old" "$new"); b=$(path_at "$TO" "$old" "$new")
  if [ -z "$a" ] || [ -z "$b" ]; then printf '%-24s %-8s %s\n' "$mod" "-" "missing at ${a:+$TO}${a:-$FROM}"; continue; fi
  n=$(g diff --name-only "$FROM:$a" "$TO:$b" 2>/dev/null | wc -l | tr -d ' ')
  printf '%-24s %-8s %s\n' "$mod" "$n" "$([ "$a" = "$b" ] && echo no || echo "$a → $b")"
done <<< "$MODULES"

echo
echo "symbols (occurrences $FROM → $TO; GONE = look here first)"
while IFS=: read -r mod syms; do
  line=$(grep "^$mod:" <<< "$MODULES"); old=$(cut -d: -f2 <<< "$line"); new=$(cut -d: -f3 <<< "$line")
  a=$(path_at "$FROM" "$old" "$new"); b=$(path_at "$TO" "$old" "$new")
  for s in $syms; do
    x=0; y=0
    [ -n "$a" ] && x=$(count "$FROM" "$s" "$a")
    [ -n "$b" ] && y=$(count "$TO" "$s" "$b")
    flag=""; [ "$x" -gt 0 ] && [ "$y" -eq 0 ] && flag="GONE"; [ "$x" -eq 0 ] && [ "$y" -gt 0 ] && flag="new"
    printf '  %-20s %-32s %5s → %-5s %s\n' "$mod" "$s" "$x" "$y" "$flag"
  done
done <<< "$SYMBOLS"
