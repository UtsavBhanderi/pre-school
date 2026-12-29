'use strict';

const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const playwrightModule = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = require(playwrightModule);
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:4179';

let viteProcess;
let browser;

async function waitForServer() {
  const deadline = Date.now() + 45_000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (viteProcess?.exitCode !== null && viteProcess?.exitCode !== undefined) {
      throw new Error('Vite exited before it became ready (exit code ' + viteProcess.exitCode + ').');
    }
    try {
      const response = await fetch(BASE_URL + '/login');
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Frontend did not become ready at ' + BASE_URL + '. ' + (lastError?.message || ''));
}

before(async () => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  viteProcess = spawn(npm, ['run', 'dev', '--', '--host', '127.0.0.1', '--port', '4179', '--strictPort'], {
    cwd: process.cwd(),
    stdio: 'ignore',
    // Keep the mocked API same-site with the browser page so the tests
    // exercise the real SameSite=Lax HttpOnly session-cookie path.
    env: { ...process.env, BROWSER: 'none', VITE_API_BASE_URL: BASE_URL },
  });
  await waitForServer();
  browser = await chromium.launch({
    headless: true,
    args: process.platform === 'linux' ? ['--no-sandbox'] : [],
  });
});

after(async () => {
  if (browser) await browser.close();
  if (viteProcess && viteProcess.exitCode === null) {
    viteProcess.kill('SIGTERM');
    await Promise.race([
      once(viteProcess, 'exit').catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
    if (viteProcess.exitCode === null) viteProcess.kill('SIGKILL');
  }
});

async function mockSchoolApi(page, { rejectLogin = false, userRole = 'admin', requestObserver = null, seedTeacherMarks = {}, teacherAttendance = null } = {}) {
  const savedTeacherMarks = { ...seedTeacherMarks };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    requestObserver?.(request);
    const url = new URL(request.url());
    let status = 200;
    let body = {};
    const responseHeaders = {};

    if (url.pathname === '/api/auth/login' && request.method() === 'POST') {
      const credentials = request.postDataJSON();
      if (rejectLogin || credentials.email === 'wrong@school.com') {
        status = 401;
        body = { message: 'Invalid email or password.' };
      } else {
        responseHeaders['set-cookie'] = 'preschool_session=browser-smoke-token; Path=/; HttpOnly; SameSite=Lax';
        body = { authenticated: true };
      }
    } else if (url.pathname === '/api/auth/me' && request.method() === 'GET') {
      body = {
        csrfToken: 'browser-smoke-csrf',
        user: {
          id: 'browser-smoke-' + userRole,
          username: userRole === 'teacher' ? 'Demo Teacher' : 'Demo Admin',
          email: userRole === 'teacher' ? 'teacher@example.com' : 'admin@example.com',
          role: userRole,
          memberships: [],
        },
      };
    } else if (url.pathname === '/api/parent-access/config' && request.method() === 'GET') {
      body = {
        school: { name: 'Blooming Buds Preschool', slug: 'blooming-buds' },
        parentAccessUrl: 'https://school.example.test/parent-access/blooming-buds',
        mode: 'legacy_single_school',
      };
    } else if (teacherAttendance && url.pathname === '/api/attendance/teacher-class' && request.method() === 'GET') {
      body = { standard: teacherAttendance.standard };
    } else if (teacherAttendance && url.pathname === '/api/attendance/students' && request.method() === 'GET') {
      body = teacherAttendance.students;
    } else if (teacherAttendance && url.pathname === '/api/attendance/attendance' && request.method() === 'POST') {
      teacherAttendance.savedPayloads.push(request.postDataJSON());
      body = { message: 'Attendance has been saved successfully.' };
    } else if (url.pathname === '/api/students') {
      body = [];
    } else if (url.pathname === '/api/attendance/attendances') {
      body = [];
    } else if (url.pathname === '/api/fees/fees-collection-data') {
      body = { today: { totalPaid: 0 }, standardWise: [] };
    } else if (url.pathname === '/api/announcements') {
      body = [];
    } else if (url.pathname === '/api/teacher-report-cards' && request.method() === 'GET') {
      body = [{ _id: 'teacher-report-1', reportName: 'Nursery Term 1', standard: 'Nursery', description: '100' }];
    } else if (url.pathname === '/api/teacher-report-cards/teacher-report-1/roster' && request.method() === 'GET') {
      body = {
        report: { _id: 'teacher-report-1', reportName: 'Nursery Term 1', standard: 'Nursery', outOfMarks: 100 },
        students: [{
          _id: 'teacher-child-1',
          firstName: 'Aarav',
          middleName: 'Demo',
          lastName: 'Patel',
          stuNo: 'GR-2001',
          standard: 'Nursery',
          batchYear: '2026-2027',
          marks: savedTeacherMarks['teacher-child-1'] ? [{ reportId: 'teacher-report-1', ...savedTeacherMarks['teacher-child-1'] }] : [],
        }, {
          _id: 'teacher-child-2',
          firstName: 'Mira',
          middleName: 'Demo',
          lastName: 'Shah',
          stuNo: 'GR-2002',
          standard: 'Nursery',
          batchYear: '2026-2027',
          marks: savedTeacherMarks['teacher-child-2'] ? [{ reportId: 'teacher-report-1', ...savedTeacherMarks['teacher-child-2'] }] : [],
        }],
        subjects: ['Language', 'Numbers'],
      };
    } else if (url.pathname.startsWith('/api/teacher-report-cards/teacher-report-1/students/') && request.method() === 'GET') {
      const studentId = url.pathname.split('/').at(-1);
      if (savedTeacherMarks[studentId]) body = savedTeacherMarks[studentId];
      else {
        status = 404;
        body = { message: 'No marks have been saved for this student yet.' };
      }
    } else if (url.pathname.startsWith('/api/teacher-report-cards/teacher-report-1/students/') && request.method() === 'POST') {
      const studentId = url.pathname.split('/').at(-1);
      const payload = request.postDataJSON();
      const total = payload.subjectData.reduce((sum, item) => sum + Number(item.mark || 0), 0);
      savedTeacherMarks[studentId] = {
        subjectData: payload.subjectData,
        total,
        percentage: Number((total / (payload.subjectData.length * 100) * 100).toFixed(2)),
        grade: total / payload.subjectData.length >= 90 ? 'A+' : total / payload.subjectData.length >= 80 ? 'A' : total / payload.subjectData.length >= 70 ? 'B' : total / payload.subjectData.length >= 60 ? 'C' : total / payload.subjectData.length >= 50 ? 'D' : 'E',
      };
      body = { message: 'Student report card saved successfully.', ...savedTeacherMarks[studentId] };
    }

    await route.fulfill({
      status,
      headers: responseHeaders,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body),
    });
  });
}

test('login form exposes labels and the password visibility control works', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockSchoolApi(page);
  await page.goto(BASE_URL + '/login');

  const email = page.getByRole('textbox', { name: 'Email address' });
  const password = page.locator('#login-password');
  const toggle = page.getByRole('button', { name: 'Show password' });

  assert.equal(await email.count(), 1);
  assert.equal(await password.getAttribute('type'), 'password');
  await toggle.click();
  assert.equal(await password.getAttribute('type'), 'text');
  assert.equal(await page.getByRole('button', { name: 'Hide password' }).count(), 1);
  await page.getByRole('button', { name: 'Hide password' }).click();
  assert.equal(await password.getAttribute('type'), 'password');

  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.document <= dimensions.viewport + 1,
    'Login page should not overflow horizontally on a 390px mobile viewport: ' + JSON.stringify(dimensions),
  );
  await page.close();
});

test('manually-created teacher signs in with email and password and gets a mobile-friendly workspace', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await mockSchoolApi(page, { userRole: 'teacher' });
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('teacher@example.com');
  await page.locator('#login-password').fill('teacher-initial-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL((url) => url.pathname.endsWith("/teacher-dashboard"));
  await page.getByRole('heading', { name: 'Your teaching day' }).waitFor();
  const menuButton = page.locator('.teacher-menu-button');
  await page.waitForFunction(() => document.querySelector('.teacher-sidebar')?.inert === true);
  const closedDrawerState = await page.locator('.teacher-sidebar').evaluate((drawer) => ({
    inert: drawer.inert,
    ariaHidden: drawer.getAttribute('aria-hidden'),
  }));
  assert.equal(closedDrawerState.inert, true,
    'The off-canvas teacher drawer must not expose hidden navigation controls to keyboard users.');
  assert.equal(closedDrawerState.ariaHidden, 'true');
  await menuButton.click();
  await page.locator('.teacher-sidebar.is-open').waitFor();
  assert.equal(await page.locator('.teacher-sidebar').evaluate((drawer) => drawer.inert), false,
    'Opening the teacher drawer must restore its navigation controls.');
  await page.waitForFunction(() => {
    const closeButton = document.querySelector('.teacher-sidebar-close');
    return closeButton && document.activeElement === closeButton;
  });
  assert.equal(await menuButton.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.teacher-sidebar').getAttribute('aria-modal'), 'true');
  assert.equal(await page.locator('.teacher-sidebar-close').evaluate((button) => document.activeElement === button), true,
    'Opening teacher navigation should move focus into the drawer.');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.locator('.teacher-signout-button').evaluate((button) => document.activeElement === button), true,
    'Shift+Tab from the first drawer control should wrap to the last control.');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('.teacher-sidebar-close').evaluate((button) => document.activeElement === button), true,
    'Tab from the last drawer control should wrap to the first control.');
  const drawerLayers = await page.evaluate(() => ({
    drawer: Number(getComputedStyle(document.querySelector('.teacher-sidebar')).zIndex),
    backdrop: Number(getComputedStyle(document.querySelector('.teacher-sidebar-backdrop')).zIndex),
    dock: Number(getComputedStyle(document.querySelector('.teacher-mobile-nav')).zIndex),
  }));
  assert.ok(drawerLayers.drawer > drawerLayers.backdrop && drawerLayers.backdrop > drawerLayers.dock,
    'The open teacher drawer and backdrop must cover the fixed bottom dock: ' + JSON.stringify(drawerLayers));
  await page.locator('.teacher-sidebar-backdrop').click({ position: { x: 350, y: 420 } });
  assert.equal(await menuButton.getAttribute('aria-expanded'), 'false');
  assert.equal(await menuButton.evaluate((button) => document.activeElement === button), true,
    'Closing teacher navigation should return focus to its opener.');

  // Use the visible, thumb-friendly dashboard actions to navigate on mobile.
  await page.locator('.teacher-quick-action.blue').first().click();
  await page.getByRole('heading', { name: 'Take attendance' }).first().waitFor();
  await page.locator('.teacher-page-home-link').click();
  await page.locator('.teacher-quick-action.violet').click();
  await page.getByRole('heading', { name: 'Parent communication' }).first().waitFor();

  const teacherMobileNav = page.locator('.teacher-mobile-nav');
  assert.equal(await teacherMobileNav.isVisible(), true, 'Teacher quick navigation should be visible on a phone.');
  assert.equal(await teacherMobileNav.locator('button').count(), 5, 'The teacher mobile dock should show five primary destinations.');
  const calendarLink = teacherMobileNav.locator('button').filter({ hasText: 'Calendar' });
  await calendarLink.click();
  assert.ok((await calendarLink.getAttribute('class')).includes('active'), 'Selecting a mobile destination should update the active state.');
  await page.getByRole('heading', { name: 'School calendar' }).waitFor();
  await page.getByText('No upcoming school events').waitFor();

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const mobileLayout = await page.evaluate(() => {
      const dock = document.querySelector('.teacher-mobile-nav');
      return {
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
        dockWidth: dock.getBoundingClientRect().width,
        dockButtons: Array.from(dock.querySelectorAll('button')).map((button) => ({
          height: button.getBoundingClientRect().height,
          right: button.getBoundingClientRect().right,
          labelWidth: button.querySelector('span')?.getBoundingClientRect().width || 0,
          labelScrollWidth: button.querySelector('span')?.scrollWidth || 0,
        })),
      };
    });
    assert.ok(mobileLayout.document <= mobileLayout.viewport + 1,
      'Teacher workspace overflowed at ' + width + 'px: ' + JSON.stringify(mobileLayout));
    assert.ok(mobileLayout.dockWidth <= width + 1, 'Teacher dock must fit the viewport at ' + width + 'px.');
    assert.ok(mobileLayout.dockButtons.every((button) => button.height >= 48 && button.right <= width + 1),
      'Every teacher dock destination must remain thumb-sized and inside the viewport at ' + width + 'px: ' + JSON.stringify(mobileLayout));
  }
  await page.close();
});

