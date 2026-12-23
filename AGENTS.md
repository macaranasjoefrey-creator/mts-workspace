# Manage Tech Service — agent instructions

Admin portal + public shop for an IT service desk. Staff work Zendesk-driven
tickets, orders, catalog, and payments; customers get their own sign-in and
portal. Zendesk is the system of record for customers, companies, tickets, and
orders; Stripe and Alternative Payments handle money. Every third-party call
lives in `src/lib/portal/**` or `src/lib/auth/**` and runs server-side — the
browser never holds a vendor secret.

## Commands

- `npm install && cp sample.env .env && npm run dev` → `0.0.0.0:8080`.
- `npm run build` → a standalone Node server in `.output/`. It never touches a
  database.
- `npm run db:migrate` — applies `migrations/` to `MIGRATION_DATABASE_URL`, or
  `DATABASE_URL`. Reads exported env only and fails without one. Locally:
  `node --env-file=.env scripts/migrate.mjs`.
- `npm run release` — build, then pack `release/mts-portal-<sha>.tar.gz`.
- `SMOKE_DATABASE_URL=… node scripts/release-smoke.mjs <unpacked release>` — run
  that package end to end against an empty local Postgres.
- `npm run typecheck` (`tsc --noEmit`), `npm run lint`, `npm run format`.
- `npm test` — every `scripts/**/*.test.mjs` and `src/**/*.test.ts`.
- Single test: `node --experimental-strip-types --test src/lib/portal/security.test.ts`.
- `npm run check:secrets` — fails on anything shaped like a credential.

## Environment

- Copy `sample.env` → `.env`; never commit it. Real env wins over values saved
  in the admin UI.
- `npm run dev` without `DATABASE_URL` → embedded PGLite, same migrations applied
  at boot. The built server has no such fallback: it exits with status 78 when
  required settings are missing (`scripts/deploy-config.mjs`).
- `VITE_AUTH_ENABLED=false` in `.env` gives a local dev user. Default on; never
  build a release with it off.
- Ticket read/write need `ZENDESK_EMAIL` + `ZENDESK_API_TOKEN`. Without a real
  token the portal still signs in, but Zendesk-backed screens come back empty.
- `ZENDESK_END_USER_JWT_*` is the Auth Services signing key for messaging; blank
  means no JWT is issued (`endUserJwtConfigured()` is false).

## Architecture

- TanStack Start (SSR) + Vite + React 19 + Tailwind v4; file routes in
  `src/routes`. `src/routeTree.gen.ts` is generated — never edit it.
- Route surface:
  - `src/routes/production/signin.tsx` — the public entry; `/`, `/login`,
    `/portal/login` redirect here (`src/lib/portal/redirects.ts`).
  - `src/routes/production/user-portal/**` — customer portal.
  - `src/routes/production/admin-portal/**` — staff admin.
  - `src/routes/store/$slug/**` — public shop; once the browser has opened the
    customer portal, `__root.tsx` rewrites `/store/<slug>/<sku>` to
    `/production/user-portal/product/<sku>`.
  - `src/routes/_app/**` — legacy staff paths; the same rewrites map `/tickets`
    and friends to `/production/admin-portal/*` after the admin shell is opened.
  - `src/routes/api/**` — agent, auth, jobs, oauth, payments, zendesk.
  - `src/routes/conversations.ts` — Zendesk webhook.
- Server logic: `src/lib/portal/**`, `src/lib/auth/**`; DB in `src/lib/db.ts`
  (tagged-template `sql` or `sql.query`); SQL in `migrations/`, applied in
  filename order, one transaction each, recorded in `_migrations`.
- Auth: an email address is someone's identity here, down to staff roles, so a
  session needs a proven one. `auth/server.ts` refuses any session for a user
  whose `emailVerified` is false. Create logins only through `provenUser`, after
  `redeemEmailCode` or a provider that vouches for the address.
- Auth: the first signed-in person is a customer; `BOOTSTRAP_OWNER_EMAIL`
  creates the first owner while the staff table is empty. Staff are invited by
  email.

## Gotchas

- Migrations are read non-recursively — the opt-in auth schema under
  `migrations/auth/` is deliberately not applied.
- Every migration must work with the release before it: a failed deploy puts the
  old code back and never reverses a migration.
- Never commit a credential, including in SQL. Use the environment.
- The server runs as one process. Live notices (`src/lib/portal/live.ts`) and the
  job lock live in its memory, so a second process would need shared state.
- No runtime filesystem writes: the service sees a read-only disk. No dev-only
  imports in server code.
- Session cookies keep the `__Host-grok-auth` prefix. Renaming them signs
  everyone out.

## Deployment

One Azure VM runs Caddy, the portal, PostgreSQL and the voice agent. Start with
`deploy/README.md`; failures are in `deploy/RECOVERY.md`, and the migration plan
is `AZURE-MIGRATION.md`. `/healthz` means the process is up, `/readyz` that the
database answers and has this release's migrations.

## Verify before done

- `npm run typecheck` and `npm test` are clean gates; `npm run build` validates
  the bundle.
- `npm run lint` reports thousands of pre-existing violations (SQL tagged
  templates trip `no-unused-expressions`); check your own diff, not the total.
- After UI changes, `node scripts/browser-smoke.mjs` against the dev server and
  read both screenshots it writes (desktop + mobile); visible content and a
  clean console are both required.
