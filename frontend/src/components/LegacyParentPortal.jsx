import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import {
  MdSchool, MdDashboard, MdPeople, MdFactCheck, MdCurrencyRupee,
  MdCampaign, MdCalendarMonth, MdAssessment, MdRefresh, MdLogout,
  MdShield, MdCheckCircle, MdErrorOutline, MdHistory,
  MdReceiptLong, MdArrowForward, MdEventAvailable, MdMenuBook,
  MdOutlineAccountCircle, MdForum, MdMenu, MdPoll,
} from "react-icons/md";
import { AuthContext } from "../context/AuthContext.jsx";
import { API_BASE_URL } from "../api.js";
import "../legacy-parent-portal.css";
import "../parent-engagement.css";
import ParentEngagement from "./ParentEngagement.jsx";
import NotificationsBell from "./NotificationsBell.jsx";

const PARENT_NAV = [
  { id: "overview", label: "Home", title: "Family overview", Icon: MdDashboard },
  { id: "children", label: "Children", title: "My children", Icon: MdPeople },
  { id: "attendance", label: "Attendance", title: "Attendance history", Icon: MdFactCheck },
  { id: "fees", label: "Fees", title: "Fee details", Icon: MdCurrencyRupee },
  { id: "notices", label: "Notices", title: "School notices", Icon: MdCampaign },
  { id: "engagement", label: "Homework & more", title: "Homework and family communication", Icon: MdForum },
  { id: "calendar", label: "Calendar", title: "School calendar", Icon: MdCalendarMonth },
  { id: "reports", label: "Reports", title: "Learning reports", Icon: MdAssessment },
  { id: "security", label: "Sign-in help", title: "How parent sign-in works", Icon: MdShield },
];

const MOBILE_PARENT_NAV = PARENT_NAV.filter((item) => ["overview", "attendance", "fees", "engagement"].includes(item.id));
const MORE_PARENT_NAV = PARENT_NAV.filter((item) => !MOBILE_PARENT_NAV.some((primary) => primary.id === item.id));

const localDate = (date) => {
  const value = new Date(date);
  return value.getFullYear() + "-" + String(value.getMonth() + 1).padStart(2, "0") + "-" + String(value.getDate()).padStart(2, "0");
};
const dateLabel = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("en-IN", {
    day: "2-digit", month: "short", year: "numeric",
  }).format(date);
};
const dateTimeLabel = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("en-IN", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(date);
};
const money = (value) => new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", maximumFractionDigits: 2,
}).format(Number(value) || 0);
const getInitials = (name) => String(name || "Child").trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();

async function request(path, { method = "GET", data, params } = {}) {
  const response = await axios({
    url: API_BASE_URL + path,
    method,
    data,
    params,
    headers: {
      ...(localStorage.getItem("token") ? { "x-auth-token": localStorage.getItem("token") } : {}),
    },
  });
  return response.data;
}

function ParentStat({ label, value, hint, tone = "default" }) {
  return (
    <article className={"legacy-parent-stat " + tone}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{hint}</small>
    </article>
  );
}

function EmptyState({ title, detail }) {
  return <div className="legacy-parent-empty"><strong>{title}</strong><p className="mb-0 mt-1">{detail}</p></div>;
}

