import React, { useCallback, useEffect, useState } from "react";
import { MdRefresh, MdEmail, MdCheckCircle, MdErrorOutline, MdSchedule, MdReplay, MdSend } from "react-icons/md";
import { createAuthenticatedApi } from "../api.js";
import "../operations.css";

const api = createAuthenticatedApi();
const STATUS_LABELS = {
  pending: "Queued",
  processing: "Sending",
  sent: "Delivered",
  failed: "Failed",
  skipped: "Skipped",
};

function shortDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat("en-IN", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  }).format(date);
}

function statusTone(status) {
  if (status === "sent") return "text-bg-success";
  if (status === "failed") return "text-bg-danger";
  if (status === "pending" || status === "processing") return "text-bg-primary";
  return "text-bg-secondary";
}

export default function NotificationDeliveryPage() {
  const [summary, setSummary] = useState({ pending: 0, processing: 0, sent: 0, failed: 0, skipped: 0 });
  const [deliveries, setDeliveries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [smtpConfigured, setSmtpConfigured] = useState(false);
  const [emailNotificationsEnabled, setEmailNotificationsEnabled] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await api.get("/api/notifications/deliveries", { params: { limit: 75 } });
      setSummary(response.data?.summary || { pending: 0, processing: 0, sent: 0, failed: 0, skipped: 0 });
      setDeliveries(Array.isArray(response.data?.deliveries) ? response.data.deliveries : []);
      setSmtpConfigured(Boolean(response.data?.smtpConfigured));
      setEmailNotificationsEnabled(Boolean(response.data?.emailNotificationsEnabled));
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Email delivery history could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const retry = async (item) => {
    setBusyId(item.id);
    setError("");
    setSuccess("");
    try {
      const response = await api.patch("/api/notifications/deliveries/" + item.id + "/retry");
      setSuccess(response.data?.message || "Delivery queued for retry.");
      await load();
    } catch (requestError) {
      setError(requestError.response?.data?.message || "This delivery could not be retried.");
    } finally {
      setBusyId("");
    }
  };

  const sendTestEmail = async () => {
    setTestingEmail(true);
    setError("");
    setSuccess("");
    try {
      const response = await api.post("/api/notifications/test-email");
      setSuccess(response.data?.message || "The SMTP provider accepted the test email.");
    } catch (requestError) {
      setError(requestError.response?.data?.message || "The test email could not be sent.");
    } finally {
      setTestingEmail(false);
    }
  };

  const cards = [
    { key: "pending", label: "Queued", Icon: MdSchedule },
    { key: "processing", label: "Sending", Icon: MdEmail },
    { key: "sent", label: "Delivered", Icon: MdCheckCircle },
    { key: "failed", label: "Failed", Icon: MdErrorOutline },
    { key: "skipped", label: "Skipped", Icon: MdEmail },
  ];

  return (
    <div className="ops-page">
      <section className="ops-help-hero">
        <div className="ops-help-hero-icon"><MdEmail aria-hidden="true" /></div>
        <div>
          <span className="ops-eyebrow">SCHOOL COMMUNICATION</span>
          <h2>Email delivery status</h2>
          <p>Review the last 30 days of notification email attempts. In-app notifications continue to work even when email is unavailable.</p>
        </div>
      </section>

      {error && <div className="alert alert-danger" role="alert">{error}</div>}
      {success && <div className="alert alert-success" role="status">{success}</div>}

      <section className="card border-0 shadow-sm mb-4">
        <div className="card-body p-3 p-lg-4 d-flex flex-column flex-lg-row align-items-start align-items-lg-center justify-content-between gap-3">
          <div>
            <h3 className="h6 mb-2">Email service readiness</h3>
            <div className="d-flex flex-wrap gap-2 mb-2">
              <span className={"badge " + (smtpConfigured ? "text-bg-success" : "text-bg-secondary")}>SMTP {smtpConfigured ? "configured" : "not configured"}</span>
              <span className={"badge " + (emailNotificationsEnabled ? "text-bg-success" : "text-bg-secondary")}>Automatic emails {emailNotificationsEnabled ? "enabled" : "disabled"}</span>
            </div>
            <p className="text-secondary small mb-0">You can test SMTP before enabling automatic notifications. Once verified, enable notification email delivery with the backend setting.</p>
          </div>
          <button type="button" className="btn btn-outline-primary flex-shrink-0" onClick={sendTestEmail} disabled={!smtpConfigured || testingEmail}>
            <MdSend aria-hidden="true" /> {testingEmail ? "Sending test…" : "Send test email to me"}
          </button>
        </div>
      </section>

      <div className="row g-3 mb-4">
        {cards.map(({ key, label, Icon }) => (
          <div className="col-6 col-md-4 col-xl" key={key}>
            <article className="card h-100 border-0 shadow-sm">
              <div className="card-body p-3">
                <div className="d-flex align-items-center gap-2 text-secondary small"><Icon aria-hidden="true" /> {label}</div>
                <strong className="d-block fs-3 mt-2">{Number(summary[key]) || 0}</strong>
              </div>
            </article>
          </div>
        ))}
      </div>

      <section className="card border-0 shadow-sm">
        <div className="card-body p-3 p-lg-4">
          <div className="d-flex align-items-start justify-content-between gap-3 mb-3">
            <div><h3 className="h5 mb-1">Recent email attempts</h3><p className="text-secondary small mb-0">Delivery records are retained here for troubleshooting. A “Delivered” status means the SMTP provider accepted the email, not that the recipient opened it.</p></div>
            <button type="button" className="btn btn-outline-secondary btn-sm flex-shrink-0" onClick={load} disabled={loading}><MdRefresh aria-hidden="true" /> Refresh</button>
          </div>

          {loading ? <div className="text-secondary small py-4" role="status">Loading delivery history…</div>
            : deliveries.length ? (
              <div className="table-responsive">
                <table className="table align-middle">
                  <thead><tr><th>Notification</th><th>Recipient</th><th>Status</th><th>Attempts</th><th>Last update</th><th>Action</th></tr></thead>
                  <tbody>
                    {deliveries.map((item) => {
                      const canRetry = item.status === "failed" || (item.status === "skipped" && ["SMTP is not fully configured.", "School email notifications are disabled."].includes(item.lastError));
                      return (
                        <tr key={item.id}>
                          <td><strong className="small">{item.subject}</strong><small className="d-block text-secondary">{item.username}</small>{item.lastError && <small className="d-block text-danger mt-1">{item.lastError}</small>}</td>
                          <td className="small">{item.recipient || "No email address"}</td>
                          <td><span className={"badge " + statusTone(item.status)}>{STATUS_LABELS[item.status] || item.status}</span></td>
                          <td className="small">{item.attempts} attempt{item.attempts === 1 ? "" : "s"}{item.retries ? " · " + item.retries + " retries" : ""}</td>
                          <td className="small text-secondary">{shortDate(item.sentAt || item.createdAt)}</td>
                          <td>{canRetry ? <button type="button" className="btn btn-sm btn-outline-primary" onClick={() => retry(item)} disabled={Boolean(busyId)}><MdReplay aria-hidden="true" /> {busyId === item.id ? "Queuing…" : "Retry"}</button> : "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : <div className="text-secondary small py-4">No email delivery attempts are recorded in the last 30 days.</div>}
        </div>
      </section>
    </div>
  );
}
