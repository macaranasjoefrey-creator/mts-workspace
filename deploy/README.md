# Deploying to the Azure VM

One Ubuntu 24.04 VM runs Caddy, the portal, PostgreSQL, a LiveKit server and the voice agent. Calls do not use LiveKit Cloud; the only outside service in a call is the voice model, Google's Gemini Live. [AZURE-MIGRATION.md](../AZURE-MIGRATION.md) says what must be true at each stage; this page has the commands. [RECOVERY.md](RECOVERY.md) covers failures.

| Path | What it is |
| --- | --- |
| `azure/provision.sh` | Creates the Azure resources. Prints a plan unless given `--create`. |
| `azure/open-public.sh` | Opens ports 80 and 443 to everyone, at cutover. |
| `azure/github-access.sh` | Lets workflows on one branch open a temporary SSH rule. |
| `azure/set-secret.sh` | Changes one setting in Key Vault; asks for the value without showing it. |
| `vm/setup.sh` | Installs and configures the VM. Safe to rerun. |
| `vm/bin/mts-deploy` | Installs a release, migrates, switches, checks, and rolls back on failure. |
| `vm/bin/mts-fetch-secrets` | Writes `/etc/mts/*.env` from Key Vault. |
| `vm/bin/mts-check` | Runs every five minutes and reports problems. |
| `vm/bin/mts-test-call` | Calls the voice agent as a guest and reports what happened. |
| `postgres/` | Roles, access rules, tuning, and `sanitize.sql` for rehearsal copies. |

## 1. Create the VM

This starts billing. Run it without `--create` first and read the plan. The default is 2 vCPUs, 8 GB and a 64 GB disk, and the script refuses anything whose list price is over US$75 a month. `--size Standard_D2ps_v5 --disk 32` is a tested ARM alternative for about US$62. The disk can grow later but not shrink.

```bash
deploy/azure/provision.sh --admin-ip <your IPv4> --ssh-key ~/.ssh/<key>.pub --alert-email <address>
```

## 2. Store the secrets

Write each file on an encrypted disk, upload it, then delete it. Lines are `NAME=value`; put a value with spaces, quotes or `\` in single quotes.

```bash
az keyvault secret set --vault-name <vault> --name portal-env --file portal.env --output none
```

| Secret | Contents |
| --- | --- |
| `portal-env` | The names in [sample.env](../sample.env) that this deployment uses. Required: `DATABASE_URL`, `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `CRON_SECRET`. |
| `agent-env` | `GEMINI_API_KEY`, `MTS_API_BASE_URL`, `MTS_SUPER_ADMIN_KEY` (an agent key from the admin portal), `AGENT_WEB_SEARCH=true` if the Google plan includes search (otherwise Gemini refuses every call), and `MTS_OPERATOR_EMAIL_ALLOWLIST` if used. Nothing else. |
| `alert-env` | `ALERT_WEBHOOK_URL`, a chat webhook that accepts `{"text": "…"}`. Optional, but without it problems only reach the journal. |

LiveKit needs no secrets from you: `setup.sh` makes its key pair on the VM, and the portal and agent read the same file.

On the VM the database has no password:

```
DATABASE_URL=postgresql:///mts?host=/var/run/postgresql&user=mts_app
```

Keep `BETTER_AUTH_SECRET` the same as today in production, or everyone is signed out. A rehearsal needs its own values and sandbox vendor keys.

## 3. Set up the VM

Make one SSH key per repository for CI (`ssh-keygen -t ed25519 -N '' -f portal`). Copy `deploy/` and the public keys to the VM, then:

```bash
sudo deploy/vm/setup.sh rehearsal --site portal.managetechservice.com --acme-email <address> --vault <vault> --storage <storage> --deploy-key portal.pub --deploy-key agent.pub --pg 17
```

```bash
sudo mts-fetch-secrets portal alert
```

`--pg` must not be lower than Neon's major version. In rehearsal mode the portal can reach nothing outside the VM, the certificate is self-signed, and jobs are off. To reach the site, add `<VM address> portal.managetechservice.com` to your own hosts file.

New accounts need a code from an email. A rehearsal cannot send mail, so it writes the code to its log:

