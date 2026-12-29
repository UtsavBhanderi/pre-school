# Single-school production launch runbook

This runbook is for deploying one preschool on one school-wide dataset. The SaaS and multi-school phase remains disabled. Do not expose organization signup, branch switching or tenant registration for this release.

## Current repository verification

The current `main` branch has automated coverage for the frontend build, backend syntax and unit tests, MongoDB-backed single-school integration tests, and browser smoke tests. The current dependency lockfiles report zero npm audit findings. Browser tests cover key administrator, teacher and parent journeys at 320px, 360px, 390px and 430px, and the report-card test checks a maximum of ten subjects on one A4 page per student.

Passing CI is not a production deployment or a live-school acceptance test. Complete the deployment and acceptance gates below against the actual hosting and school environment.

## 1. Hosting layout

Deploy two services:

- **Frontend:** build the Vite application with `npm ci` and `npm run build`, then serve the generated static assets from the approved HTTPS frontend origin.
- **Backend:** run the Express API as a persistent Node.js service with `NODE_ENV=production`, `PORT` and the production environment settings below. Use Node.js 22 or newer (Node.js 24 is recommended).

The frontend and API may be hosted separately. Configure the frontend's `VITE_API_BASE_URL` to the public API origin. Configure the backend CORS/public URL variables to the exact frontend and API origins.

The API security headers in `backend/middleware/requestSecurity.js` apply to Express API responses. They do not configure the static frontend host's Content Security Policy or HTTPS settings; configure those separately at the frontend host/CDN.

Browser sign-in uses an `HttpOnly` session cookie and CSRF protection; the frontend and API must use credentialed requests. Existing browser users must sign in once after the cookie-session release because the previous local-storage bearer token is discarded. See `API_SECURITY.md` for the cookie and CSRF behavior.

## 2. Production environment

Copy `backend/.env.example` into the backend secret manager/environment configuration. Do not commit production credentials or paste credential-bearing connection strings into tickets, logs or chat.

Set and verify:

| Variable | Production requirement |
| --- | --- |
| `NODE_ENV` | `production` |
| `PORT` | Port assigned by the backend host |
| `MONGO_URI` | Dedicated preschool database on a supported MongoDB deployment |
| `JWT_SECRET` | Unique, non-placeholder random secret, at least 32 characters |
| `PRIVATE_MEDIA_SECRET` | Different unique random secret, at least 32 characters |
| `FRONTEND_ORIGIN` | Exact HTTPS browser origins, comma-separated; no wildcard |
| `SESSION_COOKIE_SAME_SITE` | Optional; defaults to `lax` for same-site frontend/API hosting. Use `none` only when frontend and API are genuinely cross-site; production cookies remain `Secure`. |
| `FRONTEND_URL` | Canonical HTTPS frontend origin, with no path |
| `API_PUBLIC_URL` | Canonical HTTPS API origin, with no path |
| `SCHOOL_TIME_ZONE` | School's IANA timezone; use `Asia/Kolkata` for an Indian school |
| `SINGLE_SCHOOL_NAME` | Actual school name used for the family access URL/branding |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | SMTP service and port with TLS settings confirmed |
| `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM` | Working sender credentials and valid from-address |
| `TRUST_PROXY_HOPS` | Exact trusted reverse-proxy hop count; default is `0`, do not guess |

The startup validator rejects missing/placeholder secrets, reusing the JWT and media secrets, wildcard CORS, non-HTTPS public origins, localhost MongoDB endpoints and missing SMTP configuration in production.

The initial administrator can be created with `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD` set together. Use a 12–128 character password. Remove all three bootstrap values from the service configuration immediately after the administrator is created. Never keep a bootstrap password permanently configured.

Parent access in this release matches a child's GR/admission number (or registered parent email) and the mobile number saved in the school record. It does not prove current possession of the phone and does not use SMS OTP. The school must understand and accept this sign-in model before sharing the family portal link.

## 3. Database and network

- Use a dedicated database for this preschool. Do not point the production service at an integration-test, staging or shared unrelated database.
- Restrict database network access to the backend service and approved operators. Use a database account with only the privileges required by the application.
- Keep credentials in the hosting provider's secret store. Do not expose `MONGO_URI` to the browser.
- Confirm the database deployment supports the MongoDB version range supported by the installed Mongoose 9 / MongoDB Node.js Driver 7.9 dependency line.
- Use a MongoDB replica set or sharded cluster, not a standalone server. Student deletion uses multi-document transactions so the student record and an unpaid fee schedule cannot be partially deleted; the integration suite also runs against a replica set.
- Keep a separate staging database/deployment for restore rehearsals and release testing.