test('teacher accounts cannot open administrator dashboard routes', async () => {
  const page = await browser.newPage();
  await mockSchoolApi(page, { userRole: 'teacher' });
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('teacher@example.com');
  await page.locator('#login-password').fill('teacher-initial-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  await page.waitForURL((url) => url.pathname.endsWith("/teacher-dashboard"));
  await page.goto(BASE_URL + '/dashboard/subjects');
  await page.waitForURL((url) => url.pathname.endsWith("/login"));
  assert.ok(new URL(page.url()).pathname.endsWith("/login"));
  await page.close();
});

test('administrator can open the class subject setup on mobile', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockSchoolApi(page);
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('admin@example.com');
  await page.locator('#login-password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  await page.waitForURL((url) => url.pathname.endsWith('/dashboard/home'));
  await page.goto(BASE_URL + '/dashboard/subjects');
  await page.getByRole('heading', { name: 'Class subjects' }).waitFor();
  await page.getByLabel('Class / standard').selectOption('ENG JR.');
  assert.equal(await page.getByRole('textbox', { name: 'Subjects' }).count(), 1);

  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.document <= dimensions.viewport + 1,
    'Subject setup should not overflow horizontally on a 390px mobile viewport: ' + JSON.stringify(dimensions),
  );
  await page.close();
});

test('invalid credentials show a readable error and keep the user on login', async () => {
  const page = await browser.newPage();
  await mockSchoolApi(page, { rejectLogin: true });
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('wrong@school.com');
  await page.locator('#login-password').fill('incorrect-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  await page.getByRole('alert').getByText('Invalid email or password.').waitFor();
  assert.ok(new URL(page.url()).pathname.endsWith("/login"));
  await page.close();
});

test('successful administrator login reaches the task-first dashboard', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockSchoolApi(page);
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('admin@example.com');
  await page.locator('#login-password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  await page.waitForURL(/\/dashboard\/home$/);
  await page.getByRole('heading', { name: /Demo Admin/ }).waitFor();
  await page.getByRole('heading', { name: 'Common tasks' }).waitFor();
  assert.match(page.url(), /\/dashboard\/home$/);

  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.document <= dimensions.viewport + 1,
    'The dashboard should not overflow horizontally on a 390px mobile viewport: ' + JSON.stringify(dimensions),
  );
  await page.close();
});

test('report-card pages use the HttpOnly browser session cookie', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const reportRequests = [];
  await mockSchoolApi(page, {
    requestObserver: (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/reportCard')) {
        reportRequests.push({
          path: new URL(request.url()).pathname,
          cookie: request.headers()['cookie'] || '',
          authHeader: request.headers()['x-auth-token'] || '',
        });
      }
    },
  });
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('admin@example.com');
  await page.locator('#login-password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL(/\/dashboard\/home$/);
  await page.goto(BASE_URL + '/dashboard/createReport');
  await page.getByRole('heading', { name: 'Report cards' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.report-create-form'));
  assert.ok(reportRequests.some((request) =>
    request.path === '/api/reportCard'
    && request.cookie.includes('preschool_session=browser-smoke-token')
    && request.authHeader === ''
  ), 'The report-card list request must use the HttpOnly session cookie, not an Authorization header.');
  await page.close();
});


async function mockTenantApi(page) {
  let savedChildren = [];
  let savedAttendance = [];
  let savedInvoices = [];
  const requestLog = [];
  let scopedChildCreateSeen = false;
  let scopedAttendanceSaveSeen = false;
  let scopedInvoiceCreateSeen = false;
  let scopedPaymentSeen = false;

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    requestLog.push({ path, method: request.method() });
    let status = 200;
    let body = {};

    if (path === '/api/auth/login' && request.method() === 'POST') {
      body = { token: 'browser-smoke-tenant-token' };
    } else if (path === '/api/auth/me' && request.method() === 'GET') {
      body = {
        user: {
          id: 'owner-user-1',
          username: 'School Owner',
          email: 'owner@example.com',
          role: 'admin',
          memberships: [{
            id: 'membership-1',
            organization: {
              id: 'org-1',
              name: 'Little Stars Preschool',
              slug: 'little-stars-abc123',
              timezone: 'Asia/Kolkata',
              locale: 'en-IN',
              currency: 'INR',
              status: 'active',
              subscription: { plan: 'growth', status: 'active' },
            },
            role: 'organization_owner',
            status: 'active',
            branchIds: [{
              id: 'branch-1',
              name: 'Main Branch',
              code: 'MAIN',
              status: 'active',
              timezone: 'Asia/Kolkata',
            }],
            accessAllBranches: true,
          }],
        },
      };
    } else if (path === '/api/saas/branches') {
      body = [{
        _id: 'branch-1',
        id: 'branch-1',
        name: 'Main Branch',
        code: 'MAIN',
        status: 'active',
        timezone: 'Asia/Kolkata',
        address: { city: 'Surat', state: 'Gujarat', postalCode: '395001', country: 'India' },
      }];
    } else if (path === '/api/saas/operations/summary') {
      body = {
        organization: { id: 'org-1', name: 'Little Stars Preschool' },
        branch: url.searchParams.get('branchId') ? { id: 'branch-1', name: 'Main Branch' } : null,
        date: '2026-10-14',
        branchCount: 1,
        children: { total: savedChildren.length, addedToday: savedChildren.length },
        attendance: {
          present: savedAttendance.flatMap((record) => record.children || []).filter((child) => child.status === 'present').length,
          absent: savedAttendance.flatMap((record) => record.children || []).filter((child) => child.status === 'absent').length,
          recorded: savedAttendance.flatMap((record) => record.children || []).length,
        },
        fees: {
          collectedTodayPaise: 0,
          collectedToday: 0,
          outstandingPaise: savedInvoices.reduce((sum, invoice) => sum + invoice.outstandingPaise, 0),
          outstanding: savedInvoices.reduce((sum, invoice) => sum + invoice.outstanding, 0),
          currency: 'INR',
        },
      };
    } else if (path === '/api/saas/operations/classes') {
      body = [{
        id: 'class-1',
        name: 'Play Group',
        code: 'PG',
        status: 'active',
        defaultFee: 15000,
        feeFrequency: 'annual',
        minAgeMonths: 18,
        maxAgeMonths: 36,
        capacity: 25,
        description: 'First preschool classroom',
      }];
    } else if (path === '/api/saas/operations/children' && request.method() === 'POST') {
      const headers = request.headers();
      scopedChildCreateSeen =
        headers['x-organization-id'] === 'org-1' &&
        headers['x-branch-id'] === 'branch-1';
      const input = request.postDataJSON();
      const guardian = input.guardians?.[0] || {};
      const child = {
        id: 'child-1',
        admissionNumber: 'STU-MAIN-2026-00001',
        firstName: input.firstName || 'Aarav',
        middleName: input.middleName || '',
        lastName: input.lastName || 'Patel',
        fullName: [input.firstName, input.middleName, input.lastName].filter(Boolean).join(' '),
        dateOfBirth: input.dateOfBirth || '',
        gender: input.gender || '',
        className: input.className || 'Play Group',
        academicYear: input.academicYear || '2026-2027',
        address: input.address || '',
        guardians: [{
          id: 'guardian-1',
          name: guardian.name || 'Disha Patel',
          email: guardian.email || '',
          phone: guardian.phone || '+91 98765 43210',
          relationship: guardian.relationship || 'mother',
          primaryContact: true,
          billingContact: guardian.isBillingContact !== false,
          emergencyContact: guardian.isEmergencyContact !== false,
          authorizedPickup: guardian.authorizedPickup !== false,
          receivesSchoolUpdates: guardian.receivesSchoolUpdates !== false,
        }],
        createdAt: '2026-10-14T09:00:00.000Z',
        updatedAt: '2026-10-14T09:00:00.000Z',
      };
      savedChildren = [child];
      body = { message: 'Child registered successfully.', child };
      status = 201;
    } else if (path === '/api/saas/operations/children' && request.method() === 'GET') {
      body = { total: savedChildren.length, children: savedChildren };
    } else if (path === '/api/saas/operations/attendance' && request.method() === 'GET') {
      const date = url.searchParams.get('date');
      const className = url.searchParams.get('className');
      body = savedAttendance.filter((record) =>
        (!date || record.date === date) && (!className || record.className === className)
      );
    } else if (path === '/api/saas/operations/attendance' && request.method() === 'POST') {
      const headers = request.headers();
      scopedAttendanceSaveSeen =
        headers['x-organization-id'] === 'org-1' &&
        headers['x-branch-id'] === 'branch-1';
      const input = request.postDataJSON();
      const children = (input.children || []).map((entry) => {
        const child = savedChildren.find((item) => item.id === entry.childId);
        return {
          id: entry.childId,
          name: child?.fullName || 'Unknown child',
          admissionNumber: child?.admissionNumber || '',
          status: entry.status,
          reason: entry.reason || '',
        };
      });
      const record = {
        id: 'attendance-1',
        date: input.date,
        className: input.className,
        updatedAt: '2026-10-14T09:05:00.000Z',
        children,
      };
      savedAttendance = [record];
      body = {
        message: 'Attendance saved.',
        recordId: record.id,
        date: input.date,
        className: input.className,
        total: children.length,
        present: children.filter((item) => item.status === 'present').length,
        absent: children.filter((item) => item.status === 'absent').length,
      };
    } else if (path === '/api/saas/operations/fees/invoices' && request.method() === 'GET') {
      body = { total: savedInvoices.length, invoices: savedInvoices };
    } else if (path === '/api/saas/operations/fees/invoices' && request.method() === 'POST') {
      const headers = request.headers();
      scopedInvoiceCreateSeen =
        headers['x-organization-id'] === 'org-1' &&
        headers['x-branch-id'] === 'branch-1';
      const input = request.postDataJSON();
      const child = savedChildren.find((item) => item.id === input.childId);
      const lineInput = input.lineItems?.[0] || {};
      const quantity = Number(lineInput.quantity || 1);
      const unitAmountPaise = Math.round(Number(lineInput.unitAmount || 0) * 100);
      const lineTotalPaise = quantity * unitAmountPaise;
      const subtotalPaise = lineTotalPaise;
      const discountPaise = Math.round(Number(input.discount || 0) * 100);
      const totalAmountPaise = subtotalPaise - discountPaise;
      const invoice = {
        id: 'invoice-1',
        invoiceNumber: 'INV-MAIN-2026-000001',
        academicYear: input.academicYear,
        child: child ? {
          id: child.id,
          name: child.fullName,
          admissionNumber: child.admissionNumber,
          className: child.className,
        } : null,
        lineItems: [{
          description: lineInput.description,
          quantity,
          unitAmountPaise,
          unitAmount: unitAmountPaise / 100,
          lineTotalPaise,
          lineTotal: lineTotalPaise / 100,
        }],
        subtotalPaise,
        subtotal: subtotalPaise / 100,
        discountPaise,
        discount: discountPaise / 100,
        totalAmountPaise,
        totalAmount: totalAmountPaise / 100,
        paidPaise: 0,
        paid: 0,
        outstandingPaise: totalAmountPaise,
        outstanding: totalAmountPaise / 100,
        overpaidPaise: 0,
        status: 'open',
        dueDate: input.dueDate || '',
        notes: input.notes || '',
        transactions: [],
        createdAt: '2026-10-14T09:10:00.000Z',
      };
      savedInvoices = [invoice];
      body = { message: 'Invoice created.', invoice };
      status = 201;
    } else if (/^\/api\/saas\/operations\/fees\/invoices\/[^/]+\/transactions$/.test(path) && request.method() === 'POST') {
      const headers = request.headers();
      scopedPaymentSeen =
        headers['x-organization-id'] === 'org-1' &&
        headers['x-branch-id'] === 'branch-1';
      const input = request.postDataJSON();
      const invoice = savedInvoices.find((item) => path.includes(item.id));
      if (!invoice) {
        status = 404;
        body = { message: 'Invoice not found.' };
      } else {
        const amount = Number(input.amount || 0);
        const amountPaise = Math.round(amount * 100);
        const transaction = {
          id: 'transaction-1',
          receiptNumber: 'REC-MAIN-2026-000001',
          type: input.type || 'payment',
          amountPaise,
          amount,
          method: input.method || 'cash',
          reference: input.reference || '',
          transactionAt: '2026-10-14T09:15:00.000Z',
          relatedTransactionId: null,
          reason: '',
        };
        invoice.transactions.push(transaction);
        invoice.paidPaise += amountPaise;
        invoice.paid = invoice.paidPaise / 100;
        invoice.outstandingPaise = Math.max(0, invoice.totalAmountPaise - invoice.paidPaise);
        invoice.outstanding = invoice.outstandingPaise / 100;
        body = { message: 'Payment recorded.', transaction, invoice };
        status = 201;
      }
    } else if (path === '/api/saas/media') {
      body = { assets: [] };
    } else if (path === '/api/saas/context') {
      body = {
        organization: { id: 'org-1', name: 'Little Stars Preschool', currency: 'INR', status: 'active' },
        membership: { role: 'organization_owner', status: 'active', accessAllBranches: true, branchIds: ['branch-1'] },
        branch: null,
      };
    }

    await route.fulfill({
      status,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body),
    });
  });

  return {
    requestLog,
    hasScopedChildCreate: () => scopedChildCreateSeen,
    hasScopedAttendanceSave: () => scopedAttendanceSaveSeen,
    hasScopedInvoiceCreate: () => scopedInvoiceCreateSeen,
    hasScopedPayment: () => scopedPaymentSeen,
  };
}

