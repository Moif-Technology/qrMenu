// Admin > Messages: WhatsApp Cloud API inbox. Shows the automatic "order ready"
// messages, customers' replies and delivery ticks; staff can reply within
// WhatsApp's 24h window and resend a failed "order ready".
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, Check, CheckCheck, Loader2, RotateCw, Send } from "lucide-react";
import { API } from "../../lib/api";

const cn = (...c) => c.filter(Boolean).join(" ");
const DAY_MS = 24 * 60 * 60 * 1000;

const fmtTime = (v) => {
  if (!v) return "";
  const d = new Date(v);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { day: "numeric", month: "short" });
};
const fmtPhone = (p) => (p ? `+${p}` : "");
const initial = (s) => (String(s || "?").trim().charAt(0) || "?").toUpperCase();

function Ticks({ status }) {
  if (status === "failed") return <AlertCircle className="h-3.5 w-3.5 text-[var(--danger)]" aria-label="Failed" />;
  if (status === "read") return <CheckCheck className="h-3.5 w-3.5 text-[var(--brass)]" aria-label="Read" />;
  if (status === "delivered") return <CheckCheck className="h-3.5 w-3.5" aria-label="Delivered" />;
  if (status === "sent") return <Check className="h-3.5 w-3.5" aria-label="Sent" />;
  return <Loader2 className="h-3.5 w-3.5 animate-spin" aria-label="Sending" />;
}

