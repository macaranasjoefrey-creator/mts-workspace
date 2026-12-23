#!/bin/bash
# Prepare an Ubuntu 24.04 VM for the MTS Portal and voice agent. Safe to rerun.
#
#   sudo deploy/vm/setup.sh rehearsal|production \
#     --site portal.managetechservice.com --acme-email ops@example.com \
#     --vault <key-vault-name> --storage <storage-account> \
#     --deploy-key portal.pub [--deploy-key agent.pub] [--pg 17] [--address <public IPv4>]
#
# rehearsal   self-signed certificate, portal cut off from the network, no jobs
# production  public certificate, outbound calls allowed. Moving a rehearsal VM
#             to production needs --wipe-rehearsal, which deletes its database,
#             secrets and releases.
#
# `--storage local` keeps backups on this disk, for testing this script only.
#
# Nothing is started that could change data: the job timer and the agent are
# turned on by hand at cutover (deploy/README.md).
set -Eeuo pipefail
umask 022
trap 'echo "setup: stopped at line $LINENO: $BASH_COMMAND" >&2' ERR

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mode=${1:-}
shift || true
site='' email='' vault='' storage='' address='' pg=17 wipe=no keys=()
while [ $# -gt 0 ]; do
  case $1 in
    --site) site=$2; shift 2 ;;
    --acme-email) email=$2; shift 2 ;;
    --vault) vault=$2; shift 2 ;;
    --storage) storage=$2; shift 2 ;;
    --deploy-key) keys+=("$2"); shift 2 ;;
    --pg) pg=$2; shift 2 ;;
    --address) address=$2; shift 2 ;;
    --wipe-rehearsal) wipe=yes; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
say() { echo "== $*"; }
die() { echo "setup: $*" >&2; exit 1; }

