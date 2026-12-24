# KidRide Backend

Express 5 REST API for the KidRide web, Parent mobile, and Driver mobile clients. Supabase provides authentication, PostgreSQL data, and private document storage. Production API: `https://kidride-backend.vercel.app/api`.

## Development

Use Node.js 22 (pinned in `package.json`):

```sh
npm ci
npm start
npm test
```

The local server starts on port 5000 and automatically tries successive ports if 5000 is already occupied. It prints the selected port and the web-app API URL to use if it had to move. Set `VITE_API_BASE_URL` in the web app to that printed URL and restart the web app. Setting `PORT` pins the backend to that port; it will report an error rather than switch if that port is occupied. Configure the environment before starting; Supabase credentials are required for API routes. Invalid configuration returns HTTP 503 and logs the initialization exception without terminating the worker.

## Environment

| Variable | Purpose |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_ANON_KEY` | Password login client key |
| `SUPABASE_SERVICE_ROLE_KEY` | Backend-only auth administration, database, and storage access |
| `JWT_SECRET` | Strong private secret for KidRide JWTs; tokens expire after 30 days, on `POST /auth/logout` with `{ "everywhere": true }`, or on a password reset |
| `FRONTEND_URLS` | Comma-separated allowed web origins |
| `NODE_ENV` | Set to `production` to use database-backed rate counters |
| `TRUST_PROXY_HOPS` | Verified trusted proxy count; defaults to 1 on Vercel, 0 elsewhere |
| `SERVICE_PRICES_JSON` | Approved positive USD fixed fares by service type |
| `GEMINI_API_KEY` | Backend-only Gemini key for safety chat |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Browser push alert keys. Make once with `npx web-push generate-vapid-keys`; unset = push off (inbox and email still work) |
| `VAPID_SUBJECT` | Optional contact for push services, defaults to `mailto:viraladmediacontent@gmail.com` |
| `EXPO_ACCESS_TOKEN` | Optional Expo server access token when enhanced push security is enabled |
| `CRON_SECRET` | Private bearer secret for scheduled receipt processing |
| `UPLOAD_RATE_LIMIT_WINDOW_MS`, `UPLOAD_RATE_LIMIT_MAX_REQUESTS` | Signed verification-upload URLs per driver account (default 30 per hour) |
| `EMAIL_REDIRECT_URL` | Optional page the signup confirmation link returns to (must be in Supabase Auth redirect URLs) |
| `SENTRY_DSN` | Optional Sentry project DSN for server error monitoring; unset = off. No request bodies, headers or IPs are sent |
| `SENTRY_ENVIRONMENT` | Optional Sentry environment name (defaults to the Vercel environment) |
| `STRIPE_SECRET_KEY` | Stripe **restricted** key (`rk_test_...` / `rk_live_...`, permissions listed in `lib/stripeApi.js` `REQUIRED_PERMISSIONS`; check it with `npm run stripe:check`). A full `sk_` key also works but is not recommended. Turns on Stripe Identity for drivers and, with the publishable key, card payments |
| `STRIPE_PUBLISHABLE_KEY` | Stripe publishable key (`pk_...`); the web app fetches it from `GET /api/payments/config`. Both keys set = parents must save a card to book |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the Stripe webhook to `/api/webhooks/stripe` (payment_intent.*, charge.dispute.created) |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | Optional signing secret of the Connect webhook (account.updated) to the same URL; without it payout status refreshes when the driver opens their dashboard |
| `STRIPE_IDENTITY_WEBHOOK_SECRET` | Signing secret of the webhook to `/api/webhooks/stripe-identity` (identity.verification_session.*) |
| `STRIPE_CONNECT_COUNTRY` | Optional two-letter country for new driver payout accounts; default is the Stripe platform's country |
| `PAYMENTS_ENABLED` | Set to `false` to keep card payments off while Stripe keys are set (Identity still works) |
| `PLATE_RECOGNIZER_TOKEN` | Plate Recognizer Snapshot Cloud API token; reads plate photos automatically (free plan: 2,500 a month, 1 per second). Unset or used up = admin compares the plate |
| `PLATE_RECOGNIZER_REGION` | Optional plate region code such as `us` or `gb` |
| `PORT` | Optional fixed local listener port; unset starts at 5000 and falls back to successive available ports |

Supported fare keys: `pickup_only`, `dropoff_only`, `pickup_and_dropoff`, `stay_with_child_and_dropoff`. Values must be positive numbers with at most two decimal places. Missing/malformed pricing returns 503 for that service; no default free ride is created. 

Optional throttle controls: `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS` (default 1000 per 15 minutes), `AUTH_RATE_LIMIT_WINDOW_MS`, `AUTH_RATE_LIMIT_MAX_ATTEMPTS` (20 per 15 minutes), `RIDE_REQUEST_RATE_LIMIT_WINDOW_MS`, and `RIDE_REQUEST_RATE_LIMIT_MAX_REQUESTS` (10 per minute). IPs come from Express's configured trusted-proxy chain, not arbitrary forwarded header values. Production counters are shared through a database RPC and fail closed if unavailable.

Never put service-role, JWT, Gemini, cron, or Expo server secrets in client bundles. Revoke any Gemini key previously embedded in the web frontend.

## Health and logs

- `GET /health`: process is alive. `GET /api/health`: configuration loaded (503 if required variables are missing).
- `GET /api/health/ready`: one cached database read (at most every 30 s); point an uptime monitor here.
- Every response has an `X-Request-Id`; failed (4xx/5xx) or slow (over 2 s) API calls log one JSON line with that id. 500 responses include `requestId` so a user report can be matched to the log.
- On start the server logs `[config]` warnings for missing or weak production settings (names only, never values).

## Database setup and deployment order

1. For a new project, run `supabase/schema.sql` first.
2. Apply `supabase/migrations/2026-10-04_security_services.sql` for new and existing projects.
   Then apply `supabase/migrations/2026-10-14_session_revocation_and_integrity.sql`: it adds `profiles.token_version` (session revocation), the `driver_ride_summary` RPC, clears GPS on finished rides, and makes `rides.child_id` a real foreign key to `children`. That last step aborts if any ride references a missing or malformed child; review and fix those rows before re-running. It adds private service tables, GPS data, active-ride uniqueness, distributed rate limiting, and the private verification bucket. It removes direct client write permissions.
3. If unique-index creation fails because an account has multiple active rides, the migration aborts. Review those rides with their participants and resolve them deliberately before retrying; the migration never silently cancels live trips.
   Before deploying the matching backend, apply every remaining SQL migration in `supabase/migrations` in filename order. In particular, `20261110_test_run_fixes.sql` adds `driver_checks.due_at`; without it, driver verification and nearest-driver dispatch fail. This migration is safe to rerun.
4. Set `RESEND_API_KEY` and `EMAIL_FROM` (an address on a domain verified in Resend); sign-up depends on them, because the backend emails the codes itself. Supabase SMTP is not used for sign-up.
5. Configure environment variables and operator-approved fare values, then deploy this backend.
6. Deploy the coordinated web/mobile clients. Old clients do not support quotes and signed verification uploads.
7. Configure both mobile EAS projects' APNs/FCM credentials and Maps SDK keys. Test notifications and foreground GPS on physical devices.
8. Schedule `GET /api/notification-receipts` every 15 minutes with `Authorization: Bearer <CRON_SECRET>`. Keep this secret on the scheduler/server only.

Existing Supabase grants/policies must be reviewed if you have customized them beyond the repository schema. Admin accounts are provisioned through controlled database administration; **public registration never creates admins**. Review pre-existing admin accounts because earlier versions permitted public admin signup.

## API

All paths below are relative to `/api`. Except registration/login and the scheduler endpoint, requests require `Authorization: Bearer <KidRide JWT>`.

| Method and path | Access / purpose |
| --- | --- |
| `POST /auth/register` | Public; `name`, `email`, `password`, role `parent` or `driver`. Returns 202 `{ requiresEmailVerification: true }` and no token; the backend emails a code. `POST /auth/send-code` sends a new one and `POST /auth/verify-code` redeems it for a session |
| `POST /auth/login` | Public password login; 403 `code: email_not_confirmed` until the email is confirmed |
| `POST /auth/logout` | Ends this device's session; `{ "everywhere": true }` revokes every token issued to the account (all devices) |
| `POST /auth/forgot-password` | Emails a one-time reset link (30 minutes); same answer whether or not the email exists |
| `POST /auth/reset-password` | `{ token, password }` sets the new password and signs out every device |
| `GET /auth/me` | Current profile |
| `GET /users/profile`, `PUT /users/profile` | Own profile; editable name, phone, photo URL only |
| `GET /users/children`, `POST /users/children` | Own child profiles |
| `POST /users/verification-upload` | Driver; `kind`, `contentType`; returns `path`, `signedUrl` |
| `POST /users/driver-application` | Driver; phone, complete vehicle details, six uploaded `documents` paths |
| `GET /users/driver-applications?status=pending\|approved\|rejected` | Admin; applicant list for the review queue |
| `GET /users/driver-applications/:id` | Admin; five-minute signed document download URLs |
| `PUT /users/driver-applications/:id/review` | Admin; approve/reject a pending application after actual verification |
| `POST /users/push-token`, `DELETE /users/push-token` | Register/remove own device token |
| `POST /rides/quote` | Parent; `serviceType`; returns server fare and USD currency |
| `POST /rides/request` | Parent; owned `childId`, pickup/dropoff, pickupTime, serviceType, quotedPrice |
| `GET /rides` | Own rides; admin can list all; scope and capped limit filters |
| `GET /rides/summary` | Driver; completed-ride count and total earnings over all rides |
| `GET /rides/open` | Approved verified driver; redacted available offers; admin access allowed |
| `GET /rides/active` | Latest nonterminal ride belonging to the caller |
| `GET /rides/:id` | Ride participant or admin |
| `PUT /rides/:id/accept` | Approved verified driver; atomic assignment, one active trip per driver |
| `PUT /rides/:id/decline` | Approved verified driver; dismiss open offer |
| `PUT /rides/:id/status` | Assigned driver; valid transition only; controlled admin override |
| `PUT /rides/:id/cancel` | Parent, assigned driver, or admin; ordinary cancellation blocked after pickup |
| `PUT /rides/:id/location` | Assigned approved driver; latitude, longitude, optional accuracy |
| `POST /safety-chat` | Signed-in guidance request, up to 2000 characters; per-user throttled |
| `GET /notification-receipts` | Scheduler bearer secret; Expo receipt processing |

## Ride authorization and concurrency

A driver must have both `is_verified_driver=true` and `driver_application_status=approved` to see offers or accept. Booking checks child ownership and recomputes server fares. Active-ride unique indexes protect against simultaneous double booking. Acceptance uses an atomic unassigned/status predicate. Status/cancellation updates compare the saved status so stale concurrent requests receive 409 instead of overwriting newer state. Terminal rides cannot be reopened.

Open offers omit child identifiers, parent identity, trip codes, and safe words. Assigned participants receive safety credentials. Trip codes and safe words use cryptographic randomness. Socket.IO connections require a valid JWT, join only server-selected rooms, and cannot submit ride/location writes; clients use the REST API.

## Driver verification

The private `driver-verification` bucket accepts JPEG, PNG, and PDF files up to 5 MB. Required kinds: `license`, `insurance`, `registration`, `photo_front`, `photo_left`, `photo_right`. Photos must be images. Signed upload paths are user/kind scoped. Application submission checks ownership, existence, MIME, and size for every object.

Files remain private. Only admins receive short-lived review links. Photos support manual review, **not automated liveness detection**. This repository does not integrate a background-check provider. Approval must follow the operator's actual verification process; submitting an application grants no ride access. Plan a private-document retention/deletion process appropriate to your operation.

Application review: fetch the private document links first, then include the returned `submittedAt` with `status` in the review request. A changed submission returns 409; submission and review are serialized in the database.

## GPS, notifications, and safety

Driver coordinates are stored on the ride with server timestamps and returned only to authorized participants. Clients show missing/stale GPS explicitly. Current mobile/browser reporting is foreground-only; background or terminated-app tracking requires additional native infrastructure and device testing.

Saved status changes trigger bounded Expo push attempts to participant devices. Delivery failures do not undo rides. Tickets are stored for scheduled receipt checks; `DeviceNotRegistered` tokens are removed. Push notifications are best effort, not guaranteed delivery.

Safety chat uses a server-side Gemini request and is general guidance only. It cannot dispatch emergency responders, verify drivers, or guarantee safety. SOS dialing is a client feature; configure the operating region's emergency number in the mobile app.

## Validation and limitations

`npm test` runs regression checks for signup roles, ownership, approval, fare authority, credential redaction, coordinate validation, status/cancellation concurrency, and throttling. Validate the migration in staging, then exercise the complete ride flow, signed uploads, push credentials/receipts, and physical-device GPS before operational use.

Automated background checks without a Checkr key, automated liveness verification, carpool publishing, and continuous background GPS are not implemented. This code update does not itself deploy database changes or provision third-party credentials.

## Vercel startup and troubleshooting

Use the Express framework preset, repository root directory, and Node.js 22. `server.js` exports the Express handler; only `npm start` on a persistent Node host opens a listener. No custom build command or output directory is needed. Remove legacy project overrides pointing to the nonexistent `index.js`.

Set `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `JWT_SECRET` in the Vercel **Production** environment, then redeploy: existing deployments do not receive later variable edits. `SUPABASE_URL` must be an HTTP(S) project URL. Do not substitute a browser publishable key for the backend service-role key.

- `GET /health`: process liveness, HTTP 200, without database calls.
- `GET /` and `GET /api/health`: startup/configuration status, HTTP 200 when initialized and HTTP 503 otherwise. These do **not** prove database connectivity, credentials, migrations, or service availability; `database` is explicitly `not_checked`.
- `GET /favicon.ico`: HTTP 204; a browser icon request does not invoke a database operation.
- An unconfigured API returns a generic HTTP 503; details appear under `KidRide API initialization failed` in Vercel Runtime Logs. Missing variables are identified by name only, never by value.

For `FUNCTION_INVOCATION_FAILED`, inspect the actual runtime exception for that deployment/request, not just the request summary. Check missing environment variables, invalid project URL, Node version, and project entry-point overrides. A successful build alone does not establish a working invocation.

This entry point uses authenticated REST polling and foreground location writes on Vercel; Socket.IO is attached only by `npm start` on a persistent Node host. Vercel now supports WebSocket endpoints, but enabling them here would require a server export, WebSocket-only Socket.IO transport, reconnection handling, and shared room state across instances (see https://vercel.com/docs/functions/websockets). Production setup still requires the database migration and credentials documented above.