export default function AdminMessages() {
  const [status, setStatus] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [loadingList, setLoadingList] = useState(true);
  const [active, setActive] = useState(null); // phone
  const [thread, setThread] = useState([]);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const bottomRef = useRef(null);

  const loadConversations = useCallback(async () => {
    try {
      const { data } = await API.get("/admin/wa-chat/conversations");
      setConversations(data.data || []);
    } catch {
      /* keep the last list on a failed refresh */
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadThread = useCallback(async (phone) => {
    try {
      const { data } = await API.get(`/admin/wa-chat/messages/${phone}`);
      setThread(data.data || []);
    } catch {
      /* keep the last thread */
    }
  }, []);

  useEffect(() => {
    API.get("/admin/wa-chat/status").then(({ data }) => setStatus(data)).catch(() => setStatus({ configured: false }));
    loadConversations();
    const id = setInterval(loadConversations, 10000);
    return () => clearInterval(id);
  }, [loadConversations]);

  useEffect(() => {
    if (!active) return;
    loadThread(active);
    const id = setInterval(() => loadThread(active), 5000);
    return () => clearInterval(id);
  }, [active, loadThread]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [thread.length, active]);

  const current = conversations.find((c) => c.phone === active);
  const windowOpen = current?.lastInboundAt && Date.now() - new Date(current.lastInboundAt).getTime() < DAY_MS;

  async function send(e) {
    e.preventDefault();
    if (!text.trim() || sending) return;
    setSending(true);
    setError("");
    try {
      await API.post(`/admin/wa-chat/messages/${active}`, { text });
      setText("");
      await Promise.all([loadThread(active), loadConversations()]);
    } catch (err) {
      setError(err?.response?.data?.error || "The message wasn't sent. Try again.");
    } finally {
      setSending(false);
    }
  }

  async function resend(id) {
    setError("");
    try {
      await API.post(`/admin/wa-chat/resend/${id}`);
      await loadThread(active);
    } catch (err) {
      setError(err?.response?.data?.error || "Resend failed.");
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-[40px] sm:text-[48px] leading-[0.95] text-[var(--ink)]">Messages</h1>
        <p className="text-[15px] text-[var(--ink-faint)] mt-3 max-w-lg">
          WhatsApp &ldquo;order ready&rdquo; messages and customer replies.
        </p>
      </div>

      {status && !status.configured && (
        <div className="rounded-xl border border-[#E3C4BB] bg-[#F6E7E2] px-4 py-3 text-sm text-[var(--danger)]">
          WhatsApp Cloud API isn&rsquo;t connected yet. Add WA_CLOUD_PHONE_NUMBER_ID and WA_CLOUD_TOKEN to the backend .env and restart it.
        </div>
      )}

      <div className="admin-card overflow-hidden grid md:grid-cols-[320px_1fr] min-h-[560px]">
        {/* Conversation list */}
        <aside className={cn("border-r border-[var(--line)] md:block", active ? "hidden" : "block")}>
          {loadingList ? (
            <div className="p-6 text-sm text-[var(--ink-faint)] flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading conversations
            </div>
          ) : conversations.length === 0 ? (
            <div className="p-6 text-sm text-[var(--ink-faint)]">
              No messages yet. They appear here when a take away order is marked ready or a customer writes to you.
            </div>
          ) : (
            <ul className="divide-y divide-[var(--line)]">
              {conversations.map((c) => (
                <li key={c.phone}>
                  <button
                    type="button"
                    onClick={() => setActive(c.phone)}
                    className={cn(
                      "w-full flex items-start gap-3 px-4 py-3 text-left transition-colors",
                      active === c.phone ? "bg-[var(--cream-2)]" : "hover:bg-[var(--cream)]"
                    )}
                  >
                    <span className="h-10 w-10 shrink-0 rounded-full bg-[var(--brass-soft)] text-[var(--ink-mid)] grid place-items-center font-display text-lg">
                      {initial(c.name || c.phone)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-[15px] font-medium text-[var(--ink)]">{c.name || fmtPhone(c.phone)}</span>
                        <span className="shrink-0 text-xs text-[var(--ink-faint)]">{fmtTime(c.lastAt)}</span>
                      </span>
                      <span className="mt-0.5 flex items-center justify-between gap-2">
                        <span className="truncate text-sm text-[var(--ink-soft)]">
                          {c.lastDirection === "out" ? "You: " : ""}
                          {c.lastBody}
                        </span>
                        {c.unread > 0 && (
                          <span className="shrink-0 min-w-5 h-5 px-1.5 rounded-full bg-[var(--brass)] text-white text-[11px] font-semibold grid place-items-center">
                            {c.unread}
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        {/* Thread */}
        <section className={cn("flex-col md:flex", active ? "flex" : "hidden")}>
          {!active ? (
            <div className="flex-1 grid place-items-center p-8 text-sm text-[var(--ink-faint)]">Pick a conversation</div>
          ) : (
            <>
              <header className="flex items-center gap-3 border-b border-[var(--line)] px-4 py-3">
                <button type="button" onClick={() => setActive(null)} className="md:hidden -ml-1 p-1 rounded-lg hover:bg-[var(--cream)]" aria-label="Back to conversations">
                  <ArrowLeft className="h-5 w-5" />
                </button>
                <div className="min-w-0">
                  <p className="truncate text-[15px] font-medium text-[var(--ink)]">{current?.name || fmtPhone(active)}</p>
                  <p className="text-xs text-[var(--ink-faint)]">{fmtPhone(active)}</p>
                </div>
              </header>

              <div className="flex-1 overflow-y-auto bg-[var(--cream)] px-4 py-4 space-y-2 max-h-[480px]">
                {thread.map((m) => {
                  const out = m.direction === "out";
                  return (
                    <div key={m.id} className={cn("flex", out ? "justify-end" : "justify-start")}>
                      <div
                        className={cn(
                          "max-w-[80%] rounded-2xl px-3.5 py-2 text-[14px] leading-5 shadow-[0_1px_1px_rgba(43,20,27,0.06)]",
                          out ? "bg-[var(--paper)] rounded-br-md" : "bg-[var(--brass-soft)] rounded-bl-md"
                        )}
                      >
                        {m.kind === "order_ready" && (
                          <p className="mb-1 text-[11px] font-semibold text-[var(--ink-mid)]">Order ready · {m.orderNo}</p>
                        )}
                        <p className="whitespace-pre-wrap text-[var(--ink)]">{m.body}</p>
                        <p className="mt-1 flex items-center justify-end gap-1 text-[11px] text-[var(--ink-faint)]">
                          {fmtTime(m.createdAt)}
                          {out && <Ticks status={m.status} />}
                        </p>
                        {out && m.status === "failed" && (
                          <div className="mt-1 border-t border-[var(--line)] pt-1.5">
                            <p className="text-[12px] text-[var(--danger)]">{m.error || "Not delivered"}</p>
                            {m.kind === "order_ready" && (
                              <button type="button" onClick={() => resend(m.id)} className="mt-1 inline-flex items-center gap-1 text-[12px] font-medium text-[var(--brass)] hover:underline">
                                <RotateCw className="h-3.5 w-3.5" /> Resend
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
                <div ref={bottomRef} />
              </div>

              <form onSubmit={send} className="border-t border-[var(--line)] p-3">
                {error && <p className="mb-2 text-sm text-[var(--danger)]">{error}</p>}
                {!windowOpen && (
                  <p className="mb-2 text-xs text-[var(--ink-faint)]">
                    You can reply once the customer messages you. WhatsApp allows free replies for 24 hours after their last message.
                  </p>
                )}
                <div className="flex items-end gap-2">
                  <textarea
                    rows={1}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) send(e);
                    }}
                    disabled={!windowOpen || sending}
                    placeholder={windowOpen ? "Write a reply" : "Waiting for the customer"}
                    aria-label="Reply"
                    className="flex-1 resize-none rounded-xl bg-[var(--paper)] border border-[var(--line)] px-3 py-2.5 text-[15px] text-[var(--ink)] outline-none focus:border-[var(--brass)] focus:ring-2 focus:ring-[var(--brass-soft)] disabled:opacity-60"
                  />
                  <button
                    type="submit"
                    disabled={!windowOpen || sending || !text.trim()}
                    className="admin-btn-brass h-11 w-11 grid place-items-center disabled:opacity-50"
                    aria-label="Send"
                  >
                    {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  </button>
                </div>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