test.skip('SaaS phase parked: organization owner tenant workspace and branch registration', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const tenantApi = await mockTenantApi(page);

  const browserErrors = [];
  page.on('pageerror', (error) => browserErrors.push(error.message));
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('owner@example.com');
  await page.locator('#login-password').fill('a-test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  // Tenant members render the SaaS workspace from LayoutAdmin at /dashboard.
  try {
    await page.locator('.saas-workspace').waitFor({ state: 'attached', timeout: 15000 });
  } catch (error) {
    const bodyText = await page.locator('body').innerText().catch(() => '');
    throw new Error('Tenant workspace did not mount. URL=' + page.url() +
      '; body=' + bodyText.slice(0, 2500) +
      '; browser errors=' + JSON.stringify(browserErrors) +
      '; cause=' + error.message);
  }
  // The workspace loads branch options asynchronously after membership has been
  // verified. Wait for the selector to be enabled and populated before using it.
  try {
    await page.waitForFunction(() => {
      const selectors = Array.from(document.querySelectorAll('.saas-topbar-selectors select'));
      const branchSelect = selectors[selectors.length - 1];
      return branchSelect &&
        !branchSelect.disabled &&
        Array.from(branchSelect.options).some((option) => option.value === 'branch-1');
    }, { timeout: 15000 });
  } catch (error) {
    const bodyText = await page.locator('body').innerText().catch(() => '');
    throw new Error('Branch selector never loaded. Requests=' + JSON.stringify(tenantApi.requestLog) +
      '; body=' + bodyText.slice(0, 1800) + '; browser errors=' + JSON.stringify(browserErrors) +
      '; cause=' + error.message);
  }
  await page.locator('.saas-topbar-selectors select').last().selectOption('branch-1');
  await page.getByRole('button', { name: 'Open workspace navigation' }).click();
  await page.getByRole('button', { name: 'Children', exact: true }).click();
  await page.getByRole('heading', { name: 'Children and families' }).waitFor();
  await page.getByRole('button', { name: 'Register a child' }).first().click();

  await page.locator('input[name="firstName"]').fill('Aarav');
  await page.locator('input[name="lastName"]').fill('Patel');
  await page.locator('select[name="className"] option[value="Play Group"]').waitFor({ state: 'attached' });
  await page.locator('select[name="className"]').selectOption('Play Group');
  await page.locator('input[name="guardianName"]').fill('Disha Patel');
  await page.locator('input[name="guardianPhone"]').fill('+91 98765 43210');
  await page.locator('input[name="guardianEmail"]').fill('disha@example.com');
  await page.getByRole('button', { name: 'Save child record' }).click();

  await page.getByText('Child registered successfully.', { exact: true }).waitFor();
  await page.getByText('Aarav Patel', { exact: true }).first().waitFor();
  assert.equal(tenantApi.hasScopedChildCreate(), true, 'Child creation must send both the organization and selected branch IDs.');

  await page.getByRole('button', { name: 'Open workspace navigation' }).click();
  await page.getByRole('button', { name: 'Attendance', exact: true }).click();
  await page.getByRole('heading', { name: 'Daily attendance' }).waitFor();
  const attendanceRow = page.locator('.saas-attendance-row').filter({ hasText: 'Aarav Patel' });
  await attendanceRow.getByRole('button', { name: 'Present', exact: true }).click();
  await page.getByRole('button', { name: 'Save attendance', exact: true }).click();
  await page.getByText('Attendance saved.', { exact: true }).waitFor();
  assert.equal(tenantApi.hasScopedAttendanceSave(), true, 'Attendance writes must include organization and branch scope headers.');

  await page.getByRole('button', { name: 'Open workspace navigation' }).click();
  await page.getByRole('button', { name: 'Fees & payments', exact: true }).click();
  await page.getByRole('heading', { name: 'Fees and payments' }).waitFor();
  await page.locator('select[name="childId"] option[value="child-1"]').waitFor({ state: 'attached' });
  await page.locator('select[name="childId"]').selectOption('child-1');
  await page.locator('input[name="amount"]').fill('15000');
  await page.getByRole('button', { name: 'Create invoice', exact: true }).click();
  await page.getByText('Invoice created.', { exact: true }).waitFor();
  assert.equal(tenantApi.hasScopedInvoiceCreate(), true, 'Invoice creation must include organization and branch scope headers.');

  page.on('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Record payment', exact: true }).click();
  await page.locator('.saas-modal input[type="number"]').fill('15000');
  await page.locator('.saas-modal button[type="submit"]').click();
  await page.getByText('Payment recorded. Receipt: REC-MAIN-2026-000001', { exact: true }).waitFor();
  assert.equal(tenantApi.hasScopedPayment(), true, 'Payment writes must include organization and branch scope headers.');
  await page.close();
});


async function mockParentPortalApi(page) {
  const parentScopeRequests = [];
  const unscopedStudentRequests = [];

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const headers = request.headers();
    let status = 200;
    let body = {};

    if (path.startsWith('/api/saas/parent/')) {
      parentScopeRequests.push({
        path,
        organizationId: headers['x-organization-id'] || '',
        branchId: headers['x-branch-id'] || '',
      });
    }
    if (path === '/api/students' || path === '/api/saas/operations/children') {
      unscopedStudentRequests.push(path);
    }

    if (path === '/api/auth/login' && request.method() === 'POST') {
      body = { token: 'browser-smoke-parent-token' };
    } else if (path === '/api/auth/me' && request.method() === 'GET') {
      body = {
        user: {
          id: 'parent-user-1',
          username: 'Disha Patel',
          email: 'disha@example.com',
          role: 'admin',
          memberships: [{
            id: 'parent-membership-1',
            organization: {
              id: 'org-1',
              name: 'Little Stars Preschool',
              slug: 'little-stars-abc123',
              timezone: 'Asia/Kolkata',
              locale: 'en-IN',
              currency: 'INR',
              status: 'active',
              subscription: { plan: 'growth', status: 'active' },
            },
            role: 'parent',
            status: 'active',
            classNames: [],
            branchIds: [{
              id: 'branch-1',
              name: 'Main Branch',
              code: 'MAIN',
              status: 'active',
              timezone: 'Asia/Kolkata',
            }],
            accessAllBranches: false,
          }],
        },
      };
    } else if (path === '/api/saas/parent/summary') {
      body = {
        organization: { name: 'Little Stars Preschool', currency: 'INR' },
        date: '2026-10-14',
        children: 1,
        attendanceToday: { present: 1, absent: 0 },
        fees: { outstandingPaise: 250000, outstanding: 2500, billingChildren: 1 },
      };
    } else if (path === '/api/saas/parent/children') {
      body = {
        total: 1,
        children: [{
          id: 'child-1',
          name: 'Aarav Patel',
          admissionNumber: 'STU-MAIN-2026-00001',
          className: 'Play Group',
          academicYear: '2026-2027',
          dateOfBirth: '2022-05-10',
          gender: 'Male',
          address: 'Family address',
          branch: { name: 'Main Branch', code: 'MAIN' },
          relationships: [{
            relationship: 'mother',
            isPrimaryContact: true,
            isBillingContact: true,
            authorizedPickup: true,
            receivesSchoolUpdates: true,
          }],
        }],
      };
    } else if (path === '/api/saas/media') {
      body = { assets: [] };
    } else if (path === '/api/saas/parent/fees') {
      body = {
        invoices: [{
          id: 'parent-invoice-1',
          invoiceNumber: 'INV-MAIN-2026-000001',
          childName: 'Aarav Patel',
          className: 'Play Group',
          academicYear: '2026-2027',
          dueDate: '2026-11-01',
          total: 15000,
          paid: 12500,
          outstanding: 2500,
          status: 'open',
          currency: 'INR',
          transactions: [{
            receiptNumber: 'REC-MAIN-2026-000001',
            transactionAt: '2026-10-10T09:00:00.000Z',
            method: 'upi',
            amount: 12500,
            type: 'payment',
          }],
        }],
      };
    } else if (path === '/api/saas/parent/attendance') {
      body = { children: [] };
    } else if (path === '/api/saas/notices' || path === '/api/saas/calendar' || path === '/api/saas/handover') {
      body = path === '/api/saas/calendar' || path === '/api/saas/handover' ? { events: [] } : [];
    }

    await route.fulfill({
      status,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body),
    });
  });

  return {
    parentScopeRequests,
    unscopedStudentRequests,
  };
}

test.skip('SaaS phase parked: organization-linked parent family portal', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const api = await mockParentPortalApi(page);

  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('disha@example.com');
  await page.locator('#login-password').fill('parent-test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();

  await page.waitForURL((url) => url.pathname === '/parent-portal', { timeout: 10000 });
  await page.getByRole('heading', { name: /Welcome, Disha Patel/ }).waitFor();
  await page.getByText('Aarav Patel', { exact: true }).first().waitFor();
  await page.getByRole('button', { name: 'My children', exact: true }).click();
  await page.getByRole('heading', { name: 'My children' }).waitFor();
  await page.getByText('STU-MAIN-2026-00001', { exact: true }).waitFor();
  assert.equal(await page.getByText('Riya Sharma', { exact: true }).count(), 0,
    'The family portal must not render an unrelated child.');
  assert.ok(api.parentScopeRequests.length > 0, 'The portal should load the family-scoped APIs.');
  assert.ok(api.parentScopeRequests.every((entry) => entry.organizationId === 'org-1'),
    'Family-scoped requests must carry the selected organization.');
  assert.equal(api.unscopedStudentRequests.length, 0,
    'The parent portal must not call the school-wide student list or staff child-list API.');

  await page.getByRole('button', { name: 'Fee status', exact: true }).click();
  await page.getByRole('heading', { name: 'Fee status' }).waitFor();
  await page.getByText('INV-MAIN-2026-000001', { exact: true }).waitFor();
  await page.getByText('View payment receipts (1)', { exact: true }).click();
  await page.getByText('REC-MAIN-2026-000001', { exact: true }).waitFor();
  assert.equal(await page.getByText('Riya Sharma', { exact: true }).count(), 0,
    'The parent fee view must not expose another family.');
  await page.close();
});


test('parent direct sign-in page is labelled, readable and mobile-friendly', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockSchoolApi(page);
  await page.goto(BASE_URL + '/parent-access/blooming-buds');

  await page.getByRole('heading', { name: 'Welcome to your family portal' }).waitFor();
  assert.equal(await page.getByText('Blooming Buds Preschool').count(), 1);
  assert.equal(await page.getByLabel(/Student GR number or parent email/).count(), 1);
  assert.equal(await page.getByLabel(/Registered parent mobile number/).count(), 1);
  assert.equal(await page.getByRole('button', { name: /Sign in to parent dashboard/ }).count(), 1);
  assert.equal(await page.getByLabel(/password/i).count(), 0);
  assert.equal(await page.getByLabel(/Parent \/ guardian full name/).count(), 0);

  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.document <= dimensions.viewport + 1,
    'Parent access setup should not overflow horizontally on a 390px mobile viewport: ' + JSON.stringify(dimensions),
  );
  await page.close();
});

test('single-school release does not expose organization signup or invitation screens', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await mockSchoolApi(page);
  await page.goto(BASE_URL + '/login');

  assert.equal(await page.getByRole('link', { name: 'Create a preschool account' }).count(), 0);
  assert.equal(await page.getByRole('link', { name: /accept invitation/i }).count(), 0);

  await page.goto(BASE_URL + '/signup');
  await page.waitForFunction(() => window.location.pathname === '/login');
  await page.goto(BASE_URL + '/accept-invitation');
  await page.waitForFunction(() => window.location.pathname === '/login');
  await page.close();
});