```bash
sudo journalctl -u mts-portal --since '-5min' | grep 'code for'
```

## 4. Deploy

By hand, from a checkout on a clean commit:

```bash
npm ci && npm run release
```

Copy the archive to the VM, then run `sudo mts-deploy portal <sha> <sha256> <archive>`. `sudo mts-deploy portal --rollback` returns to the previous release.

From GitHub: run `azure/github-access.sh <owner/repo> <branch>` once per repository and branch that deploys, and add the values it prints. Then set one repository variable:

| Variable | Effect |
| --- | --- |
| `DEPLOY_REHEARSAL=true` | Pushes to `migration/azure-vm` deploy. Remove before the VM is promoted. |
| `DEPLOY_PRODUCTION=true` | Pushes to `main` deploy. Set only after cutover. |

The organization is on GitHub's free plan, which has no protected branches or environments for private repositories: **anyone who can push to `main` can deploy**. A paid plan would allow required reviews.

`vercel.json` exists only to stop Vercel from building this code. Delete it when the Vercel projects are gone.

Every migration must work with the release before it, because a rollback does not undo migrations.

## 5. Move the database

`SOURCE` is Neon's **direct** address, not the pooled one. Work in a folder only you can read, and delete the dump when finished.

```bash
pg_dump --format=custom --no-owner --no-acl --dbname "$SOURCE" --file portal.dump
```

On the VM, into an empty `mts` database:

```bash
sudo -u postgres pg_restore --exit-on-error --no-owner --no-acl --role=mts_owner --dbname mts portal.dump
```

Compare before migrating, with writes to the source stopped. It checks every row, so it also proves photos and order totals match. Database tools that only listen on the VM's socket are reachable through an SSH tunnel (`ssh -L /tmp/pg/.s.PGSQL.5432:/var/run/postgresql/.s.PGSQL.5432`), or copy the script to the VM.

```bash
SOURCE_DATABASE_URL="$SOURCE" TARGET_DATABASE_URL="…" node scripts/compare-databases.mjs
```

For a **rehearsal only**, scrub the copy before anyone uses it, and never promote it:

```bash
sudo -u postgres psql -d mts -v confirm=rehearsal -f deploy/postgres/sanitize.sql
```

## 6. Cut over

Follow section 9 of the migration guide. The commands for its steps:

| Step | Command |
| --- | --- |
| Promote the VM (deletes the rehearsal) | `sudo deploy/vm/setup.sh production --wipe-rehearsal …` |
| Show a maintenance page | `echo 'respond "Back soon." 503' \| sudo tee /etc/caddy/mts.d/maintenance.caddy`, then `sudo systemctl reload caddy` |
| End maintenance | Delete that file and reload Caddy |
| Open the site | `deploy/azure/open-public.sh` |
| Switch DNS | An A record to the VM, no AAAA. Caddy gets the certificate within a minute of the change; any CAA record must allow `letsencrypt.org`. |
| Start the agent | `sudo mts-fetch-secrets agent`, then deploy it. Check with `sudo mts-test-call`. |
| Start hourly jobs | `sudo systemctl enable --now mts-jobs.timer` |
| Send HSTS, once rollback is no longer needed | `echo 'header Strict-Transport-Security "max-age=31536000"' \| sudo tee /etc/caddy/mts.d/hsts.caddy`, then reload Caddy |

Everyone who signed up with a password before this release has to confirm their address once, with a code mailed through Zendesk. **Test that mail with a real address before opening the site**: if Zendesk does not deliver it, nobody can create an account or sign in with an old password.

`setup.sh production` leaves maintenance mode off, so create the maintenance file before opening the site.

## Secrets that were committed

Credential literals are gone from `migrations/`, but Git history still has them, and databases that ran those files still store them. In order:

1. Issue replacements at Zendesk and the other issuers, put them in `portal-env`, and check the integration works.
2. Update the values saved on the Integrations screen: the app can prefer those over the environment.
3. Revoke the old values at the issuer. This is the step that makes the history harmless.
4. Scan history with `gitleaks git --redact`, then decide with the repository's owners whether to rewrite it.