[[ $mode == rehearsal || $mode == production ]] || die "the first argument is rehearsal or production"
[ "$(id -u)" = 0 ] || die "run this with sudo"
. /etc/os-release
[ "$ID $VERSION_ID" = "ubuntu 24.04" ] || die "this expects Ubuntu 24.04"
for name in site email vault storage; do [ -n "${!name}" ] || die "--$name is missing (see the top of this file)"; done
# The VM itself only knows its private address.
[ -n "$address" ] || address=$(curl -fsS --max-time 10 https://api.ipify.org) || die "could not find the public address; pass --address"
[[ $address =~ ^[0-9]+(\.[0-9]+){3}$ ]] || die "--address must be an IPv4 address"
for key in "${keys[@]}"; do ssh-keygen -l -f "$key" >/dev/null || die "$key is not a public key"; done

if [ "$storage" = local ] && [ "$mode" = production ] && [ "$site" != localhost ]; then
  die "--storage local would lose the backups together with the VM"
fi

before=$(cat /etc/mts/mode 2>/dev/null || true)
if [ "$before" = production ] && [ "$mode" = rehearsal ]; then die "this VM is production; refusing to turn it into a rehearsal"; fi
if [ "$before" = rehearsal ] && [ "$mode" = production ] && [ "$wipe" = no ]; then
  die "this VM holds rehearsal data. Add --wipe-rehearsal to delete it and continue."
fi

say "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq ca-certificates curl gnupg jq ufw unattended-upgrades postgresql-common build-essential python3-venv python3-dev
install -d -m 0755 /etc/apt/keyrings
repo() { # <name> <key url> <deb line>
  curl -fsSL "$2" | gpg --dearmor --yes -o "/etc/apt/keyrings/$1.gpg"
  echo "deb [signed-by=/etc/apt/keyrings/$1.gpg] $3" >"/etc/apt/sources.list.d/$1.list"
}
repo pgdg https://www.postgresql.org/media/keys/ACCC4CF8.asc "https://apt.postgresql.org/pub/repos/apt noble-pgdg main"
repo nodesource https://deb.nodesource.com/gpgkey/nodesource.gpg.key "https://deb.nodesource.com/node_22.x nodistro main"
repo caddy https://dl.cloudsmith.io/public/caddy/stable/gpg.key "https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main"
apt-get update -q
apt-get install -yq "postgresql-$pg" "postgresql-client-$pg" pgbackrest nodejs caddy
dpkg --compare-versions "$(dpkg-query -W -f '${Version}' pgbackrest)" ge 2.58 || die "pgBackRest 2.58 or newer is needed"
cat >/etc/apt/apt.conf.d/52mts <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "10:30";
CONF

uv_version=0.12.23
if [ "$(uv --version 2>/dev/null | cut -d' ' -f2)" != "$uv_version" ]; then
  tmp=$(mktemp -d)
  name=uv-$(uname -m)-unknown-linux-gnu
  file=$name.tar.gz
  url=https://github.com/astral-sh/uv/releases/download/$uv_version
  curl -fsSL -o "$tmp/$file" "$url/$file"
  curl -fsSL -o "$tmp/$file.sha256" "$url/$file.sha256"
  (cd "$tmp" && sha256sum --check --status "$file.sha256") || die "uv did not match its checksum"
  tar -xzf "$tmp/$file" -C /usr/local/bin --strip-components=1 "$name/uv"
  rm -rf "$tmp"
fi

livekit_version=1.14.1
if [ "$(livekit-server --version 2>/dev/null | awk '{print $3}')" != "$livekit_version" ]; then
  tmp=$(mktemp -d)
  arch=$(dpkg --print-architecture)
  case $arch in
    amd64) sum=29343c0fec9fd0ef87e68fd339eb7aae4b8c9c22217db7b5695bb0290f91eb54 ;;
    arm64) sum=b1c0e69aee187f43b31bf819abd269458a1d592cea10a6b2e7b839739740d21b ;;
    *) die "no LiveKit build for $arch" ;;
  esac
  curl -fsSL -o "$tmp/livekit.tgz" "https://github.com/livekit/livekit/releases/download/v$livekit_version/livekit_${livekit_version}_linux_$arch.tar.gz"
  [ "$(sha256sum "$tmp/livekit.tgz" | cut -d' ' -f1)" = "$sum" ] || die "LiveKit did not match its checksum"
  tar -xzf "$tmp/livekit.tgz" -C "$tmp" livekit-server
  install -m 0755 "$tmp/livekit-server" /usr/local/bin/livekit-server
  rm -rf "$tmp"
fi

say "users and folders"
for user in mts-portal mts-agent mts-migrate mts-livekit; do
  id "$user" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$user"
done
id mts-build >/dev/null 2>&1 || useradd --system --user-group --create-home --home-dir /var/lib/mts/build --shell /usr/sbin/nologin mts-build
# CI logs in as this user; its keys can run one command.
id mts-deploy >/dev/null 2>&1 || useradd --system --user-group --create-home --home-dir /home/mts-deploy --shell /bin/bash mts-deploy
install -d -m 0755 /opt/mts /opt/mts/{portal,agent} /opt/mts/{portal,agent}/releases /var/lib/mts
install -d -m 0700 -o mts-deploy -g mts-deploy /var/lib/mts/incoming /home/mts-deploy/.ssh
install -d -m 0755 /etc/mts /etc/caddy/mts.d

