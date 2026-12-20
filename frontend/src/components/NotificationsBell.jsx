import React, { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  MdNotificationsNone, MdDoneAll, MdClose, MdOpenInNew,
  MdSettings, MdMailOutline, MdDesktopWindows, MdRefresh,
} from "react-icons/md";
import { AuthContext } from "../context/AuthContext.jsx";
import { createAuthenticatedApi } from "../api.js";
import "../notifications.css";

const api = createAuthenticatedApi();
const DESKTOP_ALERTS_KEY = "school-desktop-notifications-enabled";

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
  const { user } = useContext(AuthContext);
  const [open, setOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [items, setItems] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [preferences, setPreferences] = useState({ emailEnabled: true, emailAvailable: false });
  const [preferenceSaving, setPreferenceSaving] = useState(false);
  const [desktopEnabled, setDesktopEnabled] = useState(() => {
    try { return window.localStorage.getItem(DESKTOP_ALERTS_KEY) === "true"; }
    catch { return false; }
  });
  const firstLoadRef = useRef(true);
  const knownNotificationIdsRef = useRef(new Set());

  const notifyOnDesktop = useCallback((newItems) => {
    if (!desktopEnabled || !("Notification" in window) || window.Notification.permission !== "granted") return;
    newItems.slice(0, 3).forEach((item) => {
      const alert = new window.Notification(item.title, {
        body: item.message,
        tag: "preschool-" + item.id,
        icon: "/favicon.ico",
      });
      alert.onclick = () => {
        window.focus();
        if (item.href) navigate(item.href);
        alert.close();
      };
    });
  }, [desktopEnabled, navigate]);

  const refresh = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    setError("");
    try {
      const [inboxResult, preferenceResult] = await Promise.allSettled([
        api.get("/api/notifications", { params: { limit: 20 } }),
        api.get("/api/notifications/preferences"),
      ]);
      if (inboxResult.status !== "fulfilled") throw inboxResult.reason;
      const nextItems = Array.isArray(inboxResult.value.data?.notifications) ? inboxResult.value.data.notifications : [];
      const nextIds = new Set(nextItems.map((item) => item.id));
      if (!firstLoadRef.current) {
        const newItems = nextItems.filter((item) => !knownNotificationIdsRef.current.has(item.id));
        if (newItems.length) notifyOnDesktop(newItems);
      }
      knownNotificationIdsRef.current = nextIds;
      firstLoadRef.current = false;
      setItems(nextItems);
      setUnreadCount(Number(inboxResult.value.data?.unreadCount) || 0);
      if (preferenceResult.status === 'fulfilled') {
        setPreferences({
          emailEnabled: preferenceResult.value.data?.emailEnabled !== false,
          emailAvailable: Boolean(preferenceResult.value.data?.emailAvailable),
        });
      }
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Notifications are temporarily unavailable.");
    } finally {
      setLoading(false);
    }
  }, [notifyOnDesktop]);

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
      if (event.key === "Escape") {
        setOpen(false);
        setShowSettings(false);
      }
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
      knownNotificationIdsRef.current.delete(item.id);
      if (!item.readAt) setUnreadCount((count) => Math.max(0, count - 1));
    } catch (requestError) {
      setError(requestError.response?.data?.message || "This notification could not be dismissed.");
    } finally {
      setBusyId("");
    }
  };

  const saveEmailPreference = async (enabled) => {
    setPreferenceSaving(true);
    setError("");
    try {
      const response = await api.patch("/api/notifications/preferences", { emailEnabled: enabled });
      setPreferences((current) => ({
        ...current,
        emailEnabled: response.data?.emailEnabled !== false,
        emailAvailable: Boolean(response.data?.emailAvailable),
      }));
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Email preference could not be saved.");
    } finally {
      setPreferenceSaving(false);
    }
  };

  const enableDesktopAlerts = async () => {
    if (!("Notification" in window)) {
      setError("This browser does not support desktop notifications.");
      return;
    }
    try {
      const permission = window.Notification.permission === "default"
        ? await window.Notification.requestPermission()
        : window.Notification.permission;
      if (permission !== "granted") {
        setDesktopEnabled(false);
        window.localStorage.removeItem(DESKTOP_ALERTS_KEY);
        setError(permission === "denied"
          ? "Desktop notifications are blocked by your browser. Allow them in browser site settings."
          : "Desktop notifications were not enabled.");
        return;
      }
      setDesktopEnabled(true);
      window.localStorage.setItem(DESKTOP_ALERTS_KEY, "true");
      setError("");
    } catch {
      setError("Desktop notification permission could not be requested.");
    }
  };

  const disableDesktopAlerts = () => {
    setDesktopEnabled(false);
    try { window.localStorage.removeItem(DESKTOP_ALERTS_KEY); } catch { /* Browser storage can be unavailable. */ }
  };

  return (
    <div className="notification-bell-wrap">
      <button
        type="button"
        className="notification-bell-trigger"
        onClick={() => { setOpen((value) => !value); setShowSettings(false); }}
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
                <strong>{showSettings ? "Notification settings" : "Notifications"}</strong>
                <small>{showSettings ? "Choose how this account receives updates" : unreadCount ? unreadCount + " unread" : "You’re all caught up"}</small>
              </div>
              <div className="notification-popover-actions">
                {!showSettings && <button type="button" onClick={() => setShowSettings(true)} aria-label="Notification settings" title="Notification settings"><MdSettings /></button>}
                {!showSettings && <button type="button" onClick={markAllRead} disabled={!unreadCount || Boolean(busyId)} aria-label="Mark all as read" title="Mark all as read"><MdDoneAll /></button>}
                <button type="button" onClick={() => { setOpen(false); setShowSettings(false); }} aria-label="Close notifications"><MdClose /></button>
              </div>
            </header>

            {error && <p className="notification-error" role="alert">{error}</p>}

            {showSettings ? (
              <div className="notification-settings">
                <section>
                  <div className="notification-setting-icon"><MdMailOutline /></div>
                  <div className="notification-setting-copy">
                    <strong>Email alerts</strong>
                    <span>{preferences.emailAvailable ? "Send school updates to " + (user?.email || "your registered email") + "." : "Requires the school to enable notifications and configure SMTP."}</span>
                  </div>
                  <label className="notification-switch">
                    <input
                      type="checkbox"
                      checked={preferences.emailEnabled}
                      onChange={(event) => saveEmailPreference(event.target.checked)}
                      disabled={preferenceSaving}
                      aria-label="Enable email notifications"
                    />
                    <span />
                  </label>
                </section>
                <section>
                  <div className="notification-setting-icon"><MdDesktopWindows /></div>
                  <div className="notification-setting-copy">
                    <strong>Desktop alerts</strong>
                    <span>Show browser alerts while this school portal is open on this device.</span>
                  </div>
                  <label className="notification-switch">
                    <input
                      type="checkbox"
                      checked={desktopEnabled}
                      onChange={(event) => event.target.checked ? enableDesktopAlerts() : disableDesktopAlerts()}
                      aria-label="Enable desktop notifications"
                    />
                    <span />
                  </label>
                </section>
                {!preferences.emailAvailable && <p className="notification-settings-note">Email delivery is currently unavailable. Your in-app notifications continue to work.</p>}
                <button type="button" className="notification-settings-back" onClick={() => setShowSettings(false)}>Back to notifications</button>
              </div>
            ) : loading && !items.length ? <div className="notification-empty" role="status">Loading notifications…</div>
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

            {!showSettings && <footer className="notification-popover-footer">
              <span>Updates refresh automatically.</span>
              <div className="notification-footer-actions">
                <button type="button" onClick={() => { setOpen(false); navigate("/notifications"); }}>View all</button>
                {user?.role === "admin" && <button type="button" onClick={() => { setOpen(false); navigate("/dashboard/notification-delivery"); }}>Email status</button>}
                <button type="button" onClick={() => refresh()} disabled={loading}><MdRefresh aria-hidden="true" /> Refresh</button>
              </div>
            </footer>}
          </section>
        </>
      )}
    </div>
  );
}