export default function LegacyParentPortal() {
  const { user, logout } = useContext(AuthContext);
  const [activeTab, setActiveTab] = useState("overview");
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const mobileMoreButtonRef = useRef(null);
  const mobileMoreDialogRef = useRef(null);
  const [engagementStartTab, setEngagementStartTab] = useState("homework");
  const [summary, setSummary] = useState(null);
  const [children, setChildren] = useState([]);
  const [attendance, setAttendance] = useState([]);
  const [fees, setFees] = useState([]);
  const [notices, setNotices] = useState([]);
  const [events, setEvents] = useState([]);
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [attendanceFrom, setAttendanceFrom] = useState(() => {
    const date = new Date(); date.setDate(date.getDate() - 29); return localDate(date);
  });
  const [attendanceTo, setAttendanceTo] = useState(() => localDate(new Date()));
  const [calendarFrom, setCalendarFrom] = useState(() => localDate(new Date()));
  const [calendarTo, setCalendarTo] = useState(() => {
    const date = new Date(); date.setDate(date.getDate() + 90); return localDate(date);
  });

  const loadPortal = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    else setRefreshing(true);
    setErrorMessage("");
    try {
      const [summaryResult, childResult] = await Promise.all([
        request("/api/parent-portal/summary"),
        request("/api/parent-portal/children"),
      ]);
      setSummary(summaryResult);
      setChildren(Array.isArray(childResult.children) ? childResult.children : []);

      if (activeTab === "attendance") {
        const result = await request("/api/parent-portal/attendance", {
          params: { from: attendanceFrom, to: attendanceTo },
        });
        setAttendance(result.children || []);
      } else if (activeTab === "fees") {
        const result = await request("/api/parent-portal/fees");
        setFees(result.fees || []);
      } else if (activeTab === "notices") {
        const result = await request("/api/parent-portal/notices");
        setNotices(result.notices || []);
      } else if (activeTab === "calendar") {
        const result = await request("/api/parent-portal/calendar", {
          params: { from: calendarFrom, to: calendarTo },
        });
        setEvents(result.events || []);
      } else if (activeTab === "reports") {
        const result = await request("/api/parent-portal/reports");
        setReports(result.reports || []);
      }
    } catch (error) {
      setErrorMessage(error.response?.data?.message || "Your family information could not be loaded. Refresh the page or contact the school office.");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [activeTab, attendanceFrom, attendanceTo, calendarFrom, calendarTo]);

  useEffect(() => { loadPortal(); }, [loadPortal]);

  const activeNav = PARENT_NAV.find((item) => item.id === activeTab) || PARENT_NAV[0];
  const accountName = user?.username || "Parent";
  const presentCount = summary?.attendanceToday?.present || 0;
  const absentCount = summary?.attendanceToday?.absent || 0;

  const childNameList = useMemo(() => new Map(children.map((child) => [child.id, child.name])), [children]);

  const chooseMobileTab = (tabId) => {
    setActiveTab(tabId);
    setMobileMoreOpen(false);
  };

  const openEngagement = (tabId = "homework") => {
    setEngagementStartTab(tabId);
    setActiveTab("engagement");
    setMobileMoreOpen(false);
  };

  useEffect(() => {
    if (!mobileMoreOpen) return undefined;
    const dialog = mobileMoreDialogRef.current;
    const getFocusableElements = () => Array.from(dialog?.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    ) || []).filter((element) => element.getClientRects().length > 0);
    const focusable = getFocusableElements();
    focusable[0]?.focus();

    const handleDialogKeydown = (event) => {
      if (event.key === "Escape") {
        setMobileMoreOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const elements = getFocusableElements();
      if (!elements.length) {
        event.preventDefault();
        dialog?.focus();
        return;
      }
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleDialogKeydown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleDialogKeydown);
      mobileMoreButtonRef.current?.focus({ preventScroll: true });
    };
  }, [mobileMoreOpen]);

  const logoutAndNavigate = () => {
    logout();
    window.location.assign("/login");
  };



  return (
    <div className="legacy-parent-portal">
      <aside className="legacy-parent-sidebar" aria-label="Family portal navigation">
        <div className="legacy-parent-brand">
          <span className="legacy-parent-brand-mark"><MdSchool aria-hidden="true" /></span>
          <span><strong>{summary?.schoolName || "Your preschool"}</strong><small>Family portal</small></span>
        </div>
        <div className="legacy-parent-sidebar-label">Your family</div>
        <nav className="legacy-parent-nav">
          {PARENT_NAV.map(({ id, label, Icon }) => (
            <button type="button" key={id} className={activeTab === id ? "active" : ""} onClick={() => setActiveTab(id)} aria-current={activeTab === id ? "page" : undefined}>
              <Icon aria-hidden="true" /><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="legacy-parent-sidebar-spacer" />
        <div className="legacy-parent-user">
          <strong>{accountName}</strong>
          <small>{user?.email || "Parent account"}</small>
          <button type="button" className="legacy-parent-signout" onClick={logoutAndNavigate}><MdLogout /> Sign out</button>
        </div>
      </aside>

      <nav className="legacy-parent-mobile-nav" aria-label="Family quick navigation">
        {MOBILE_PARENT_NAV.map(({ id, label, Icon }) => (
          <button type="button" key={id} className={activeTab === id ? "active" : ""} onClick={() => chooseMobileTab(id)} aria-current={activeTab === id ? "page" : undefined}>
            <Icon aria-hidden="true" />
            <span>{id === "overview" ? "Home" : id === "engagement" ? "Homework" : label}</span>
          </button>
        ))}
        <button ref={mobileMoreButtonRef} type="button" className={mobileMoreOpen || MORE_PARENT_NAV.some((item) => item.id === activeTab) ? "active" : ""} onClick={() => setMobileMoreOpen((open) => !open)} aria-expanded={mobileMoreOpen} aria-haspopup="dialog" aria-controls="parent-mobile-more">
          <MdMenu aria-hidden="true" /><span>More</span>
        </button>
      </nav>

      {mobileMoreOpen && (
        <>
          <button type="button" className="legacy-parent-mobile-more-backdrop" aria-label="Close more navigation" onClick={() => setMobileMoreOpen(false)} />
          <section ref={mobileMoreDialogRef} className="legacy-parent-mobile-more" id="parent-mobile-more" role="dialog" aria-modal="true" aria-labelledby="parent-mobile-more-title" tabIndex={-1}>
            <div className="legacy-parent-mobile-more-heading">
              <div><strong id="parent-mobile-more-title">More from your school</strong><small>Choose another family service</small></div>
              <button type="button" onClick={() => setMobileMoreOpen(false)} aria-label="Close more navigation">×</button>
            </div>
            <div className="legacy-parent-mobile-more-grid">
              {MORE_PARENT_NAV.map(({ id, label, Icon }) => (
                <button type="button" key={id} className={activeTab === id ? "active" : ""} onClick={() => chooseMobileTab(id)}>
                  <Icon aria-hidden="true" /><span>{label}</span>
                </button>
              ))}
            </div>
            <button type="button" className="legacy-parent-mobile-signout" onClick={logoutAndNavigate}><MdLogout aria-hidden="true" /> Sign out</button>
          </section>
        </>
      )}

      <main className="legacy-parent-main">
        <header className="legacy-parent-topbar">
          <div>
            <h1>{activeNav.title}</h1>
            <p>Welcome back, {accountName}. Your family information is here.</p>
          </div>
          <div className="legacy-parent-top-actions">
            {(user?.role === "admin" || user?.role === "teacher") && (
              <button type="button" className="legacy-parent-refresh" onClick={() => window.location.assign(user.role === "admin" ? "/dashboard/home" : "/teacher-dashboard")}>
                <MdOutlineAccountCircle aria-hidden="true" /> Staff workspace
              </button>
            )}
            <button type="button" className="legacy-parent-refresh" onClick={() => loadPortal({ quiet: true })} disabled={refreshing || loading}>
              <MdRefresh aria-hidden="true" /> {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </header>

        {errorMessage && <div className="legacy-parent-alert error" role="alert">{errorMessage}</div>}
        {loading && !summary ? <div className="legacy-parent-empty" role="status">Loading your family portal…</div> : (
          <>
            {activeTab === "overview" && (
              <>
                <section className="legacy-parent-welcome">
                  <div>
                    <span>YOUR FAMILY SPACE</span>
                    <h2>Good day, {accountName}.</h2>
                    <p>Here is a quick view of your children’s school day. Select a section to see more details.</p>
                  </div>
                  <div className="legacy-parent-welcome-date">{dateLabel(summary?.date || new Date())}</div>
                </section>
                <section className="legacy-parent-stats">
                  <ParentStat label="My children" value={summary?.children ?? children.length} hint="Linked to your family login" />
                  <ParentStat label="Present today" value={presentCount} hint="Attendance recorded" tone="present" />
                  <ParentStat label="Absent today" value={absentCount} hint="Please contact the school if needed" tone="absent" />
                  <ParentStat label="Fee balance" value={money(summary?.fees?.outstanding)} hint="Total outstanding for your family" />
                </section>
                <section className="legacy-parent-shortcuts" aria-label="Family quick actions">
                  <button type="button" className="legacy-parent-shortcut homework" onClick={() => openEngagement("homework")}>
                    <span className="legacy-parent-shortcut-icon"><MdMenuBook aria-hidden="true" /></span>
                    <span><strong>Homework & activities</strong><small>Review tasks and mark them complete</small></span>
                    <MdArrowForward aria-hidden="true" />
                  </button>
                  <button type="button" className="legacy-parent-shortcut messages" onClick={() => openEngagement("complaints")}>
                    <span className="legacy-parent-shortcut-icon"><MdForum aria-hidden="true" /></span>
                    <span><strong>Message the school</strong><small>Send a private family message</small></span>
                    <MdArrowForward aria-hidden="true" />
                  </button>
                  <button type="button" className="legacy-parent-shortcut polls" onClick={() => openEngagement("polls")}>
                    <span className="legacy-parent-shortcut-icon"><MdPoll aria-hidden="true" /></span>
                    <span><strong>School polls</strong><small>Share your opinion on school activities</small></span>
                    <MdArrowForward aria-hidden="true" />
                  </button>
                </section>
                <section className="legacy-parent-panel">
                  <div className="legacy-parent-panel-heading">
                    <div><h2>Your children</h2><p>Only children matched to your registered family contact are shown.</p></div>
                    <button type="button" className="legacy-parent-secondary-btn" onClick={() => setActiveTab("children")}>View all <MdArrowForward /></button>
                  </div>
                  {children.length ? (
                    <div className="legacy-parent-child-grid">{children.map((child) => (
                      <article className="legacy-parent-child-card" key={child.id}>
                        <span className="legacy-parent-child-avatar">{getInitials(child.name)}</span>
                        <div>
                          <h3>{child.name}</h3><p>{child.className || "Class not assigned"} · GR No. {child.admissionNumber || "—"}</p>
                          <small>{child.academicYear || "Current academic year"}</small>
                        </div>
                      </article>
                    ))}</div>
                  ) : <EmptyState title="No child records linked" detail="Contact your preschool office to verify that your GR number and registered phone are correct." />}
                </section>
              </>
            )}

            {activeTab === "children" && (
              <section className="legacy-parent-panel">
                <div className="legacy-parent-panel-heading"><div><h2>My children</h2><p>Basic details from your preschool admission records.</p></div></div>
                {children.length ? <div className="legacy-parent-child-grid">{children.map((child) => (
                  <article className="legacy-parent-child-card" key={child.id}>
                    <span className="legacy-parent-child-avatar">{getInitials(child.name)}</span>
                    <div><h3>{child.name}</h3><p>{child.className || "Class not assigned"} · GR No. {child.admissionNumber || "—"}</p><small>Academic year: {child.academicYear || "—"} · Date of birth: {dateLabel(child.dateOfBirth)}</small>{child.address && <small>{child.address}</small>}</div>
                  </article>
                ))}</div> : <EmptyState title="No children available" detail="Please ask the school office to check your family link." />}
              </section>
            )}

            {activeTab === "attendance" && (
              <section className="legacy-parent-panel">
                <div className="legacy-parent-panel-heading"><div><h2>Attendance history</h2><p>Review present and absent days for each linked child.</p></div></div>
                <div className="legacy-parent-filters legacy-parent-date-filters">
                  <label htmlFor="parent-attendance-from">From<input id="parent-attendance-from" type="date" value={attendanceFrom} max={attendanceTo} onChange={(event) => setAttendanceFrom(event.target.value)} /></label>
                  <label htmlFor="parent-attendance-to">To<input id="parent-attendance-to" type="date" value={attendanceTo} min={attendanceFrom} onChange={(event) => setAttendanceTo(event.target.value)} /></label>
                  <button type="button" className="legacy-parent-primary-btn" onClick={() => loadPortal({ quiet: false })}>Apply dates</button>
                </div>
                {attendance.length ? attendance.map(({ child, records }) => (
                  <article className="legacy-parent-card legacy-parent-attendance-card" key={child.id}>
                    <div className="legacy-parent-attendance-heading">
                      <div><h3>{child.name}</h3><small>{child.className || "Class not assigned"} · GR No. {child.admissionNumber || "—"}</small></div>
                      <span className="legacy-parent-attendance-count">{records.length} {records.length === 1 ? "day" : "days"}</span>
                    </div>
                    {records.length ? (
                      <>
                        <div className="legacy-parent-mobile-record-list" aria-label={"Attendance records for " + child.name}>
                          {records.map((record, index) => (
                            <article className="legacy-parent-mobile-record" key={record.date + index}>
                              <div><strong>{dateLabel(record.date)}</strong><span className={"legacy-parent-status " + record.status}>{record.status}</span></div>
                              {record.status === "absent" && record.reason && <p>{record.reason}</p>}
                            </article>
                          ))}
                        </div>
                        <div className="legacy-parent-table-wrap legacy-parent-attendance-table">
                          <table className="legacy-parent-table"><thead><tr><th>Date</th><th>Status</th><th>Reason</th></tr></thead><tbody>{records.map((record, index) => <tr key={record.date + index}><td>{dateLabel(record.date)}</td><td><span className={"legacy-parent-status " + record.status}>{record.status}</span></td><td>{record.reason || "—"}</td></tr>)}</tbody></table>
                        </div>
                      </>
                    ) : <small>No attendance saved in this date range.</small>}
                  </article>
                )) : !loading && <EmptyState title="No attendance history" detail="Attendance saved by your preschool will appear here." />}
              </section>
            )}

            {activeTab === "fees" && (
              <section className="legacy-parent-panel">
                <div className="legacy-parent-panel-heading"><div><h2>Fee details</h2><p>See total fees, payments received, discount and balance due.</p></div></div>
                {fees.length ? <div className="legacy-parent-card-list">{fees.map((fee) => {
                  const child = fee.child || {};
                  const payments = fee.payments || fee.transactions || [];
                  const childName = child.name || fee.childName || childNameList.get(child.id || fee.childId) || "Student";
                  const admissionNumber = child.admissionNumber || fee.admissionNumber || "—";
                  const invoiceLabel = fee.invoiceNumber || fee.academicYear || fee.dueDate ? [fee.invoiceNumber, fee.academicYear, fee.dueDate ? "Due " + dateLabel(fee.dueDate) : ""].filter(Boolean).join(" · ") : "";
                  return (
                    <article className="legacy-parent-card legacy-parent-fee-card" key={fee.id}>
                      <div className="legacy-parent-panel-heading">
                        <div><h3>{childName}</h3><small>GR No. {admissionNumber}{fee.className || child.className ? " · " + (fee.className || child.className) : ""}</small>{invoiceLabel && <small className="legacy-parent-invoice-meta">{invoiceLabel}</small>}</div>
                        <span className={"legacy-parent-status " + (Number(fee.outstanding) > 0 ? "due" : "paid")}>{Number(fee.outstanding) > 0 ? "Balance due" : "Paid"}</span>
                      </div>
                      <div className="legacy-parent-mobile-record-list legacy-parent-fee-breakdown-mobile" aria-label={"Fee breakdown for " + childName}>
                        <div><span>Total fees</span><strong>{money(fee.total)}</strong></div>
                        <div><span>Paid</span><strong>{money(fee.paid)}</strong></div>
                        <div><span>Discount</span><strong>{money(fee.discount)}</strong></div>
                        <div className="outstanding"><span>Outstanding</span><strong>{money(fee.outstanding)}</strong></div>
                      </div>
                      <div className="legacy-parent-table-wrap legacy-parent-fee-table mt-3"><table className="legacy-parent-table"><tbody>
                        <tr><th>Total fees</th><td>{money(fee.total)}</td></tr>
                        <tr><th>Paid</th><td>{money(fee.paid)}</td></tr>
                        <tr><th>Discount</th><td>{money(fee.discount)}</td></tr>
                        <tr><th>Outstanding</th><td><strong>{money(fee.outstanding)}</strong></td></tr>
                      </tbody></table></div>
                      {payments.length > 0 && (
                        <div className="legacy-parent-payment-history mt-3">
                          <strong className="small">Payment history</strong>
                          <div className="legacy-parent-mobile-record-list legacy-parent-payment-mobile" aria-label={"Payments for " + childName}>
                            {payments.map((payment, index) => (
                              <article className="legacy-parent-mobile-record" key={payment.receiptNumber || index}>
                                <div><strong>{payment.transactionAt ? dateTimeLabel(payment.transactionAt) : [payment.date, payment.time].filter(Boolean).join(" ") || "Date not recorded"}</strong><span className={payment.type === "refund" ? "legacy-parent-status absent" : "legacy-parent-status paid"}>{payment.type === "refund" ? "Refund" : "Payment"}</span></div>
                                <p>{money(payment.amount)}{payment.method ? " · " + payment.method : ""}{payment.receiptNumber ? " · Receipt " + payment.receiptNumber : ""}</p>
                                {payment.reason && <small>{payment.reason}</small>}
                              </article>
                            ))}
                          </div>
                          <div className="legacy-parent-table-wrap legacy-parent-payment-table mt-2"><table className="legacy-parent-table"><thead><tr><th>Date</th><th>Time</th><th>Amount</th></tr></thead><tbody>{payments.map((payment, index) => <tr key={payment.receiptNumber || index}><td>{payment.transactionAt ? dateLabel(payment.transactionAt) : payment.date || "—"}</td><td>{payment.transactionAt ? new Date(payment.transactionAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : payment.time || "—"}</td><td>{money(payment.amount)}</td></tr>)}</tbody></table></div>
                        </div>
                      )}
                    </article>
                  );
                })}</div> : <EmptyState title="No fee record available" detail="Fee information will appear here once the school office creates the student's fee record." />}
              </section>
            )}

            {activeTab === "notices" && (
              <section className="legacy-parent-panel">
                <div className="legacy-parent-panel-heading"><div><h2>School notices</h2><p>Important messages shared with parents and families.</p></div><span>{notices.length} updates</span></div>
                {notices.length ? <div className="legacy-parent-card-list">{notices.map((notice) => (
                  <article className={"legacy-parent-card legacy-parent-notice-card priority-" + (notice.priority || "normal")} key={notice._id}>
                    <div className="legacy-parent-panel-heading"><div><h3>{notice.title}</h3><small>Posted {dateLabel(notice.createdAt)}</small></div><span className={"legacy-parent-status " + (notice.priority === "urgent" ? "absent" : notice.priority === "important" ? "due" : "present")}>{notice.priority || "normal"}</span></div>
                    <p>{notice.message}</p>
                    {notice.expiresAt && <small className="legacy-parent-notice-expiry">Available until {dateLabel(notice.expiresAt)}</small>}
                  </article>
                ))}</div> : <EmptyState title="No current school notices" detail="New notices for parents will appear here." />}
              </section>
            )}

            {activeTab === "calendar" && (
              <section className="legacy-parent-panel">
                <div className="legacy-parent-panel-heading"><div><h2>School calendar</h2><p>Upcoming events, holidays and school activities.</p></div></div>
                <div className="legacy-parent-filters legacy-parent-date-filters">
                  <label htmlFor="parent-calendar-from">From<input id="parent-calendar-from" type="date" value={calendarFrom} max={calendarTo} onChange={(event) => setCalendarFrom(event.target.value)} /></label>
                  <label htmlFor="parent-calendar-to">To<input id="parent-calendar-to" type="date" value={calendarTo} min={calendarFrom} onChange={(event) => setCalendarTo(event.target.value)} /></label>
                  <button type="button" className="legacy-parent-primary-btn" onClick={() => loadPortal({ quiet: false })}>Apply dates</button>
                </div>
                {events.length ? <div className="legacy-parent-card-list legacy-parent-calendar-list">{events.map((item) => (
                  <article className="legacy-parent-card legacy-parent-calendar-card" key={item.id}>
                    <div className="legacy-parent-calendar-date"><strong>{new Intl.DateTimeFormat("en-IN", { day: "2-digit" }).format(new Date(item.startsAt))}</strong><span>{new Intl.DateTimeFormat("en-IN", { month: "short" }).format(new Date(item.startsAt))}</span></div>
                    <div className="legacy-parent-calendar-info">
                      <div><h3>{item.title}</h3><small>{dateLabel(item.startsAt)}{item.endsAt && item.endsAt !== item.startsAt ? " – " + dateLabel(item.endsAt) : ""}</small></div>
                      <MdEventAvailable size={22} aria-hidden="true" />
                      {(item.standards || []).length > 0 && <small className="legacy-parent-calendar-audience">For {item.standards.join(", ")}</small>}
                    </div>
                  </article>
                ))}</div> : <EmptyState title="No events in this date range" detail="School calendar events and holidays will appear here." />}
              </section>
            )}

            {activeTab === "engagement" && <ParentEngagement initialTab={engagementStartTab} />}

            {activeTab === "reports" && (
              <section className="legacy-parent-panel">
                <div className="legacy-parent-panel-heading"><div><h2>Learning reports</h2><p>Report cards shared by your preschool for your linked children.</p></div></div>
                {reports.length ? <div className="legacy-parent-card-list">{reports.map((report) => (
                  <article className="legacy-parent-card" key={report.id}>
                    <h3>{report.title}</h3><p>{report.description}</p><small className="d-block mt-2">{report.className} · Published {dateLabel(report.createdAt)}</small>
                    {report.children?.length > 0 && report.children.map((child) => (
                      <div className="legacy-parent-report-result mt-3" key={child.id}>
                        <strong>{child.name} <small>· GR No. {child.admissionNumber || "—"}</small></strong>
                        {child.result ? (
                          <>
                            <div className="legacy-parent-report-metrics">
                              <span>Total <b>{child.result.total}</b></span>
                              <span>Percentage <b>{child.result.percentage.toFixed(1)}%</b></span>
                              {child.result.grade && <span>Grade <b>{child.result.grade}</b></span>}
                            </div>
                            {child.result.subjects?.length > 0 && (
                              <>
                                <div className="legacy-parent-mobile-record-list legacy-parent-report-subjects" aria-label={"Subjects for " + child.name}>
                                  {child.result.subjects.map((subject, index) => (
                                    <article className="legacy-parent-mobile-record" key={subject.subject + index}>
                                      <div><strong>{subject.subject}</strong><span>{subject.mark} marks</span></div>
                                      <small>{subject.date ? dateLabel(subject.date) : "Assessment date not recorded"}</small>
                                    </article>
                                  ))}
                                </div>
                                <div className="legacy-parent-table-wrap legacy-parent-report-table mt-2">
                                  <table className="legacy-parent-table"><thead><tr><th>Subject</th><th>Marks</th><th>Date</th></tr></thead><tbody>
                                    {child.result.subjects.map((subject, index) => <tr key={subject.subject + index}><td>{subject.subject}</td><td>{subject.mark}</td><td>{subject.date || "—"}</td></tr>)}
                                  </tbody></table>
                                </div>
                              </>
                            )}
                          </>
                        ) : <small className="d-block mt-1">The report summary is available. Detailed marks have not been saved for this child yet.</small>}
                      </div>
                    ))}
                  </article>
                ))}</div> : <EmptyState title="No learning reports yet" detail="Report cards released by the preschool will appear here." />}
              </section>
            )}

            {activeTab === "security" && (
              <section className="legacy-parent-panel">
                <div className="legacy-parent-panel-heading">
                  <div>
                    <h2>Sign in to your family portal</h2>
                    <p>Your access is linked to the contact details saved in your preschool records.</p>
                  </div>
                  <MdShield size={25} aria-hidden="true" />
                </div>
                <div className="legacy-parent-card">
                  <h3>Next time, use these two details</h3>
                  <ol className="mb-0">
                    <li>Your child’s exact GR/admission number, or the parent email saved in the child’s school record.</li>
                    <li>The registered parent mobile number saved with the preschool.</li>
                  </ol>
                  <p className="mt-3 mb-0">You do not need to register again or create a separate password for this family portal.</p>
                </div>
                <div className="legacy-parent-card">
                  <h3>Need to change your mobile number?</h3>
                  <p className="mb-0">Contact the preschool office and ask them to update the family contact details in the student record. For your protection, a new number cannot silently create a second account for an already linked child.</p>
                </div>
                <div className="legacy-parent-card">
                  <h3>Keep your family access private</h3>
                  <p className="mb-0">Do not share your registered mobile number or your child’s GR number with anyone outside your family. The school office can help if you cannot sign in.</p>
                </div>
              </section>
            )}
          </>
        )}

        <footer className="legacy-parent-footer">
          <span>{summary?.schoolName || "Your preschool"} · Family portal</span>
          <span>For incorrect family or fee details, contact the school office.</span>
        </footer>
      </main>
    </div>
  );
}
