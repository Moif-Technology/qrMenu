// Take away checkout, opened from the cart. Name and mobile are required: the
// counter calls the name, and the "order ready" WhatsApp goes to the number.
import { useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Loader2, X } from "lucide-react";
import PhoneInputWithCountry from "../../../component/reservation/PhoneInputWithCountry";
import { useCart } from "../../../store/cartStore";
import { formatAED } from "../../../utils/currency";
import { normalizePhoneForInput } from "../../../utils/phone";
import { getPhoneValidationMessage, validatePhoneForSelectedCountry } from "../../../utils/phoneRules";
import { placeTakeawayOrder } from "../api";
import { useEventOrder } from "../store";
import "../event.css";

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-tan)]";

export default function TakeawayCheckoutSheet({ open, onClose, payload, total, onPlaced }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const takeawayAreaId = useEventOrder((s) => s.takeawayAreaId);
  const preview = useEventOrder((s) => s.preview);
  const addTo = useEventOrder((s) => s.addTo);
  const setAddTo = useEventOrder((s) => s.setAddTo);
  const customerPhone = useCart((s) => s.customerPhone);
  const setCustomerPhone = useCart((s) => s.setCustomerPhone);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState("");
  const [phoneError, setPhoneError] = useState("");
  const [error, setError] = useState("");
  const [placing, setPlacing] = useState(false);

  if (!open) return null;

  async function place(e) {
    e.preventDefault();
    if (placing) return;
    const phone = String(customerPhone || "").trim();
    if (!addTo) {
      const check = validatePhoneForSelectedCountry(phone, "ae");
      const missingName = !name.trim();
      setNameError(missingName ? t("event.checkout.name_required") : "");
      setPhoneError(
        !check.localDigits ? t("event.checkout.mobile_required")
        : !check.valid ? getPhoneValidationMessage(phone, "ae")
        : ""
      );
      if (missingName || !check.valid) return;
    }

    setError("");
    setPlacing(true);
    try {
      const { orderToken } = await placeTakeawayOrder(
        {
          ...payload,
          header: {
            ...payload.header,
            orderType: "takeaway",
            tableId: 0,
            areaId: takeawayAreaId,
            ...(addTo
              ? { addToOrder: addTo.token }
              : { customerName: name.trim(), customerPhone: phone }),
          },
        },
        { preview }
      );
      setAddTo(null);
      onPlaced?.();
      navigate(`/o/${orderToken}`);
    } catch (err) {
      // The order got paid / approved meanwhile: fall back to a new order.
      if (addTo && err?.response?.status === 409) {
        setError(t("event.checkout.add_closed", { no: addTo.orderNo }));
        setAddTo(null);
      } else {
        setError(t("event.checkout.error"));
      }
      setPlacing(false);
    }
  }

  return createPortal(
    <div
      className="ev-root fixed inset-0 z-[220] flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ev-takeaway-title"
    >
      <div className="absolute inset-0 bg-[rgba(31,27,22,0.45)]" onClick={placing ? undefined : onClose} />

      <form
        onSubmit={place}
        className="ev-sheet relative w-full rounded-t-[20px] bg-[var(--ev-card)] px-5 pb-5 pt-5 shadow-[0_-8px_32px_rgba(31,27,22,0.12)] sm:max-w-[400px] sm:rounded-[20px]"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="ev-takeaway-title" className="text-lg font-medium leading-6">
              {addTo ? t("event.checkout.add_title", { no: addTo.orderNo }) : t("event.checkout.title")}
            </h2>
            <p className="mt-1 text-sm leading-5 text-[var(--ev-ink-2)]">
              {addTo ? t("event.checkout.add_subtitle") : t("event.checkout.subtitle")}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={placing}
            aria-label={t("event.checkout.close")}
            className={`-me-2 -mt-1 grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[var(--ev-muted)] transition-colors duration-150 hover:bg-[var(--ev-raised)] disabled:opacity-50 ${focusRing}`}
          >
            <X className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden />
          </button>
        </div>

        {!addTo && (
        <div className="mt-5 grid gap-4">
          <div className="grid gap-2">
            <label htmlFor="ev-name" className="text-sm font-medium">
              {t("event.checkout.name")}
            </label>
            <input
              id="ev-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (nameError) setNameError("");
              }}
              autoComplete="given-name"
              maxLength={40}
              required
              aria-invalid={!!nameError}
              disabled={placing}
              className={`h-11 w-full rounded-[10px] border bg-white px-3 text-[15px] transition-[border-color,box-shadow] duration-150 focus:border-[var(--ev-tan)] focus:shadow-[0_0_0_3px_rgba(139,111,71,0.18)] focus:outline-none ${nameError ? "border-[#b42318]" : "border-[rgba(58,46,46,0.16)]"}`}
            />
            {nameError && <p className="text-[13px] leading-5 text-[#b42318]">{nameError}</p>}
          </div>
          <div className="grid gap-2">
            <span className="text-sm font-medium">{t("event.checkout.mobile")}</span>
            <PhoneInputWithCountry
              value={normalizePhoneForInput(customerPhone || "", "ae")}
              onChange={(phone) => {
                setCustomerPhone(phone || "");
                if (phoneError) setPhoneError("");
              }}
              defaultCountry="ae"
              disabled={placing}
              hasError={!!phoneError}
              pickerVariant="sheet"
            />
            {phoneError && <p className="text-[13px] leading-5 text-[#b42318]">{phoneError}</p>}
          </div>
        </div>
        )}

        {error && (
          <p role="alert" className="mt-4 text-[13px] leading-5 text-[#b42318]">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={placing}
          className={`mt-5 flex h-12 w-full items-center justify-between rounded-xl bg-[var(--ev-ink)] px-5 text-[15px] font-medium text-[#fdfbf7] transition-[transform,opacity] duration-150 active:scale-[0.98] disabled:opacity-60 ${focusRing}`}
        >
          <span className="flex items-center gap-2">
            {placing && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} aria-hidden />}
            {placing ? t("event.checkout.placing") : addTo ? t("event.checkout.add_place") : t("event.checkout.place")}
          </span>
          <span className="tabular-nums">{formatAED(total)}</span>
        </button>
        <div className="safe-bottom" />
      </form>
    </div>,
    document.body
  );
}