test('single-school parent portal opens with family-scoped child information on mobile', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await page.context().addCookies([
    { name: 'preschool_session', value: 'parent-browser-smoke-token', url: BASE_URL, httpOnly: true, sameSite: 'Lax' },
    { name: 'preschool_csrf', value: 'parent-browser-smoke-csrf', url: BASE_URL, sameSite: 'Lax' },
  ]);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    let body = {};
    if (url.pathname === '/api/auth/me') {
      body = {
        user: {
          id: 'parent-user-1',
          username: 'Riya Patel',
          email: 'riya@example.com',
          role: 'parent',
          memberships: [],
          parentAccount: { mode: 'legacy_single_school', status: 'active', studentCount: 1 },
        },
      };
    } else if (url.pathname === '/api/parent-portal/summary') {
      body = {
        schoolName: 'Blooming Buds Preschool',
        date: '2026-11-03',
        children: 1,
        attendanceToday: { present: 1, absent: 0 },
        fees: { outstanding: 1200, currency: 'INR' },
        childSummaries: [],
      };
    } else if (url.pathname === '/api/parent-portal/children') {
      body = {
        total: 1,
        children: [{
          id: 'child-1',
          name: 'Aarav Patel',
          admissionNumber: 'GR-1001',
          className: 'Nursery',
          academicYear: '2026-2027',
          dateOfBirth: '2023-05-10',
          address: 'Surat',
        }],
      };
    }
    await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
  });
  await page.goto(BASE_URL + '/parent-portal');

  await page.getByRole('heading', { name: 'Family overview' }).waitFor();
  await page.getByRole('heading', { name: 'Good day, Riya Patel.' }).waitFor();
  await page.getByRole('heading', { name: 'Aarav Patel' }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Attendance/ }).count(), 1);
  assert.equal(await page.getByRole('button', { name: /Fees/ }).count(), 1);

  const parentMobileNav = page.locator('.legacy-parent-mobile-nav');
  assert.equal(await parentMobileNav.isVisible(), true, 'Parent quick navigation should be visible on a phone.');
  assert.equal(await parentMobileNav.locator('button').count(), 5, 'The parent mobile dock should show four primary destinations plus More.');
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const mobileLayout = await page.evaluate(() => {
      const dock = document.querySelector('.legacy-parent-mobile-nav');
      return {
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
        dockWidth: dock.getBoundingClientRect().width,
        dockButtons: Array.from(dock.querySelectorAll('button')).map((button) => ({
          height: button.getBoundingClientRect().height,
          right: button.getBoundingClientRect().right,
          labelWidth: button.querySelector('span')?.getBoundingClientRect().width || 0,
          labelScrollWidth: button.querySelector('span')?.scrollWidth || 0,
        })),
      };
    });
    assert.ok(mobileLayout.document <= mobileLayout.viewport + 1,
      'Parent portal overflowed at ' + width + 'px: ' + JSON.stringify(mobileLayout));
    assert.ok(mobileLayout.dockWidth <= width + 1, 'Parent dock must fit the viewport at ' + width + 'px.');
    assert.ok(mobileLayout.dockButtons.every((button) => button.height >= 48 && button.right <= width + 1),
      'Every parent dock destination must remain thumb-sized and inside the viewport at ' + width + 'px: ' + JSON.stringify(mobileLayout));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await parentMobileNav.getByRole('button', { name: 'More' }).click();
  const moreSheet = page.getByRole('dialog', { name: 'More from your school' });
  await moreSheet.waitFor();
  await page.waitForFunction(() => {
    const dialog = document.querySelector('.legacy-parent-mobile-more');
    return dialog && dialog.contains(document.activeElement);
  });
  assert.equal(await moreSheet.evaluate((dialog) => dialog.contains(document.activeElement)), true,
    'Opening parent More navigation should move focus into its dialog.');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await moreSheet.getByRole('button', { name: 'Sign out' }).evaluate((button) => document.activeElement === button), true,
    'Shift+Tab from the first More control should wrap to Sign out.');
  await page.keyboard.press('Tab');
  assert.equal(await moreSheet.getByRole('button', { name: 'Close more navigation' }).evaluate((button) => document.activeElement === button), true,
    'Tab from Sign out should wrap to the close control.');
  await moreSheet.getByRole('button', { name: 'Calendar' }).click();
  await page.getByRole('heading', { name: 'School calendar' }).first().waitFor();
  assert.equal(await moreSheet.count(), 0, 'Choosing a More destination should close the mobile sheet.');
  assert.equal(await parentMobileNav.getByRole('button', { name: 'More' }).evaluate((button) => document.activeElement === button), true,
    'Closing parent More navigation should return focus to its opener.');

  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.document <= dimensions.viewport + 1,
    'Parent portal should not overflow horizontally on a 390px mobile viewport: ' + JSON.stringify(dimensions),
  );
  await page.close();
});

test('parent can sign in directly with a GR number and registered mobile without registration or a password', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let submittedCredentials = null;
  let authenticatedCookie = '';

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    let status = 200;
    let body = {};
    const responseHeaders = {};

    if (url.pathname === '/api/parent-access/config' && request.method() === 'GET') {
      body = {
        school: { name: 'Blooming Buds Preschool', slug: 'blooming-buds' },
        parentAccessUrl: 'https://school.example.test/parent-access/blooming-buds',
        mode: 'legacy_single_school',
      };
    } else if (url.pathname === '/api/parent-access/login' && request.method() === 'POST') {
      submittedCredentials = request.postDataJSON();
      responseHeaders['set-cookie'] = 'preschool_session=passwordless-parent-smoke-token; Path=/; HttpOnly; SameSite=Lax';
      body = { authenticated: true };
    } else if (url.pathname === '/api/auth/me' && request.method() === 'GET') {
      authenticatedCookie = request.headers()['cookie'] || '';
      body = {
        csrfToken: 'passwordless-parent-smoke-csrf',
        user: {
          id: 'parent-smoke-user',
          username: 'Disha Patel',
          email: 'disha@example.com',
          role: 'parent',
          memberships: [],
          parentAccount: {
            mode: 'legacy_single_school',
            status: 'active',
            studentCount: 1,
          },
        },
      };
    } else if (url.pathname === '/api/parent-portal/summary' && request.method() === 'GET') {
      body = {
        schoolName: 'Blooming Buds Preschool',
        date: '2026-11-17',
        children: 1,
        attendanceToday: { present: 1, absent: 0 },
        fees: { outstanding: 1200, currency: 'INR' },
      };
    } else if (url.pathname === '/api/parent-portal/children' && request.method() === 'GET') {
      body = {
        total: 1,
        children: [{
          id: 'parent-smoke-child',
          name: 'Aarav Patel',
          admissionNumber: 'GR-1001',
          className: 'Nursery',
          academicYear: '2026-2027',
          dateOfBirth: '2023-05-10',
        }],
      };
    }

    await route.fulfill({
      status,
      headers: responseHeaders,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body),
    });
  });

  await page.goto(BASE_URL + '/parent-access/blooming-buds');
  await page.getByRole('heading', { name: 'Welcome to your family portal' }).waitFor();
  await page.getByLabel(/Student GR number or parent email/).fill('GR-1001');
  await page.getByLabel(/Registered parent mobile number/).fill('9876543210');
  await page.getByRole('button', { name: /Sign in to parent dashboard/ }).click();

  await page.waitForURL((url) => url.pathname === '/parent-portal', { timeout: 10000 });
  await page.getByRole('heading', { name: 'Family overview' }).waitFor();
  await page.getByRole('heading', { name: 'Good day, Disha Patel.' }).waitFor();
  await page.getByRole('heading', { name: 'Aarav Patel' }).waitFor();

  assert.deepEqual(submittedCredentials, {
    schoolSlug: 'blooming-buds',
    identifier: 'GR-1001',
    phone: '9876543210',
  }, 'Parent login should send only the school slug, GR/email identifier and registered mobile.');
  assert.ok(authenticatedCookie.includes('preschool_session=passwordless-parent-smoke-token'),
    'The parent session should be restored from the HttpOnly cookie.');

  assert.equal(await page.getByLabel(/password/i).count(), 0,
    'Passwordless parent access must not ask for a password.');
  assert.equal(await page.getByRole('link', { name: /registration/i }).count(), 0,
    'Parents should not need a separate registration flow.');
  assert.equal(await page.getByText('Someone Else Child', { exact: true }).count(), 0,
    'The portal must not show an unrelated child.');

  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
  }));
  assert.ok(
    dimensions.document <= dimensions.viewport + 1,
    'Parent sign-in and portal should not overflow horizontally on a 390px mobile viewport: ' + JSON.stringify(dimensions),
  );

  await page.close();
});


test('report cards reuse class assessment dates and move to the next child after saving', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const reportMarks = new Map([
    ['student-a', {
      subjectData: [
        { subject: 'English', mark: 18, date: '2026-11-20' },
        { subject: 'Mathematics', mark: 17, date: '2026-11-20' },
      ],
      total: 35,
      percentage: 87.5,
      grade: 'A',
    }],
  ]);
  const children = [
    { _id: 'student-a', firstName: 'Aarav', middleName: 'Patel', lastName: '', standard: 'ENG JR.', stuNo: 'GR-001', batchYear: '2026-2027' },
    { _id: 'student-b', firstName: 'Bina', middleName: 'Shah', lastName: '', standard: 'ENG JR.', stuNo: 'GR-002', batchYear: '2026-2027' },
    { _id: 'student-c', firstName: 'Chitra', middleName: 'Desai', lastName: '', standard: 'ENG JR.', stuNo: 'GR-003', batchYear: '2026-2027' },
  ];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    let status = 200;
    let body = {};

    if (path === '/api/auth/login' && request.method() === 'POST') {
      body = { token: 'browser-smoke-token' };
    } else if (path === '/api/auth/me' && request.method() === 'GET') {
      body = { user: { id: 'report-admin', username: 'Report Admin', email: 'report@example.com', role: 'admin', memberships: [] } };
    } else if (path === '/api/parent-access/config' && request.method() === 'GET') {
      body = { school: { name: 'Blooming Buds Preschool' } };
    } else if (path === '/api/reportCard/report-1/roster' && request.method() === 'GET') {
      body = {
        report: { _id: 'report-1', reportName: 'Term 1 Assessment', standard: 'ENG JR.', outOfMarks: 20 },
        subjects: ['English', 'Mathematics'],
        students: children.map((child) => {
          const saved = reportMarks.get(child._id);
          return { ...child, marks: saved ? [{ reportId: 'report-1', ...saved }] : [] };
        }),
      };
    } else if (/^\/api\/students\/student-[abc]\/report-1$/.test(path) && request.method() === 'GET') {
      const studentId = path.split('/')[3];
      const saved = reportMarks.get(studentId);
      if (saved) body = saved;
      else { status = 404; body = { message: 'No marks have been saved for this student yet.' }; }
    } else if (/^\/api\/students\/student-[abc]\/report-1$/.test(path) && request.method() === 'POST') {
      const studentId = path.split('/')[3];
      const subjectData = request.postDataJSON().subjectData || [];
      const total = subjectData.reduce((sum, item) => sum + Number(item.mark || 0), 0);
      const maximum = subjectData.length * 20;
      const percentage = maximum ? Number(((total / maximum) * 100).toFixed(2)) : 0;
      const grade = percentage >= 90 ? 'A+' : percentage >= 80 ? 'A' : percentage >= 70 ? 'B' : percentage >= 60 ? 'C' : percentage >= 50 ? 'D' : 'E';
      reportMarks.set(studentId, { subjectData, total, percentage, grade });
      body = { message: 'Marks saved successfully.', total, percentage, grade };
    } else {
      status = 404;
      body = { message: 'Not found in the browser test fixture.' };
    }

    await route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
  });

  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('report@example.com');
  await page.locator('#login-password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL(/\/dashboard\/home$/);
  await page.goto(BASE_URL + '/dashboard/students/ENG%20JR./report-1');
  await page.getByRole('heading', { name: 'Student report cards', level: 2 }).waitFor();
  await page.getByText('1 of 3 reports completed').waitFor();

  const search = page.getByRole('searchbox', { name: 'Search students by name or GR number' });
  await search.fill('GR-002');
  assert.equal(await page.locator('.report-student-table-wrap tbody tr').count(), 1);
  await search.fill('');

  const binaRow = page.locator('.report-student-table-wrap tbody tr').filter({ hasText: 'Bina Shah' });
  await binaRow.getByRole('button', { name: 'Enter marks' }).click();
  await page.getByRole('heading', { name: /Enter marks · Bina Shah/ }).waitFor();
  assert.equal(await page.locator('#report-common-assessment-date').inputValue(), '2026-11-20');
  assert.equal(await page.getByLabel('Assessment date for English').inputValue(), '2026-11-20');
  await page.getByLabel('Marks for English').fill('16');
  await page.getByLabel('Marks for Mathematics').fill('18');
  await page.getByRole('button', { name: 'Save & next student' }).click();
  await page.getByRole('heading', { name: /Enter marks · Chitra Desai/ }).waitFor();
  assert.equal(await page.getByLabel('Assessment date for English').inputValue(), '2026-11-20');
  assert.equal(await page.getByLabel('Assessment date for Mathematics').inputValue(), '2026-11-20');

  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('checkbox', { name: 'Select all completed reports shown' }).check();
  await page.getByRole('button', { name: /Print selected \(2\)/ }).click();
  const printArea = page.locator('#print-area');
  await printArea.getByText('Assessment results').first().waitFor();
  await printArea.getByText('Aarav Patel').waitFor();
  await printArea.getByText('Bina Shah').waitFor();
  assert.equal(await printArea.locator('.report-card-print-page').count(), 2,
    'Printing a class selection should create one report page per completed student.');
  assert.equal(await printArea.getByText('Blooming Buds Preschool', { exact: true }).count(), 2);
  assert.equal(await printArea.getByText('2026-2027', { exact: true }).count(), 2,
    'Each printed card should include the student academic year.');
  assert.equal(await printArea.getByText('20 Nov 2026', { exact: true }).count(), 4,
    'Each student subject row should retain its saved assessment date.');

  await page.emulateMedia({ media: 'print' });
  const printMetrics = await printArea.locator('.report-card-print-page').evaluateAll((cards) =>
    cards.map((card) => {
      const bounds = card.getBoundingClientRect();
      const styles = getComputedStyle(card);
      return {
        height: bounds.height,
        contentHeight: card.scrollHeight,
        breakBefore: styles.breakBefore,
        breakAfter: styles.breakAfter,
      };
    })
  );
  const a4PrintableHeightPx = 281 * (96 / 25.4);
  assert.ok(printMetrics.every((card) => card.height <= a4PrintableHeightPx + 2),
    'Every report card must fit inside one A4 portrait page: ' + JSON.stringify(printMetrics));
  assert.ok(printMetrics.every((card) => card.contentHeight <= card.height + 1),
    'Every report card must show all its content without clipping: ' + JSON.stringify(printMetrics));
  assert.ok(['auto', 'initial'].includes(printMetrics[0].breakBefore),
    'The first report card should begin on the first page.');
  assert.ok(['page', 'always'].includes(printMetrics[1].breakBefore),
    'Each following student should start a fresh page.');
  assert.ok(printMetrics.every((card) => ['auto', 'initial'].includes(card.breakAfter)),
    'No report card should force a trailing page break.');
  await page.emulateMedia({ media: 'screen' });
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  // Verify that the assessment form becomes a touch-friendly card layout on a phone.
  await page.setViewportSize({ width: 390, height: 844 });
  const chitraCard = page.locator('.report-student-mobile-card').filter({ hasText: 'Chitra Desai' });
  await chitraCard.getByRole('button', { name: 'Enter marks' }).click();
  const mobileSubjectCards = page.locator('.report-entry-mobile-list .report-entry-subject-card');
  await mobileSubjectCards.first().waitFor();
  assert.equal(await mobileSubjectCards.count(), 2,
    'A phone-sized mark-entry form should show one compact card per subject.');
  assert.equal(await page.locator('.report-entry-table-wrap').isVisible(), false,
    'The wide subject table should be replaced by the mobile card layout.');
  const mobileReportDimensions = await page.evaluate(() => {
    const modal = document.querySelector('.report-modal-backdrop .modal-content');
    return {
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      modal: modal?.getBoundingClientRect().width || 0,
      modalScroll: modal?.scrollWidth || 0,
      modalClient: modal?.clientWidth || 0,
    };
  });
  assert.ok(mobileReportDimensions.document <= mobileReportDimensions.viewport + 1,
    'Mobile report entry must not overflow the page: ' + JSON.stringify(mobileReportDimensions));
  assert.ok(mobileReportDimensions.modal <= 390 && mobileReportDimensions.modalScroll <= mobileReportDimensions.modalClient + 1,
    'The mobile mark-entry dialog and its controls must fit the phone width: ' + JSON.stringify(mobileReportDimensions));
  const reusedMobileDates = await page.locator('.report-entry-mobile-list input[type="date"]').evaluateAll((inputs) =>
    inputs.map((input) => input.value)
  );
  assert.deepEqual(reusedMobileDates, ['2026-11-20', '2026-11-20'],
    'Shared assessment dates should also be reused in the mobile entry layout.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.close();
});


