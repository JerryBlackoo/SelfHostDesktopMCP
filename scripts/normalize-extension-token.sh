# Source this file from the local authorization script. Never evaluate input as shell code.
normalize_extension_token() {
  local value="$1"
  value="$(printf '%s' "$value" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  value="${value#PLAYWRIGHT_MCP_EXTENSION_TOKEN=}"
  value="$(printf '%s' "$value" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  if [[ "$value" =~ ^[A-Za-z0-9_-]{16,256}$ ]]; then
    printf '%s' "$value"
  else
    return 1
  fi
}
