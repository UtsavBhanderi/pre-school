---
title: "Pre-School Management System"
subtitle: "Project Features and Technical Overview"
author: "Project Documentation"
date: "20 December 2026"
output:
  html_document:
    toc: true
    toc_depth: 3
    number_sections: true
    theme: readable
---

# Project Overview

The Pre-School Management System is a web-based administrative application intended to centralize day-to-day preschool operations. The repository contains a React frontend and a Node.js/Express backend backed by MongoDB. The application provides separate administration and teacher workflows for maintaining student and staff records, recording attendance, tracking fees, preparing academic reports, maintaining a school calendar, and managing learning resources.

This document describes functionality visible in the current source code. It is a feature inventory, not a claim that every workflow has been end-to-end tested in a production environment.

# Key Features

## 1. Sign-in, Authentication, and Role-Based Workspaces

- The active release is for one preschool and one school-wide dataset.
- The first administrator is created using the one-time bootstrap settings. Administrators create teacher login accounts from **User access**, linking each login to the correct teacher profile and class.
- Teachers sign in with their email and password. Teacher invitations, email verification and OTP activation are not part of this release.
- Parents do not register or need an invitation. They use the shared parent portal link and sign in with a child's GR/admission number (or the saved parent email) plus the parent mobile number stored in the student record.
- Passwords are hashed with bcrypt. Authenticated API requests use short-lived JWTs, and account status/password changes can revoke earlier sessions.
- The frontend provides separate administrator, teacher and parent workspaces. Server-side authentication, role checks, teacher class scoping and linked-child checks protect the corresponding API operations.
- Password recovery uses the configured SMTP service. Keep SMTP credentials and all application secrets in the backend environment or hosting secret manager.

**Release boundary:** Organization registration, branch switching, SaaS invitations and multi-school workspaces are intentionally unavailable. Do not enable parked SaaS routes or migrate tenant records as part of the single-school release.

## 2. Student Registration and Student Records

The student-registration module supports creating, viewing, editing, filtering, and deleting student records.

The registration form and student model include fields for:

- Student name, gender, date of birth, blood group, religion, caste, nationality, mother tongue, and address.
- Class/standard, admission batch year, and generated GR/student number.
- Student, mother, and father photographs.
- Parent/guardian contact details, email, occupation, education, designation, and other family information.
- Previous-school information and sibling details.
- Student-related notes, including a field for a student problem or special concern.

Additional workflow features include:

- Automatic generation of a student number using the admission year's two-digit suffix, initials, and a sequence number.
- Automatic setting of the admission batch year for a new student.
- Class, name, phone-number, and GR-number filters.
- Multi-select and select-all interactions for filtered student rows.
- Excel export functionality for student data.
- A student profile view that brings together the student's record, fee information, payment history, and report-card data.
- Student photographs are uploaded to backend media storage and delivered through authorized media routes.

## 3. Teacher Registration and Staff Records

The teacher-registration module provides record creation, listing, editing, and deletion for teachers. The teacher form supports personal and contact information, class/standard-related information, and photo uploads, including a teacher photo and parent photographs where supplied by the form.

Teacher records can be listed and filtered in the frontend. The backend uses a dedicated Teacher model and protected media handling for teacher images.

## 4. Attendance Management

Attendance is managed through separate entry and review screens.

- Attendance can be entered for a selected date and class/standard.
- Students in the selected class are loaded from the student database.
- Each student can be marked present or absent.
- A reason is required when a student is marked absent; the frontend validates this before submission and the API repeats the check.
- Attendance is saved as a dated record containing each student's status and, where relevant, absence reason.
- Attendance records can be reviewed with filters for date, class/standard, student name, GR number, and attendance status.
- A student's status and absence reason can be edited on an existing attendance record.
- Present/absent totals are calculated for the displayed data.
- Student-specific attendance records can also be retrieved through the backend.

## 5. Fee Management and Collection Overview

The fee-management screen supports fee records, payment entries, and administrative updates.

- Fee records include student details, class/standard, batch year, standard fee, amount paid, discount, remaining balance, and a list of payment details.
- A payment entry stores an amount and date/time information.
- Fee records can be created, edited, and deleted.
- The standard fee can be populated from a class-based fee table in the frontend.
- A collection overview displays aggregate totals and standard-wise summaries.
- Collection data can be examined by date, with student-level details shown from the summary.
- Backend endpoints calculate fee collection aggregates, including date-based and monthly collection summaries.
- The fee update code contains an email-notification workflow that uses environment-based Gmail credentials and an HTML template.

**Financial-history controls:** The class fee schedule has one backend source of truth in `backend/config/standardFees.js`. Student fee initialization and the fee form's standard-fee endpoint use that schedule. Payment entries are validated server-side, existing receipts cannot be edited or removed through normal fee updates, and paid fee records cannot be deleted. The application does not send SMS notifications; do not assume SMS delivery is available.

## 6. Academic Reports, Marks, and Report Cards

The academic-report module allows administrators to create and maintain report definitions for a particular standard.