test('administrator workspace has a thumb-first mobile dock across phone widths', async () => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 740 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await mockSchoolApi(page);
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('admin@example.com');
  await page.locator('#login-password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL((url) => url.pathname.endsWith('/dashboard/home'));

  const dock = page.locator('.admin-mobile-nav');
  assert.equal(await dock.isVisible(), true, 'Administrator quick navigation should be visible on phones.');
  assert.equal(await dock.locator('a,button').count(), 5,
    'The administrator dock should offer Home, Attendance, Fees, Children and More.');

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 740 });
    const layout = await page.evaluate(() => {
      const nav = document.querySelector('.admin-mobile-nav');
      return {
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
        dockWidth: nav.getBoundingClientRect().width,
        items: Array.from(nav.querySelectorAll('a,button')).map((item) => {
          const rect = item.getBoundingClientRect();
          return { width: rect.width, height: rect.height, left: rect.left, right: rect.right };
        }),
      };
    });
    assert.ok(layout.document <= layout.viewport + 1,
      'Administrator workspace must not overflow at ' + width + 'px: ' + JSON.stringify(layout));
    assert.ok(layout.dockWidth <= width + 1 && layout.items.every((item) =>
      item.width >= 44 && item.height >= 48 && item.left >= -1 && item.right <= width + 1
    ), 'Every administrator dock item must fit and remain touch-sized at ' + width + 'px: ' + JSON.stringify(layout));
  }

  await dock.getByRole('button', { name: 'More' }).click();
  await page.locator('.admin-sidebar.is-open').waitFor();
  assert.equal(await dock.getByRole('button', { name: 'More' }).getAttribute('aria-expanded'), 'true');
  await page.locator('.admin-sidebar').getByRole('link', { name: 'Help and guides' }).click();
  await page.getByRole('heading', { name: /step by step/i }).waitFor();
  assert.equal(await dock.getByRole('link', { name: 'Home' }).count(), 1,
    'The quick dock remains available while navigating the full administrator workspace.');
  await page.close();
});

test('administrator daily workflows use readable phone layouts at 320px to 430px', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const child = {
    _id: 'mobile-child-1', firstName: 'Aarav', middleName: 'Patel', lastName: '',
    stuNo: 'GR-1001', standard: 'ENG JR.', dob: '2022-05-10', gender: 'Male',
    status: 'active', phoneNumber: '9876543210', FatherName: 'Riya Patel',
    FatherMobileNumber: '9876543210', studentPhoto: '',
  };
  await mockSchoolApi(page);
  await page.route('**/api/students', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([child]) }));
  await page.route('**/api/fees/all', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{
      _id: 'mobile-fee-1', studentName: 'Aarav Patel', studentPhoneNumber: '9876543210',
      stuNo: 'GR-1001', standard: 'ENG JR.', batchYear: '2026-2027',
      totalStandardFees: 12000, totalFeesPaid: 5000, discount: 0, paymentDetails: [],
    }]),
  }));
  await page.route('**/api/fees/standard-fees', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ 'ENG JR.': 12000 }) }));
  await page.route('**/api/attendance/students**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify([{ ...child, attendanceStatus: '', attendanceReason: '' }]),
  }));
  await page.route('**/api/school-engagement/staff/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const bodies = {
      '/api/school-engagement/staff/classes': { classes: ['ENG JR.'] },
      '/api/school-engagement/staff/homework': { homework: [] },
      '/api/school-engagement/staff/complaints': { complaints: [] },
      '/api/school-engagement/staff/polls': { polls: [] },
      '/api/school-engagement/staff/messages': { messages: [] },
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodies[path] || {}) });
  });

  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('admin@example.com');
  await page.locator('#login-password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL(/\/dashboard\/home$/);

  const assertNoOverflow = async (label) => {
    for (const width of [320, 360, 390, 430]) {
      await page.setViewportSize({ width, height: 844 });
      const dimensions = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
      }));
      assert.ok(dimensions.document <= dimensions.viewport + 1,
        label + ' must not overflow at ' + width + 'px: ' + JSON.stringify(dimensions));
    }
    await page.setViewportSize({ width: 390, height: 844 });
  };

  await page.goto(BASE_URL + '/dashboard/studentRegister');
  await page.getByRole('heading', { name: 'Children and families' }).waitFor();
  await page.getByRole('searchbox', { name: 'Search by child name, GR number or mobile' }).fill('GR-1001');
  const studentMobileCards = page.locator('.student-register-mobile-list .student-mobile-card');
  await studentMobileCards.getByText('Aarav Patel', { exact: true }).waitFor();
  assert.equal(await studentMobileCards.count(), 1);
  assert.equal(await page.locator('.student-register-table-desktop').isVisible(), false);
  await assertNoOverflow('Student management');

  await page.goto(BASE_URL + '/dashboard/fees');
  await page.getByRole('heading', { name: 'Fees and payments' }).waitFor();
  await page.getByRole('searchbox', { name: 'Search by student, GR number or parent mobile' }).fill('Aarav');
  assert.equal(await page.locator('.fee-record-mobile-list .fee-mobile-card').count(), 1);
  assert.equal(await page.locator('.fee-record-table-desktop').isVisible(), false);
  await assertNoOverflow('Fees management');

  await page.goto(BASE_URL + '/dashboard/attendanceEntryPage');
  await page.getByRole('heading', { name: 'Take attendance' }).waitFor();
  await page.getByLabel('Select class for attendance').selectOption('ENG JR.');
  await page.locator('.attendance-mobile-roster .attendance-mobile-card').first().waitFor();
  assert.equal(await page.locator('.attendance-mobile-roster .attendance-mobile-card').count(), 1);
  assert.equal(await page.locator('.attendance-roster-card').isVisible(), false);
  await page.locator('.attendance-mobile-card input[type="radio"]').first().check();
  await assertNoOverflow('Attendance');

  await page.goto(BASE_URL + '/dashboard/communications');
  await page.getByRole('heading', { name: 'School communication' }).waitFor();
  assert.ok(await page.getByRole('tab', { name: /Homework/ }).isVisible());
  await page.getByRole('tab', { name: /Parent messages/ }).click();
  await page.getByRole('heading', { name: 'Messages from parents' }).waitFor();
  await assertNoOverflow('School communication');
  await page.close();
});

test('administrator navigation remains usable with touch input from 320px to 430px', async () => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 740 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await mockSchoolApi(page);
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('admin@example.com');
  await page.locator('#login-password').fill('test-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL((url) => url.pathname.endsWith('/dashboard/home'));

  const menuButton = page.locator('.admin-menu-button');
  assert.equal(await menuButton.isVisible(), true);
  const menuSize = await menuButton.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
  assert.ok(menuSize.width >= 44 && menuSize.height >= 44,
    'Administrator menu must have a minimum 44px touch target: ' + JSON.stringify(menuSize));

  await menuButton.click();
  await page.locator('.admin-sidebar.is-open').waitFor();
  assert.equal(await menuButton.getAttribute('aria-expanded'), 'true',
    'Opening administrator navigation must update its expanded state.');
  await page.waitForFunction(() => document.body.style.overflow === 'hidden',
    null, { timeout: 3000 });
  assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden',
    'The page behind the administrator drawer must not scroll.');

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.admin-sidebar')?.classList.contains('is-open'));
  assert.equal(await menuButton.getAttribute('aria-expanded'), 'false',
    'Escape must close administrator navigation.');
  await page.waitForFunction(() => document.body.style.overflow === '',
    null, { timeout: 3000 });
  assert.equal(await page.evaluate(() => document.body.style.overflow), '',
    'Closing administrator navigation must restore page scrolling.');

  await menuButton.click();
  await page.locator('.admin-sidebar.is-open').waitFor();
  const sidebarSize = await page.locator('.admin-sidebar').evaluate((element) => ({
    zIndex: Number(getComputedStyle(element).zIndex),
    height: element.getBoundingClientRect().height,
    viewportHeight: window.innerHeight,
  }));
  assert.ok(sidebarSize.zIndex > 1000 && sidebarSize.height >= sidebarSize.viewportHeight - 1,
    'Administrator drawer must cover the screen and stay above the overlay: ' + JSON.stringify(sidebarSize));

  const closeLink = page.locator('.admin-sidebar').getByRole('link', { name: 'Help and guides' });
  await closeLink.click();
  await page.getByRole('heading', { name: /step by step/i }).waitFor();

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 740 });
    const mobileLayout = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      contentRight: document.querySelector('.admin-main-content').getBoundingClientRect().right,
    }));
    assert.ok(mobileLayout.document <= mobileLayout.viewport + 1,
      'Administrator page overflowed at ' + width + 'px: ' + JSON.stringify(mobileLayout));
    assert.ok(mobileLayout.contentRight <= width + 1,
      'Administrator content must stay within the viewport at ' + width + 'px: ' + JSON.stringify(mobileLayout));
  }
  await page.close();
});