The backend exposes `GET /api/health` for process liveness and `GET /api/ready` for database readiness. Configure the hosting platform/load balancer to route traffic only when `/api/ready` returns HTTP 200.

## 4. TLS, proxy and request limits

- Terminate TLS at the approved load balancer/CDN/reverse proxy and redirect browser traffic to HTTPS.
- Set `TRUST_PROXY_HOPS` to the exact number of trusted proxy hops. The default `0` is safest for direct connections. An incorrect value can make client IPs spoofable or rate-limit every user behind a shared proxy.
- Production login, account registration, password recovery, parent access, uploads and notification-administration limits use atomic counters in the shared MongoDB database. Counter keys are HMAC-derived with the server JWT secret; raw user, IP and family identifiers are not written to the counter collection. A MongoDB TTL index removes expired buckets. Local development retains bounded in-memory counters. Configure additional **edge** limits at the CDN, WAF or API gateway as defense in depth.
- Test allowed CORS origins and rate limits from more than one external network and, when multiple backend replicas are deployed, confirm a limit reached through one replica is enforced by the others.
- Configure the frontend host's CSP/security headers independently of the API headers.

## 5. Persistent files and media

The backend writes files beneath `backend/uploads/` and private student documents beneath `backend/private-files/student-documents/`. Mount these paths on persistent storage that survives application redeploys and container replacement. Do not serve the uploads directory as an unrestricted public static directory; use the application's authorized media routes.

The database and private student-document archives are created by `backend/ops/mongo-backup.sh`. General uploaded media (gallery images, school PDFs, learning files and videos) is covered by the separate `backend/ops/uploads-backup.sh` and `backend/ops/uploads-restore-to-staging.sh` helpers. Mount `backend/uploads/` and `backend/private-files/student-documents/` on persistent storage, run both encrypted backup workflows on a defined schedule, copy all matching artifacts off-host, and rehearse restoring both into separate staging destinations. A database-only backup is not a complete school recovery.

## 6. Backup and restore

Follow [MongoDB backup and restore rehearsal](MONGO_BACKUP_RESTORE.md):

- Create encrypted database and private-document backups on a defined schedule.
- Copy the matching archives and metadata to approved off-host encrypted storage.
- Store the age private identity separately in an access-controlled recovery vault.
- Back up and rehearse restoring `backend/uploads/` using the host's approved persistent-volume/file-backup process.
- Restore only to a separate staging deployment and a database named `restore_test_*`.
- Record the operator, change ticket, backup timestamp, checksums, restore duration, verification result and follow-up actions.
- Agree a retention policy and recovery time/recovery point objectives.

A successful backup command does not prove a complete disaster-recovery plan. A restore rehearsal must include the database, private student documents, general uploaded media, and a restricted staging application check.

## 7. First-school acceptance checklist

Before opening the system to staff or families, a school administrator should complete these checks using the real production configuration and synthetic/test accounts first:

- [ ] HTTPS frontend and API domains resolve correctly; certificate renewal is configured.
- [ ] `/api/health` and `/api/ready` behave correctly during both normal operation and a database outage.
- [ ] Administrator can sign in, change credentials and manage staff/student records.
- [ ] Teacher accounts are created by the administrator, are linked to the correct teacher profile/class, and cannot access another class.
- [ ] Attendance, daily work reports, homework, notices and calendar events work for the intended class/audience.
- [ ] Fee setup, payment recording, receipt history, balances and collection reports reconcile with school records.
- [ ] Report cards preserve saved marks, show all configured subjects and print one A4 page per student with no blank trailing page.
- [ ] Parent sign-in works only for a matching student identifier and registered parent mobile; each family sees only its linked children.
- [ ] Parent reports remain hidden until an administrator publishes them and disappear from the parent portal when unpublished.
- [ ] Upload, view, download and authorization checks work for each media type.
- [ ] Email delivery for password recovery has been tested end to end.
- [ ] Browser testing is complete at 320px, 360px, 390px and 430px; physical Android and iPhone checks have also been recorded.
- [ ] A real off-host database/private-document backup has been created and restored to staging.\n- [ ] A real off-host general uploads archive has been created and restored to a separate empty staging uploads directory.
- [ ] School owner/admin has reviewed access roles, parent sign-in limitations, fee totals, data retention and incident contacts.

## 8. Release boundaries

Do not enable SaaS registration, organization invitations or branch/tenant workflows in this single-school launch. Multi-tenant rollout requires its own data migration review, isolation/security review, media ownership review, backup/restore tests and explicit launch approval.

Do not mark production as accepted until the hosting operator and the school sign off on the external deployment, backup, restore and physical-device items above.
