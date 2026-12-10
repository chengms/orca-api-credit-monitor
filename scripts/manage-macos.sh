#!/usr/bin/env bash
# Only manages the isolated per-user package directory and Orca's registration.
set -euo pipefail
umask 077
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
note() { printf '%s\n' "$*"; }
action="${1:-}"
[[ "$action" = install || "$action" = uninstall ]] || fail 'Expected install or uninstall.'
shift
preview=false
skip=false
development=false
cli=''
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) preview=true ;;
    --development) development=true ;;
    --stage-only) [[ "$action" = install ]] || fail '--stage-only is install-only.'; skip=true ;;
    --already-unregistered) [[ "$action" = uninstall ]] || fail '--already-unregistered is uninstall-only.'; skip=true ;;
    --orca-cli) [[ $# -ge 2 ]] || fail '--orca-cli needs an absolute executable path.'; cli="$2"; shift ;;
    *) fail "Unknown option: $1." ;;
  esac
  shift
done
base="${HOME:?HOME is missing}/Library/Application Support/Orca Credit Monitor"
dest="$base/plugin"
ledger='.dot-credit-monitor-sha256'
bundle="$(cd "$(dirname "$0")/.." && pwd -P)"
for p in "$HOME/Library" "$HOME/Library/Application Support" "$base" "$dest"; do
  [[ ! -L "$p" ]] || fail "Refusing symbolic link: $p"
  [[ ! -e "$p" || -d "$p" ]] || fail "Not a directory: $p"
done
if [[ -z "$cli" ]]; then
  case "$(uname -s)" in
    Darwin) cli="$(type -P orca || true)" ;;
    Linux) cli="$(type -P orca-ide || true)" ;;
  esac
