# Brixa Home Management API

Short-term rental booking and management for Kenya, for many hosts on one
server. Each host has their own address, homes, guests, staff, logo and M-Pesa
number, and none of them can see another's.

> **Status:** booking and M-Pesa payment are complete and tested against a
> mocked Safaricom. Add your Daraja credentials to `.env` to run it for real.
> Not yet built: automatic refund transfers and booking-confirmation email —
> see [CLAUDE.md](./CLAUDE.md) for the full list.

Built on [Hono](https://hono.dev/) with `@hono/zod-openapi`, Drizzle ORM
against Postgres, and Better Auth. Sign-in is email+password, with Google
available when credentials are configured; phone+OTP is implemented but
dormant until an SMS provider is wired. Verification email is sent via Resend
when configured. Interactive API docs
are served by [Scalar](https://scalar.com/).

## Setup

Requires Node 20+, pnpm, and Docker.

```sh
pnpm install
cp .env.example .env
```

Fill in `BETTER_AUTH_SECRET` (32+ chars):

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Start Postgres (dev + test) and Redis, then migrate and run. `dev.sh` also
creates the two unprivileged database roles the API connects as, so run it
before migrating:

```sh
./dev.sh
pnpm db:migrate
pnpm dev
```

The API is at http://localhost:9999 — API reference at
[`/reference`](http://localhost:9999/reference), OpenAPI spec at `/doc`.

### The first host

Hosts are added by the operator, and the first operator is made by hand. Sign
up in the app, then:

```sql
UPDATE "user" SET role = 'superadmin' WHERE email = 'you@example.com';
```

From then on the operator adds hosts with `POST /superadmin/hosts` and gives
each one their first admin with `POST /superadmin/hosts/{id}/staff`. After that
a host's admins manage their own staff.

Anybody with an account can also open a site for themselves, with `POST /hosts`.
They are its admin at once, and one person can open up to three.

## Every host has their own address

A host added as `serenity` is served at `serenity.<ROOT_DOMAIN>`. The API finds
the host from the `Host` header, so there is no host id in any URL and nothing
for a client to get wrong. The web app calls the API at an internal address, so
it names the site in `X-Site-Host` instead, which wins over `Host`.

- **Locally** `ROOT_DOMAIN` is `localhost`. Browsers resolve every name under it,
  so `http://serenity.localhost:9999/host` works with nothing to set up.
- **In production** it needs three things: wildcard DNS (`*.example.co.ke`), a
  wildcard TLS certificate, and a proxy that passes the `Host` header through
  unchanged. The web app's README has an example.

A guest has one account for all hosts. It gives them nothing at any host but
their own bookings there.

A host can move to another address. The old one stays theirs: it answers 410 with
the present one, the web app sends visitors on, and nobody else can ever take it.

`GET /health`, `/superadmin/*`, `/hosts`, `/offer` and Safaricom's callbacks belong
to no host and answer at any address.

## What hosts pay

The price is KES 2,000 a month, with 30 days for nothing first and 7 days' grace,
as in `.env.example`. A server where `HOST_MONTHLY_PRICE_KES` is blank charges
nobody.

A new host has `HOST_TRIAL_DAYS` for nothing and then pays by M-Pesa from their
Settings page, for 1 to 12 months at a time, to **your** paybill or till
(`PLATFORM_MPESA_*`). Without those keys they pay you another way, and you set the
day with `PATCH /superadmin/hosts/{id}/paid-until`.

- A host who has not paid keeps taking bookings for `HOST_GRACE_DAYS` more. After
  that new bookings stop. Their site stays up, and guests who have booked can still
  pay and stay.
- Paying late carries on from the day that was missed. After bookings have
  stopped, the new month starts on the day they pay.
- Hosts who were there before you set a price, and those you add as `active`, stay
  free until you give them a date.
- Reminders go out by email five days before the end and when bookings stop.

Both the reminders and payments whose result was lost depend on the
[reconciliation task](#reconciliation).

## Commands

| Command                       | What it does                                             |
| ----------------------------- | -------------------------------------------------------- |
| `./dev.sh`                    | Start Postgres (:5434 dev, :5433 test) and Redis (:6380) |
| `pnpm dev`                    | Run the API in watch mode                                |
| `pnpm test`                   | Run the suite against the test database                  |
| `pnpm lint` / `pnpm lint:fix` | ESLint                                                   |
| `pnpm typecheck`              | `tsc --noEmit`                                           |
| `pnpm db:generate`            | Create a migration from `src/db/schema.ts`               |
| `pnpm db:migrate`             | Apply migrations                                         |
| `pnpm db:studio`              | Inspect the database                                     |

## Endpoints

| Path                                      | Auth      | Description                                                                    |
| ----------------------------------------- | --------- | ------------------------------------------------------------------------------ |
| `GET /`                                   | —         | Index                                                                          |
| `GET /health`                             | —         | Readiness probe; pings the database                                            |
| `GET /doc`                                | —         | OpenAPI specification                                                          |
| `GET /reference`                          | —         | Scalar API documentation                                                       |
| `POST /api/auth/phone-number/send-otp`    | —         | Request a sign-in OTP                                                          |
| `POST /api/auth/phone-number/verify`      | —         | Verify the OTP, receive a session                                              |
| `GET /properties`                         | public    | Browse active listings (filters, paginated)                                    |
| `GET /properties/{id}`                    | public    | One listing with images and amenities                                          |
| `POST /properties`                        | admin     | Create a listing                                                               |
| `PATCH /properties/{id}`                  | admin     | Update a listing                                                               |
| `DELETE /properties/{id}`                 | admin     | Delete (409 if it has bookings)                                                |
| `GET /properties/{id}/availability`       | public    | Taken date ranges                                                              |
| `POST /bookings`                          | guest     | Book a property (409 if dates are taken)                                       |
| `GET /bookings`                           | guest     | Own bookings; admin sees all                                                   |
| `GET /bookings/{id}`                      | guest     | One booking                                                                    |
| `POST /bookings/{id}/cancel`              | guest     | Cancel a `pending_payment` booking                                             |
| `POST /blackouts`                         | admin     | Block dates without faking a booking                                           |
| `POST /bookings/{id}/pay`                 | guest     | Trigger an M-Pesa STK push to the host's paybill or till                       |
| `GET /bookings/{id}/payments`             | guest     | Every payment attempt, newest first                                            |
| `POST /mpesa/callback/{token}`            | —         | Safaricom result callback (verified), one path per host                        |
| `POST /mpesa/callback/plan/{token}`       | —         | The same for what a host pays us, one path per payment                         |
| `POST /bookings/{id}/review`              | guest     | Review a completed stay                                                        |
| `GET /properties/{id}/reviews`            | public    | Reviews and average rating                                                     |
| `POST /admin/payments/reconcile`          | admin     | Settle payments whose outcome was lost (needs external cron &mdash; see below) |
| `GET /admin/payments/attention`           | admin     | Payments needing a human                                                       |
| `GET /host`                               | public    | Whose site this is: name, contacts, logo, colour, whether it takes bookings    |
| `PATCH /host`                             | admin     | Change the name, contacts and colour                                           |
| `POST /host/logo/upload-auth`             | admin     | Permission to upload a logo to ImageKit                                        |
| `PUT /host/logo`, `DELETE /host/logo`     | admin     | Use an uploaded logo, or go back to the name                                   |
| `PUT /host/address`                       | admin     | Move the site to another address                                               |
| `GET /host/plan`                          | admin     | What this host pays us, until when, and their payments                         |
| `POST /host/plan/payments`                | admin     | Pay it, by an M-Pesa STK push to our number                                    |
| `GET /host/membership`                    | guest     | The signed-in person's roles at this host                                      |
| `GET /host/mpesa`                         | admin     | The paybill or till, never the keys                                            |
| `PUT /host/mpesa`                         | admin     | Set the number and keys; tried with Safaricom before saving                    |
| `GET /staff`, `POST /staff`               | admin     | Who runs this host; give somebody access by email                              |
| `PATCH /staff/{id}`                       | admin     | Take access away or give it back                                               |
| `GET /offer`                              | public    | What a host pays, and the free days                                            |
| `GET /hosts`, `POST /hosts`               | signed in | The sites this person runs; open one of their own                              |
| `GET /superadmin/hosts`                   | operator  | Every host                                                                     |
| `POST /superadmin/hosts`                  | operator  | Add a host                                                                     |
| `PATCH /superadmin/hosts/{id}/status`     | operator  | Activate or suspend a host                                                     |
| `PATCH /superadmin/hosts/{id}/address`    | operator  | Move a host to another address                                                 |
| `PATCH /superadmin/hosts/{id}/paid-until` | operator  | Set the last paid day, or none for a host who is not charged                   |
| `POST /superadmin/hosts/{id}/staff`       | operator  | Give a host their first admin                                                  |

"admin" means an admin of the host at that address.

## Rate limiting

Backed by Redis so counters are shared across instances. Limits are per
endpoint group, because abusing them costs different amounts:

| Group          | Limit     | Why                                         |
| -------------- | --------- | ------------------------------------------- |
| Auth           | 10 / min  | Brute force and account enumeration         |
| Payment        | 5 / 5 min | Each STK push costs money and rings a phone |
| Writes         | 30 / min  | Bookings, blackouts, listing changes        |
| Opening a site | 10 / hour | Each one takes an address for good          |
| Public reads   | 120 / min | The traffic we actually want                |

Signed-in callers are limited per account rather than per address. Anonymous
callers are keyed by socket address; `X-Forwarded-For` is only consulted when
`TRUST_PROXY_HOPS` says how many of your proxies are in front, and then only
from the right of the chain — otherwise anyone could rotate the header for a
fresh limit. **Set `TRUST_PROXY_HOPS` to your real hop count when deploying
behind a load balancer**, or client addresses will all look like the balancer.

That setting assumes every request arrives through that balancer. If the app
is also reachable directly, either bind it so it isn't, or list the balancer
in `TRUSTED_PROXY_IPS` — otherwise someone can connect straight to it and
supply their own forwarding chain.

`MPESA_CALLBACK_ALLOWED_IPS`, if you use it, is checked against the same address.
Behind a proxy with `TRUST_PROXY_HOPS` left at 0, every payment result would seem
to come from the proxy and be ignored.

If Redis is unreachable the limiter fails open and logs — a cache outage
should not be a total outage. `POST /mpesa/callback/{token}` and `GET /health` are
exempt.

## Design notes

**Hosts are kept apart by Postgres, not by remembering to filter.** Every
request for a host runs as an unprivileged role in a transaction that names the
host, and row-level security returns only that host's rows. Code that forgets
to choose a host gets nothing, never everything. Foreign keys carry the host as
well, so a booking cannot point at another host's home. `src/db/rls.test.ts` and
`src/routes/separation.test.ts` hold the two halves of the proof.

**Each host is paid directly.** They enter their own Daraja keys, which are
stored encrypted, and guests pay their paybill or till. No guest money passes
through the platform, so there is nothing to pay out. Tills have only been tested
against a mocked Safaricom: pay a real one once before relying on it.

**Double-booking is impossible, not merely checked.** `bookings` carries a
Postgres `EXCLUDE USING gist` constraint over
`daterange(check_in, check_out, '[)')`, scoped to the statuses that hold dates.
A service-layer availability check cannot be the defence — two concurrent
requests both pass it and both insert. The handler catches SQLSTATE `23P01`
and returns 409. This is covered by tests that fire five simultaneous requests
at the same dates and assert exactly one wins.

Ranges are half-open, so a guest checking out on the 15th frees the 15th for
the next arrival.

**Dates are `date`, not `timestamp`.** A stay is a calendar range plus a
property check-in time. As `timestamptz` the date shifts across timezones and
the nights count drifts.

**Money is integer cents with a `CHECK (x % 100 = 0)`.** M-Pesa only transacts
whole shillings, so the constraint makes an unpayable amount unstorable.

**The M-Pesa callback is never trusted on its own.** Safaricom doesn't sign
callbacks, and the endpoint is public. A callback claiming success is only a
hint: the handler checks the amount against the booking, then asks Safaricom
directly whether the money moved, and confirms only if it agrees. If that
check can't be made, the payment stays `pending` rather than confirming — it
fails closed. The `checkoutRequestId` is never returned to the client, so a
guest can't start a real push, cancel it, and forge their own confirmation.

**Pricing has three layers.** A seasonal override for a date range beats the
optional Friday/Saturday weekend rate, which beats the property's base rate. A
season priced for Christmas shouldn't be quietly undercut because the 25th
falls on a Friday. `GET /properties/{id}/quote` shows the breakdown per night
and why each rate applied, using the same calculation the booking performs. It
is a quote, not a held price: the booking snapshots rates at booking time, so
a rate changed in between produces a different total.

**Prices are snapshotted.** `bookings.totalAmountCents` is computed server-side
at creation and never recalculated — changing a property's rate must not
change what an existing guest owes. A client-sent total is ignored.

See [CLAUDE.md](./CLAUDE.md) for domain conventions, the Better Auth schema
regeneration procedure, and what is deliberately not built yet.

## Deploying

Every merge to `main` publishes the image to GHCR — but only after the smoke
test passes, so a broken image never reaches the registry:

```text
ghcr.io/mwakunin/hbserenity-api:latest
ghcr.io/mwakunin/hbserenity-api:sha-<commit>
```

Deploy the **sha tag**, not `latest` — `latest` moves, so it can't be rolled
back to. Packages are private by default; make the package public in its
GitHub settings, or log in to pull:

```sh
docker pull ghcr.io/mwakunin/hbserenity-api:sha-abc1234
docker run -p 9999:9999 --env-file .env.production \
  ghcr.io/mwakunin/hbserenity-api:sha-abc1234
```

To build it yourself:

```sh
docker build -t rentals-api .
```

Migrations are **not** run by the container — with more than one instance they
would race. Run them once per release, before rolling out, using the same
image:

```sh
docker run --rm --env-file .env.production \
  ghcr.io/mwakunin/hbserenity-api:sha-abc1234 \
  node ./dist/src/db/migrate.js
```

Through `node`, not `pnpm`: the runtime image has no package manager. From a
checkout that does, `pnpm db:migrate:deploy` runs the identical script.

Either way it uses drizzle-orm's migrator rather than drizzle-kit, which is a
devDependency and absent from a production install.

The image runs as a non-root user, contains no dev dependencies or compiler,
and its healthcheck hits `/health`, which pings the database — so a container
that cannot reach Postgres reports unhealthy rather than serving traffic that
cannot work.

Before the first deploy, run `db/roles.sql` once as a database administrator and
give both roles real passwords with `ALTER ROLE`. The API refuses to start with
the development ones, or if any two of its three connections share a role. The
owner in `DATABASE_URL` must be a superuser or hold `BYPASSRLS`.

### Upgrading a single-host installation

Migration `0016` moves a database from one business to many hosts, and the
versions on either side of it do not work with each other's database. So this
release needs the site to be down for a few minutes, unlike an ordinary one:

1. **Take the website down, and leave the old API running**, with your proxy
   letting nothing but `/mpesa/callback` through to it. No new payment can start,
   even for somebody calling the API directly, while Safaricom can still answer
   the ones already sent. The new version does not have that path.
2. **After five minutes, run the old version's reconciliation**, until it reports
   no unresolved payments. The new version has no paybill keys until step 7, so
   it cannot ask Safaricom about anything left over.
3. **Stop the old API and its scheduled reconciliation, then back up the
   database.** From here, going back means restoring this backup: the old
   version cannot save a booking once the migration has run.
4. Run `db/roles.sql` and set the passwords, as above.
5. Bring `.env.production` in line with `.env.example`, run the migrations with
   the new image, then start it.
6. Put the new website up, and schedule the new version's reconciliation.
   Everything that was there belongs to a first host at the address `serenity`,
   run by the accounts that had the `admin` role.
7. One of them signs in and enters the paybill and its keys in the settings.
   They are kept per host now, no longer read from `MPESA_CONSUMER_KEY` and the
   like, and until they are in, guests cannot pay.

Nobody becomes the operator by migrating. See [The first host](#the-first-host).

## Reconciliation

Reconciliation **does not run on a timer** — schedule it yourself, every few
minutes, before going live.

Run it as a task from the same image. This is the form to schedule: the HTTP
endpoint needs an admin session, which a cron job cannot obtain.

```sh
docker run --rm --env-file .env.production \
  ghcr.io/mwakunin/hbserenity-api:sha-abc1234 \
  node ./dist/src/tasks/reconcile.js
```

With plain cron:

```sh
*/5 * * * * docker run --rm --env-file /srv/rentals/.env.production \
  ghcr.io/mwakunin/hbserenity-api:latest node ./dist/src/tasks/reconcile.js
```

One run goes through every host in turn, and one host's failure does not stop
the others. It exits non-zero on failure so the scheduler reports it, logs a
JSON line per host and a last one with the totals, and is safe to run concurrently with itself and with live traffic.
`POST /admin/payments/reconcile` remains for ad-hoc runs from the API docs, and
sweeps the one host it is called on.

It matters twice over: it settles payments whose callback was lost, and it is
the only thing that moves a finished stay to `completed` — without it nothing
becomes reviewable.

It exists because the payment flow deliberately fails closed: whenever it
cannot prove what happened to a payment, it leaves the attempt pending rather
than guessing. Without the sweep, a guest whose callback was lost has paid,
holds a booking that never confirms, and cannot retry. The endpoint is
idempotent, so overlapping runs are harmless.

`GET /admin/payments/attention` lists what the sweep cannot fix by itself —
each entry is real money that may need a refund or a manual confirmation.

## Testing

`./dev.sh` must be running — the suite uses real Postgres. Tests drive the
actual phone+OTP sign-in flow rather than forging session rows.

```sh
pnpm test
```
