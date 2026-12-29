# API security controls

This document describes the API-level defensive controls added to the preschool platform. These controls reduce common risks but do not replace a secure deployment, authorization checks, tenant isolation or monitoring.

## Response headers

The Express API applies the following headers to responses:

- \`X-Content-Type-Options: nosniff\` helps prevent MIME-type sniffing.
- \`X-Frame-Options: DENY\` blocks framing of API responses.
- \`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'\` makes API responses non-executable in a browser document.
- \`Referrer-Policy: no-referrer\` avoids sending URLs through the browser's Referer header.
- \`Cache-Control: no-store\` prevents browser/proxy caching of sensitive API responses.
- \`Permissions-Policy\` disables camera, microphone and geolocation access for the API origin.
- \`Cross-Origin-Opener-Policy: same-origin\` isolates browsing contexts.
- HSTS is sent only in production for a request marked HTTPS.

The frontend is deployed separately in some environments; these headers are for the Express API and do not configure the frontend host's CSP.

## Browser sessions and CSRF

Browser logins use the `preschool_session` cookie (`HttpOnly`, `Path=/`, one-hour lifetime, and `Secure` in production). The session JWT is not returned in browser-origin login JSON and is never stored in browser local storage. A separate CSRF token is returned by the authenticated `/api/auth/me` response and kept in frontend memory; unsafe cookie-authenticated requests must send it in `x-csrf-token`, matching the CSRF cookie. `GET`, `HEAD` and `OPTIONS` do not require the header. `/api/auth/logout` and successful password resets expire both cookies. Server-to-server clients may continue using `x-auth-token`; those requests do not use browser cookies.

Credentialed CORS is enabled only for the exact configured frontend origins. `SESSION_COOKIE_SAME_SITE` accepts `lax`, `strict` or `none` and defaults to `lax`. Prefer hosting the frontend and API on the same site. Use `none` only for a genuinely cross-site frontend/API deployment; production cookies remain `Secure`, and modern browsers may still apply third-party-cookie restrictions. After deploying this change, existing browser users must sign in again once because the previous local-storage token is discarded.

## Production startup validation

When `NODE_ENV=production`, the backend validates critical settings before connecting to MongoDB. Startup stops with configuration errors when the application has missing/weak placeholder JWT or media secrets, reuses the same secret for both purposes, allows wildcard or non-HTTPS frontend origins, uses loopback service URLs, omits the canonical public API/frontend origins, or lacks SMTP sender/credentials needed for password recovery and invitations.

The checked settings are:

- `MONGO_URI`: a MongoDB URI that does not point to localhost/loopback.
- `JWT_SECRET`: a non-placeholder secret at least 32 characters long.
- `PRIVATE_MEDIA_SECRET`: a different, non-placeholder secret at least 32 characters long.
- `FRONTEND_ORIGIN`: one or more explicit HTTPS origins, comma-separated, without wildcard CORS.
- `FRONTEND_URL` and `API_PUBLIC_URL`: canonical HTTPS origins.
- `SCHOOL_TIME_ZONE`: a valid IANA timezone used to determine the school day for parent summaries and daily teacher work reports; defaults to `Asia/Kolkata` when omitted.
- `SMTP_HOST`, `SMTP_PORT`, `EMAIL_USER`, `EMAIL_PASS` and a valid `EMAIL_FROM`.

The example values in `backend/.env.example` are for local development only. Replace every placeholder before deploying. This validation does not prove that the database is a replica set, that backups restore correctly, or that tenant data is safe to onboard.

Public SaaS registration also requires three independent flags: `ENABLE_SAAS_REGISTRATION=true`, `SAAS_TENANT_DATA_READY=true`, and `SAAS_LAUNCH_APPROVED=true`. The final approval flag must remain false until the reviewed migration, tenant isolation, private media, backup/restore and school acceptance gates are signed off.

## Health and readiness checks

- `GET /api/health` is a process liveness endpoint. It confirms the Express process can answer HTTP requests; it does not confirm database availability.
- `GET /api/ready` is a database readiness endpoint. It returns HTTP 200 only when the Mongoose connection is established and HTTP 503 while MongoDB is disconnected or connecting.
- Configure production load balancers and orchestrators to use `/api/ready` for traffic readiness and `/api/health` only for process liveness.

## Public endpoint request limits

The process includes bounded fixed-window limits for sensitive unauthenticated endpoints:

| Endpoint group | Limit | Window |
| --- | ---: | --- |
| Sign-in | 10 requests | 15 minutes |
| Legacy account creation endpoint | 20 requests | 15 minutes |
| Password reset request and completion | 5 requests | 1 hour |
| Organization sign-up and verification flow | 8 requests | 1 hour |
| Public invitation inspection | 20 requests | 15 minutes |
| Public invitation acceptance | 8 requests | 15 minutes |

Responses use HTTP 429 and include \`Retry-After\` plus the \`RateLimit-*\` headers when a limit is reached. Buckets expire automatically and the in-process table is bounded; under table-capacity pressure, new client keys are rejected temporarily rather than evicting another client's active limit.

### Deployment requirements for rate limits

**The built-in limiter is process-local.** It helps stop repeated attempts against one running API process, but it is not a shared counter across replicas and can be reset by a process restart. Put equivalent or stricter distributed limits at the CDN, WAF, reverse proxy or API gateway before public production traffic.

The limiter uses Express's resolved \`req.ip\`. By default \`TRUST_PROXY_HOPS=0\`, so Express does not trust forwarded client-IP headers. If the API is behind a reverse proxy, configure \`TRUST_PROXY_HOPS\` to the exact number of trusted proxy hops in that deployment. Do not set it by guess or trust arbitrary client-supplied forwarding headers; an incorrect proxy setting can cause users to share a rate-limit bucket or allow spoofed IPs.

Test this configuration after deployment by checking server logs and API requests from at least two client networks. Keep secrets and personal information out of logs and never log invitation/password-reset tokens.

## Controls still required

- Distributed rate limiting at the infrastructure edge.
- Alerting on repeated authentication failures, invalid invitation tokens, and rate-limit spikes.
- Staging tests for the exact TLS termination, reverse-proxy hop count and CORS origins.
- Review that every route checks role, organization and branch scope server-side; rate limiting is not authorization.
- A tested account/session revocation path, an incident response process, backup restore drills, and access reviews.