- A report can have a name, standard, and maximum-marks/description value.
- When a report is created, the backend associates it with students of the selected standard.
- The student report screen loads students and the subjects configured for their standard.
- Marks and assessment dates can be entered for each subject and saved against the selected student and report.
- The backend stores subject-level marks and computes total marks, percentage, and grade.
- Saved marks can be retrieved for editing and displayed in a report-card layout.
- A print view is available for report cards and can be used with the browser's print/save-to-PDF functionality.
- Report/student data can be exported to Excel.

## 7. Subject Configuration

Administrators configure the subject list for each class before marks are entered. The API, Mongoose model and admin form enforce **1 to 10 subjects per class** so report cards stay within the supported one-page A4 print layout. Once marks have been saved, the subject list is locked to preserve historical report data.

## 8. School Calendar and Events

The calendar screen uses FullCalendar with day-grid, time-grid, and interaction support.

- Administrators can create, edit and delete events, including title, description, date/time, location and all-day settings.
- Administrators can choose the intended audience and target selected classes/standards.
- Administrators can see and manage the full school calendar.
- Teachers and parents receive only the events intended for their role and class/family scope.

## 9. Student and Teacher Birthday Lists

Dedicated student and teacher birthday screens are included in the application. The backend exposes birthday-list endpoints for both student and teacher records, allowing the frontend to retrieve records used by these screens.

## 10. PDF Learning Resources

The PDF administration screen manages learning documents.

- A PDF/resource can be represented by an external URL or an uploaded file.
- Resource metadata includes title, standard, subject, and chapter.
- Existing resources can be listed, filtered, edited, and deleted.
- Uploaded documents are stored in backend media storage and delivered through authorized media routes.

## 11. Video Learning Resources

The video administration screen follows a similar resource-management workflow.

- Videos can be linked through a URL or uploaded as files.
- Metadata includes title, standard, subject, and chapter.
- The listing supports filtering by title, standard, subject, and chapter.
- Video records can be created, edited, and deleted.
- Uploaded video files are stored in backend media storage and delivered through authorized media routes.

## 12. Photo Gallery Management

The gallery dashboard supports management of school photos.

- Administrators can upload a photo with a title, description, and sequence value.
- Photo records can be viewed, edited, and deleted.
- The gallery controller sorts photos by sequence.
- The backend provides an endpoint to update an individual photo's sequence, supporting ordering of gallery items.
- Uploaded gallery images are stored in backend media storage and delivered through authorized media routes.

## 13. Unified Notifications and Delivery Tracking

The application provides a shared notification inbox in administrator, teacher and parent workspaces.

- The inbox displays recent notifications with unread counts, read/unread state, archive/dismiss actions and safe links back to the relevant portal screen.
- Notifications are generated for school notices and messages, homework assignments and responses, polls, parent complaints and school replies, attendance absences, fee payments, report-card publication, calendar event changes/cancellations and teacher daily-work submissions.
- Recipient resolution is performed on the backend. Parent notifications are limited to active children linked to the authenticated parent account and selected class; teacher alerts follow assigned-class links; administrator-only alerts remain with school administrators.
- Each user has an email preference. Email deliveries are queued persistently, tracked by status, retried with bounded backoff and rechecked against the latest email preference before sending.
- Administrators can inspect recent email delivery attempts and retry eligible failures. Email addresses are masked in the delivery-history screen.
- An administrator can send a test email to the administrator account to verify SMTP without enabling automatic notification emails.
- Permission-based browser desktop alerts are shown while the portal is running in a supported browser. They are not background Web Push delivery after the browser/device is closed.
- WhatsApp and SMS gateways are not integrated in this release. They require a school-selected provider account, credentials and applicable sender/template approvals.

The backend email worker starts with the application and processes the persistent queue. Keep NOTIFICATION_EMAIL_ENABLED=false until SMTP has been verified. Set it to true only after the school approves automatic email delivery. Each user can opt out of email without disabling their in-app inbox.
## 14. Teacher Daily Work Reports

Teachers can submit daily work reports through the teacher dashboard.

A teacher submits the daily report from the teacher workspace with time-in, time-out, subject/activity, assigned class, student count and a written description of the day's work. The backend assigns the school-local date from `SCHOOL_TIME_ZONE`. Teachers can view their own submissions; administrators can review the school's reports and filter them by date, teacher, class and activity. This single-school workflow does not use branch selection or the separate organization-workspace approval process.

## 15. Student Profile Documents

The backend includes a document-generation route for producing a DOCX report for a selected student and report. This connects student/report data with a downloadable document workflow. The frontend also contains a DOCX template file in its public assets.

## 16. Administration Dashboard and Navigation

The administration layout provides navigation to the major operational modules, including:

- Fee overview and fee management.
- Attendance overview and attendance entry.
- Student and teacher registration.
- Student and teacher birthdays.
- Calendar/events.
- PDF and video resources.
- Gallery management.
- Report creation, student marks, and report cards.
- Teacher work reports.
- User administration.

The teacher dashboard provides the daily-work-report workflow. Protected frontend routes redirect users without a valid session or the required role to the login page.

# Technical Architecture

