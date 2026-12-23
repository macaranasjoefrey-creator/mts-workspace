#!/bin/bash
# Cutover: let everyone reach the site and voice calls. SSH stays restricted.
#   deploy/azure/open-public.sh          open
#   deploy/azure/open-public.sh <ip>     restrict to one address again
set -euo pipefail
source=${1:-Internet}
for rule in web calls-udp calls-tcp; do
  az network nsg rule update -g rg-mts-portal-prod --nsg-name nsg-mts-portal -n "$rule" \
    --source-address-prefixes "$source" --only-show-errors --query "[name, sourceAddressPrefix]" -o tsv
done