test('teacher attendance keeps its assigned class and saved roster available for corrections on phones', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const students = [
    { _id: 'attendance-child-1', firstName: 'Aarav', middleName: 'Demo', lastName: 'Patel', stuNo: 'GR-3001', standard: 'ENG JR.', attendanceStatus: 'present', attendanceRecordId: 'attendance-record-1' },
    { _id: 'attendance-child-2', firstName: 'Mira', middleName: 'Demo', lastName: 'Shah', stuNo: 'GR-3002', standard: 'ENG JR.' },
  ];
  const teacherAttendance = {
    standard: 'ENG JR.',
    students,
    savedPayloads: [],
  };
  const savedPayloads = teacherAttendance.savedPayloads;
  await mockSchoolApi(page, { userRole: 'teacher', teacherAttendance });

  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('teacher@example.com');
  await page.locator('#login-password').fill('teacher-initial-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL((url) => url.pathname.endsWith('/teacher-dashboard'));
  await page.locator('.teacher-mobile-nav').getByRole('button', { name: 'Attendance' }).click();
  await page.getByRole('heading', { name: 'Take attendance' }).first().waitFor();
  await page.locator('.attendance-mobile-card').first().waitFor();

  const classSelect = page.locator('#teacher-attendance-class');
  assert.equal(await classSelect.inputValue(), 'ENG JR.');
  assert.equal(await classSelect.isDisabled(), true);
  assert.equal(await page.locator('.attendance-mobile-card').count(), 2);
  assert.equal(await page.locator('.attendance-roster-card').isVisible(), false,
    'The wide attendance table should be replaced by phone cards.');

  const miraCard = page.locator('.attendance-mobile-card').filter({ hasText: 'Mira Demo Shah' });
  const markPresent = miraCard.getByRole('radio', { name: 'Present' });
  const markAbsent = miraCard.getByRole('radio', { name: 'Absent' });
  assert.equal(await markPresent.isVisible(), true);
  await markAbsent.check();
  const reason = page.getByLabel('Reason for absence');
  await reason.fill('Medical appointment');

  const saveButton = page.getByRole('button', { name: 'Save attendance' });
  assert.equal(await saveButton.isEnabled(), true);
  await saveButton.click();
  await page.getByRole('status').filter({ hasText: 'saved successfully' }).waitFor();
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0].studentDetails.length, 2);
  assert.equal(savedPayloads[0].studentDetails.find((entry) => entry.studentId === 'attendance-child-2')?.reason, 'Medical appointment');

  // Saving must not clear the only class a teacher is allowed to access.
  assert.equal(await classSelect.inputValue(), 'ENG JR.');
  assert.equal(await page.locator('.attendance-mobile-card').count(), 2);
  assert.equal(await saveButton.isDisabled(), true, 'A saved register should not be resubmitted until it is changed.');

  await miraCard.getByRole('radio', { name: 'Present' }).check();
  assert.equal(await saveButton.isEnabled(), true);
  await saveButton.click();
  await page.getByRole('status').filter({ hasText: 'saved successfully' }).waitFor();
  assert.equal(savedPayloads.length, 2, 'Teachers should be able to correct and re-save the same class register.');
  assert.equal(await classSelect.inputValue(), 'ENG JR.');
  assert.equal(await page.locator('.attendance-mobile-card').count(), 2);

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      cards: Array.from(document.querySelectorAll('.attendance-mobile-card')).map((card) => ({
        width: card.getBoundingClientRect().width,
        right: card.getBoundingClientRect().right,
      })),
      choices: Array.from(document.querySelectorAll('.attendance-mobile-choices .attendance-choice')).map((choice) => ({
        height: choice.getBoundingClientRect().height,
        right: choice.getBoundingClientRect().right,
      })),
    }));
    assert.ok(dimensions.document <= dimensions.viewport + 1,
      'Teacher attendance must not overflow at ' + width + 'px: ' + JSON.stringify(dimensions));
    assert.ok(dimensions.cards.every((card) => card.width <= width + 1 && card.right <= width + 1),
      'Attendance cards must remain inside the phone viewport: ' + JSON.stringify(dimensions));
    assert.ok(dimensions.choices.every((choice) => choice.height >= 44 && choice.right <= width + 1),
      'Attendance choices must remain easy to tap and inside the viewport: ' + JSON.stringify(dimensions));
  }
  await page.close();
});


test('teacher daily work reports are easy to submit and review on phone screens', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  let reports = [{
    _id: 'teacher-report-1',
    date: '2026-11-24',
    TimeIn: '09:00',
    TimeOut: '13:00',
    subject: 'Storytelling and phonics',
    standard: 'ENG JR.',
    dailyWorkReport: 'Read a picture story, practised letter sounds and completed a group activity.',
    totalStudents: 22,
    todaysWorkingHours: 4,
  }];
  const submittedPayloads = [];

  await mockSchoolApi(page, { userRole: 'teacher' });
  await page.route('**/api/attendance/teacher-class', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ standard: 'ENG JR.' }),
  }));
  await page.route('**/api/dailyWorkReport', async (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      const payload = request.postDataJSON();
      submittedPayloads.push(payload);
      reports = [{
        _id: 'teacher-report-2',
        date: '2026-11-25',
        ...payload,
        todaysWorkingHours: 3.5,
      }, ...reports];
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ message: 'Daily work report submitted successfully.', report: reports[0] }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(reports),
    });
  });

  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('teacher@example.com');
  await page.locator('#login-password').fill('teacher-initial-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL((url) => url.pathname.endsWith('/teacher-dashboard'));
  await page.locator('.teacher-mobile-nav').getByRole('button', { name: 'Daily report' }).click();
  await page.getByRole('heading', { name: 'Daily work report', exact: true }).waitFor();

  const reportCards = page.locator('.daily-report-mobile-list .daily-report-mobile-card');
  await reportCards.first().waitFor();
  assert.equal(await reportCards.count(), 1);
  assert.equal(await page.locator('.daily-report-table-wrap').isVisible(), false,
    'The wide report table should be replaced by stacked report cards on phones.');

  await page.getByRole('searchbox', { name: 'Search your reports' }).fill('phonics');
  assert.equal(await reportCards.count(), 1);
  await page.getByRole('searchbox', { name: 'Search your reports' }).fill('does not exist');
  assert.equal(await reportCards.count(), 0);
  await page.getByRole('button', { name: 'Clear all' }).click();
  assert.equal(await reportCards.count(), 1);

  await page.getByLabel('Time in').fill('09:00');
  await page.getByLabel('Time out').fill('12:30');
  await page.locator('#report-subject').fill('Art and colours');
  await page.waitForFunction(() => document.querySelector('#report-standard')?.value === 'ENG JR.');
  assert.equal(await page.locator('#report-standard').inputValue(), 'ENG JR.');
  await page.getByLabel('Number of students').fill('20');
  await page.getByLabel('What did you work on today?').fill('Children explored primary colours through painting and sorting.');
  await page.getByRole('button', { name: 'Submit work report' }).click();
  await page.getByRole('status').filter({ hasText: 'submitted successfully' }).waitFor();
  assert.equal(submittedPayloads.length, 1);
  assert.equal(submittedPayloads[0].standard, 'ENG JR.');
  assert.equal(submittedPayloads[0].totalStudents, 20);
  await page.waitForFunction(() => document.querySelectorAll('.daily-report-mobile-card').length === 2);
  assert.equal(await reportCards.count(), 2);
  await reportCards.first().getByText('Art and colours', { exact: true }).waitFor();

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      cards: Array.from(document.querySelectorAll('.daily-report-mobile-card')).map((card) => ({
        width: card.getBoundingClientRect().width,
        right: card.getBoundingClientRect().right,
      })),
    }));
    assert.ok(dimensions.document <= dimensions.viewport + 1,
      'Teacher report page must not overflow at ' + width + 'px: ' + JSON.stringify(dimensions));
    assert.ok(dimensions.cards.every((card) => card.width <= width + 1 && card.right <= width + 1),
      'Each teacher report card must fit inside the phone at ' + width + 'px: ' + JSON.stringify(dimensions));
  }
  await page.close();
});


test('parent family engagement is touch-friendly and completes family tasks on mobile', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  let homework = [{
    id: 'homework-1',
    title: 'Practice letter A',
    standard: 'Nursery',
    dueDate: '2026-11-30T18:30:00.000Z',
    instructions: 'Practise the letter A sound and find three objects that begin with A.',
    children: [{
      id: 'child-1',
      name: 'Aarav Patel',
      admissionNumber: 'GR-1001',
      submitted: false,
    }],
  }];
  let complaints = [];
  let polls = [{
    id: 'poll-1',
    question: 'Which activity should we plan next?',
    description: 'Choose one activity for the next class celebration.',
    standard: 'Nursery',
    endsAt: '2026-11-29T18:30:00.000Z',
    status: 'Open',
    isActive: true,
    hasVoted: false,
    options: ['Story time', 'Art and craft'],
    results: [0, 0],
    totalVotes: 0,
  }];
  let schoolMessages = [{
    id: 'school-message-1',
    title: 'Bring a water bottle',
    priority: 'normal',
    createdAt: '2026-11-24T06:00:00.000Z',
    message: 'Please send a labelled water bottle with your child every day.',
    hasRead: false,
  }];
  const submittedHomework = [];
  const sentComplaints = [];
  const submittedVotes = [];
  const readMessages = [];

  await page.context().addCookies([
    { name: 'preschool_session', value: 'parent-browser-smoke-token', domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' },
    { name: 'preschool_csrf', value: 'parent-browser-smoke-csrf', domain: '127.0.0.1', path: '/', sameSite: 'Lax' },
  ]);
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    let status = 200;
    let body = {};

    if (path === '/api/auth/me' && method === 'GET') {
      body = {
        csrfToken: 'parent-browser-smoke-csrf',
        user: {
          id: 'parent-user-1',
          username: 'Riya Patel',
          email: 'riya@example.com',
          role: 'parent',
          memberships: [],
          parentAccount: { mode: 'legacy_single_school', status: 'active', studentCount: 1 },
        },
      };
    } else if (path === '/api/parent-portal/summary' && method === 'GET') {
      body = {
        schoolName: 'Blooming Buds Preschool',
        date: '2026-11-25',
        children: 1,
        attendanceToday: { present: 1, absent: 0 },
        fees: { outstanding: 1200, currency: 'INR' },
      };
    } else if (path === '/api/parent-portal/children' && method === 'GET') {
      body = {
        total: 1,
        children: [{
          id: 'child-1',
          name: 'Aarav Patel',
          admissionNumber: 'GR-1001',
          className: 'Nursery',
          academicYear: '2026-2027',
          dateOfBirth: '2023-05-10',
        }],
      };
    } else if (path === '/api/school-engagement/parent/homework' && method === 'GET') {
      body = { homework };
    } else if (/^\/api\/school-engagement\/parent\/homework\/[^/]+\/submissions$/.test(path) && method === 'POST') {
      const payload = request.postDataJSON();
      submittedHomework.push(payload);
      homework = homework.map((item) => ({
        ...item,
        children: item.children.map((child) => child.id === payload.studentId
          ? { ...child, submitted: true, submittedAt: '2026-11-25T08:00:00.000Z' }
          : child),
      }));
      body = { message: 'Homework marked as completed.' };
      status = 201;
    } else if (path === '/api/school-engagement/parent/complaints' && method === 'GET') {
      body = { complaints };
    } else if (path === '/api/school-engagement/parent/complaints' && method === 'POST') {
      const payload = request.postDataJSON();
      sentComplaints.push(payload);
      complaints = [{
        id: 'complaint-1',
        ...payload,
        child: { id: 'child-1', name: 'Aarav Patel' },
        status: 'open',
        createdAt: '2026-11-25T08:05:00.000Z',
      }, ...complaints];
      body = { message: 'Your message has been sent privately to the school.' };
      status = 201;
    } else if (path === '/api/school-engagement/parent/polls' && method === 'GET') {
      body = { polls };
    } else if (/^\/api\/school-engagement\/parent\/polls\/[^/]+\/votes$/.test(path) && method === 'POST') {
      const payload = request.postDataJSON();
      submittedVotes.push(payload);
      polls = polls.map((poll) => ({
        ...poll,
        hasVoted: true,
        results: poll.results.map((count, index) => count + (index === payload.optionIndex ? 1 : 0)),
        totalVotes: poll.totalVotes + 1,
      }));
      body = { message: 'Your vote has been recorded.' };
      status = 201;
    } else if (path === '/api/school-engagement/parent/messages' && method === 'GET') {
      body = { messages: schoolMessages };
    } else if (/^\/api\/school-engagement\/parent\/messages\/[^/]+\/read$/.test(path) && method === 'POST') {
      const messageId = path.split('/')[5];
      readMessages.push(messageId);
      schoolMessages = schoolMessages.map((item) => item.id === messageId ? { ...item, hasRead: true } : item);
      body = { message: 'Message marked as read.' };
    } else if (path === '/api/announcements' && method === 'GET') {
      body = [{
        _id: 'notice-1',
        title: 'Sports day reminder',
        priority: 'important',
        createdAt: '2026-11-24T06:00:00.000Z',
        message: 'Please send your child in comfortable sports clothes.',
      }];
    }

    await route.fulfill({
      status,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body),
    });
  });

  await page.goto(BASE_URL + '/parent-portal');
  await page.getByRole('heading', { name: 'Family overview' }).waitFor();
  const homeShortcuts = page.locator('.legacy-parent-shortcuts .legacy-parent-shortcut');
  assert.equal(await homeShortcuts.count(), 3, 'The family home should offer three clear shortcuts.');

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const homeDimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      shortcuts: Array.from(document.querySelectorAll('.legacy-parent-shortcut')).map((card) => ({
        width: card.getBoundingClientRect().width,
        right: card.getBoundingClientRect().right,
      })),
    }));
    assert.ok(homeDimensions.document <= homeDimensions.viewport + 1,
      'Parent home must not overflow at ' + width + 'px: ' + JSON.stringify(homeDimensions));
    assert.ok(homeDimensions.shortcuts.every((card) => card.width > 0 && card.right <= width + 1),
      'Every family quick action must remain inside the viewport at ' + width + 'px.');
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // The home shortcut should open the requested private-message tab directly.
  await page.getByRole('button', { name: /Message the school/ }).click();
  await page.getByRole('heading', { name: 'Family engagement' }).waitFor();
  const tabs = page.getByRole('tablist', { name: 'Family engagement' });
  const complaintTab = tabs.getByRole('tab', { name: 'Messages to school' });
  await complaintTab.waitFor();
  assert.equal(await complaintTab.getAttribute('aria-selected'), 'true');
  await page.getByRole('heading', { name: 'Send a private message' }).waitFor();

  // Send a private message for the linked child.
  await page.getByLabel('Child', { exact: true }).selectOption('child-1');
  await page.getByLabel('Category', { exact: true }).selectOption('classroom');
  await page.getByLabel('Subject', { exact: true }).fill('Question about reading practice');
  await page.getByLabel('Message', { exact: true }).fill('Could you please share a little more guidance for home practice?');
  await page.getByRole('button', { name: 'Send to school' }).click();
  await page.getByRole('status').filter({ hasText: 'sent privately to the school' }).waitFor();
  assert.equal(sentComplaints.length, 1);
  assert.equal(sentComplaints[0].studentId, 'child-1');
  assert.equal(sentComplaints[0].category, 'classroom');
  await page.getByText('Question about reading practice', { exact: true }).waitFor();

  // Verify large, readable form controls before switching sections.
  const formControls = await page.locator('.parent-engagement-form input, .parent-engagement-form select, .parent-engagement-form textarea').evaluateAll((items) =>
    items.map((item) => ({ height: item.getBoundingClientRect().height, fontSize: getComputedStyle(item).fontSize }))
  );
  assert.ok(formControls.length >= 4);
  assert.ok(formControls.every((item) => item.height >= 48 && Number.parseFloat(item.fontSize) >= 16),
    'The private-message form should use comfortable touch sizes and avoid mobile browser zoom: ' + JSON.stringify(formControls));

  // Homework completion keeps its optional note attached to the selected child.
  await tabs.getByRole('tab', { name: 'Homework' }).click();
  await page.getByLabel('Note for Aarav Patel').fill('We practised this together today.');
  await page.getByRole('button', { name: 'Mark completed' }).click();
  await page.getByText(/Completed · 25 Nov 2026/).waitFor();
  assert.equal(submittedHomework.length, 1);
  assert.deepEqual(submittedHomework[0], {
    studentId: 'child-1',
    responseText: 'We practised this together today.',
  });

  // Parent poll voting should save and update the visible result.
  await tabs.getByRole('tab', { name: 'Polls' }).click();
  await page.getByLabel('Art and craft').check();
  await page.getByRole('button', { name: 'Submit my vote' }).click();
  await page.getByRole('status').filter({ hasText: 'Your vote has been recorded' }).waitFor();
  assert.deepEqual(submittedVotes[0], { optionIndex: 1 });
  await page.getByText('Your vote has been recorded. Thank you for sharing your view.').waitFor();

  // A direct school message can be marked read.
  await tabs.getByRole('tab', { name: 'Messages', exact: true }).click();
  await page.getByRole('button', { name: 'Mark as read' }).click();
  await page.getByText('Read', { exact: true }).waitFor();
  assert.deepEqual(readMessages, ['school-message-1']);

  // School notices remain accessible inside the same engagement area.
  await tabs.getByRole('tab', { name: 'School notices' }).click();
  await page.getByRole('heading', { name: 'Sports day reminder' }).waitFor();

  // Return to the message form while measuring the full phone-width range.
  await complaintTab.click();
  const tabMetrics = await page.locator('.parent-engagement-tabs').evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    overflowX: getComputedStyle(element).overflowX,
    buttons: Array.from(element.querySelectorAll('button')).map((button) => ({
      width: button.getBoundingClientRect().width,
      height: button.getBoundingClientRect().height,
    })),
  }));
  assert.ok(tabMetrics.scrollWidth > tabMetrics.clientWidth,
    'Parent engagement tabs should scroll horizontally instead of wrapping into multiple rows.');
  assert.equal(tabMetrics.overflowX, 'auto');
  assert.ok(tabMetrics.buttons.every((button) => button.height >= 44),
    'Every engagement tab should have a comfortable touch height.');

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      tabStrip: document.querySelector('.parent-engagement-tabs')?.getBoundingClientRect().width || 0,
      formInputs: Array.from(document.querySelectorAll('.parent-engagement-form input, .parent-engagement-form select, .parent-engagement-form textarea')).map((input) => ({
        height: input.getBoundingClientRect().height,
        fontSize: getComputedStyle(input).fontSize,
      })),
    }));
    assert.ok(dimensions.document <= dimensions.viewport + 1,
      'Parent family engagement must not overflow at ' + width + 'px: ' + JSON.stringify(dimensions));
    assert.ok(dimensions.tabStrip <= width + 1,
      'Parent engagement tabs must stay within the viewport at ' + width + 'px.');
    assert.ok(dimensions.formInputs.every((input) => input.height >= 48 && Number.parseFloat(input.fontSize) >= 16),
      'Parent message form controls must remain touch-sized at ' + width + 'px: ' + JSON.stringify(dimensions));
  }
  await page.close();
});