if [ "$wipe" = yes ] && [ "$before" = rehearsal ]; then
  say "deleting the rehearsal database, secrets and releases"
  systemctl disable --now mts-jobs.timer mts-backup-full.timer mts-backup-diff.timer mts-agent mts-portal mts-livekit 2>/dev/null || true
  runuser -u postgres -- dropdb --if-exists --force mts
  rm -f /etc/mts/*.env
  rm -rf /opt/mts/{portal,agent}/{current,previous} /opt/mts/{portal,agent}/releases/*
fi
echo "$mode" >/etc/mts/mode
echo "$vault" >/etc/mts/key-vault

install -m 0755 "$here"/bin/mts-{run-jobs,check,receive} /usr/local/bin/
install -m 0755 "$here"/bin/mts-{deploy,fetch-secrets,test-call} /usr/local/sbin/
echo 'mts-deploy ALL=(root) NOPASSWD: /usr/local/sbin/mts-deploy' >/etc/sudoers.d/mts-deploy
chmod 0440 /etc/sudoers.d/mts-deploy
visudo -cqf /etc/sudoers.d/mts-deploy
if [ ${#keys[@]} -gt 0 ]; then
  for key in "${keys[@]}"; do echo "restrict,command=\"/usr/local/bin/mts-receive\" $(cat "$key")"; done >/home/mts-deploy/.ssh/authorized_keys
  chown mts-deploy:mts-deploy /home/mts-deploy/.ssh/authorized_keys
  chmod 0600 /home/mts-deploy/.ssh/authorized_keys
fi
cat >/etc/ssh/sshd_config.d/10-mts.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
CONF
systemctl try-reload-or-restart ssh

say "swap, logs and firewall"
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi
swapon -a
echo 'vm.swappiness=10' >/etc/sysctl.d/90-mts.conf
sysctl -q --system
install -d /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=1G\nMaxRetentionSec=30day\n' >/etc/systemd/journald.conf.d/mts.conf
systemctl restart systemd-journald
# The Azure network rules decide who may connect; this keeps everything else
# (the agent's status port, for one) closed even if those rules are changed.
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 7881/tcp >/dev/null
ufw allow 7882/udp >/dev/null
ufw --force enable >/dev/null

say "PostgreSQL $pg"
conf=/etc/postgresql/$pg/main
install -m 0640 -o postgres -g postgres "$here/../postgres/pg_hba.conf" "$here/../postgres/pg_ident.conf" "$conf/"
install -m 0644 -o postgres -g postgres "$here/../postgres/mts.conf" "$conf/conf.d/mts.conf"
sed -e "s/@STORAGE_ACCOUNT@/$storage/" -e "s/@MODE@/$mode/" -e "s/@PG_MAJOR@/$pg/" "$here/pgbackrest.conf.template" >/etc/pgbackrest.conf
if [ "$storage" = local ]; then
  sed -i -e '/^repo1-azure-/d' -e 's/^repo1-type=azure/repo1-type=posix/' -e "s#^repo1-path=.*#repo1-path=/var/lib/pgbackrest/$mode#" /etc/pgbackrest.conf
fi
chown postgres:postgres /etc/pgbackrest.conf
chmod 0640 /etc/pgbackrest.conf
install -d /etc/systemd/system/postgresql@.service.d
printf '[Service]\nOOMScoreAdjust=-900\nMemoryLow=1536M\n' >/etc/systemd/system/postgresql@.service.d/mts.conf
systemctl daemon-reload
systemctl restart "postgresql@$pg-main"
sql() { runuser -u postgres -- psql -XAtqv ON_ERROR_STOP=1 "$@"; }
cp "$here/../postgres/roles.sql" /tmp/mts-roles.sql
if [ "$(sql -c "select count(*) from pg_roles where rolname = 'mts_owner'")" = 0 ]; then
  sql -f /tmp/mts-roles.sql
elif [ "$(sql -c "select count(*) from pg_database where datname = 'mts'")" = 0 ]; then
  sed -n '/^create database/,$p' /tmp/mts-roles.sql >/tmp/mts-database.sql
  sql -f /tmp/mts-database.sql
fi
rm -f /tmp/mts-roles.sql /tmp/mts-database.sql

say "backups"
if runuser -u postgres -- pgbackrest --stanza=mts stanza-create && runuser -u postgres -- pgbackrest --stanza=mts check; then
  backups=ok
else
  backups=failed
fi

say "services"
install -m 0644 "$here"/systemd/*.service "$here"/systemd/*.timer /etc/systemd/system/
drop=/etc/systemd/system/mts-portal.service.d/no-egress.conf
if [ "$mode" = rehearsal ]; then
  install -D -m 0644 "$here/systemd/no-egress.conf" "$drop"
  echo 'tls internal' >/etc/caddy/mts.d/rehearsal.caddy
else
  rm -f "$drop" /etc/caddy/mts.d/rehearsal.caddy
fi
# LiveKit keys only mean something on this VM, so they are made here once.
if [ ! -f /etc/mts/livekit.env ]; then
  (umask 077 && printf 'LIVEKIT_API_KEY=mts%s\nLIVEKIT_API_SECRET=%s\n' "$(openssl rand -hex 6)" "$(openssl rand -hex 32)" >/etc/mts/livekit.env)
fi
printf 'LIVEKIT_URL=wss://%s\n' "$site" >/etc/mts/site.env
# A rehearsal cannot send mail, so sign-up codes go to the log instead:
#   sudo journalctl -u mts-portal | grep 'code for'
if [ "$mode" = rehearsal ]; then echo 'AUTH_LOG_CODES=true' >>/etc/mts/site.env; fi
sed "s/@PUBLIC_IP@/$address/" "$here/livekit.yaml" >/etc/mts/livekit.yaml
# The agent calls the portal by its real name. Keep that on this machine: before
# cutover the name still leads to the old site.
sed -i '/ # mts-site$/d' /etc/hosts
echo "127.0.0.1 $site # mts-site" >>/etc/hosts
install -m 0644 "$here/Caddyfile" /etc/caddy/Caddyfile
printf 'MTS_SITE_ADDRESS=%s\nMTS_ACME_EMAIL=%s\n' "$site" "$email" >/etc/mts/caddy.env
install -d /etc/systemd/system/caddy.service.d
# The packaged service gives up after one failure, even a passing one such as a
# port that is not free yet.
printf '[Unit]\nStartLimitIntervalSec=0\n[Service]\nEnvironmentFile=/etc/mts/caddy.env\nRestart=always\nRestartSec=2\n' >/etc/systemd/system/caddy.service.d/mts.conf
systemctl daemon-reload
(set -a && . /etc/mts/caddy.env && caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null 2>&1) || die "the Caddy configuration is not valid"
systemctl enable --quiet caddy
systemctl restart caddy
for _ in $(seq 30); do
  curl --silent --insecure --output /dev/null --max-time 5 --resolve "$site:443:127.0.0.1" "https://$site/" && break
  # Before DNS points here a production site has no certificate yet, so a
  # listening port is enough.
  [ "$mode" = production ] && [ -n "$(ss -Hltn 'sport = :443')" ] && break
  sleep 1
done
[ -n "$(ss -Hltn 'sport = :443')" ] || die "Caddy is not listening; see journalctl -u caddy"
systemctl enable --quiet mts-livekit
systemctl restart mts-livekit
for _ in $(seq 20); do curl -sf -o /dev/null http://127.0.0.1:7880/ && break; sleep 1; done
curl -sf -o /dev/null http://127.0.0.1:7880/ || die "LiveKit is not answering; see journalctl -u mts-livekit"
trust=/etc/systemd/system/mts-agent.service.d/rehearsal.conf
if [ "$mode" = rehearsal ]; then
  # Let the agent accept this VM's self-signed certificate, and only here.
  cat /etc/ssl/certs/ca-certificates.crt /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt >/etc/mts/rehearsal-ca.pem
  install -d "$(dirname "$trust")"
  printf '[Service]\nEnvironment=SSL_CERT_FILE=/etc/mts/rehearsal-ca.pem\n' >"$trust"
else
  rm -f "$trust" /etc/mts/rehearsal-ca.pem
fi
systemctl daemon-reload
# Pick up new settings where a release is already installed.
systemctl try-restart mts-portal
systemctl --no-block try-restart mts-agent # it may be finishing a call
systemctl enable --quiet --now mts-check.timer
if [ "$backups" = ok ]; then systemctl enable --quiet --now mts-backup-full.timer mts-backup-diff.timer; fi

say "done: $mode"
echo "Node $(node --version), $(psql --version), $(caddy version | cut -d' ' -f1), $(pgbackrest version)"
[ "$backups" = ok ] || { echo "BACKUPS ARE NOT WORKING. Check the storage account and this VM's role, then rerun." >&2; exit 1; }
echo "Next: mts-fetch-secrets portal alert, then deploy a release."
