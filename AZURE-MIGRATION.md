# AZURE-MIGRATION.md

**MTS Portal · Developer guide and Azure VM cutover runbook**

Use this guide to run [MTS Portal](https://github.com/MTS-Portal/mts-workspace) locally, prepare a private Azure rehearsal and cut over `portal.managetechservice.com`. It covers the portal, PostgreSQL and the separately deployed LiveKit worker that answers Sarah calls.

**Baseline** — [`bb8d2fc`](https://github.com/MTS-Portal/mts-workspace/commit/bb8d2fcc524f0c997e46dec134a1dd538e10baed) on `main`. The local commands below describe that revision. The Azure sections specify work and acceptance tests. They do not imply that an Azure deployment, credential rotation or restore has succeeded.

> **Before running the app:** Use an isolated development environment with production network access and vendor calls blocked. Historical SQL contains credentials that can be loaded even by a fresh local database. Never use a production database URL for a development build.

## 1. Run the current checkout

Use Git, a recent Node.js 22.x release with TypeScript stripping support and npm. The existing [CI workflow](.github/workflows/main.yml) uses Node 22. Run commands from the repository root in a clean shell.

```bash
git clone https://github.com/MTS-Portal/mts-workspace.git
cd mts-workspace
git switch -c migration/azure-vm
node --version
npm ci
```

Review [sample.env](sample.env) before copying it. Use sandbox values only. On a fresh clone, the following creates a local file without overwriting an existing one.

```bash
if [ ! -e .env ]; then
  (umask 077 && cp sample.env .env)
fi
git check-ignore .env
```

Check the shell and local environment files for database overrides. Print only key names.

```bash
node --input-type=module <<'JS'
import { existsSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
const keys = ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL',
  'POSTGRES_PRISMA_URL', 'POSTGRES_URL_NON_POOLING']
const sources = [['shell', process.env]]
for (const file of ['.env', '.env.local', '.env.development', '.env.development.local',
  '.env.production', '.env.production.local']) {
  if (existsSync(file)) sources.push([file, parseEnv(readFileSync(file, 'utf8'))])
}
for (const [source, env] of sources) {
  for (const key of keys) if (env[key]?.trim()) console.log(source, key)
}
JS
```

For embedded development, clear every listed override in the development shell or file. With no configured database, [the database adapter](src/lib/db.ts) starts in-memory PGlite and applies the top-level migrations. Restarting the process can discard local changes. To test upgrades, use a dedicated disposable PostgreSQL database instead.

```bash
npm run dev
```

Open [the sign-in page](http://127.0.0.1:8080/production/signin). The dev script listens on `0.0.0.0:8080`. Restrict access to your workstation with the local firewall. Use the npm wrapper so development and builds agree on `VITE_AUTH_ENABLED`. Keep authentication enabled in every shared environment. Use sandbox identities for sign-in tests.

### Checks before a pull request

| Command | What it checks |
| --- | --- |
| `npm run typecheck` | TypeScript without emitting files |
| `npm run check:auth` | Auth flag consistency while the dev server is running |
| `node --experimental-strip-types --test src/lib/portal/security.test.ts` | Focused portal security tests |
| `npm test` | Script tests followed by the listed TypeScript suites if the first stage passes |
| `npm run lint` | ESLint findings, including existing violations |
| `npm run build:dev` | Development-mode bundle without the chained migration command |

**The current `npm run build` ends with `npm run db:migrate`.** It can change a database reachable through an exported URL. Run it only with verified disposable targets or in a clean, isolated build job. The current production bundle targets Vercel. A development bundle does not validate the planned Azure entry point.

The existing CI runs a selected subset of tests. [AGENTS.md](AGENTS.md) records known template failures, including an empty-migrations assertion in [migration-plan.test.mjs](scripts/migration-plan.test.mjs). Compare the same commands on the baseline and branch. Record failures, fix stale assumptions when replacing the affected feature and require the release suites to pass. For UI work, run `node scripts/browser-smoke.mjs` against the development server and inspect desktop and mobile output.

## 2. Find the implementation

| Area | Files and behavior |
| --- | --- |
| Routes | `src/routes/production/` contains sign-in, staff and customer screens. `src/routes/store/` serves the shop. Leave `src/routeTree.gen.ts` to the generator. |
| Authentication | `src/lib/auth/` and `src/routes/api/` handle sessions, callbacks and access checks. Test staff and customer roles independently. |
| Portal services | [api.ts](src/lib/portal/api.ts) implements business operations and integration settings. Keep vendor calls and credentials server-side. |
| Database | [database-url.mjs](scripts/database-url.mjs) selects URLs. [migrate.mjs](scripts/migrate.mjs) applies top-level SQL in filename order, one transaction per file. `_migrations` records basenames. |
| Notifications | [live.ts](src/lib/portal/live.ts) maintains a process-local customer socket registry. [vite.config.ts](vite.config.ts) currently handles upgrades only in development. |
| Voice | [livekit-call.server.ts](src/lib/portal/livekit-call.server.ts) mints room tokens and dispatches the external worker. |
| Scheduled work | [jobs/run.ts](src/routes/api/jobs/run.ts) invokes `runPortalJobs`. Order placement and staff actions can also invoke it. |
| Integrations | See [ticket intake](docs/smart-ticket-intake.md), [Zendesk](docs/zendesk-integration.md) and [webhooks](docs/zendesk-webhook.md). |

### Configuration boundaries

Keep secret material out of Git, browser bundles, build logs, artifacts and issue descriptions. Treat every `VITE_` setting as public. Use separate credentials for development and production.

| Consumer | Configuration to verify |
| --- | --- |
| Portal database | `DATABASE_URL`. The current migrator prefers `DATABASE_URL_UNPOOLED` and `POSTGRES_URL_NON_POOLING` when present. Eliminate stale aliases before migration. |
| Sessions | `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` and the approved sign-in provider configuration. Keep the production signing key only for a compatible production cutover unless compromised. |
| Staff bootstrap | `BOOTSTRAP_OWNER_EMAIL` applies when the staff table is empty. Verify the intended owner before first login. |
| Zendesk | `ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL`, `ZENDESK_API_TOKEN`, OAuth client settings, Conversations, webhook and end-user JWT settings. Check both server configuration and `integration_settings`. |
| Payments | Sandbox Stripe and Alternative Payments configuration, separate signing secrets and callback URLs. |
| Scheduled jobs | A unique `CRON_SECRET` per environment. Fail closed when missing. |
| Portal and worker | `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` for the same environment-specific project. |
| Worker only | `MTS_API_BASE_URL`, `MTS_SUPER_ADMIN_KEY` and any required operator allowlist. Restrict the API credential to the permissions the worker actually needs. |

## 3. Secure the source before deploying

1. Inventory the canonical repository, forks, mirrors, branches, build artifacts and archived exports. Restrict exposed copies with their owners. The private status of this repository does not cover other copies.
2. Review migrations `0040`, `0044`, `0047–0050`, `0053–0058`, `0069`, `0072–0073`, `0077–0078` and historical versions of `0082` and `0084`. Include `src/lib/auth/preview.ts` and the separate worker repository. Inventory credential owners and consumers without recording values.
3. Rotate API tokens, ManageTech and Zendesk OAuth secrets, messaging keys and webhook secrets at their issuers. Update active consumers, verify the replacement and revoke the old value. Revoke the shared preview client at its broker. Confirm revocation using provider records.
4. Remove credential literals while preserving schema operations, required data changes and filenames. A previously applied SQL file will be skipped. Use a reviewed forward change to clear obsolete stored values after switching consumers. `readZendesk()` can prefer database credentials over environment values.
5. Run secret scans on both the working tree and history with redacted output. Enable push protection where available. Coordinate any history rewrite, protected-branch changes, clone replacement and retained pull-request reference cleanup separately with repository owners.

**Release evidence** — Fresh initialization and upgrade tests pass, old credentials are revoked, and scans of the release tree and artifacts have no unresolved findings. Track residual historical copies until remediated.

## 4. Target architecture and provisioning gates

One Ubuntu 24.04 LTS VM in West US 2 runs Caddy, the Nitro Node server, PostgreSQL, the LiveKit Python worker and a systemd timer. Caddy handles TLS and proxies HTTP and WebSocket upgrades to the app on loopback. The worker connects to LiveKit Cloud and calls the portal API over HTTPS. Zendesk, identity providers, payment processors and LiveKit Cloud remain external services.

The VM is a single point of failure. Start with a private rehearsal. If the same VM is promoted, stop and remove staging services, test data and credentials before installing production configuration. After promotion, use a separate isolated target for future staging deployments.

| Gate | Evidence required before proceeding |
| --- | --- |
| Subscription and budget | Confirm credit balance, trial end date, spending limits and approved ongoing cost. Avoid a production cutover that depends on expiring trial credit. |
| Compute capacity | Verify `Microsoft.Compute` and required networking and storage providers. Check West US 2 total regional vCPUs, the selected family quota, SKU restrictions and allocation availability. App Service quotas are separate. |
| Host size | Test `Standard_D2as_v7` (2 vCPU, 8 GiB) first. Consider `Standard_D2als_v7` (2 vCPU, 4 GiB) only after combined portal, database, backup and expected concurrent-call load passes. |
| Storage and database | Record Neon version, extensions, roles, ownership, size, growth, photo volume and whether billing or deletion is linked to Vercel. Size disk space for data, indexes, WAL, logs, releases and restore headroom. Treat 64 GiB as an initial estimate. |
| Traffic and DNS | Record current DNS, TTL, CAA, A/AAAA/CNAME records, OAuth callbacks, visitor geography, LiveKit region and baseline p50/p95 latency. Confirm DNS access. |
| Worker | Identify the production host, actual deployed commit, LiveKit project, dispatch name, peak calls and the owner responsible for draining the old service. |
| Configuration | Inventory production keys by name and owner. Recover or reissue non-exportable values through the issuer. Store them securely and confirm the new service can resolve them. |
| Recovery | Approve proposed data loss under 5 minutes and service restoration within 60 minutes. Rehearse both targets before cutover. |

The earlier 4 GiB estimate was $67.14/month for compute, disk and static IPv4. Reprice the selected size, disk transactions, backups, monitoring, egress, any temporary staging resources and taxes before provisioning. The estimate does not cover the 8 GiB recommendation.

### Provisioning and isolation

Use `rg-mts-portal-prod` and `vm-mts-portal-01` as proposed names. Obtain approval for resource creation and billing. Keep unrelated Azure resources unchanged.

| Surface | Private rehearsal | Production |
| --- | --- | --- |
| SSH, TCP 22 | Admin VPN or approved IPs only | Same restriction. Use keys and a dedicated deploy account. |
| Caddy, TCP 80/443 | VPN or approved IPs only, no public application traffic | Public HTTPS, HTTP redirect only |
| Node, TCP 3000 | Loopback | Loopback |
| PostgreSQL, TCP 5432 | Loopback or Unix socket | Loopback or Unix socket |
| Agent | Isolated LiveKit project and sandbox API | Outbound connections to approved services only |

- Use a system-assigned managed identity and separate staging and production secret scopes. Grant the minimum Azure Key Vault secret access required. Verify network reachability and role assignments before starting services.
- Run `mts-portal` and `mts-agent` as separate unprivileged users. Keep credentials outside the release tree. If systemd loads `/etc/mts/portal.env` and `/etc/mts/agent.env`, provision them as root-owned files with mode `0600`. Never pass the entire portal environment to the worker.
- Keep release directories under `/opt/mts/portal/releases/<sha>` and `/opt/mts/agent/releases/<sha>`. Each service has its own `current` symlink and previous known-good release.
- Set worker memory and CPU limits after measuring call load. Protect PostgreSQL from worker spikes. Configure patching, log rotation and reboot recovery.
- Alert on service downtime, low available memory, sustained swap, disk usage above 80%, failed jobs, backup failure, delayed WAL archival, sign-in health and disconnected workers. Test alert delivery.

## 5. Implementation order

Keep production on its last known-good release while preparing Azure. Verify Vercel Git and preview settings before pushing migration code. Prevent previews from accessing production data or running production migrations. Coordinate the final deployment freeze with the owners of both repositories.

### A. Replace platform authentication and preview behavior

- Map staff, customer, invitation, recovery and provider callback flows before removing the Grok broker. Implement and test the approved replacements first.
- Audit imports of `src/lib/app-data/`, gate identity and session plugins, popup handlers, preview helpers, startup scripts and PWA injection. Preserve business logic, the user menu, the manifest and required assets.
- Update `AGENTS.md`, the README, tests and npm scripts together when retiring preview-only contracts. Replace the `.grok/app-env.json` wrapper with explicit configuration before deleting it.
- Test session continuity, logout, revocation and role separation. Preserving a cookie name alone does not guarantee session compatibility.

### B. Build a standalone Node release

1. Switch Nitro to the Node server preset. Remove platform-specific imports, URL assumptions and Neon aliases only after verifying the replacement paths.
2. Separate compilation from migration. Produce `.output/server/index.mjs` and include static assets, migration scripts, top-level SQL and required runtime dependencies in the tested release. Check that no environment files or secret values are packaged.
3. Require a valid `DATABASE_URL` for the deployed app and migrator. Exit with a failure on missing configuration or missing migration files. Disable the embedded database fallback outside local development.
4. Bind Node to `127.0.0.1:3000`. Add `/healthz` for liveness and `/readyz` for database and schema readiness. Avoid leaking environment details. Support graceful termination.
5. Replace [vercel.json](vercel.json) behavior before retiring the file. Verify temporary redirect status, destination and query strings. Keep TLS renewal working and enable HSTS only after validating HTTPS and rollback.

| Incoming route | Destination |
| --- | --- |
| `/` | `/production/signin` |
| `/production` | `/production/signin` |
| `/login` | `/production/signin` |
| `/portal/login` | `/production/signin` |
| `/portal/register` | `/production/signin` |
| `/production/sign-in` | `/production/signin` |
| `/production/home` | `/production/user-portal` |

### C. Deploy the voice worker separately

The [candidate worker](https://github.com/emilalvaroserrano-collab/mts-agent/blob/d4da54bb1da9d3f8e40ec3d9c0e39495dbedc10c/src/agent.py#L604) registers `mts-agent-ai`. The portal dispatches `mts-agent`. Confirm the running revision, then align both on `mts-agent` for production. A rehearsal must not register against the production project.

From the confirmed worker checkout, reproduce its locked environment and model downloads. Run the final command under systemd after sandbox configuration is in place.

```bash
uv sync --locked
uv run --module livekit.agents download-files
uv run src/agent.py start
```

Require an explicit HTTPS `MTS_API_BASE_URL`. Remove the legacy host fallback. Validate the dispatched `mts_customer_id` and `email`, operator authorization and access boundaries. The candidate uses `xai/grok-voice-3.0`. Retiring the portal preview platform leaves this voice dependency in place. For a complete Grok exit, replace it and retest voice quality, latency, interruption handling and tools.

### D. Enable production notifications and jobs

- Implement `/api/live` as a Nitro WebSocket route and proxy upgrades through Caddy. Preserve the client’s `hello` message, validate its origin and session using `customerIdForShopToken`, bind with `bindLiveSocket` and release on disconnect. Reject expired sessions and malformed messages. Test notice delivery, reconnection and customer isolation.
- Use a single Node process with the existing in-memory hub. Introduce shared event distribution before enabling multiple processes.
- Replace the hourly schedule (`0 * * * *` UTC) with `mts-jobs.timer` and a oneshot service. Call the loopback route with a bearer token. Prevent concurrent execution across all entry points and keep tokens out of logs and command arguments.
- The current route checks the header only when `CRON_SECRET` is set. Reject requests when the server secret is missing. Test missing configuration, absent and invalid credentials, and successful authorized execution against sandbox data.
- Block production side effects in staging at the integration boundary. Disabling the timer alone leaves order and staff actions active.

## 6. GitHub Actions and release controls

[The current workflow](.github/workflows/main.yml) checks code. Implement deployment separately in each repository. Keep the application and agent independently versioned.

| Event | Intended behavior |
| --- | --- |
| Pull request | Redacted secret scan, clean install, typecheck, tests and isolated build. No production credentials. |
| Push to `migration/azure-vm` | Deploy to the private rehearsal target only while it exists. Disable this trigger before promoting that VM. |
| Push to `main` before cutover | Keep Azure production deployment disabled. Preserve the current approved production release during the freeze. |
| Push to `main` after cutover | Automatically deploy the matching tested commit through the protected production environment. |

Use GitHub OIDC for narrowly scoped Azure access. Configure SSH authentication separately, pin the host key and restrict the deployment user. Prefer a private runner with a restricted network path. If an approved temporary runner IP rule is necessary, remove it on success, failure or cancellation and enforce expiry independently.

1. Build once in CI, record the Git SHA and verify the artifact checksum on the target.
2. Acquire a deployment lock shared by both repositories. Stage the new version without changing `current`.
3. Verify configuration and backup health. Run the portal migrator once under a database lock with a dedicated migration role. Keep schema changes backward-compatible with the previous release.
4. Switch the symlink atomically, restart the affected service and wait for readiness. For worker releases, drain active calls first and verify registration afterward.
5. On failure, stop promotion and restore the previous compatible release. Verify recovery, record the failure and notify the operator. Never automatically reverse a data migration.
6. Release the lock, retain the previous artifact and record the deployed SHA, migration outcome and smoke-test results.

## 7. Rehearse the database move and recovery

Use a restricted restore environment with jobs, worker and external sends disabled. Treat dumps and logs as production-sensitive. Keep them outside Git and deployment artifacts.

1. Record the Neon server version, extensions, roles, collations, database size, migration ledger and direct connection method. Install compatible PostgreSQL tools and extensions. Map provider-owned roles to local roles.
2. Create a consistent encrypted logical export using a direct connection. Restore into an empty rehearsal database with errors treated as fatal. Measure export, transfer, restore, index creation and validation time separately.
3. Before allowing developer access, remove production sessions, credentials, queued deliveries and sensitive customer data from the test copy. Use test accounts, a distinct signing key and sandbox endpoints. Keep outbound traffic blocked until verified.
4. Test a clean database and an upgrade from the sanitized copy. Compare migration names, schema, row counts, sequences, constraints, representative photo checksums and order totals. Confirm a second migration run applies nothing.
5. Configure pgBackRest with weekly full backups, daily differential backups, continuous WAL archiving and proposed 30-day retention. Verify repository read, list, write and expiry permissions. Protect independent recovery copies from deletion by the running VM.
6. Restore to a chosen timestamp on a clean, isolated host. Include configuration, keys, services, DNS or IP recovery and application verification in the drill. Record the last recovered transaction and total outage time.

**Recovery gate** — Demonstrate less than five minutes of data loss and restoration within 60 minutes, subject to approval. Monitor the age of archived WAL and archive failures. Include low-traffic periods in testing. If either target fails, adjust archiving, restore capacity or standby infrastructure and repeat the drill.

## 8. Release acceptance checklist

Record the build SHA, environment, timestamp, result and redacted evidence for each test. A failed critical check blocks cutover.

- [ ] Clean install, typecheck, release suites, standalone build and secret scans pass.
- [ ] All seven redirects, static assets, PWA installation and HTTPS work from desktop and mobile.
- [ ] Staff and customer sign-in, approved identity providers, authorization boundaries, logout and session expiry work.
- [ ] A sandbox ticket with attachments syncs correctly. Catalog photos, shop, checkout and payment callbacks work.
- [ ] Webhook tests cover valid, invalid, duplicate and delayed events. Verify a duplicate payment produces no duplicate action.
- [ ] A live notice reaches the intended customer without refresh. A second customer receives nothing.
- [ ] The job route rejects unauthorized requests and a controlled authorized run completes once.
- [ ] Sarah answers a test call, uses the correct customer context and handles concurrent calls without starving PostgreSQL.
- [ ] Peak traffic plus calls and backups meet the approved latency baseline without sustained swap or connection exhaustion.
- [ ] A failed release restores the previous compatible version. A reboot restores only intended services and schedules.
- [ ] Backup restoration, alert delivery, network restrictions and the timed cutover rehearsal pass.
- [ ] The change owner approves the measured downtime, rollback decision point and production window.

## 9. Production cutover

### Before the window

Lower the DNS TTL to 300 seconds at least one previous TTL in advance. Save original DNS records and verify CAA, certificate issuance and renewal. Prefer DNS validation to obtain a trusted certificate before the public switch. Confirm the final secrets, callbacks, backup access, deployment freeze and on-call owners. Keep the old application and worker recoverable.

### During the window

1. Enable maintenance mode on the old and new application paths. Stop old schedules, drain calls and workers, block other writers and verify that writes have stopped. Record the last accepted transaction and webhook reconciliation window.
2. Export the final consistent Neon database. Verify its checksum and restore into a new empty production database. Never promote the sanitized rehearsal database.
3. Compare source and target data before applying reviewed pending migrations. Verify the resulting ledger, permissions and sequences. Start the app with production configuration behind maintenance controls.
4. Test the intended hostname against the VM with a private DNS override. Verify TLS, readiness and read-only application behavior. Confirm old worker dispatch is drained before enabling the production worker.
5. Switch DNS. Verify external resolution, HTTPS and correct origin routing. Keep old endpoints fenced against writes while caches expire.
6. **Decision point:** obtain the cutover owner's go-ahead before releasing production writes or allowing any worker, sign-in, webhook or job to mutate the new database. Record when Azure becomes authoritative.
7. Enable the new writer, worker and public application in a controlled sequence. Verify staff and customer access, a real Sarah call and approved integration checks. Enable exactly one production schedule.
8. Reconcile Zendesk and payment events against provider records. The current Zendesk verifier enforces a five-minute timestamp window. Use supported fresh redelivery or reconciliation with deduplication. Preserve signature checks.

### Rollback decision

| Failure point | Recovery action |
| --- | --- |
| Before any new authoritative writes | Fence Azure, stop its worker and timer, restore the original DNS records, resume Vercel and the previous worker, then verify Neon and scheduled jobs. |
| After Azure accepts writes | Freeze affected operations and preserve the Azure database. Roll back compatible application code against Azure or fix forward. Returning to Neon requires a tested reverse sync or reconciliation and approval before reopening writes. |

DNS alone cannot move new database transactions. Maintain one authoritative writer throughout the transition.

## 10. Stabilization and completion

Monitor errors, sign-ins, ticket sync, payment reconciliation, call success, jobs, database growth, WAL archival and Azure spending for a proposed 7–14 days. Prove that a push to `main` deploys the expected SHA and that rollback still works.

- [ ] Record production portal and worker SHAs, service ownership, alert destinations, recovery procedures and the last successful restore.
- [ ] Verify backups can be recovered independently of the old providers. Check whether the Vercel integration owns or bills the Neon project.
- [ ] Confirm no running service depends on the old hosts, preview broker, obsolete credentials or legacy callback URLs.
- [ ] Obtain separate decommissioning approval. Disconnect obsolete deployments, retire the old worker and remove Vercel and Neon resources in the ownership-safe order.
- [ ] Revoke unused access and verify the billing change. Update this guide, the README and the recovery runbook to reflect the deployed system.

**Done** means the production domain serves the verified Azure release, GitHub deploys successful changes automatically, PostgreSQL and the worker recover after reboot, integrations pass, exposed credentials are revoked and a timed recovery drill meets the approved targets.
