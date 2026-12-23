#!/bin/bash
# Set one setting in Key Vault without showing it or saving it on this computer.
#   deploy/azure/set-secret.sh agent GEMINI_API_KEY
#   deploy/azure/set-secret.sh portal ZENDESK_API_TOKEN
# It asks for the value. Then, on the VM: sudo mts-fetch-secrets agent
set -euo pipefail
file=${1:-} name=${2:-}
[[ $file =~ ^(portal|agent|alert)$ && $name =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "usage: set-secret.sh portal|agent|alert NAME" >&2; exit 2; }
vault=$(az keyvault list -g rg-mts-portal-prod --query '[0].name' -o tsv)
current=$(az keyvault secret show --vault-name "$vault" --name "$file-env" --query value -o tsv)

read -rsp "$name (typing stays hidden): " value
echo
value=$(printf '%s' "$value" | tr -d '\r\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
[ -n "$value" ] || { echo "nothing entered; nothing changed" >&2; exit 1; }

umask 077
next=$(mktemp)
trap 'rm -f "$next"' EXIT
{
  printf '%s\n' "$current" | grep -v "^$name=" || true
  printf '%s=%s\n' "$name" "$value"
} >"$next"
az keyvault secret set --vault-name "$vault" --name "$file-env" --file "$next" --only-show-errors --output none
echo "$name is saved in $file-env ($(grep -c = "$next") settings)."
