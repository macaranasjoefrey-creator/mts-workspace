#!/bin/bash
# The temporary SSH rule a deployment needs.
#   ssh-rule.sh open     allow this runner's address
#   ssh-rule.sh close    remove that rule
#   ssh-rule.sh expire   remove any deployment rule older than an hour
set -euo pipefail
nsg=(--resource-group rg-mts-portal-prod --nsg-name nsg-mts-portal)
mine=/tmp/mts-ssh-rule

case ${1:-} in
  open)
    "$0" expire # tidy up after any runner that died before it could
    ip=$(curl --silent --show-error --fail --max-time 20 --retry 3 https://api.ipify.org)
    [[ $ip =~ ^[0-9]+(\.[0-9]+){3}$ ]] || { echo "could not find this runner's address" >&2; exit 1; }
    name=ci-ssh-$(date +%s)-$RANDOM
    echo "$name" >"$mine" # first, so `close` works even if the next command is cut off
    # Priorities are unique per group, and the two repositories share it.
    for _ in 1 2 3 4 5; do
      az network nsg rule create "${nsg[@]}" --name "$name" --priority $((1000 + RANDOM % 3000)) \
        --source-address-prefixes "$ip" --destination-port-ranges 22 --protocol Tcp --access Allow \
        --only-show-errors --output none && exit 0
      sleep 5
    done
    exit 1
    ;;
  close)
    [ -f "$mine" ] || exit 0
    az network nsg rule delete "${nsg[@]}" --name "$(cat "$mine")" --only-show-errors
    ;;
  expire)
    oldest=$(($(date +%s) - 3600))
    for name in $(az network nsg rule list "${nsg[@]}" --query "[?starts_with(name, 'ci-ssh-')].name" --output tsv); do
      made=$(cut -d- -f3 <<<"$name")
      if [ "$made" -lt "$oldest" ]; then
        echo "removing $name"
        az network nsg rule delete "${nsg[@]}" --name "$name" --only-show-errors
      fi
    done
    ;;
  *) echo "usage: ssh-rule.sh open|close|expire" >&2; exit 2 ;;
esac
