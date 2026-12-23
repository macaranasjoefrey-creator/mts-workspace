# Recovery

Targets: lose less than five minutes of data, be back within 60 minutes. **Neither has been measured yet.** Run the drill below and record the result before cutover.

## First look

```bash
sudo mts-check; systemctl status caddy postgresql mts-portal mts-agent mts-jobs.timer
```

```bash
journalctl -u mts-check -u mts-portal -u mts-agent --since '1 hour ago'
```

`/var/log/mts-deploy.log` lists every deployment and rollback.

| Symptom | Do |
| --- | --- |
| Broke after a release | `sudo mts-deploy portal --rollback` (or `agent`) |
| `mts-portal` exits with status 78 | A setting is missing; the journal names it. Fix it in Key Vault, `sudo mts-fetch-secrets portal`, `sudo systemctl restart mts-portal` |
| `/readyz` fails but `/healthz` works | PostgreSQL is down, or the schema is older than the release. Deploy the release again to run its migrations. |
| Log archiving is failing | `sudo -u postgres pgbackrest --stanza=mts check`. Fix this soon: unarchived logs fill the disk, and the data since is unprotected. |
| Disk over 80% | `sudo du -xh --max-depth=2 /var /opt \| sort -h \| tail`. Never delete anything in `pg_wal`. |
| Agent not connected | `systemctl status mts-livekit mts-agent`. The agent reconnects by itself. |
| Calls connect but are silent | `sudo mts-test-call`. If that works, the caller cannot reach UDP 7882 or TCP 7881; check the network rules. If it hears nothing, check `GEMINI_API_KEY` and that Google project's billing. |

## Undo a data mistake

Restore beside the live database, then copy back only what was lost. The live database stays up.

```bash
sudo -u postgres pgbackrest --stanza=mts --pg1-path=/var/lib/postgresql/restore --type=time --target='2026-01-31 14:05:00+00' --target-action=promote --archive-mode=off restore
```

```bash
sudo -u postgres /usr/lib/postgresql/17/bin/pg_ctl -D /var/lib/postgresql/restore -o '-p 5433 -c config_file=/etc/postgresql/17/main/postgresql.conf -c data_directory=/var/lib/postgresql/restore -c external_pid_file=/tmp/restore.pid -c archive_mode=off' -w start
```

Connect with `sudo -u postgres psql -p 5433 mts`. `archive_mode=off` matters: without it the copy would write into the live backup. Stop it and delete the folder when done.

## Lost VM

The address, backups, secrets and locks live outside the VM.

1. Fence the old VM if it might come back: `az vm deallocate -g rg-mts-portal-prod -n vm-mts-portal-01`. Two servers must never take writes.
2. Create a VM like the one in `azure/provision.sh` under a new name, with the same subnet. Detach `pip-mts-portal` from the old network card and attach it to the new one, so DNS does not change.
3. Give the new VM's identity the same two roles: *Storage Blob Data Contributor* on the `pgbackrest` container and *Key Vault Secrets User* on the vault.
4. Run `setup.sh production` with the original options. Its backup step will **fail** because the backup belongs to the old database. That is expected; do not run `stanza-delete`.
5. Restore the newest data over the empty database:

   ```bash
   sudo systemctl stop postgresql@17-main
   ```
   ```bash
   sudo -u postgres pgbackrest --stanza=mts --delta restore
   ```
   ```bash
   sudo systemctl start postgresql@17-main
   ```
6. `sudo mts-fetch-secrets portal agent alert`, deploy the last good release of each service (GitHub keeps the archives for 30 days; after that, rebuild the commit).
7. Check sign-in, a ticket and a photo. Find the last recovered write: `select max(updated_at) from tickets`.
8. Rerun `setup.sh production …` so backups start again, then enable `mts-jobs.timer`.
9. Update the VM name in the alerts and the host key in GitHub's `MTS_HOST_KEY`.

## Drill

Do it on a separate VM with no public access, and before step 6 install `vm/systemd/no-egress.conf` for both services so the copy contacts nobody.

| Date | Restored to | Data lost | Time to working site | Notes |
| --- | --- | --- | --- | --- |
| | | | | |