test('parent attendance, fees, notices, calendar and reports are easy to review on phones', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  const requestedAttendanceRanges = [];
  await page.addInitScript(() => localStorage.setItem('token', 'parent-browser-smoke-token'));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    let body = {};

    if (path === '/api/auth/me' && request.method() === 'GET') {
      body = {
        user: {
          id: 'parent-user-sections',
          username: 'Riya Patel',
          email: 'riya@example.com',
          role: 'parent',
          memberships: [],
          parentAccount: { mode: 'legacy_single_school', status: 'active', studentCount: 1 },
        },
      };
    } else if (path === '/api/parent-portal/summary') {
      body = {
        schoolName: 'Blooming Buds Preschool',
        date: '2026-11-25',
        children: 1,
        attendanceToday: { present: 1, absent: 0 },
        fees: { outstanding: 850 },
      };
    } else if (path === '/api/parent-portal/children') {
      body = {
        total: 1,
        children: [{
          id: 'child-1',
          name: 'Aarav Patel',
          admissionNumber: 'GR-1001',
          className: 'Nursery',
          academicYear: '2026-2027',
          dateOfBirth: '2023-05-10',
          address: 'Surat',
        }],
      };
    } else if (path === '/api/parent-portal/attendance') {
      requestedAttendanceRanges.push({
        from: url.searchParams.get('from'),
        to: url.searchParams.get('to'),
      });
      body = {
        from: '2026-11-01',
        to: '2026-11-25',
        children: [{
          child: { id: 'child-1', name: 'Aarav Patel', admissionNumber: 'GR-1001', className: 'Nursery' },
          records: [
            { date: '2026-11-25', status: 'present', reason: '' },
            { date: '2026-11-24', status: 'absent', reason: 'Fever' },
          ],
        }],
      };
    } else if (path === '/api/parent-portal/fees') {
      body = {
        fees: [{
          id: 'fee-1',
          child: { id: 'child-1', name: 'Aarav Patel', admissionNumber: 'GR-1001' },
          total: 12000,
          paid: 9000,
          discount: 1000,
          outstanding: 2000,
          payments: [
            { date: '20 Nov 2026', time: '10:30 AM', amount: 5000 },
            { date: '05 Oct 2026', time: '09:15 AM', amount: 4000 },
          ],
        }],
      };
    } else if (path === '/api/parent-portal/notices') {
      body = {
        notices: [{
          _id: 'notice-1',
          title: 'Annual day reminder',
          message: 'Please send your child in the assigned costume on Friday.',
          priority: 'important',
          createdAt: '2026-11-24T06:00:00.000Z',
          expiresAt: '2026-12-01T18:30:00.000Z',
        }, {
          _id: 'notice-2',
          title: 'Urgent closure update',
          message: 'The school will open one hour late tomorrow.',
          priority: 'urgent',
          createdAt: '2026-11-25T06:00:00.000Z',
        }],
      };
    } else if (path === '/api/parent-portal/calendar') {
      body = {
        events: [{
          id: 'event-1',
          title: 'Annual day celebration',
          startsAt: '2026-12-10T04:30:00.000Z',
          endsAt: '2026-12-10T08:30:00.000Z',
          audience: 'parents',
          standards: ['Nursery'],
        }],
      };
    } else if (path === '/api/parent-portal/reports') {
      body = {
        reports: [{
          id: 'report-1',
          title: 'Term 1 progress',
          description: 'Learning progress for the first term.',
          className: 'Nursery',
          createdAt: '2026-11-20T06:00:00.000Z',
          children: [{
            id: 'child-1',
            name: 'Aarav Patel',
            admissionNumber: 'GR-1001',
            result: {
              total: 90,
              percentage: 90,
              grade: 'A',
              subjects: [
                { subject: 'Language', mark: 30, date: '20 Nov 2026' },
                { subject: 'Numbers', mark: 28, date: '20 Nov 2026' },
                { subject: 'Creative work', mark: 32, date: '20 Nov 2026' },
              ],
            },
          }],
        }],
      };
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(body),
    });
  });

  await page.goto(BASE_URL + '/parent-portal');
  await page.getByRole('heading', { name: 'Family overview' }).waitFor();

  const mobileNav = page.locator('.legacy-parent-mobile-nav');
  await mobileNav.getByRole('button', { name: 'Attendance' }).click();
  await page.locator('.legacy-parent-topbar h1').getByText('Attendance history').waitFor();
  const attendanceCards = page.locator('.legacy-parent-attendance-card .legacy-parent-mobile-record');
  await attendanceCards.first().waitFor();
  assert.equal(await attendanceCards.count(), 2);
  await page.getByLabel('From').fill('2026-11-01');
  await page.getByLabel('To').fill('2026-11-25');
  await page.getByRole('button', { name: 'Apply dates' }).click();
  await attendanceCards.getByText('Fever', { exact: true }).waitFor();
  assert.deepEqual(requestedAttendanceRanges.at(-1), { from: '2026-11-01', to: '2026-11-25' });
  assert.equal(await page.locator('.legacy-parent-attendance-table').isVisible(), false);

  await mobileNav.getByRole('button', { name: 'Fees' }).click();
  await page.locator('.legacy-parent-topbar h1').getByText('Fee details').waitFor();
  const feeBreakdown = page.locator('.legacy-parent-fee-breakdown-mobile');
  await feeBreakdown.getByText('₹12,000').waitFor();
  await feeBreakdown.getByText('₹2,000').waitFor();
  assert.equal(await feeBreakdown.isVisible(), true);
  assert.equal(await page.locator('.legacy-parent-fee-table').isVisible(), false);
  const paymentCards = page.locator('.legacy-parent-payment-mobile .legacy-parent-mobile-record');
  assert.equal(await paymentCards.count(), 2);
  await paymentCards.first().getByText(/₹5,000/).waitFor();

  await mobileNav.getByRole('button', { name: 'More' }).click();
  const moreSheet = page.getByRole('dialog', { name: 'More from your school' });
  await moreSheet.waitFor();
  await moreSheet.getByRole('button', { name: 'Notices' }).click();
  await page.locator('.legacy-parent-topbar h1').getByText('School notices').waitFor();
  await page.getByRole('heading', { name: 'Annual day reminder' }).waitFor();
  await page.getByRole('heading', { name: 'Urgent closure update' }).waitFor();
  assert.equal(await moreSheet.count(), 0);

  await mobileNav.getByRole('button', { name: 'More' }).click();
  await page.getByRole('dialog', { name: 'More from your school' }).getByRole('button', { name: 'Calendar' }).click();
  await page.locator('.legacy-parent-topbar h1').getByText('School calendar').waitFor();
  await page.getByRole('heading', { name: 'Annual day celebration' }).waitFor();
  assert.equal(await page.locator('.legacy-parent-calendar-date').count(), 1);
  await page.getByLabel('From').fill('2026-12-01');
  await page.getByLabel('To').fill('2026-12-31');
  await page.getByRole('button', { name: 'Apply dates' }).click();

  await mobileNav.getByRole('button', { name: 'More' }).click();
  await page.getByRole('dialog', { name: 'More from your school' }).getByRole('button', { name: 'Reports' }).click();
  await page.locator('.legacy-parent-topbar h1').getByText('Learning reports').waitFor();
  await page.getByRole('heading', { name: 'Term 1 progress' }).waitFor();
  const reportSubjects = page.locator('.legacy-parent-report-subjects .legacy-parent-mobile-record');
  assert.equal(await reportSubjects.count(), 3);
  assert.equal(await page.locator('.legacy-parent-report-table').isVisible(), false);

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll(
        '.legacy-parent-attendance-card,.legacy-parent-fee-card,.legacy-parent-notice-card,.legacy-parent-calendar-card,.legacy-parent-report-result'
      ));
      return {
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
        cards: cards.map((card) => ({
          width: card.getBoundingClientRect().width,
          right: card.getBoundingClientRect().right,
        })),
      };
    });
    assert.ok(dimensions.document <= dimensions.viewport + 1,
      'Parent records must not overflow at ' + width + 'px: ' + JSON.stringify(dimensions));
    assert.ok(dimensions.cards.every((card) => card.width <= width + 1 && card.right <= width + 1),
      'Every parent record card must stay within ' + width + 'px: ' + JSON.stringify(dimensions));
  }
  await page.close();
});


