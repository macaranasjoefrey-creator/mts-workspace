#!/bin/bash
# Send a release to the VM, which checks, installs and starts it.
#   send-release.sh portal|agent <sha> <sha256> <archive>
# Needs MTS_HOST, MTS_HOST_KEY (the VM's public host key) and MTS_DEPLOY_KEY.
set -euo pipefail
: "${MTS_HOST:?}" "${MTS_HOST_KEY:?}" "${MTS_DEPLOY_KEY:?}"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
umask 077
printf '%s\n' "$MTS_DEPLOY_KEY" >"$dir/key"
printf '%s %s\n' "$MTS_HOST" "$MTS_HOST_KEY" >"$dir/known_hosts"
echo "$3  $4" | sha256sum --check --quiet

# A new network rule takes a few seconds to apply, so wait for the port rather
# than retrying the deployment itself.
for _ in $(seq 30); do
  timeout 3 bash -c '</dev/tcp/$0/22' "$MTS_HOST" 2>/dev/null && break
  sleep 2
done
ssh -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$dir/known_hosts" -o ServerAliveInterval=30 \
  "mts-deploy@$MTS_HOST" "$1 $2 $3" <"$4"