## Frontend

The frontend is a single-page application built with React 18 and Vite.

Key libraries visible in the frontend package include:

- React Router for page navigation and protected routes.
- Axios for HTTP requests to the backend.
- Bootstrap 5 and React-Bootstrap for responsive UI and modal/form elements.
- FullCalendar for school events.
- React Icons for interface icons.
- SheetJS (xlsx) and FileSaver for spreadsheet/export workflows.
- Docxtemplater and PizZip for working with Word document templates.

## Backend

The backend uses Node.js with Express. It exposes REST-style routes and uses Mongoose to read and write MongoDB records.

Key backend libraries and mechanisms include:

- Mongoose models for application data.
- JWT authentication and bcrypt password hashing.
- Multer for photo, PDF, and video uploads.
- Authorized media routes for private student documents, gallery photos, PDFs and videos; the uploads directory must not be exposed as an unrestricted public static folder.
- Nodemailer for email sending.
- Puppeteer-based browser automation code for an SMS helper.
- A DOCX document-generation module.

## Main Data Models

| Model | Purpose |
|---|---|
| Student | Student identity, contact/family data, photographs, standard, and marks |
| Teacher | Teacher/staff details and photographs |
| User | Login credentials and user role |
| Fee | Standard fee, paid amount, discount, remaining balance, and payment history |
| Attendance | Date-wise attendance and student status/reason |
| ReportCard | Report definition and associated students |
| Subject | Subjects associated with a standard |
| Calendar | Calendar events |
| Photo | Gallery photo metadata and display sequence |
| Video | Video metadata and uploaded-file/external-URL details |
| Pdf | PDF/learning-resource metadata and uploaded-file/external-URL details |
| DailyWorkReport | Teacher's time-in/time-out and daily-work details |
| Sequence | Year-wise sequence used when generating student numbers |

# Typical Workflows

## Student admission

1. An administrator opens student registration.
2. Student, family, class, and photograph details are entered.
3. The backend generates a student number and batch year and stores the student record.
4. The student model's save hook attempts to initialize a corresponding fee record.

## Daily attendance

1. An administrator selects a date and standard.
2. The student list for that standard is loaded.
3. Students are marked present or absent; an absence reason must be supplied.
4. The attendance record is saved and can later be filtered or corrected.

## Assessment and report cards

1. An administrator creates a report for a standard.
2. Subject rows are loaded for that class.
3. Marks and assessment dates are entered and saved for individual students.
4. Totals, percentages, and grades are stored and shown in the report-card view, which can be printed or exported.

## Fee collection review

1. Fee records and payment details are maintained.
2. The overview aggregates amounts by standard/time period.
3. Administrators can inspect date-specific collections and student-level details.

# Configuration and Production Readiness

The codebase now has a single-school configuration path, centralized API URL configuration, server-side authentication and authorization, shared fee-schedule logic, protected media delivery, input validation and a regression-test suite. GitHub Actions checks backend syntax and unit tests, single-school MongoDB integration workflows, frontend dependency advisories and production builds, plus Playwright browser smoke tests.

The following are **deployment and school-acceptance tasks**, not items that can be verified from the repository alone:

1. **Environment and domains:** Set `VITE_API_BASE_URL` where the frontend and API use separate origins. Configure the production HTTPS origins, MongoDB URI, unique JWT/media secrets, school name and school timezone.
2. **Proxy and rate limits:** Set the exact trusted reverse-proxy hop count and configure distributed login/parent-access rate limits at the CDN, WAF or API gateway. The in-process limiter is not shared across multiple backend replicas.
3. **Email:** Configure SMTP and test password-recovery email delivery with a real mailbox.
4. **Persistent storage:** Mount the uploads and private student-document directories on persistent storage. Test authorized upload, view and download operations after a deployment restart.
5. **Backup and restore:** Create off-host database, private-document and general-upload backups, then rehearse restoring them into an isolated staging environment.
6. **School acceptance:** Verify fees, payment history, receipts, report cards, parent linking, calendar audiences and role access against synthetic school records before importing live data.
7. **Mobile devices:** Run the browser suite at its supported phone widths and complete real Android/iPhone device checks. Automated viewport checks do not replace physical-device testing.
8. **Parent sign-in limitation:** Parent activation matches the GR/admission number (or saved parent email) and stored parent mobile number. It does not prove current possession of that phone because this release does not send SMS OTP codes. The school must accept that limitation before sharing the parent link.
9. **Release boundary:** Keep SaaS registration, organization invitations and branch/tenant workflows disabled in this single-school release.

# Project Scope Summary

The current release is a **single-preschool management application** covering student and teacher records, attendance, fee tracking, assessment/report cards, calendar events, birthdays, learning resources, gallery content, teacher work reports and family communication. The React frontend provides separate administrator, teacher and parent workspaces; the Express/MongoDB backend enforces access rules and stores school data.

Production readiness still depends on deployment configuration, email delivery, persistent media storage, tested backups/restores, physical-device checks and the school's acceptance of the documented parent sign-in model. Multi-tenant SaaS remains a separate future phase.
