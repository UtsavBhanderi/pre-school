# Preschool Management System

A single-preschool management application built with React, Vite, Bootstrap, Node.js, Express and MongoDB.

This release is deliberately for **one preschool using one school-wide dataset**. It does not expose organization signup, branch switching, staff/parent invitations or multi-school SaaS workspaces. Those capabilities are a later product phase and must not be enabled in this release.

## What the school can manage

- Administrator and teacher accounts, with role-based access.
- Student admission records, parent contacts and student photos.
- Daily attendance and attendance history.
- Fee records, payments, discounts, collection summaries and receipts.
- Teacher records and teacher work reports.
- Subjects, assessments, report cards and printable student reports.
- School calendar, events, holidays and birthdays.
- Worksheets, PDFs, learning videos and school photo gallery.
- School notices and family engagement: homework, parent messages/complaints and polls.
- A unified notification inbox for administrators, teachers and parents, including unread counts, read/archive controls and class-scoped alerts for notices, messages, homework, polls, absences, fee payments, report cards, calendar updates and teacher work reports.
- Optional notification emails through the configured SMTP server, with per-account email preferences, retryable delivery records and an administrator delivery report. Browser desktop alerts are permission-based and work while the school portal is running.
- A mobile-friendly parent portal showing only children linked to the authenticated family account.

Parents do not register or need an invitation. They use the school's one shared parent portal link and sign in with the child's GR/admission number (or registered parent email) plus the mobile number saved in the school record. Teachers are added manually by the administrator and sign in with their email and password.

## Technology requirements

- Node.js 22 or newer (Node.js 24 recommended)
- npm
- MongoDB
- A modern browser

## Local setup

### 1. Configure and start the backend

```bash
cd backend
npm ci
```

Copy `.env.example` to `.env` and set:

- `MONGO_URI`: MongoDB connection string for this preschool's database.
- `JWT_SECRET`: a strong, private random secret.
- `SINGLE_SCHOOL_NAME`: the name shown on the parent portal.
- `SCHOOL_TIME_ZONE`: IANA timezone used for school-day reporting (default `Asia/Kolkata`).
- `FRONTEND_ORIGIN`: allowed frontend origin.
- `FRONTEND_URL`: public frontend origin used to generate the parent portal link.
- `API_PUBLIC_URL`: canonical public API origin for signed private media links.
- `NOTIFICATION_EMAIL_ENABLED`: keep `false` until SMTP is verified with the administrator test-email action; set `true` only when the school is ready to send automatic notification emails.
- `PRIVATE_MEDIA_SECRET`: a separate strong random secret for short-lived private media links.

Set `BOOTSTRAP_ADMIN_USERNAME`, `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD` together before the first start to create the first administrator. Use a 12–128 character password. The bootstrap step skips account creation if an administrator already exists; remove these bootstrap values after the initial setup.

Password recovery email requires SMTP configuration in production: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `EMAIL_USER`, `EMAIL_PASS` and `EMAIL_FROM`. Verify SMTP from the administrator's **Email delivery status** page before setting `NOTIFICATION_EMAIL_ENABLED=true`. WhatsApp and SMS delivery are not connected in this release; they require a school-selected provider account, credentials, and any required sender/template approvals. Organization verification and invitation emails are not part of this release.

Start the API:

```bash
npm start
```

The liveness endpoint is `http://localhost:5000/api/health`. The readiness endpoint is `http://localhost:5000/api/ready`; it returns HTTP 200 only while MongoDB is connected and all five upload folders plus the private document volume are writable. It does not create missing production mount points. Use `/api/ready` for load-balancer readiness checks.

### 2. Configure and start the frontend

Open another terminal:

```bash
cd frontend
npm ci
```

Copy `.env.example` to `.env.local` and set `VITE_API_BASE_URL=http://localhost:5000` when the API runs separately.

Start Vite:

```bash
npm run dev
```

### 3. First school setup

1. Sign in using the administrator account.
2. Add the school's student records and class/standard information.
3. Add teacher profiles and create teacher login accounts from **User access**.
4. Review the school fee structure and record payments against the correct student.
5. Share the parent portal link from **User access**. The same link is used by every family; parent accounts are created automatically after the GR/email and registered mobile match the school record.
6. Publish notices, homework and polls from the school communication screens.

The parent access link is generated from `SINGLE_SCHOOL_NAME` and `FRONTEND_URL`. Read [the single-school parent portal guide](docs/SINGLE_SCHOOL_PARENT_PORTAL.md) for the exact matching fields and account-management behavior.

## Persistent uploads and disaster recovery

Production uploads must live on durable storage that survives an application restart, redeploy or instance replacement. Configure two absolute, separate mount paths:

- `UPLOAD_STORAGE_ROOT`: persistent volume for student/teacher photos, gallery images, PDFs and videos.
- `PRIVATE_DOCUMENT_STORAGE_ROOT`: a separate private persistent volume for student documents. Do not place it inside the regular uploads volume or expose it through a web server.

The API uses UUID filenames, checks file signatures, enforces per-account upload limits, stores uploaded files with owner-only permissions, keeps student documents outside the regular upload root and checks all six storage directories for write access. `/api/ready` reports storage readiness without disclosing the absolute paths. Run one backend instance with both volumes attached, or mount the same shared volumes at the same paths in every replica; separate local disks on different replicas are not safe for private media. A writable directory alone does not prove that a hosting provider mounted persistent storage: verify the actual volume attachment in the hosting control panel before opening the school portal.

### Move existing uploads to the persistent volumes

For an installation that already has files in the local `backend/uploads` and `backend/private-files/student-documents` folders:

1. Back up MongoDB and both local folders first.
2. Provision and mount both durable target volumes, then set `UPLOAD_STORAGE_ROOT` and `PRIVATE_DOCUMENT_STORAGE_ROOT` in `backend/.env`.
3. Confirm both target directories exist and are writable before starting the production API.
4. With the API stopped for a consistent copy, run:

```bash
cd backend
STORAGE_MIGRATION_CONFIRM=YES npm run storage:migrate
```

The command reads the configured backend `.env`, copies missing files only, skips symlinks, does not overwrite files already at the target, and never deletes the originals. Review the rsync output and verify file counts/checksums before starting the API with the new roots. Keep the originals until production photos and document downloads have been tested and the new volumes have been backed up.

### Encrypted backup and restore

Install MongoDB Database Tools 100.3 or newer (`mongodump` / `mongorestore` with `--config` support), `age`, `tar`, `rsync` and `sha256sum` on the backup host. Generate an age key pair once:

```bash
age-keygen -o preschool-backup-identity.txt
age-keygen -y preschool-backup-identity.txt
```

Keep the identity file in an offline/secrets vault; configure only its public recipient as `BACKUP_AGE_RECIPIENT` on the scheduled backup host. Set `MONGO_URI`, both storage roots, and optionally `BACKUP_OUTPUT_DIR` and `BACKUP_RETENTION_DAYS`. Run:

```bash
cd backend
BACKUP_QUIESCED=YES npm run backup:production
```

The script creates an encrypted archive containing a MongoDB dump and both file volumes, then writes a SHA-256 checksum. `BACKUP_QUIESCED=YES` is an operator acknowledgement only; it does not pause the API or take a snapshot. Stop school writes for the backup window or use a consistent database/filesystem snapshot before setting that flag. Copy the encrypted backup off-host (for example to a separately secured object-storage bucket) and configure a daily schedule with your hosting platform or system scheduler. Keep the age identity separate from the backup destination.

### Staging-only restore rehearsal

Before relying on the combined production backup, rehearse the older, independently validated staging restore tools. These scripts create a **different backup format** from `npm run backup:production`; use the matching `backend/ops` backup scripts and their corresponding staging restore scripts together.

With writes paused for one consistent window, set the backup environment from the backend secrets/configuration and run:

```bash
cd backend
export BACKUP_DIR=/secure/off-host/pre-school-rehearsal
export BACKUP_SOURCE_LABEL=production-restore-rehearsal
export BACKUP_AGE_RECIPIENT=age1...
export UPLOADS_DIR="$UPLOAD_STORAGE_ROOT"
export PRIVATE_DOCUMENTS_DIR="$PRIVATE_DOCUMENT_STORAGE_ROOT"
bash ops/mongo-backup.sh
bash ops/uploads-backup.sh
```

The MongoDB backup creates a database archive, a separately encrypted student-documents archive and metadata. The uploads backup creates an encrypted uploads archive and matching metadata. Keep all matching artifacts together and copy them off-host. Do not run the two backup commands while school writes are active between them.

Restore to **dedicated staging resources only**. Use an isolated MongoDB deployment with a database name beginning `restore_test_`, an empty private-document directory and an empty uploads directory. The MongoDB staging script also checks that the destination endpoint differs from the source fingerprint, requires an approver and change-ticket reference, and runs `verify-restore.js` after restoring. Example:

```bash
cd backend
export BACKUP_AGE_IDENTITY_FILE=/secure/keys/preschool-backup-identity.txt
export RESTORE_TARGET_ENV=staging
export RESTORE_APPROVED_BY="School IT operator"
export RESTORE_CHANGE_TICKET="DR-REHEARSAL-001"
export MONGO_RESTORE_TARGET_URI='mongodb+srv://staging-host/restore_test_preschool'
export RESTORE_CONFIRM_TARGET_DATABASE=restore_test_preschool
export RESTORE_PRIVATE_DOCUMENTS_DIR=/srv/staging/private-documents
bash ops/mongo-restore-to-staging.sh /secure/off-host/pre-school-rehearsal/preschool-YYYYMMDDTHHMMSSZ.archive.gz.age

export RESTORE_UPLOADS_DIR=/srv/staging/uploads
bash ops/uploads-restore-to-staging.sh /secure/off-host/pre-school-rehearsal/uploads-YYYYMMDDTHHMMSSZ.tar.gz.age
```

Use the exact database archive filename produced by `mongo-backup.sh`. Keep `RESTORE_PRIVATE_DOCUMENTS_DIR` and `RESTORE_UPLOADS_DIR` empty and outside live storage. The staging scripts reject non-staging targets and are not a production restore command. The combined `restore:production` command above is a separate, explicitly destructive procedure and must be rehearsed against a non-production deployment first.

A full restore is destructive to the selected database and replaces both file volumes. Use a dedicated maintenance window and verify that `MONGO_URI` points at the intended target before running it:

```bash
cd backend
BACKUP_FILE=/secure/backups/pre-school-YYYYMMDDTHHMMSSZ.tar.gz.age \
BACKUP_AGE_IDENTITY_FILE=/secure/keys/preschool-backup-identity.txt \
RESTORE_CONFIRM=YES RESTORE_DROP_DATABASE=YES \
npm run restore:production
```

The restore script requires explicit confirmation, drops the target database during MongoDB restore, restores both volumes, and refuses overlapping storage roots. After restoring, verify `/api/ready`, sign in as administrator, and test student/teacher photos, gallery images, private student-document downloads, PDFs, and videos. Rehearse this procedure on a non-production database before relying on it for live school records.

By default, the full restore script refuses to restore onto the same MongoDB endpoint recorded in the backup. This prevents accidentally dropping the live source database during a staging rehearsal. For an approved disaster-recovery operation where the original MongoDB deployment must be restored in place, the operator must supply both additional confirmations (the database name must match the backup manifest):

```bash
cd backend
RESTORE_ALLOW_SAME_SOURCE_ENDPOINT=YES \
RESTORE_SAME_SOURCE_ENDPOINT_CONFIRM="RESTORE SAME SOURCE DATABASE preschool" \
BACKUP_FILE=/secure/backups/pre-school-YYYYMMDDTHHMMSSZ.tar.gz.age \
BACKUP_AGE_IDENTITY_FILE=/secure/keys/preschool-backup-identity.txt \
RESTORE_CONFIRM=YES RESTORE_DROP_DATABASE=YES \
npm run restore:production
```

Replace `preschool` with the exact database name recorded in that backup. Never use the same-endpoint override for a staging rehearsal.

## Security and data handling

- Keep environment files, credentials, JWT secrets, mail passwords and real student data out of Git.
- Use HTTPS in production and restrict database network access to the backend.
- Keep private media links and their signing secret protected; do not expose the uploads directory as a public static folder.
- Authentication, readiness-probe and file-upload rate limits are enforced in the backend process. Profile, gallery, PDF, video and private-document uploads also enforce file-type signature checks, size limits and per-account quotas. These built-in limits reset on process restart; production deployments with multiple API replicas should enforce shared limits at the CDN, reverse proxy or API gateway.
- Back up both MongoDB data and uploaded files, and rehearse restores before relying on the system for school operations.
- Parent access matches the mobile number against the school record, but does not prove current possession of that phone. This release does not send SMS OTP codes.
- The runtime refuses mixed organization/branch data rather than attempting to combine it with the school-wide collections. Do not delete organization records to bypass this check; take a backup and arrange a reviewed data reconciliation first.

## Tests

From `backend/`:

```bash
npm test
npm run test:integration
```

The active integration command runs the single-school parent, teacher and engagement workflows. It uses disposable databases; never point it at live school data.

From `frontend/`:

```bash
npm run build
```

GitHub Actions also runs browser smoke tests for staff sign-in, the parent sign-in screen, the single-school family portal and mobile layout.

## Dependency security baseline

The backend uses patched Express 4, Mongoose 9 and the MongoDB Node.js Driver 7.9 line. The frontend uses patched Axios, React Router, Vite and cross-spawn releases, plus the vendor-distributed SheetJS package for spreadsheet exports. The current lockfiles report zero npm audit advisories in both the backend and frontend. CI checks the audit report on every push to `main` and blocks any high or critical findings.

## Current product boundary

The active app has one preschool, one shared school dataset and no branch or organization selector. SaaS and multi-tenant implementation files remain parked in the repository for a future, separately reviewed phase; they are not mounted by the current backend or exposed by the frontend.