elif [[ "$cli" != /* || ! -f "$cli" || ! -x "$cli" ]]; then
  fail 'The explicit Orca CLI must be an absolute path to an executable.'
fi
stage=''
lock=''
finish() {
  if [[ -n "$stage" && -d "$stage" ]]; then rm -rf "$stage"; fi
  if [[ -n "$lock" ]]; then rmdir "$lock" 2>/dev/null || true; fi
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
claim() {
  mkdir -p "$base"
  mkdir "$base/.lock" 2>/dev/null || fail 'Another installer is running (check for a stale .lock after interruption).'
  lock="$base/.lock"
}
relative_ok() {
  local p="$1"
  [[ "$p" =~ ^[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$ ]] || return 1
  [[ "/$p/" != *'/../'* && "/$p/" != *'/./'* ]] || return 1
  case "$p" in
    orca-plugin.json|worker.mjs|lib/*.mjs|lib/*.js|lib/*.json|panel/*.mjs|panel/*.js|panel/*.json|panel/*.html|panel/*.css|panel/*.svg|panel/*.png) return 0 ;;
    *) return 1 ;;
  esac
}
hash() { shasum -a 256 < "$1" | cut -d' ' -f1; }
regular_below() {
  local root="$1" path="$2" cur="$1" bit
  [[ ! -L "$root" && -d "$root" ]] || return 1
  while [[ "$path" == */* ]]; do
    bit="${path%%/*}"; path="${path#*/}"; cur="$cur/$bit"
    [[ ! -L "$cur" && -d "$cur" ]] || return 1
  done
  [[ ! -L "$cur/$path" && -f "$cur/$path" ]]
}
owned=()
verify_ledger() {
  local line sum rel saw_main=false saw_manifest=false
  [[ ! -L "$dest/$ledger" && -f "$dest/$ledger" ]] || fail 'Missing install ledger; nothing will be removed.'
  owned=()
  while IFS= read -r line; do
    sum="${line%% *}"; rel="${line#*  }"
    [[ "$sum" =~ ^[0-9a-f]{64}$ ]] && relative_ok "$rel" || fail 'Invalid install ledger.'
    if [[ "${owned[0]+x}" = x ]]; then
      local prior
      for prior in "${owned[@]}"; do [[ "$prior" != "$rel" ]] || fail 'Duplicate ledger entry.'; done
    fi
    case "$rel" in orca-plugin.json) saw_manifest=true ;; worker.mjs) saw_main=true ;; esac
    regular_below "$dest" "$rel" || fail "Missing or linked payload file: $rel"
    [[ "$(hash "$dest/$rel")" = "$sum" ]] || fail "Modified payload file: $rel"
    owned+=("$rel")
  done < "$dest/$ledger"
  [[ "$saw_main" = true && "$saw_manifest" = true ]] || fail 'Incomplete install ledger.'
}
copy_release() {
  local rel path kind f
  stage="$(mktemp -d "$base/.stage.XXXXXX")"
  for rel in orca-plugin.json worker.mjs; do
    regular_below "$bundle" "$rel" || fail "Missing or linked package file: $rel"
    cp "$bundle/$rel" "$stage/$rel"
    printf '%s  %s\n' "$(hash "$stage/$rel")" "$rel" >> "$stage/$ledger"
  done
  for kind in lib panel; do
    [[ ! -L "$bundle/$kind" && -d "$bundle/$kind" ]] || fail "Missing package directory: $kind"
    # Only distribute runtime code/assets, never optional files or developer state.
    find "$bundle/$kind" \( -type f -o -type l \) -print0 > "$stage/.filelist"
    while IFS= read -r -d '' path; do
      rel="${path#"$bundle"/}"
      case "$rel" in */.*|*.test.*|*.spec.*|*.check.*) continue ;; esac
      relative_ok "$rel" || continue
      regular_below "$bundle" "$rel" || fail "Linked payload file: $rel"
      f="$stage/$rel"; mkdir -p "${f%/*}"
      cp "$path" "$f"
      printf '%s  %s\n' "$(hash "$f")" "$rel" >> "$stage/$ledger"
    done < "$stage/.filelist"
    rm "$stage/.filelist"
  done
  [[ ! -e "$dest" && ! -L "$dest" ]] || fail 'Install destination appeared; would not overwrite it.'
  mv "$stage" "$dest"; stage=''
}
if [[ "$action" = install ]]; then
  note "Package location: $dest"
  grep -Eq '"id"[[:space:]]*:[[:space:]]*"api-credit-monitor"' "$bundle/orca-plugin.json" ||
    fail 'The release does not contain the expected api-credit-monitor manifest.'
  if [[ "$preview" = true ]]; then note 'Dry run: no files copied and Orca not called.'; exit 0; fi
  claim
  if [[ -d "$dest" ]]; then
    verify_ledger
    for rel in "${owned[@]}"; do
      regular_below "$bundle" "$rel" && [[ "$(hash "$dest/$rel")" = "$(hash "$bundle/$rel")" ]] ||
        fail 'Existing payload differs. Unregister and uninstall it before updating. No files overwritten.'
    done
    note 'Existing payload verified; no files overwritten.'
  else
    copy_release
  fi
  if [[ "$skip" = true || -z "$cli" ]]; then
    note 'Staged only. Register Orca CLI in Settings -> General -> Orca CLI, then rerun this installer.'
    note "Or use Settings -> Plugins -> Development folders -> Add; choose $dest, review and enable. Uninstall such a folder with --development."
    exit 0
  fi
  "$cli" plugin validate "$dest"
  rc=0
  if [[ "$development" = true ]]; then
    "$cli" plugin dev load "$dest" --environment local || rc=$?
  else
    "$cli" plugin install "$dest" --environment local || rc=$?
  fi
  if [[ "$rc" = 3 ]]; then
    note 'Orca requires approval. Read the review and run the exact approval command Orca showed, if you agree.'
  elif [[ "$rc" != 0 ]]; then
    note 'Registration not verified. The staged files are retained; use Settings -> Plugins -> Development folders.'
  fi
  exit "$rc"
fi

[[ -d "$dest" ]] || { note 'No installed payload found.'; exit 0; }
verify_ledger
note "Uninstall only managed payload: $dest"
if [[ "$preview" = true ]]; then note 'Dry run: no files deleted and Orca not called.'; exit 0; fi
claim
verify_ledger
if [[ "$skip" != true ]]; then
  [[ -n "$cli" ]] || fail 'Clear the plugin key in its panel, then remove the development folder in Orca. Re-run with --already-unregistered.'
  note 'To remove the encrypted key as well, clear it in the plugin panel before unregistering.'
  if [[ "$development" = true ]]; then
    "$cli" plugin dev unload "$dest" --environment local
  else
    "$cli" plugin uninstall local.api-credit-monitor --environment local
  fi
fi
verify_ledger
for rel in "${owned[@]}"; do
  rm "$dest/$rel"
done
rm "$dest/$ledger"
for rel in "${owned[@]}"; do
  while [[ "$rel" = */* ]]; do
    rel="${rel%/*}"; [[ ! -L "$dest/$rel" ]] && rmdir "$dest/$rel" 2>/dev/null || true
  done
done
rmdir "$dest" 2>/dev/null || note 'Unmanaged or Orca-generated files were left in place.'
note 'Managed payload removed. Orca-owned plugin data and any unrelated files were not deleted.'
