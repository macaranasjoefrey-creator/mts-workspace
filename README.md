# Manage Tech Service

Admin portal and public online shop for an IT service desk. Staff run companies, people, the product catalog, orders, and support tickets. Customers browse the shop at `/store/manage-tech-service`. Zendesk stays the system of record for tickets when credentials are set. Card payments go through Stripe. Alternative Payments covers hosted checkout, including a sandbox.

## What you can do

| Area | Route | Who |
|---|---|---|
| Sign in | `/login` | Staff. Google, Microsoft, or email. |
| Dashboard | `/` | Staff |
| Tickets | `/tickets` | Staff. Local queue, synced with Zendesk when connected. |
| Companies | `/organizations` | Staff |
| People | `/users` | Staff |
| Catalog | `/products` | Staff. Products, photos, Excel import. |
| Orders | `/orders` | Staff |
| Payments | `/payments` | Staff. Card, invoice, purchase order, Alternative Payments. |
| Ticket forms | `/forms` | Staff |
| Roles | `/roles` | Staff |
| Zendesk | `/integrations` | Staff |
| Settings | `/settings` | Staff |
| Online shop | `/store/manage-tech-service` | Anyone. Eye icon in the sidebar opens it in a new tab. |

The shop slug comes from the brand name in Settings. `Manage Tech Service` becomes `manage-tech-service`.

## Run it

```bash
npm install
cp sample.env .env
npm run dev
```

The app listens on port `8080`. With no `DATABASE_URL`, data lives in an embedded Postgres (PGLite) and the seed migrations load sample companies, people, products, and tickets.

```bash
npm run typecheck
npm test
npm run build
```

## Environment

Copy [sample.env](sample.env) to `.env`. Anything set in the environment overrides the same value saved in the admin screens.

| Variable | Required | Used for |
|---|---|---|
| `DATABASE_URL` | Deployed | Postgres connection. `npm run dev` without it uses PGLite. |
| `MIGRATION_DATABASE_URL` | No | Separate login for `npm run db:migrate`. |
| `VITE_AUTH_ENABLED` | No | `false` turns sign-in off and uses the dev user. |
| `BETTER_AUTH_SECRET` | Deployed | Session signing secret. |
| `BETTER_AUTH_URL` | Deployed | Public origin of this app. |
| `CRON_SECRET` | Deployed | Lets the hourly job run. The route refuses everyone without it. |
| `ALTERNATIVE_WEBHOOK_SECRET` | For hosted pay | Verifies payment webhooks. |
| `ZENDESK_SUBDOMAIN` | To sync | Subdomain only, not the full host. |
| `ZENDESK_EMAIL` | To sync | Agent email that owns the API token. |
| `ZENDESK_API_TOKEN` | To sync | Zendesk API token. |
| `STRIPE_SECRET_KEY` | For cards | Stripe secret. `sk_` or `rk_`. |
| `STRIPE_PUBLISHABLE_KEY` | No | Stripe publishable key. `pk_`. |
| `ALTERNATIVE_CLIENT_ID` | For hosted pay | Alternative Payments client id. |
| `ALTERNATIVE_CLIENT_SECRET` | For hosted pay | Alternative Payments client secret. |
| `ALTERNATIVE_ENV` | No | `sandbox` (default) or `live`. |
| `ALTERNATIVE_API_BASE` | No | Override the Alternative Payments API host. |

Accepted aliases: `ZENDESK_HOST`, `ZENDESK_AGENT_EMAIL`, `ZENDESK_TOKEN`, `ZENDESK_API_KEY`, `STRIPE_API_KEY`, `ALTERNATIVE_PAYMENTS_CLIENT_ID`, `ALTERNATIVE_PAYMENTS_CLIENT_SECRET`, `ALTERNATIVE_ENVIRONMENT`.

When Zendesk, Stripe, or Alternative Payments credentials are present, the next visit to Zendesk or Payments checks the connection and stores the status. You do not have to paste the keys into the form.

## Data flow

Staff and shoppers never talk to Zendesk, Stripe, or Alternative Payments from the browser. Server functions read and write Postgres, then call those APIs with the server-side credentials.

```mermaid
flowchart LR
  staff["Staff browser"]
  shopper["Shop browser"]
  admin["Admin routes"]
  store["Online shop"]
  fn["Server functions"]
  db[("Postgres")]
  zendesk["Zendesk REST"]
  stripe["Stripe"]
  alt["Alternative Payments"]

  staff --> admin
  shopper --> store
  admin --> fn
  store --> fn
  fn --> db
  fn --> zendesk
  fn --> stripe
  fn --> alt
```

Auth, the portal, shop orders and uploaded product photos all live in Postgres. Photos are stored in the database, not on the server's disk, so a new deploy does not drop them. Building never changes a database; migrations are a separate step.

## Deploying

The site runs on one Azure VM. See [deploy/README.md](deploy/README.md).

## User-facing shop

