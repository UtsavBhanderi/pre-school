import React, { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { MdNotificationsNone, MdDoneAll, MdClose, MdOpenInNew } from "react-icons/md";
import { createAuthenticatedApi } from "../api.js";
import "../notifications.css";

const api = createAuthenticatedApi();

function formatNotificationTime(value) {
  if (!value) return "Just now";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Recently";
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export default function NotificationsBell() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");

  const refresh = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    setError("");
    try {
      const response = await api.get("/api/notifications", { params: { limit: 20 } });
      setItems(Array.isArray(response.data?.notifications) ? response.data.notifications : []);
      setUnreadCount(Number(response.data?.unreadCount) || 0);
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Notifications are temporarily unavailable.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(() => refresh({ quiet: true }), 45000);
    const onFocus = () => refresh({ quiet: true });
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    if (!open) return undefined;
    const closeOnEscape = (event) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open]);

  const markAllRead = async () => {
    if (!unreadCount || busyId) return;
    setBusyId("all");
    setError("");
    try {
      await api.patch("/api/notifications/read-all");
      setItems((current) => current.map((item) => ({ ...item, readAt: item.readAt || new Date().toISOString() })));
      setUnreadCount(0);
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Notifications could not be updated.");
    } finally {
      setBusyId("");
    }
  };

  const openNotification = async (item) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      if (!item.readAt) {
        await api.patch("/api/notifications/" + item.id + "/read");
        setItems((current) => current.map((entry) => entry.id === item.id
          ? { ...entry, readAt: new Date().toISOString() }
          : entry));
        setUnreadCount((count) => Math.max(0, count - 1));
      }
      setOpen(false);
      if (item.href) navigate(item.href);
    } catch (requestError) {
      setError(requestError.response?.data?.message || "This notification could not be opened.");
    } finally {
      setBusyId("");
    }
  };

  const archiveNotification = async (event, item) => {
    event.stopPropagation();
    if (busyId) return;
    setBusyId(item.id);
    setError("");
    try {
      await api.patch("/api/notifications/" + item.id + "/archive");
      setItems((current) => current.filter((entry) => entry.id !== item.id));
      if (!item.readAt) setUnreadCount((count) => Math.max(0, count - 1));
    } catch (requestError) {
      setError(requestError.response?.data?.message || "This notification could not be dismissed.");
    } finally {
      setBusyId("");
    }
  };

  return (
    <div className="notification-bell-wrap">
      <button
        type="button"
        className="notification-bell-trigger"
        onClick={() => setOpen((value) => !value)}
        aria-label={unreadCount ? "Notifications, " + unreadCount + " unread" : "Notifications"}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <MdNotificationsNone aria-hidden="true" />
        {unreadCount > 0 && <span className="notification-bell-count">{unreadCount > 99 ? "99+" : unreadCount}</span>}
      </button>

      {open && (
        <>
          <button className="notification-dismiss-layer" type="button" aria-label="Close notifications" onClick={() => setOpen(false)} />
          <section className="notification-popover" role="dialog" aria-label="Notifications">
            <header className="notification-popover-header">
              <div>
                <strong>Notifications</strong>
                <small>{unreadCount ? unreadCount + " unread" : "You’re all caught up"}</small>
              </div>
              <div className="notification-popover-actions">
                <button type="button" onClick={markAllRead} disabled={!unreadCount || Boolean(busyId)} aria-label="Mark all as read" title="Mark all as read"><MdDoneAll /></button>
                <button type="button" onClick={() => setOpen(false)} aria-label="Close notifications"><MdClose /></button>
              </div>
            </header>

            {error && <p className="notification-error" role="alert">{error}</p>}
            {loading && !items.length ? <div className="notification-empty" role="status">Loading notifications…</div>
              : items.length ? (
                <div className="notification-list">
                  {items.map((item) => (
                    <article className={"notification-item" + (item.readAt ? "" : " is-unread")} key={item.id}>
                      <button type="button" className="notification-item-open" onClick={() => openNotification(item)} disabled={Boolean(busyId)}>
                        <span className={"notification-priority-dot priority-" + item.priority} />
                        <span className="notification-item-copy">
                          <strong>{item.title}</strong>
                          <span>{item.message}</span>
                          <small>{formatNotificationTime(item.createdAt)}</small>
                        </span>
                        {!item.readAt && <span className="notification-unread-dot" aria-label="Unread" />}
                        {item.href && <MdOpenInNew className="notification-open-icon" aria-hidden="true" />}
                      </button>
                      <button type="button" className="notification-archive" onClick={(event) => archiveNotification(event, item)} disabled={Boolean(busyId)} aria-label={"Dismiss " + item.title} title="Dismiss"><MdClose /></button>
                    </article>
                  ))}
                </div>
              ) : <div className="notification-empty"><MdNotificationsNone aria-hidden="true" /><strong>No notifications yet</strong><span>Important school updates will appear here.</span></div>}

            <footer className="notification-popover-footer">
              <span>Updates refresh automatically.</span>
              <button type="button" onClick={() => refresh()} disabled={loading}>Refresh</button>
            </footer>
          </section>
        </>
      )}
    </div>
  );
}
