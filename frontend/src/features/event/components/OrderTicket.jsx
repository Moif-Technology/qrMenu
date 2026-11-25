// The pickup ticket: the one rich thing on the order page. The order number is
// what the guest shows at the counter, so it gets the size and the serif.
import { useTranslation } from "react-i18next";
import { formatAED } from "../../../utils/currency";

const STEPS = ["placed", "paid", "preparing", "ready"];
const STEP_OF = { awaiting_payment: 0, paid: 1, preparing: 2, ready: 3, collected: 3 };

export default function OrderTicket({ order }) {
  const { t } = useTranslation();
  const cancelled = order.status === "cancelled";
  const done = order.status === "ready" || order.status === "collected";
  const step = STEP_OF[order.status] ?? 0;
  const fill = done ? "bg-[var(--ev-ready)]" : "bg-[var(--ev-ink)]";

  return (
    <div className="ev-ticket-wrap">
      <article className="ev-ticket">
        <div className="ev-ticket-head flex flex-col px-5 pt-5">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="font-medium">{t("event.order.label")}</span>
            <span className="truncate text-[var(--ev-muted)]">{order.placeName}</span>
          </div>
          <div className="flex flex-1 flex-col items-center justify-center pb-4">
            <p
              dir="ltr"
              className={`ev-display text-[64px] leading-none tabular-nums ${cancelled ? "text-[var(--ev-muted)] line-through" : ""}`}
            >
              {order.orderNo}
            </p>
            <p className="mt-3 text-sm text-[var(--ev-ink-2)]">
              {order.customerName
                ? t("event.order.for_name", { name: order.customerName })
                : t("event.order.number_caption")}
            </p>
          </div>
        </div>

        <div className="ev-perf" aria-hidden />

        <div className="px-5 pb-5 pt-5">
          <div aria-live="polite">
            <p className={`text-[17px] font-medium leading-6 ${done ? "text-[var(--ev-ready)]" : ""}`}>
              {t(`event.order.status_${order.status}`)}
            </p>
            <p className="mt-1 text-sm leading-5 text-[var(--ev-ink-2)]">
              {t(`event.order.detail_${order.status}`)}
            </p>
          </div>

          {!cancelled && (
            <ol aria-label={t("event.order.progress")} className="mt-4 grid grid-cols-4 gap-2">
              {STEPS.map((s, i) => (
                <li key={s} aria-current={i === step ? "step" : undefined}>
                  <span className={`block h-1 rounded-full ${i <= step ? fill : "bg-[var(--ev-line)]"}`} />
                  <span
                    className={`mt-2 block text-xs ${i <= step ? "text-[var(--ev-ink-2)]" : "text-[var(--ev-muted)]"}`}
                  >
                    {t(`event.order.step_${s}`)}
                  </span>
                </li>
              ))}
            </ol>
          )}

          {/* Items are gone once the counter closes the KOT, so a collected
              ticket shows just the number and status. */}
          {order.items.length > 0 && (
            <>
              <ul className="mt-5 space-y-2 border-t border-[var(--ev-line)] pt-4 text-sm">
                {order.items.map((item, i) => (
                  <li key={i} className="flex gap-3">
                    <span className="w-7 shrink-0 tabular-nums text-[var(--ev-muted)]">{item.qty}×</span>
                    <span className="min-w-0 flex-1">{item.name}</span>
                    <span className="tabular-nums">{formatAED(item.lineTotal)}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-4 flex justify-between border-t border-[var(--ev-line)] pt-4 text-[15px] font-medium">
                <span>{t("event.order.total")}</span>
                <span className="tabular-nums">{formatAED(order.total)}</span>
              </div>
            </>
          )}
        </div>
      </article>
    </div>
  );
}