The sidebar item **Online Shop** uses an eye icon and opens `/store/<brand-slug>` in a new tab. That route is public. It is not inside the admin shell and does not require sign-in.

```mermaid
flowchart TD
  open["Open /store/brand-slug"]
  catalog["Catalog of available products"]
  product["Product page"]
  cart["Cart in the browser"]
  checkout["Checkout: name, email, company"]
  order["Pending order in Postgres"]
  desk["Staff see it under Orders"]

  open --> catalog
  catalog --> product
  product --> cart
  catalog --> cart
  cart --> checkout
  checkout --> order
  order --> desk
```

The cart stays in `localStorage` until checkout. Checkout follows the same three steps as a typical Shopify checkout: contact, shipping address and method, then payment. Standard shipping is free over $500, otherwise $15. Express is $25. A shopper can create an account during checkout.

The account page is `/store/<slug>/account`. It is separate from staff sign-in. From there a customer sees their profile, each order, and the shipment: not shipped, shipped, out for delivery, or delivered, plus the tracking number when the desk adds one.

If the catalog is turned off in Settings, the shop stays up and shows that the catalog is hidden.

## Zendesk and the other integrations

Zendesk credentials are read from the environment first, then from the Zendesk screen. A connected account can test itself with `GET /users/me.json`.

```mermaid
sequenceDiagram
  participant Staff
  participant App
  participant DB as Postgres
  participant ZD as Zendesk

  Staff->>App: Open Tickets or Sync
  App->>DB: Read local tickets
  App->>ZD: GET /api/v2/tickets.json
  ZD-->>App: Tickets and users
  App->>DB: Upsert tickets
  Staff->>App: Open a ticket
  App->>ZD: GET /tickets/id.json and /comments.json
  ZD-->>App: Status, assignee, comments
  App->>DB: Save the refresh
  Staff->>App: Public reply
  App->>DB: Save the comment
  App->>ZD: PUT /tickets/id.json
```

Orders and some ticket actions also `POST /api/v2/tickets.json` so a portal event shows up in Zendesk. Calls use the agent email and API token as HTTP Basic auth (`email/token:api_token`). A `429` is retried once. The token is not written into error text.

```mermaid
flowchart TB
  subgraph adminApp ["Admin"]
    tickets["Tickets"]
    orders["Orders"]
    pays["Payments"]
    catalog["Catalog"]
  end

  subgraph shopApp ["Online shop"]
    browse["Browse and checkout"]
  end

  db[("Postgres")]

  tickets --> db
  orders --> db
  catalog --> db
  browse --> db
  pays --> db

  tickets -->|"sync, comments, replies, new tickets"| zendesk["Zendesk"]
  orders -->|"new ticket for a desk order"| zendesk

  pays -->|"test secret against the account"| stripe["Stripe"]

  pays -->|"token plus GET /customers"| alt["Alternative Payments"]
  orders -->|"customer, invoice, payment link"| alt
  browse -->|"invoice order, no live charge"| db
```

Alternative Payments:

- `ALTERNATIVE_ENV=sandbox` uses `https://public-api.demo.alternativepayments.io`.
- `ALTERNATIVE_ENV=live` uses `https://public-api.alternativepayments.io`.
- Connecting checks `POST /oauth/token` and `GET /customers?limit=1`.
- An order with that payment method creates a customer, an invoice, and a payment link. If the invoice call fails, it falls back to `POST /payments/request`.
- **Check payment** on the order reads the invoice or the payment request.

Stripe is limited to verifying the secret against `GET /v1/account` and turning card payments on. This app does not charge a card itself.

Invoice and purchase order never call an outside API. A purchase order can require the letters `PO` in the order notes.

## Auth

`/login` is two columns. Google and Microsoft sign in through Zendesk: `/api/zendesk/social?provider=google|microsoft` redirects to the Zendesk OAuth authorization page (`https://managetechservicehelp.zendesk.com/oauth/authorizations/new`), where Zendesk's own end-user screen offers “Sign in with Google” and “Sign in with Microsoft”. Zendesk holds those credentials, returns an authorization code to `/production/signin`, and `/api/zendesk/customer/callback` opens the portal session for that Zendesk user. Email and password are stored in this app's database. Set `VITE_AUTH_ENABLED=false` only for local work without auth. Do not deploy with auth disabled.

## Project layout

```
src/routes/_app/     Admin pages, behind sign-in
src/routes/store/    Public shop
src/routes/login.tsx Sign-in
src/lib/portal/      Server functions, Zendesk, payments, shop cart
src/lib/auth/        Better Auth, Google, Microsoft, email
src/lib/db.ts        Postgres, or PGLite in development
migrations/          SQL applied in filename order
public/catalog/      Product photos
deploy/              Azure VM setup, deployment and recovery
sample.env           Environment template
```

## Roles

Staff roles are owner, admin, agent, and viewer. Owners and admins change settings, payments, and staff. Agents can work tickets and orders. Viewers can read. Customer permissions are separate: a person either can order products or they cannot, and a company can turn catalog ordering off.
