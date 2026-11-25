// /opaia/o/:token - the guest's takeaway ticket. Shows the order number to
// collect with, lets them pay online or at the counter, and follows the status.
// Preview: /opaia/o/preview?status=ready (any status from api.js).
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Store, UtensilsCrossed } from "lucide-react";
import { formatAED } from "../../../utils/currency";
import { getTakeawayOrder, isPreviewToken, startTakeawayPayment } from "../api";
import EventShell from "../components/EventShell";
import OrderTicket from "../components/OrderTicket";
import { alertOrderReady } from "../readyAlert";
import { useEventOrder } from "../store";

const POLL_MS = 8000;
const FINAL = new Set(["collected", "cancelled"]);
const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-tan)]";

export default function TakeawayOrderPage() {
  const { token } = useParams();
  const [searchParams] = useSearchParams();
  const previewStatus = searchParams.get("status");
  // Telr sends the guest back here with ?telrStatus=AUTH|DECLINED|CANCEL
  const telrStatus = searchParams.get("telrStatus");
  const preview = isPreviewToken(token);
  const { t } = useTranslation();
  const navigate = useNavigate();
  const setAddTo = useEventOrder((s) => s.setAddTo);
  const [order, setOrder] = useState(null);
  const [notFound, setNotFound] = useState(false);
  const [atCounter, setAtCounter] = useState(false);
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState(
    telrStatus === "DECLINED" || telrStatus === "CANCEL" ? t("event.order.pay_declined") : ""
  );
  const [previewPaid, setPreviewPaid] = useState(false);
  const loadedRef = useRef(false);
  const lastStatusRef = useRef(null);

  // Beep + vibrate + blinking title the moment the order turns ready while
  // the ticket is open (not when the page is first opened already ready).
  useEffect(() => {
    const status = order?.status;
    if (!status) return;
    const prev = lastStatusRef.current;
    lastStatusRef.current = status;
    if (prev && prev !== "ready" && status === "ready") {
      return alertOrderReady(`${t("event.order.ready_title")} · ${order.orderNo}`);
    }
  }, [order?.status, order?.orderNo, t]);

  useEffect(() => {
    let active = true;
    let timer;
    loadedRef.current = false;

    // ponytail: plain polling every 8s until the order is final; a push channel if the stall gets busy
    const load = async () => {
      try {
        const next = await getTakeawayOrder(token, { previewStatus });
        if (!active) return;
        loadedRef.current = true;
        setOrder(next);
        if (!preview && !FINAL.has(next.status)) timer = setTimeout(load, POLL_MS);
      } catch {
        if (!active) return;
        // A failed refresh keeps the last ticket on screen and tries again.
        if (loadedRef.current) timer = setTimeout(load, POLL_MS);
        else setNotFound(true);
      }
    };
    load();

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [token, previewStatus, preview]);

  async function payNow() {
    setPayError("");
    if (preview) {
      setOrder((o) => ({ ...o, status: "paid" }));
      setPreviewPaid(true);
      return;
    }
    setPaying(true);
    try {
      const { url } = await startTakeawayPayment(token);
      window.location.href = url;
    } catch (err) {
      // 409 = already paid / someone else is paying: the server's text says which.
      setPayError((err?.response?.status === 409 && err.response.data?.error) || t("event.order.pay_error"));
      setPaying(false);
    }
  }

  if (notFound) {
    return (
      <EventShell>
        <div className="ev-rise">
          <h1 className="ev-display text-[28px] font-normal leading-[1.15]">{t("event.order.not_found_title")}</h1>
          <p className="mt-3 text-[15px] leading-6 text-[var(--ev-ink-2)]">{t("event.order.not_found_body")}</p>
        </div>
      </EventShell>
    );
  }

  if (!order) {
    return (
      <EventShell>
        <div aria-busy="true" className="grid gap-3">
          <div className="h-[176px] rounded-2xl bg-[var(--ev-raised)]" />
          <div className="h-[220px] rounded-2xl bg-[var(--ev-raised)]" />
        </div>
      </EventShell>
    );
  }

  return (
    <EventShell>
      <div className="ev-rise">
        <OrderTicket order={order} />

        {order.status === "awaiting_payment" &&
          (atCounter ? (
            <div className="mt-6 rounded-2xl border border-[var(--ev-line)] bg-[var(--ev-card)] p-4">
              <div className="flex gap-3">
                <Store className="mt-0.5 h-[18px] w-[18px] shrink-0 text-[var(--ev-ink-2)]" strokeWidth={1.5} aria-hidden />
                <p className="text-sm leading-5 text-[var(--ev-ink-2)]">
                  {t("event.order.counter_body", { no: order.orderNo })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAtCounter(false)}
                // ms-[30px] = 18px icon + 12px gap, so the link starts on the text column
                className={`ms-[30px] mt-3 rounded text-sm font-medium underline-offset-4 hover:underline ${focusRing}`}
              >
                {t("event.order.pay_online_instead")}
              </button>
            </div>
          ) : (
            <div className="mt-6 grid gap-2">
              <button
                type="button"
                onClick={payNow}
                disabled={paying}
                className={`flex h-12 w-full items-center justify-between rounded-xl bg-[var(--ev-ink)] px-5 text-[15px] font-medium text-[#fdfbf7] transition-[transform,opacity] duration-150 active:scale-[0.98] disabled:opacity-60 ${focusRing}`}
              >
                <span>{paying ? t("event.order.paying") : t("event.order.pay_now")}</span>
                <span className="tabular-nums">{formatAED(order.total + (order.onlineFee || 0))}</span>
              </button>
              {order.onlineFee > 0 && (
                <p className="text-center text-xs text-[var(--ev-muted)]">
                  {t("event.order.fee_note", { fee: formatAED(order.onlineFee) })}
                </p>
              )}
              <button
                type="button"
                onClick={() => setAtCounter(true)}
                className={`h-12 w-full rounded-xl border border-[var(--ev-line)] bg-[var(--ev-card)] text-[15px] font-medium transition-colors duration-150 hover:bg-[var(--ev-raised)] ${focusRing}`}
              >
                {t("event.order.pay_counter")}
              </button>
            </div>
          ))}

        {payError && (
          <p role="alert" className="mt-3 text-[13px] leading-5 text-[#b42318]">
            {payError}
          </p>
        )}
        {previewPaid && <p className="mt-3 text-xs text-[var(--ev-muted)]">{t("event.order.preview_paid")}</p>}

        {/* Unpaid: extra items join this ticket. Paid / in the kitchen: a new order. */}
        <button
          type="button"
          onClick={() => {
            setAddTo(order.status === "awaiting_payment" ? { token, orderNo: order.orderNo } : null);
            navigate("/menu");
          }}
          className={`mt-6 flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-[var(--ev-line)] bg-[var(--ev-card)] text-[15px] font-medium transition-colors duration-150 hover:bg-[var(--ev-raised)] ${focusRing}`}
        >
          <UtensilsCrossed className="h-[18px] w-[18px] text-[var(--ev-ink-2)]" strokeWidth={1.5} aria-hidden />
          {order.status === "awaiting_payment" ? t("event.order.add_more") : t("event.order.order_more")}
        </button>
      </div>
    </EventShell>
  );
}