test('teachers can use Save & Next, carry assessment dates forward, edit results and batch-print reports on phones', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await mockSchoolApi(page, { userRole: 'teacher' });
  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('teacher@example.com');
  await page.locator('#login-password').fill('teacher-initial-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL((url) => url.pathname.endsWith('/teacher-dashboard'));

  await page.locator('.teacher-menu-button').click();
  const teacherDrawer = page.locator('.teacher-sidebar.is-open');
  await teacherDrawer.waitFor();
  await page.waitForFunction(() => {
    const drawer = document.querySelector('.teacher-sidebar.is-open');
    return drawer && drawer.getBoundingClientRect().left >= -1;
  });
  const reportCardsNavButton = teacherDrawer.getByRole('button', { name: 'Report cards' });
  await reportCardsNavButton.scrollIntoViewIfNeeded();
  const drawerHitTest = await reportCardsNavButton.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const backdrop = document.querySelector('.teacher-sidebar-backdrop');
    return {
      receivesTap: Boolean(hit && (hit === button || button.contains(hit))),
      hitElement: hit?.tagName + (hit?.className ? "." + String(hit.className).replace(/\s+/g, ".") : ""),
      drawerPosition: getComputedStyle(button.closest('.teacher-sidebar')).position,
      drawerZ: getComputedStyle(button.closest('.teacher-sidebar')).zIndex,
      backdropZ: backdrop ? getComputedStyle(backdrop).zIndex : "missing",
      buttonBounds: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    };
  });
  assert.equal(drawerHitTest.drawerPosition, 'fixed',
    'The mobile teacher drawer must override legacy static positioning: ' + JSON.stringify(drawerHitTest));
  assert.ok(drawerHitTest.receivesTap,
    'The open mobile navigation must receive taps above its backdrop: ' + JSON.stringify(drawerHitTest));
  await reportCardsNavButton.click();
  await page.getByRole('heading', { name: 'Report cards' }).last().waitFor();
  await page.getByRole('button', { name: 'Enter marks' }).click();
  await page.getByRole('heading', { name: 'Student report cards' }).first().waitFor();

  const firstStudentCard = page.locator('.report-student-mobile-card').filter({ hasText: 'Aarav Demo Patel' });
  await firstStudentCard.getByRole('button', { name: 'Enter marks' }).click();
  const marksDialog = page.getByRole('dialog', { name: /Enter marks · Aarav/ });
  await marksDialog.waitFor();
  await marksDialog.getByLabel('One date for all subjects').fill('2026-11-20');
  const marksInputs = marksDialog.locator('.report-entry-mobile-list input[type="number"]');
  assert.equal(await marksInputs.count(), 2);
  await marksInputs.nth(0).fill('18');
  await marksInputs.nth(1).fill('17');

  const mobileInputs = await marksDialog.locator('.report-entry-mobile-fields input').evaluateAll((items) =>
    items.map((item) => ({ height: item.getBoundingClientRect().height, fontSize: getComputedStyle(item).fontSize }))
  );
  assert.ok(mobileInputs.length >= 4);
  assert.ok(mobileInputs.every((item) => item.height >= 48 && Number.parseFloat(item.fontSize) >= 16),
    'Teacher mark and date inputs should be thumb-sized and readable without browser zoom.');

  await marksDialog.getByRole('button', { name: 'Save & next student' }).click();
  await page.getByRole('status').filter({ hasText: /Marks saved\. Ready for Mira Demo Shah/ }).waitFor();
  const nextDialog = page.getByRole('dialog', { name: /Enter marks · Mira/ });
  await nextDialog.waitFor();
  // The next dialog may mount before React has committed all carried date state.
  // Wait for the control value itself so this checks persistence, not render timing.
  await page.waitForFunction(() =>
    document.querySelector('#report-common-assessment-date')?.value === '2026-11-20'
  );
  await page.waitForFunction(() =>
    document.querySelector('.report-entry-mobile-list input[type="date"]')?.value === '2026-11-20'
  );
  assert.equal(await nextDialog.getByLabel('One date for all subjects').inputValue(), '2026-11-20');
  assert.equal(await nextDialog.getByLabel('Assessment date', { exact: true }).first().inputValue(), '2026-11-20');
  await nextDialog.locator('.report-entry-mobile-list input[type="number"]').nth(0).fill('20');
  await nextDialog.locator('.report-entry-mobile-list input[type="number"]').nth(1).fill('19');
  await nextDialog.getByRole('button', { name: 'Save marks' }).click();
  await nextDialog.waitFor({ state: 'detached' });
  await page.getByRole('status').filter({ hasText: 'Marks saved successfully' }).waitFor();

  const updatedFirstCard = page.locator('.report-student-mobile-card').filter({ hasText: 'Aarav Demo Patel' });
  await updatedFirstCard.getByRole('button', { name: 'Edit marks' }).click();
  const editDialog = page.getByRole('dialog', { name: /Enter marks · Aarav/ });
  await editDialog.waitFor();
  await page.waitForFunction(() => document.querySelector('#report-mobile-mark-0')?.value === '18');
  assert.equal(await editDialog.locator('.report-entry-mobile-list input[type="date"]').first().inputValue(), '2026-11-20');
  assert.equal(await editDialog.locator('.report-entry-mobile-list input[type="number"]').first().inputValue(), '18');
  await editDialog.locator('.report-entry-mobile-list input[type="number"]').first().fill('19');
  await editDialog.getByRole('button', { name: 'Save marks' }).click();
  await editDialog.waitFor({ state: 'detached' });
  await updatedFirstCard.getByText('36', { exact: true }).waitFor();
  await updatedFirstCard.getByText('18%', { exact: true }).waitFor();

  await page.getByLabel('Select all completed reports shown').check();
  await page.getByRole('button', { name: /Print selected \(2\)/ }).click();
  const printDialog = page.getByRole('dialog', { name: /Report card preview · 2 students/ });
  await printDialog.waitFor();
  assert.equal(await printDialog.locator('.report-card-print-page').count(), 2);
  await printDialog.getByRole('heading', { name: 'Nursery Term 1' }).first().waitFor();
  await page.getByText('18.00%', { exact: true }).waitFor();
  await page.getByText('19.50%', { exact: true }).waitFor();

  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      document: document.documentElement.scrollWidth,
      printCards: Array.from(document.querySelectorAll('.report-card')).map((card) => ({
        width: card.getBoundingClientRect().width,
        right: card.getBoundingClientRect().right,
      })),
    }));
    assert.ok(dimensions.document <= dimensions.viewport + 1,
      'Teacher report preview must not overflow at ' + width + 'px: ' + JSON.stringify(dimensions));
    assert.ok(dimensions.printCards.length === 2 && dimensions.printCards.every((card) => card.width <= width + 1 && card.right <= width + 1),
      'Every printable report card must fit the viewport at ' + width + 'px: ' + JSON.stringify(dimensions));
  }
  await page.close();
});

test('teacher report cards with ten subjects print exactly one A4 page per student without a trailing blank page', async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const subjectData = Array.from({ length: 10 }, (_, index) => ({
    subject: 'Learning Area ' + String(index + 1).padStart(2, '0'),
    mark: 70 + (index % 10),
    date: '2026-11-20',
  }));
  const total = subjectData.reduce((sum, entry) => sum + entry.mark, 0);
  const seededReport = {
    subjectData,
    total,
    percentage: Number((total / (subjectData.length * 100) * 100).toFixed(2)),
    grade: 'B',
  };
  await mockSchoolApi(page, {
    userRole: 'teacher',
    seedTeacherMarks: {
      'teacher-child-1': seededReport,
      'teacher-child-2': seededReport,
    },
  });

  await page.goto(BASE_URL + '/login');
  await page.getByRole('textbox', { name: 'Email address' }).fill('teacher@example.com');
  await page.locator('#login-password').fill('teacher-initial-password');
  await page.getByRole('button', { name: 'Sign in securely' }).click();
  await page.waitForURL((url) => url.pathname.endsWith('/teacher-dashboard'));

  await page.locator('.teacher-menu-button').click();
  const drawer = page.locator('.teacher-sidebar.is-open');
  await drawer.waitFor();
  await drawer.getByRole('button', { name: 'Report cards' }).click();
  await page.getByRole('heading', { name: 'Report cards' }).last().waitFor();

  await page.getByRole('button', { name: 'Enter marks' }).click();
  await page.getByRole('heading', { name: 'Student report cards', level: 2 }).waitFor();
  await page.getByRole('checkbox', { name: 'Select all completed reports shown' }).check();
  await page.getByRole('button', { name: /Print selected \(2\)/ }).click();

  const printDialog = page.getByRole('dialog', { name: /Report card preview · 2 students/ });
  await printDialog.waitFor();
  const printArea = page.locator('#print-area');
  assert.equal(await printArea.locator('.report-card-print-page').count(), 2);
  assert.equal(await printArea.locator('.report-card-density-tight,.report-card-density-compact').count(), 0,
    'The ten-subject design should use one consistent readable layout.');
  assert.equal(await printArea.locator('.report-marks-table tbody tr').count(), 20,
    'All ten subject rows must be retained on both report cards.');
  await printArea.getByText('Blooming Buds Preschool', { exact: true }).first().waitFor();
  await printArea.getByText('Aarav Demo Patel').waitFor();
  await printArea.getByText('Mira Demo Shah').waitFor();

  await page.emulateMedia({ media: 'print' });
  const metrics = await printArea.evaluate((area) =>
    Array.from(area.querySelectorAll('.report-card-print-page')).map((card) => {
      const bounds = card.getBoundingClientRect();
      return {
        height: bounds.height,
        contentHeight: card.scrollHeight,
      };
    })
  );
  assert.equal(metrics.length, 2, 'Both selected students must remain in the print document.');
  const a4PrintableHeightPx = 281 * (96 / 25.4);
  assert.ok(metrics.every((card) => card.height <= a4PrintableHeightPx + 2),
    'Each ten-subject report must fit within one A4 portrait page: ' + JSON.stringify(metrics));
  assert.ok(metrics.every((card) => card.contentHeight <= card.height + 1),
    'The one-page report layout must not clip any subject or signature content: ' + JSON.stringify(metrics));

  assert.equal(await printArea.evaluate((area) => area.closest('#root')), null,
    'The print preview must be isolated from the dashboard layout.');
  const batchPdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
  const batchPdfPageCount = (batchPdf.toString('latin1').match(/\/Type\s*\/Page\b/g) || []).length;
  assert.equal(batchPdfPageCount, 2,
    'Printing two selected students should create exactly two A4 pages, with no dashboard or trailing pages. Actual: ' + batchPdfPageCount);

  await page.emulateMedia({ media: 'screen' });
  await printDialog.getByRole('button', { name: 'Close preview' }).click();
  const singleStudentCard = page.locator('.report-student-mobile-card').filter({ hasText: 'Aarav Demo Patel' });
  await singleStudentCard.getByRole('button', { name: 'Print', exact: true }).click();
  const singlePrintDialog = page.getByRole('dialog', { name: /Report card preview · 1 student/ });
  await singlePrintDialog.waitFor();
  await page.emulateMedia({ media: 'print' });
  const singlePdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
  const singlePdfText = singlePdf.toString('latin1');
  const singlePdfPageCount = (singlePdfText.match(/\/Type\s*\/Page\b/g) || []).length;
  const singlePdfMediaBoxes = Array.from(singlePdfText.matchAll(/\/MediaBox\s*\[([^\]]+)\]/g), (match) => match[1]);
  const singlePrintDiagnostics = await page.evaluate(() => {
    const area = document.querySelector('#print-area');
    const card = area?.querySelector('.report-card-print-page');
    if (!card) return { missingCard: true };
    const styles = getComputedStyle(card);
    const header = card.querySelector('.report-card-header');
    const details = card.querySelector('.report-student-details');
    return {
      cardCount: area.children.length,
      cardHeight: card.getBoundingClientRect().height,
      contentHeight: card.scrollHeight,
      cardWidth: card.getBoundingClientRect().width,
      pageName: styles.page,
      breakAfter: styles.breakAfter,
      pageBreakAfter: styles.pageBreakAfter,
      headerDirection: getComputedStyle(header).flexDirection,
      detailsColumns: getComputedStyle(details).gridTemplateColumns,
      smallViewport: matchMedia('(max-width:760px)').matches,
      rootDisplay: getComputedStyle(document.querySelector('#root')).display,
      areaParent: area.parentElement?.className,
    };
  });
  assert.equal(singlePdfPageCount, 1,
    'A single student report card must print to exactly one A4 page. Actual: '
    + JSON.stringify({ singlePdfPageCount, singlePdfMediaBoxes, singlePrintDiagnostics }));
  await page.close();
});
