import React, { useCallback, useContext, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  MdArrowBack, MdNotificationsNone, MdRefresh, MdDoneAll,
  MdOpenInNew, MdClose, MdChevronLeft, MdChevronRight,
} from "react-icons/md";
import { createAuthenticatedApi } from "../api.js";
import { AuthContext } from "../context/AuthContext.jsx";
import "../notifications.css";

const api = createAuthenticatedApi();
const CATEGORY_OPTIONS = [
  ["all", "All categories"],
  ["announcement", "School notices"],
  ["school_message", "School messages"],
  ["homework", "Homework"],
  ["poll", "Polls"],
  ["parent_complaint", "Family messages"],
  ["complaint_reply", "School replies"],
  ["attendance", "Attendance"],
  ["fee_payment", "Fee payments"],
  ["report_card", "Report cards"],
  ["calendar_event", "Calendar"],
  ["daily_work_report", "Teacher work reports"],
  ["system", "System"],
];

function formatDate(value) {
  if (!value) return "Recently";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Recently";
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
  }).format(date);
}

export default function NotificationInboxPage() {
  const navigate = useNavigate();
  const { user } = useContext(AuthContext);
  const backPath = user?.role === "admin" ? "/dashboard/home" : user?.role === "teacher" ? "/teacher-dashboard" : "/parent-portal";
  const [items, setItems] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [category, setCategory] = useState("all");
  const [view, setView] = useState("all");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await api.get("/api/notifications", {
        params: {
          limit: 25,
          page,
          ...(category !== "all" ? { category } : {}),
          ...(view === "unread" ? { unreadOnly: true } : {}),
          ...(view === "archived" ? { archived: true } : {}),
        },
      });
      setItems(Array.isArray(response.data?.notifications) ? response.data.notifications : []);
      setUnreadCount(Number(response.data?.unreadCount) || 0);
      setTotalCount(Number(response.data?.totalCount) || 0);
      setHasMore(Boolean(response.data?.hasMore));
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Notifications could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [page, category, view]);

  useEffect(() => { load(); }, [load]);

  const changeView = (nextView) => {
    setPage(1);
    setView(nextView);
  };

  const markAllRead = async () => {
    if (!unreadCount || busyId) return;
    setBusyId("all");
    setError("");
    setSuccess("");
    try {
      await api.patch("/api/notifications/read-all");
      setItems((current) => current.map((item) => ({ ...item, readAt: item.readAt || new Date().toISOString() })));
      setUnreadCount(0);
      setSuccess("All active notifications marked as read.");
      if (view === "unread") await load();
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Notifications could not be updated.");
    } finally {
      setBusyId("");
    }
  };

  const openNotification = async (item) => {
    if (busyId) return;
    setBusyId(item.id);
    setError("");
    try {
      if (!item.readAt) {
        await api.patch("/api/notifications/" + item.id + "/read");
        setItems((current) => current.map((entry) => entry.id === item.id
          ? { ...entry, readAt: new Date().toISOString() } : entry));
        setUnreadCount((count) => Math.max(0, count - 1));
      }
      if (item.href) navigate(item.href);
    } catch (requestError) {
      setError(requestError.response?.data?.message || "This notification could not be opened.");
    } finally {
      setBusyId("");
    }
  };

  const archiveNotification = async (item) => {
    setBusyId(item.id);
    setError("");
    setSuccess("");
    try {
      await api.patch("/api/notifications/" + item.id + "/archive");
      setItems((current) => current.filter((entry) => entry.id !== item.id));
      if (!item.readAt) setUnreadCount((count) => Math.max(0, count - 1));
      setTotalCount((count) => Math.max(0, count - 1));
      setSuccess("Notification archived.");
    } catch (requestError) {
      setError(requestError.response?.data?.message || "This notification could not be archived.");
    } finally {
      setBusyId("");
    }
  };

  return (
    <main className="notification-inbox-page">
      <div className="notification-inbox-shell">
        <header className="notification-inbox-topbar">
          <Link to={backPath} className="notification-back-link"><MdArrowBack aria-hidden="true" /> Back to school portal</Link>
        </header>

        <section className="notification-inbox-heading">
          <div className="notification-inbox-title-icon"><MdNotificationsNone aria-hidden="true" /></div>
          <div>
            <span className="notification-inbox-eyebrow">SCHOOL UPDATES</span>
            <h1>Notifications</h1>
            <p>Important messages and activity from your preschool in one place.</p>
          </div>
          <div className="notification-inbox-counts">
            <strong>{unreadCount}</strong><span>unread</span>
          </div>
        </section>

        {error && <div className="notification-inbox-alert is-error" role="alert">{error}</div>}
        {success && <div className="notification-inbox-alert" role="status">{success}</div>}

        <section className="notification-inbox-toolbar">
          <div className="notification-inbox-tabs" role="tablist" aria-label="Notification views">
            <button type="button" role="tab" aria-selected={view === "all"} className={view === "all" ? "is-active" : ""} onClick={() => changeView("all")}>All</button>
            <button type="button" role="tab" aria-selected={view === "unread"} className={view === "unread" ? "is-active" : ""} onClick={() => changeView("unread")}>Unread</button>
            <button type="button" role="tab" aria-selected={view === "archived"} className={view === "archived" ? "is-active" : ""} onClick={() => changeView("archived")}>Archived</button>
          </div>
          <div className="notification-inbox-controls">
            <label className="visually-hidden" htmlFor="notification-category-filter">Filter by category</label>
            <select id="notification-category-filter" value={category} onChange={(event) => { setCategory(event.target.value); setPage(1); }}>
              {CATEGORY_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
            </select>
            <button type="button" className="notification-inbox-tool" onClick={load} disabled={loading}><MdRefresh aria-hidden="true" /> Refresh</button>
            {view !== "archived" && <button type="button" className="notification-inbox-tool" onClick={markAllRead} disabled={!unreadCount || Boolean(busyId)}><MdDoneAll aria-hidden="true" /> Mark all read</button>}
          </div>
        </section>

        <section className="notification-inbox-content" aria-live="polite">
          {loading ? <div className="notification-inbox-empty" role="status">Loading notifications…</div>
            : items.length ? items.map((item) => (
              <article className={"notification-inbox-item" + (item.readAt ? "" : " is-unread")} key={item.id}>
                <span className={"notification-priority-dot priority-" + item.priority} />
                <button type="button" className="notification-inbox-open" onClick={() => openNotification(item)} disabled={Boolean(busyId)}>
                  <span className="notification-inbox-copy">
                    <strong>{item.title}</strong>
                    <span>{item.message}</span>
                    <small>{CATEGORY_OPTIONS.find(([value]) => value === item.category)?.[1] || "School update"} · {formatDate(item.createdAt)}</small>
                  </span>
                  {item.href && <MdOpenInNew aria-hidden="true" />}
                </button>
                {view !== "archived" && <button type="button" className="notification-inbox-archive" onClick={() => archiveNotification(item)} disabled={Boolean(busyId)} aria-label={"Archive " + item.title}><MdClose /></button>}
              </article>
            )) : <div className="notification-inbox-empty"><MdNotificationsNone aria-hidden="true" /><strong>No notifications here</strong><span>{view === "unread" ? "You have read all active notifications." : view === "archived" ? "Archived notifications will appear here." : "New school updates will appear here when available."}</span></div>}
        </section>

        <footer className="notification-inbox-pagination">
          <span>{totalCount ? "Showing page " + page + " · " + totalCount + " notification" + (totalCount === 1 ? "" : "s") : "No notifications"}</span>
          <div>
            <button type="button" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page <= 1 || loading}><MdChevronLeft aria-hidden="true" /> Previous</button>
            <button type="button" onClick={() => setPage((current) => current + 1)} disabled={!hasMore || loading}>Next <MdChevronRight aria-hidden="true" /></button>
          </div>
        </footer>
      </div>
    </main>
  );
}
