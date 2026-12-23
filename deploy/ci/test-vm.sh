#!/bin/bash
# Prove deploy/vm on a throwaway Ubuntu 24.04 machine. NEVER run this on a real
# server: it deletes PostgreSQL and takes the machine over.
#   sudo CI=true deploy/ci/test-vm.sh <release.tar.gz> <40-character commit>
#
# Uses the real setup, service files, deploy path over SSH, backup and restore.
# Not covered: Azure itself, Key Vault, Let's Encrypt, a reboot, a real call.
set -euo pipefail
[ "${CI:-}" = true ] || { echo "this is only for a disposable CI machine" >&2; exit 2; }
archive=$(realpath "$1") sha=$2
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
work=$(mktemp -d)
site=portal.test

step() { printf '\n=== %s\n' "$*"; }
die() {
  echo "FAILED: $*" >&2
  systemctl --no-pager --lines 0 status mts-portal postgresql@17-main caddy >&2 || true
  journalctl --no-pager -n 60 -u mts-portal -u mts-jobs -u caddy -u postgresql@17-main -u 'mts-backup@*' -u mts-check -u mts-livekit -u mts-agent >&2 || true
  exit 1
}
expect() { # <what> <wanted> <got>
  [ "$2" = "$3" ] || die "$1: expected '$2', got '$3'"
  echo "ok    $1"
}
pass() { local what=$1; shift; "$@" || die "$what"; echo "ok    $what"; }
refuse() { local what=$1; shift; if "$@"; then die "$what"; fi; echo "ok    $what"; }
sql() { runuser -u postgres -- psql -XAtq -v ON_ERROR_STOP=1 -d mts -c "$1"; }
web() { curl --silent --insecure --max-time 20 --resolve "$site:443:127.0.0.1" --resolve "$site:80:127.0.0.1" "$@"; }
status() { web -o /dev/null -w '%{http_code}' "$@" || true; }
digest() { sha256sum "$1" | cut -d' ' -f1; }

step "start from a plain Ubuntu machine"
# GitHub's machines come nearly full, which mts-check rightly reports.
rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc /usr/local/.ghcup /opt/hostedtoolcache/CodeQL
systemctl stop postgresql 2>/dev/null || true
apt-get purge -yq 'postgresql*' >/dev/null 2>&1 || true
rm -rf /var/lib/postgresql /etc/postgresql /etc/apt/sources.list.d/pgdg* /etc/apt/sources.list.d/*postgres*
apt-get install -yq openssh-server >/dev/null
mkdir -p /run/sshd && systemctl start ssh
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
setup=(--acme-email ci@example.com --vault none --storage local --deploy-key "$work/key.pub" --pg 17)

step "set up a rehearsal, twice"
pass "first run" deploy/vm/setup.sh rehearsal --site "$site" "${setup[@]}"
pass "second run" deploy/vm/setup.sh rehearsal --site "$site" "${setup[@]}" >"$work/second" 2>&1
refuse "promotion without --wipe-rehearsal" deploy/vm/setup.sh production --site localhost "${setup[@]}"

settings() { # <origin>
  umask 077
  cat >/etc/mts/portal.env <<ENV
DATABASE_URL=postgresql:///mts?host=/var/run/postgresql&user=mts_app
BETTER_AUTH_URL=$1
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
CRON_SECRET=$cron
ALTERNATIVE_WEBHOOK_SECRET=$(openssl rand -hex 24)
ENV
  umask 022
}
cron=$(openssl rand -hex 24)
settings "https://$site"

step "deploy over SSH, as the pipeline does"
send() {
  MTS_HOST=127.0.0.1 MTS_HOST_KEY="$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)" MTS_DEPLOY_KEY="$(cat "$work/key")" \
    deploy/ci/send-release.sh "$@"
}
pass "release installed" send portal "$sha" "$(digest "$archive")" "$archive"
refuse "the deploy key cannot open a shell" ssh -i "$work/key" -o BatchMode=yes -o StrictHostKeyChecking=no \
  -o UserKnownHostsFile=/dev/null mts-deploy@127.0.0.1 id
expect "running release" "releases/$sha" "$(readlink /opt/mts/portal/current)"
expect "app and tables are owned by one role" mts_owner "$(sql "select distinct tableowner from pg_tables where schemaname = 'public'")"

step "through Caddy"
expect "sign-in page" 200 "$(status "https://$site/production/signin")"
expect "redirect" "307 https://$site/production/signin?a=1" "$(web -o /dev/null -w '%{http_code} %{redirect_url}' "https://$site/login?a=1")"
expect "http goes to https" 308 "$(status "http://$site/")"
expect "healthz" 200 "$(status "https://$site/healthz")"
expect "readyz is private" 404 "$(status "https://$site/readyz")"
expect "job route is private" 404 "$(status -X POST "https://$site/api/jobs/run")"
socket() {
  status --http1.1 --max-time 3 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: $1" "https://$site/api/live"
}
expect "live socket" 101 "$(socket "https://$site")"
expect "live socket from another site" 403 "$(socket https://evil.example.com)"
signup() {
  web -o /dev/null -w '%{http_code}' -H "Origin: https://$site" -H 'content-type: application/json' \
    -d '{"email":"ci@example.com","password":"long enough","name":"CI"}' "https://$site/api/auth/sign-up/email"
}
expect "sign-up without a mailed code is refused" 400 "$(signup)"
sql "insert into shop_customers (email, name, password_hash) values ('ci@example.com', 'CI', 'x')"

step "isolation"
for port in 3000 5432 8081; do
  refuse "port $port on a public address" bash -c "ss -Hltn 'sport = :$port' | awk '{print \$4}' | grep -vE '^(127\.|\[::1\])' | grep -q ."
done
expect "secrets file" "600 root" "$(stat -c '%a %U' /etc/mts/portal.env)"
refuse "the portal user cannot read the secrets file" runuser -u mts-portal -- cat /etc/mts/portal.env
refuse "the agent user cannot reach the database" runuser -u mts-agent -- psql -XAtc 'select 1' 'postgresql:///mts?user=mts_app'
refuse "the portal user cannot become the migrator" runuser -u mts-portal -- psql -XAtc 'select 1' 'postgresql:///mts?user=mts_migrator'
[[ $(systemctl show -p IPAddressDeny --value mts-portal) == *0.0.0.0/0* ]] || die "a rehearsal portal can reach the network"
echo "ok    a rehearsal portal cannot reach the network"
out() { systemd-run --quiet --wait --pipe --uid=mts-portal "$@" /usr/bin/curl -s -o /dev/null --max-time 8 https://api.github.com; }
pass "the machine itself can connect out" out
refuse "the rehearsal rules block it" out -p IPAddressDeny=any -p IPAddressAllow=localhost

step "jobs, checks and restarts"
pass "job run" systemctl start mts-jobs.service
refuse "the job secret is not in the journal" bash -c "journalctl --no-pager | grep -q '$cron'"
pass "full backup" systemctl start mts-backup@full.service
pass "differential backup" systemctl start mts-backup@diff.service
pass "mts-check finds nothing wrong" mts-check
systemctl stop mts-portal
refuse "mts-check notices a stopped portal" mts-check
systemctl start mts-portal
systemctl restart postgresql@17-main
ready() { for _ in $(seq 40); do curl -sf -o /dev/null http://127.0.0.1:3000/readyz && return 0; sleep 0.5; done; return 1; }
pass "the portal survives a database restart" ready
kill -9 "$(systemctl show -p MainPID --value mts-portal)"
sleep 1
pass "the portal restarts after a crash" ready
kill -9 "$(systemctl show -p MainPID --value caddy)"
sleep 4
expect "Caddy restarts after a crash" 200 "$(status "https://$site/production/signin")"

step "a broken release puts the old one back"
bad=$(printf 'b%.0s' $(seq 40))
mkdir "$work/bad"
tar -xzf "$archive" -C "$work/bad"
echo 'process.exit(1)' >"$work/bad/.output/server/index.mjs"
tar -czf "$work/bad.tgz" -C "$work/bad" .
refuse "a release that cannot start" mts-deploy portal "$bad" "$(digest "$work/bad.tgz")" "$work/bad.tgz"
expect "the old release is linked" "releases/$sha" "$(readlink /opt/mts/portal/current)"
pass "and running" ready

step "undo a data mistake (the RECOVERY.md steps)"
before=$(sql "select clock_timestamp()")
sleep 2
sql 'delete from shop_customers'
sql 'select pg_switch_wal()' >/dev/null
runuser -u postgres -- pgbackrest --stanza=mts check
copy=/var/lib/postgresql/restore
runuser -u postgres -- pgbackrest --stanza=mts --pg1-path="$copy" --type=time --target="$before" \
  --target-action=promote --archive-mode=off restore
runuser -u postgres -- /usr/lib/postgresql/17/bin/pg_ctl -D "$copy" -l "$copy/log" -w -o "-p 5433 \
  -c config_file=/etc/postgresql/17/main/postgresql.conf -c data_directory=$copy \
  -c external_pid_file=/tmp/restore.pid -c archive_mode=off" start >/dev/null || { cat "$copy/log" >&2; die "the restored copy did not start"; }
rows() { runuser -u postgres -- psql -XAtq -p "$1" -d mts -c "select count(*) from shop_customers where email = 'ci@example.com'"; }
expect "live database after the mistake" 0 "$(rows 5432)"
expect "restored copy" 1 "$(rows 5433)"
runuser -u postgres -- /usr/lib/postgresql/17/bin/pg_ctl -D "$copy" -m fast -w stop >/dev/null
rm -rf "$copy"

step "promote to production"
pass "promotion" deploy/vm/setup.sh production --site localhost "${setup[@]}" --wipe-rehearsal
expect "the rehearsal data is gone" 0 "$(sql "select count(*) from pg_tables where schemaname = 'public'")"
refuse "the rehearsal secrets are gone" test -e /etc/mts/portal.env
refuse "a production machine cannot become a rehearsal" deploy/vm/setup.sh rehearsal --site "$site" "${setup[@]}"
refuse "no deployment without settings" mts-deploy portal "$sha" "$(digest "$archive")" "$archive"
settings https://localhost
pass "production deployment" mts-deploy portal "$sha" "$(digest "$archive")" "$archive"
[ -z "$(systemctl show -p IPAddressDeny --value mts-portal | grep -F 0.0.0.0/0)" ] || die "production is still cut off from the network"
refuse "jobs stay off until turned on" systemctl is-active --quiet mts-jobs.timer
echo 'respond "Back soon." 503' >/etc/caddy/mts.d/maintenance.caddy
systemctl reload caddy
expect "maintenance page" 503 "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/production/signin)"
rm /etc/caddy/mts.d/maintenance.caddy
systemctl reload caddy
expect "and back" 200 "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/production/signin)"

step "voice calls: LiveKit and the agent, without a real voice model key"
refuse "LiveKit's own port on a public address" bash -c "ss -Hltn 'sport = :7880' | awk '{print \$4}' | grep -vE '^(127\.|\[::1\])' | grep -q ."
pass "LiveKit answers" curl -sf -o /dev/null http://127.0.0.1:7880/
expect "browsers reach it through Caddy" 401 "$(curl -sk -o /dev/null -w '%{http_code}' https://localhost/rtc/validate)"
api() { curl -sk -X POST -H 'content-type: application/json' -d '{}' "$1/twirp/livekit.RoomService/ListRooms"; }
pass "its API answers on this machine" grep -q unauthenticated <(api http://127.0.0.1:7880)
refuse "its API answers publicly" grep -q unauthenticated <(api https://localhost)
git clone -q --branch "${AGENT_BRANCH:-migration/azure-vm}" https://github.com/emilalvaroserrano-collab/mts-agent.git "$work/agent"
agent=$(git -C "$work/agent" rev-parse HEAD)
git -C "$work/agent" archive --format=tar.gz -o "$work/agent.tgz" HEAD src pyproject.toml uv.lock README.md
printf 'MTS_API_BASE_URL=https://localhost\nMTS_SUPER_ADMIN_KEY=ci\nGEMINI_API_KEY=ci\n' >/etc/mts/agent.env
pass "the agent installs and connects to LiveKit" mts-deploy agent "$agent" "$(digest "$work/agent.tgz")" "$work/agent.tgz"
pass "the agent picks up a call" mts-test-call --join-only
refuse "the service restrictions get in its way" bash -c "journalctl --no-pager -u mts-agent -u mts-livekit | grep -iE 'permission denied|read-only file system|operation not permitted'"
refuse "a key in the LiveKit log" bash -c ". /etc/mts/livekit.env; journalctl --no-pager | grep -q \"\$LIVEKIT_API_SECRET\""
systemctl show mts-agent mts-livekit -p Id -p MemoryCurrent

printf '\nThe VM setup works.\n'
