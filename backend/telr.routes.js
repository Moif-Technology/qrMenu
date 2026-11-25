import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import axios from "axios";
import {
  savePayFullPayment,
  saveEqualSplitPayment,
  saveCustomSplitPayment,
  saveItemSplitPayment,
  getServiceFeeRatePercent,
  getTelrReceiptEmail,
  getPaidItems,
  settleSplitFromSession,
  settleAnyModeFromPayload,
  getBillState,
  getTelrOrderLabel,
} from "./services/payment.service.js";
import { queryPaymentDb } from "./config/dbConfig.js";
import {
  storeSession,
  getSessionByOrderRef,
  getSessionByKey,
  updateSession,
  deleteSession,
} from "./services/telrSessionStore.js";
import {
  createPendingSession,
  claimAndSettle,
  markSessionAuthorised,
  markSessionFailed,
  markSessionSettled,
  getClaimedItemIds,
  getSessionRowByKey,
  claimForInlineSettle,
  releaseClaim,
  getInFlightBillShare,
  supersedeSession,
} from "./services/paymentSessionStore.js";
import { reconcilePendingPayments } from "./services/paymentReconciler.js";
import { getTakeawayOrder } from "./services/takeaway.service.js";
import { isOrderToken } from "./utils/qr.utils.js";

const router = express.Router();

const TELR_ENDPOINT = "https://secure.telr.com/gateway/order.json";

const {
  TELR_STORE_ID,
  TELR_AUTH_KEY,
  TELR_TEST_MODE,
  APP_BASE_URL,
  FRONTEND_URL = "http://localhost:5173",
  RESTAURANT_BASE_PATH = "opaia",
} = process.env;

// Restaurant base path for frontend URLs (e.g. opaia -> /opaia)
const FRONTEND_BASE_PATH = String(RESTAURANT_BASE_PATH || "opaia").replace(/^\/|\/$/g, "") || "opaia";

// Normalize APP_BASE_URL to remove trailing /api if present
// This prevents double /api/api/ in return URLs
// Ensure port number is always included (default to 5001 for local network IPs)
function normalizeAppBaseUrl(baseUrl) {
  if (!baseUrl) {
    return "https://api.deynoqr.com/api";
    // return "http://192.168.0.34:5001/api";
  }
  
  // Remove trailing /api and trailing slashes
  let normalized = baseUrl.trim().replace(/\/api\/?$/, "").replace(/\/$/, "");
  
  // Check if it's an IP address pattern
  const ipPattern = /^(https?:\/\/)(\d+\.\d+\.\d+\.\d+)(?::(\d+))?(\/.*)?$/;
  const match = normalized.match(ipPattern);
  
  if (match) {
    // It's an IP address
    const protocol = match[1];
    const ip = match[2];
    const port = match[3];
    const path = match[4] || "";
    
    // If no port specified, add :5001
    if (!port) {
      normalized = `${protocol}${ip}:5001${path}`;
    } else {
      normalized = `${protocol}${ip}:${port}${path}`;
    }
  } else {
    // Try to parse as URL for other cases (localhost, domain names, etc.)
    try {
      const url = new URL(normalized);
      // If no port and it's http://localhost, add port 5001
      if (!url.port && url.protocol === "http:" && url.hostname === "localhost") {
        url.port = "5001";
        normalized = url.toString().replace(/\/$/, "");
      }
    } catch (e) {
      // If URL parsing fails, return as-is (might be malformed, but we tried)
      console.warn("[Telr] Could not parse APP_BASE_URL:", baseUrl, e.message);
    }
  }
  
  return normalized;
}

const normalizedAppBaseUrl = normalizeAppBaseUrl(APP_BASE_URL);

// Debug log to help troubleshoot
console.log("[Telr] APP_BASE_URL:", APP_BASE_URL);
console.log("[Telr] Normalized APP_BASE_URL:", normalizedAppBaseUrl);

const sanitizedStoreId = TELR_STORE_ID?.toString().trim();
const sanitizedAuthKey = TELR_AUTH_KEY?.toString().trim();
const rawTestMode = (TELR_TEST_MODE ?? "").toString().trim().toLowerCase();
const isTestMode = rawTestMode === "1" || rawTestMode === "true";

if (!sanitizedStoreId || !sanitizedAuthKey) {
  console.warn("[Telr] Missing TELR_STORE_ID or TELR_AUTH_KEY env vars");
}

// Session store lives in telrSessionStore.js (shared with payment.service.js for
// amount-tamper validation).  These shims keep the rest of the file unchanged.
const rememberTelrSession = storeSession;

function extractOrderRef(req) {
  return (
    req.query?.order_ref ||
    req.query?.orderRef ||
    req.body?.order_ref ||
    req.body?.orderRef ||
    null
  );
}

async function telrCheck(orderRef) {
  if (!sanitizedStoreId || !sanitizedAuthKey) {
    throw new Error("Telr config missing");
  }
  if (!orderRef) {
    throw new Error("orderRef is required");
  }

  const form = new URLSearchParams({
    ivp_method: "check",
    ivp_store: sanitizedStoreId,
    ivp_authkey: sanitizedAuthKey,
    order_ref: String(orderRef),
  });

  if (isTestMode) {
    form.set("ivp_test", "1");
  }

  const { data } = await axios.post(TELR_ENDPOINT, form, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

  if (!data?.order?.ref) {
    console.error("[Telr] check: Unexpected response – missing order.ref", {
      orderRef,
      raw: JSON.stringify(data, null, 2),
      status: data?.order?.status,
      error: data?.error,
    });
    throw new Error("Unexpected Telr response");
  }

  // Telr nests the transaction inside the order, with a plain "A" status and
  // the auth code in .code. Expose it in the shape the rest of this file reads
  // (transaction.ref / .auth / .status.code) - without this TranRef and
  // AuthCode were saved as NULL on every payment.
  const t = data.order.transaction;
  if (t && !data.transaction) {
    data.transaction = { ...t, auth: t.code ?? null, status: { code: typeof t.status === "string" ? t.status : t.status?.code } };
  }

  return data;
}

function buildRedirectUrl(status, orderRef, sessionMeta, extraParams = {}, fallback = {}) {
  const effectiveToken = sessionMeta?.token || fallback?.token || null;
  // Takeaway order tokens go back to the guest's ticket (/o/), table tokens to the table (/r/).
  const route = isOrderToken(effectiveToken) ? "o" : "r";
  const path = effectiveToken ? `/${route}/${encodeURIComponent(effectiveToken)}` : "";
  const basePath = `/${FRONTEND_BASE_PATH}${path || ""}`.replace(/\/$/, "") || `/${FRONTEND_BASE_PATH}`;
  const url = new URL(basePath, FRONTEND_URL.endsWith("/") ? FRONTEND_URL : `${FRONTEND_URL}/`);

  url.searchParams.set("telrStatus", status);
  if (orderRef) url.searchParams.set("orderRef", orderRef);

  const tableIdValue = sessionMeta?.tableId ?? fallback?.tableId;
  if (tableIdValue !== undefined && tableIdValue !== null) {
    url.searchParams.set("tableId", String(tableIdValue));
  }
  const amountValue = sessionMeta?.amount ?? fallback?.amount;
  if (amountValue !== undefined && amountValue !== null) {
    const amt = Number(amountValue);
    url.searchParams.set("amount", Number.isFinite(amt) ? amt.toFixed(2) : String(amountValue));
  }
  const cartIdValue = sessionMeta?.cartId ?? fallback?.cartId;
  if (cartIdValue) {
    url.searchParams.set("cartId", cartIdValue);
  }

  Object.entries(extraParams || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  });
  if (sessionMeta?.sessionKey) {
    url.searchParams.set("sessionKey", sessionMeta.sessionKey);
  } else if (fallback?.sessionKey) {
    url.searchParams.set("sessionKey", fallback.sessionKey);
  }

  return url.toString();
}

const telrReturnPage = (status, { message, redirectUrl }) => {
  const safeStatus = String(status || "").toUpperCase();
  const safeMessage =
    message ||
    (safeStatus === "AUTH"
      ? "Payment authorised. You will be redirected shortly."
      : safeStatus === "CANCEL"
        ? "Payment was cancelled."
        : safeStatus === "DECLINED"
          ? "Payment was declined."
          : "Processing payment result.");

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Telr Payment ${safeStatus}</title>
    <style>
      body { font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 32px; text-align: center; background: #fafafa; color: #111; }
      h1 { font-size: 20px; margin-bottom: 12px; }
      p { color: #555; font-size: 14px; margin-bottom: 18px; }
      .status-auth { color: #0f7b3f; }
      .status-cancel { color: #c47f17; }
      .status-declined { color: #b3261e; }
      .fallback-link { display: inline-block; margin-top: 18px; color: #116ac9; text-decoration: none; font-weight: 600; }
      .fallback-link:hover { text-decoration: underline; }
      .spinner { display: inline-block; width: 20px; height: 20px; border: 3px solid rgba(0,0,0,0.1); border-top-color: #116ac9; border-radius: 50%; animation: spin 0.8s linear infinite; margin-right: 8px; vertical-align: middle; }
      @keyframes spin { to { transform: rotate(360deg); } }
    </style>
  </head>
  <body>
    <h1 class="status-${safeStatus.toLowerCase()}">Payment flow returned: ${safeStatus}</h1>
    <p>${safeMessage}</p>
    ${
      redirectUrl
        ? `<div><span class="spinner"></span>Redirecting...</div><a class="fallback-link" href="${redirectUrl}">Click here if you are not redirected</a>`
        : ""
    }
    <script>
      (function () {
        const redirectUrl = ${JSON.stringify(redirectUrl || null)};
        const REDIRECT_DELAY = redirectUrl ? 1500 : 0;
        
        if (redirectUrl) {
          setTimeout(() => {
            try {
              window.location.replace(redirectUrl);
            } catch (redirectErr) {
              console.warn("Redirect failed", redirectErr);
              window.location.href = redirectUrl;
            }
          }, REDIRECT_DELAY);
        }
      })();
    </script>
  </body>
</html>`;
};

router.post("/api/telr/create", (req, res) => createTelrOrder(req, res));

// Takeaway "Pay now": the amount comes from the KOT on the server, never from
// the client, then it is the normal pay-full Telr session for that one KOT.
router.post("/api/takeaway/orders/:token/pay", async (req, res) => {
  let order;
  try {
    order = await getTakeawayOrder(req.params.token);
  } catch {
    return res.status(404).json({ error: "Order not found" });
  }
  if (order.status !== "awaiting_payment") {
    return res.status(409).json({ error: "This order is already paid or closed" });
  }
  if (!(order.total > 0)) {
    return res.status(400).json({ error: "Order has no amount to pay" });
  }
  // What is still owed, not the whole bill: part of it may already be paid
  // (items added while an earlier checkout was open).
  const owed = (await getBillState(order.kotMasterID)).remaining;
  if (!(owed > 0)) {
    return res.status(409).json({ code: "BILL_PAID", error: "This order is already paid. Please refresh the page." });
  }
  req.body = {
    amount: owed,
    billAmount: owed,
    cartId: `TA${order.kotMasterID}-${Date.now()}`,
    description: `Opaia takeaway ${order.orderNo}`,
    tableId: null,
    kotMasterID: order.kotMasterID,
    token: req.params.token,
    mode: "pay-full",
    replacesSessionKey: req.body?.replacesSessionKey,
  };
  return createTelrOrder(req, res);
});

async function createTelrOrder(req, res) {
  try {
    const {
      amount,
      currency = "AED",
      cartId,
      description,
      tableId = null,
      kotMasterID = null,
      token = null,
      billAmount = null,
      serviceFeeAmount = 0,
      tipAmount = 0,
      // Split-mode extras - carried through so the webhook can complete a
      // split leg server-side (same as pay-full) if the frontend never
      // makes its own follow-up call after the customer pays.
      numberOfPeople = null,
      items = null,
      originalBillAmount = null,
      customer = {},
    } = req.body ?? {};

    if (!amount || !cartId || !description) {
      return res
        .status(400)
        .json({ error: "amount, cartId and description are required" });
    }

    // 24 bytes = 192 bits of randomness — safe against brute-force guessing
    const sessionKey = `sess_${crypto.randomBytes(24).toString("hex")}`;

    const mode = req.body?.mode || "pay-full";

    // Item-split only: reserve the selected items BEFORE creating any Telr
    // order, not just at settlement time. Two guests picking the same item
    // within seconds of each other used to both reach Telr and both get
    // charged - the settlement-time check only stopped the double-credit in
    // our DB, not the second charge itself. This closes that window: a
    // second guest gets rejected here, before their card is ever touched.
    if (mode === "split-items" && Array.isArray(items) && items.length > 0) {
      const requestedIds = items
        .map((it) => Number(it?.kotChildId ?? it?.kotChildID))
        .filter((n) => Number.isFinite(n) && n > 0);

      if (requestedIds.length > 0 && kotMasterID) {
        const [paidIds, claimedIds] = await Promise.all([
          getPaidItems(kotMasterID),
          getClaimedItemIds(kotMasterID),
        ]);
        const unavailable = requestedIds.filter(
          (id) => paidIds.includes(id) || claimedIds.includes(id)
        );
        if (unavailable.length > 0) {
          return res.status(409).json({
            error: "One or more selected items are already being paid for by another guest. Please refresh and pick different items.",
            unavailableItemIds: unavailable,
          });
        }
      }
    }

    // Double-payment guard. Once the guest is on Telr's page we can no longer
    // stop the charge, so this is the only place two guests paying the same
    // bill can be prevented: refuse to start a checkout for money that is
    // already paid or already at Telr with someone else.
    if (kotMasterID) {
      await supersedeSession(req.body?.replacesSessionKey, kotMasterID);
      const [bill, inFlight] = await Promise.all([getBillState(kotMasterID), getInFlightBillShare(kotMasterID)]);
      if (!bill.exists || bill.paid) {
        return res.status(409).json({ code: "BILL_PAID", error: "This bill is already paid. Please refresh the page." });
      }
      // Only another guest's live checkout blocks. An amount that merely
      // differs from our own total is let through, as before.
      if (inFlight > 0 && Number(amount) > bill.remaining - inFlight + 0.01) {
        return res.status(409).json({
          code: "PAYMENT_IN_PROGRESS",
          error: "Someone is already paying this bill. Please wait a few minutes, refresh, and pay only what is left.",
          remaining: Math.max(0, Math.round((bill.remaining - inFlight) * 100) / 100),
        });
      }
    }

    // Service fee is company-controlled (qrmenu-dashboard admin) and must never
    // be trusted from the client — recompute it here from the current DB rate.
    // Applies to every mode, always on the amount actually being charged in
    // THIS leg (full bill for pay-full, per-person share for equal split,
    // items subtotal for item split, typed amount for custom split) — not the
    // original full bill amount, so split legs each carry their own
    // proportional share of the fee.
    //
    // The fee base is bill + tip: the tip is part of what this leg puts through
    // the card, so it carries the same rate as the bill. Every frontend total
    // (summary screen, split sheets, tip prompt) mirrors this formula.
    let effectiveBillAmount = billAmount != null ? Number(billAmount) : Number(amount);
    const legBaseAmount = Number(amount);
    let effectiveServiceFeeAmount = 0;
    let effectiveAmount = legBaseAmount;
    const requestedTip = Number(tipAmount) || 0;

    if (legBaseAmount > 0) {
      const ratePercent = await getServiceFeeRatePercent();
      effectiveServiceFeeAmount = Math.round((legBaseAmount + requestedTip) * (ratePercent / 100) * 100) / 100;
      effectiveAmount = Math.round((legBaseAmount + effectiveServiceFeeAmount + requestedTip) * 100) / 100;
    }

    // Shown in Telr's receipt email and portal: table name, order number and
    // KOT id, so staff can match a Telr payment to the order by eye.
    const label = kotMasterID ? await getTelrOrderLabel(kotMasterID, mode) : null;
    const telrCartId = label?.cart || String(cartId);
    const telrDescription = label?.desc || description;

    // Keep return URL short: Telr validates return URLs and may reject long ones.
    // We store token, tableId, kotMasterID, cartId, mode in session (by order_ref/sessionKey);
    // when Telr redirects back we look up by order_ref (Telr adds it) or sessionKey.
    const returnParams = new URLSearchParams();
    returnParams.set("sessionKey", sessionKey);
    const returnQuery = returnParams.toString() ? `?${returnParams.toString()}` : "";

    const form = new URLSearchParams({
      ivp_method: "create",
      ivp_store: sanitizedStoreId,
      ivp_authkey: sanitizedAuthKey,
      ivp_test: isTestMode ? "1" : "0",
      ivp_amount: effectiveAmount.toFixed(2),
      ivp_currency: currency,
      ivp_desc: telrDescription,
      ivp_cart: telrCartId,
      ivp_framed: "0",
      return_auth: `${normalizedAppBaseUrl}/api/telr/return/auth${returnQuery}`,
      return_can: `${normalizedAppBaseUrl}/api/telr/return/cancel${returnQuery}`,
      return_decl: `${normalizedAppBaseUrl}/api/telr/return/declined${returnQuery}`,
    });

    // Debug log return URLs
    console.log("[Telr] Return URLs:", {
      return_auth: `${normalizedAppBaseUrl}/api/telr/return/auth${returnQuery}`,
      return_can: `${normalizedAppBaseUrl}/api/telr/return/cancel${returnQuery}`,
      return_decl: `${normalizedAppBaseUrl}/api/telr/return/declined${returnQuery}`,
    });

    // Billing info is fixed (not collected from the guest) - QR menu checkout
    // has no billing form, so every Telr session uses these same details.
    // The receipt inbox is company-controlled (payout admin > Service fee card)
    // so it can be switched when Telr mail to one address starts failing.
    form.set("bill_email", await getTelrReceiptEmail());
    form.set("bill_fname", "Opaia");
    form.set("bill_sname", "Restaurant");
    form.set("bill_country", "AE");
    const billPhone = String(customer?.phone || "").replace(/[^0-9+]/g, "").slice(0, 25);
    if (billPhone) {
      form.set("bill_tel", billPhone);
    }

    const { data } = await axios.post(TELR_ENDPOINT, form, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });

    if (!data?.order?.url || !data?.order?.ref) {
      console.error("[Telr] create: Unexpected response – missing order.url or order.ref", {
        cartId,
        amount,
        currency,
        raw: JSON.stringify(data, null, 2),
        orderStatus: data?.order?.status,
        orderCode: data?.order?.code,
        error: data?.error,
      });
      return res.status(502).json({ error: "Unexpected Telr response", data });
    }

    rememberTelrSession(data.order.ref, {
      amount: effectiveAmount,
      currency,
      description: telrDescription,
      cartId: telrCartId,
      tableId,
      kotMasterID,
      token,
      sessionKey,
      mode,
      billAmount: effectiveBillAmount,
      serviceFeeAmount: effectiveServiceFeeAmount,
      tipAmount: requestedTip,
      // Split-mode extras for webhook self-completion (see above)
      numberOfPeople,
      items,
      originalBillAmount,
    });

    // Durable backstop for the in-memory session above - survives a backend
    // restart between now and the customer's redirect/webhook, which is the
    // one gap the July-24 fix couldn't close (in-memory Map only). Retries
    // once internally and never throws; checkout proceeds either way.
    await createPendingSession({
      orderRef: data.order.ref,
      sessionKey,
      transId: kotMasterID,
      tableId,
      token,
      mode,
      billAmount: effectiveBillAmount,
      amount: effectiveAmount,
      serviceFeeAmount: effectiveServiceFeeAmount,
      tipAmount: requestedTip,
      numberOfPeople,
      items,
      originalBillAmount,
    });

    return res.json({
      url: data.order.url,
      orderRef: data.order.ref,
      sessionKey,
      amount: effectiveAmount,
      serviceFeeAmount: effectiveServiceFeeAmount,
    });
  } catch (e) {
    console.error("[Telr] create: request failed", {
      message: e?.message,
      status: e?.response?.status,
      data: e?.response?.data,
    });
    return res
      .status(500)
      .json({ error: "create failed", detail: e?.response?.data || e.message });
  }
}

/**
 * Record a Telr checkout that did NOT complete (declined or cancelled) so the
 * payout dashboard can show it as FAILED. Fire-and-forget: a logging failure
 * must never break the customer redirect.
 */
async function recordFailedAttempt(status, sessionMeta, fallbackMeta, orderRef) {
  try {
    const amount = Number(sessionMeta?.amount ?? fallbackMeta?.amount ?? 0) || null;
    const transId = Number(sessionMeta?.kotMasterID ?? 0) || null;
    const tableId = Number(sessionMeta?.tableId ?? fallbackMeta?.tableId ?? 0) || null;
    const mode = String(sessionMeta?.mode || "pay-full").slice(0, 30);
    const finalStatus = status === "CANCEL" ? "CANCELLED" : "DECLINED";

    await queryPaymentDb(
      `INSERT INTO dbo.PaymentAttempts (ShopID, TransID, TableID, Amount, Mode, Status, OrderRef, CreatedAt)
       VALUES (1, @transId, @tableId, @amount, @mode, @status, @orderRef, GETDATE())`,
      {
        transId,
        tableId,
        amount,
        mode,
        status: finalStatus,
        orderRef: orderRef ? String(orderRef).slice(0, 100) : null
      }
    );
    console.log(`[Telr] Recorded failed attempt: ${finalStatus} ref=${orderRef || "-"} amount=${amount ?? "-"}`);
  } catch (err) {
    console.error("[Telr] Could not record failed attempt:", err.message);
  }
}

async function handleReturn(req, res, status) {
  res.set("Content-Type", "text/html; charset=utf-8");

  const orderRefFromQuery = extractOrderRef(req);
  const sessionKey = req.query?.sessionKey || null;
  let sessionMeta = getSessionByOrderRef(orderRefFromQuery);
  if (!sessionMeta && sessionKey) {
    sessionMeta = getSessionByKey(sessionKey);
  }
  // Telr's return carries only our sessionKey, never the order ref. If the
  // in-memory session is gone (backend restarted / app pool recycled while the
  // guest was paying) the durable row is the only way to know which order this
  // is - without it a paid guest came back and nothing was recorded.
  const durableRow = !sessionMeta && !orderRefFromQuery ? await getSessionRowByKey(sessionKey) : null;
  let durableSettled = false;
  const effectiveOrderRef = orderRefFromQuery || sessionMeta?.orderRef || durableRow?.OrderRef || null;
  const tokenParam = req.query?.token || req.query?.tok || sessionMeta?.token || durableRow?.Token || null;
  const tableIdParam = req.query?.tableId ?? req.query?.table_id ?? sessionMeta?.tableId ?? durableRow?.TableID ?? null;
  const fallbackMeta = {
    token: tokenParam,
    tableId: tableIdParam,
    // Amount must come from the server-side session only — never from URL params
    // (URL params are customer-controlled and can be tampered with)
    amount: sessionMeta?.amount ?? durableRow?.Amount ?? undefined,
    cartId: sessionMeta?.cartId ?? req.query?.cartId ?? null,
    sessionKey,
  };
  let redirectUrl = null;
  let message = null;
  let telrData = null;
  let paymentResult = null;
  let finalStatus = status;

  deleteSession(orderRefFromQuery, sessionKey);

  if (status === "AUTH" && effectiveOrderRef) {
    try {
      telrData = await telrCheck(effectiveOrderRef);
      const transactionStatus = telrData?.transaction?.status?.code;
      const orderStatusCode = Number(telrData?.order?.status?.code);
      const authorised = transactionStatus === "A" || orderStatusCode === 3;

      if (!authorised) {
        finalStatus = "DECLINED";
        message = "Payment could not be verified. Please try again or contact support.";
        await recordFailedAttempt("DECLINED", sessionMeta, fallbackMeta, effectiveOrderRef);
        await markSessionFailed(effectiveOrderRef, "DECLINED");
      } else if (!sessionMeta) {
        // In-memory session is gone (backend restarted between /create and this
        // redirect) - fall back to the durable PaymentSession row, which is the
        // only place mode/items/kotMasterID survive a restart. Goes through the
        // same atomic claim the webhook uses, so if both land close together
        // only one of them actually settles.
        await markSessionAuthorised(effectiveOrderRef);
        const fallbackTelrRef = {
          orderRef: effectiveOrderRef,
          tranRef: telrData?.transaction?.ref ?? null,
          authCode: telrData?.transaction?.auth ?? null,
        };
        const claimed = await claimAndSettle(effectiveOrderRef, fallbackTelrRef, settleAnyModeFromPayload);
        if (claimed.ok) {
          paymentResult = claimed.result;
          durableSettled = true;
          console.log("[Telr] Settled via PaymentSession fallback (no in-memory session). orderRef:", effectiveOrderRef);
        } else if (claimed.reason) {
          // Reconciler / webhook got there first: the payment IS recorded.
          durableSettled = true;
          console.log("[Telr] Already settled by another path. orderRef:", effectiveOrderRef);
        } else {
          console.error("[Telr] PaymentSession fallback could not settle - webhook/reconciliation will retry. orderRef:", effectiveOrderRef, "reason:", claimed.reason || claimed.error);
          message = "Payment authorised, but we could not update the order automatically. Please check with staff.";
        }
      } else {
        // Determine payment mode — split modes are handled by the frontend after redirect
        // Priority: URL query param → stored session meta → default pay-full
        // If mode is missing entirely but the amount charged is less than the full bill
        // we still can't know from the backend alone, so we rely on the stored mode.
        const paymentMode = req.query?.mode || sessionMeta?.mode || "pay-full";
        // Any mode that is not exactly "pay-full" is a split handled by the frontend
        const isPayFull = !paymentMode || paymentMode === "pay-full";

        console.log("[Telr] AUTH return - mode:", paymentMode, "| isPayFull:", isPayFull);
        await markSessionAuthorised(effectiveOrderRef);

        if (isPayFull) {
          const metaForSave = {
            amount: sessionMeta?.amount ?? fallbackMeta.amount,
            billAmount: sessionMeta?.billAmount ?? sessionMeta?.amount ?? fallbackMeta.amount,
            tableId: sessionMeta?.tableId ?? fallbackMeta.tableId,
            kotMasterID:
              sessionMeta?.kotMasterID ??
              req.query?.kotMasterID ??
              req.query?.kotMasterId ??
              null,
            serviceFeeAmount: sessionMeta?.serviceFeeAmount ?? 0,
            tipAmount: sessionMeta?.tipAmount ?? 0,
          };

          const payFullClaim = await claimForInlineSettle(effectiveOrderRef);
          if (payFullClaim === "taken") {
            console.log("[Telr] Pay full already settled by another path, not saving again. orderRef:", effectiveOrderRef);
          } else if (metaForSave.amount && (metaForSave.tableId || metaForSave.kotMasterID)) {
            try {
              paymentResult = await savePayFullPayment({
                billAmount: metaForSave.billAmount,
                tableId: metaForSave.tableId,
                kotMasterID: metaForSave.kotMasterID,
                serviceFeeAmount: metaForSave.serviceFeeAmount,
                tipAmount: metaForSave.tipAmount,
                orderRef: effectiveOrderRef,
                tranRef: telrData?.transaction?.ref ?? null,
                authCode: telrData?.transaction?.auth ?? null,
              });
              if (sessionMeta) sessionMeta.processed = true;
              await markSessionSettled(effectiveOrderRef, paymentResult?.paymentId ?? paymentResult?.PaymentID);
            } catch (err) {
              console.error("[Telr] Failed to persist pay full payment:", err);
              // Hand it back so the reconciler retries within a minute.
              // (No-op when the charge was flagged REFUND_DUE.)
              if (payFullClaim === "claimed") await releaseClaim(effectiveOrderRef);
              message = err?.refundDue
                ? "This bill was already paid by someone else. Your payment will be refunded - please tell the staff."
                : "Payment authorised, but we could not update the order automatically. Please check with staff.";
            }
          } else {
            console.warn("[Telr] Missing data to persist payment after Telr AUTH", { metaForSave });
            if (payFullClaim === "claimed") await releaseClaim(effectiveOrderRef);
          }
        } else {
          // Split payment (equal / custom / item). Store the Telr-verified amount
          // so the split endpoints can validate any paidAmount the frontend later
          // claims (prevents tampered payloads).
          const telrVerifiedAmount = Number(telrData?.order?.amount ?? telrData?.order?.total ?? 0);
          const splitTelrRef = {
            orderRef: effectiveOrderRef,
            tranRef: telrData?.transaction?.ref ?? null,
            authCode: telrData?.transaction?.auth ?? null,
          };
          if (sessionMeta) {
            sessionMeta.verifiedAmount = telrVerifiedAmount;
          }

          // CRITICAL: settle the split payment right here, server-side, using the
          // items/amounts captured at session-creation time - do NOT wait for the
          // frontend's follow-up call. That call depends on sessionStorage surviving
          // a cross-origin redirect, which mobile browsers/in-app webviews can and
          // do drop - previously that meant Telr charged the card but nothing was
          // ever written to dbo.Payment / dbo.PaymentItems. Settling inline here
          // makes the DB write unconditional on Telr's own redirect actually landing,
          // which is the one thing we can rely on.
          const splitClaim = sessionMeta && !sessionMeta.processed ? await claimForInlineSettle(effectiveOrderRef) : null;
          if (splitClaim === "taken") {
            sessionMeta.processed = true; // recorded by the reconciler / webhook
            console.log("[Telr] Split leg already settled by another path, not saving again. orderRef:", effectiveOrderRef);
          }
          if (sessionMeta && !sessionMeta.processed) {
            // Optimistic lock BEFORE awaiting the DB write, so a near-simultaneous
            // webhook call (Telr calls it independently, timing not guaranteed)
            // can't also settle the same charge - mirrors the guard the webhook
            // handler already uses for itself below.
            sessionMeta.processed = true;
            const settle = await settleSplitFromSession(sessionMeta, splitTelrRef);
            if (settle.ok) {
              paymentResult = settle.result;
              console.log("[Telr] Split payment settled inline on redirect. mode:", paymentMode, "orderRef:", effectiveOrderRef);
              await markSessionSettled(effectiveOrderRef, paymentResult?.paymentId ?? paymentResult?.PaymentID);
            } else {
              // Undo the lock - nothing was actually saved, so the webhook (if
              // configured) should still be allowed to settle this later.
              sessionMeta.processed = false;
              if (splitClaim === "claimed") await releaseClaim(effectiveOrderRef);
              console.error("[Telr] Inline split settlement failed - the reconciler will retry. Reason:", settle.error);
              message = settle.refundDue
                ? "This bill was already paid by someone else. Your payment will be refunded - please tell the staff."
                : "Payment authorised, but we could not update the order automatically. Please check with staff.";
            }
          }

          // Re-store with verifiedAmount/processed so a reload of this same return
          // URL, or a later webhook call, sees the up-to-date state (the session
          // was deleted above but we need it to survive for post-redirect lookups).
          if (sessionKey || effectiveOrderRef) {
            storeSession(effectiveOrderRef, {
              ...(sessionMeta || {}),
              sessionKey: sessionKey || sessionMeta?.sessionKey,
              verifiedAmount: telrVerifiedAmount,
              verifiedOrderRef: effectiveOrderRef,
              verifiedTranRef: splitTelrRef.tranRef,
              verifiedAuthCode: splitTelrRef.authCode,
              verifiedAt: Date.now(),
              processed: sessionMeta?.processed ?? false,
            });
          }
        }
      }
    } catch (err) {
      console.error("[Telr] Check after return failed:", err?.response?.data || err.message);
      message = "Payment authorised. We are finalising your order.";
    }
  } else if (status === "CANCEL") {
    message = "Payment was cancelled. You can close this window.";
    await recordFailedAttempt("CANCEL", sessionMeta, fallbackMeta, effectiveOrderRef);
    await markSessionFailed(effectiveOrderRef, "CANCEL");
  } else if (status === "DECLINED") {
    message = "Payment was declined. Please try another method.";
    await recordFailedAttempt("DECLINED", sessionMeta, fallbackMeta, effectiveOrderRef);
    await markSessionFailed(effectiveOrderRef, "DECLINED");
  }

  const returnMode = sessionMeta?.mode || durableRow?.Mode || null;
  const isSplitMode = !!(returnMode && returnMode !== "pay-full");

  redirectUrl = buildRedirectUrl(
    finalStatus,
    effectiveOrderRef,
    sessionMeta || {},
    {
      paymentId: paymentResult?.paymentId || paymentResult?.PaymentID,
      mode: returnMode || req.query?.mode || null,
      // Tells the frontend the DB write already happened here inline - it should
      // NOT re-POST the split-save endpoint itself (that would either double-count
      // the payment or error out on "already paid" items). Only set for split
      // modes where we actually attempted settlement.
      settled: isSplitMode ? (sessionMeta?.processed || durableSettled ? "1" : "0") : undefined,
      balanceAmount: paymentResult?.balanceAmount ?? paymentResult?.BalanceAmount,
      paidStatus: paymentResult?.paidStatus ?? paymentResult?.PaidStatus,
    },
    fallbackMeta,
  );

  const html = telrReturnPage(finalStatus, { message, redirectUrl });
  res.send(html);
}

router.get("/api/telr/return/auth", (req, res) => handleReturn(req, res, "AUTH"));
router.get("/api/telr/return/cancel", (req, res) => handleReturn(req, res, "CANCEL"));
router.get("/api/telr/return/declined", (req, res) => handleReturn(req, res, "DECLINED"));

// Internal-only check endpoint — only accessible from the same server (localhost).
// This is NOT meant for frontend use. Remove or protect with an API key before
// exposing externally.
router.post("/api/telr/check", (req, res, next) => {
  const ip = req.ip || req.socket?.remoteAddress || "";
  const isLocal = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  if (!isLocal && process.env.NODE_ENV === "production") {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}, async (req, res) => {
  try {
    const { orderRef } = req.body ?? {};
    const data = await telrCheck(orderRef);
    return res.json({ ok: true, data });
  } catch (e) {
    console.error("[Telr] check endpoint error:", {
      message: e?.message,
      status: e?.response?.status,
      data: e?.response?.data,
    });
    return res
      .status(500)
      .json({ error: "check failed", detail: e?.response?.data || e.message });
  }
});

/**
 * GET /api/telr/verified-amount?sessionKey=sess_xxx
 *
 * Returns the Telr-verified payment amount stored during the AUTH callback.
 * Split payment endpoints use this to validate that the paidAmount in the
 * frontend POST body has not been tampered with.
 */
router.get("/api/telr/verified-amount", (req, res) => {
  const sessionKey = req.query?.sessionKey || null;
  if (!sessionKey) {
    return res.status(400).json({ error: "sessionKey is required" });
  }
  const session = getSessionByKey(sessionKey);
  if (!session || session.verifiedAmount === undefined) {
    return res.status(404).json({ error: "No verified amount found for this session" });
  }
  return res.json({
    ok: true,
    verifiedAmount: session.verifiedAmount,
    mode: session.mode || null,
    kotMasterID: session.kotMasterID || null,
  });
});

/**
 * POST /api/telr/webhook
 *
 * Telr calls this URL server-to-server after every authorised payment.
 * This is the safety net for the "browser closes before redirect" scenario:
 * even if the customer's phone loses internet, this endpoint still receives
 * the notification directly from Telr's servers and settles the order.
 *
 * ⚠️  This only works in PRODUCTION where your backend has a public HTTPS URL.
 *     On a local 192.168.x.x network, Telr cannot reach this endpoint.
 *
 * In Telr merchant portal → Store Settings → Notification URL:
 *   https://api.yourrestaurant.ae/api/telr/webhook
 */
router.post("/api/telr/webhook", async (req, res) => {
  // Always respond 200 immediately — Telr retries if it gets a non-200 response
  res.sendStatus(200);

  // Log the raw shape first - Telr's advice payload field names are not the same
  // as the redirect's, and we need to see one real call to map them correctly.
  console.log("[Telr:Webhook] RAW:", {
    contentType: req.get("content-type"),
    body: req.body,
    query: req.query,
  });

  // Telr's real payload has tran_ref / tran_cartid / tran_status and NO
  // order_ref; tran_order (the order ref) is only sent once Telr support
  // enables it for the store. order_ref is kept for manual/test calls.
  const orderRef = req.body?.order_ref || req.body?.orderRef || req.body?.tran_order || req.query?.order_ref || null;
  const statusCode = req.body?.tran_status || req.body?.status || null; // "A" = Authorised

  console.log("[Telr:Webhook] Received notification:", { orderRef, statusCode, body: req.body });

  if (!orderRef) {
    // Can't tell which session this is, but it does tell us a payment just
    // happened: check every open session with Telr right now instead of
    // waiting for the next minute's pass.
    const counts = await reconcilePendingPayments({ minAgeMinutes: 0, maxAgeMinutes: 120 });
    console.log("[Telr:Webhook] No order ref in body - ran reconcile pass:", counts);
    return;
  }

  let webhookClaimed = false;
  try {
    // Always re-verify with Telr — never trust the webhook body alone
    const telrData = await telrCheck(orderRef);
    const transactionStatus = telrData?.transaction?.status?.code;
    const orderStatusCode    = Number(telrData?.order?.status?.code);
    const authorised = transactionStatus === "A" || orderStatusCode === 3;

    if (!authorised) {
      console.log("[Telr:Webhook] Payment not authorised, skipping. orderRef:", orderRef);
      return;
    }

    await markSessionAuthorised(orderRef);

    // Look up the session stored when the payment was created
    const session = getSessionByOrderRef(orderRef);

    if (!session) {
      // In-memory session gone (redirect already consumed+deleted it, backend
      // restarted, or TTL expired) - fall back to the durable PaymentSession
      // row via the same atomic claim the redirect fallback uses, so if both
      // land close together only one of them actually settles.
      const webhookTelrRef = {
        orderRef,
        tranRef: telrData?.transaction?.ref ?? null,
        authCode: telrData?.transaction?.auth ?? null,
      };
      const claimed = await claimAndSettle(orderRef, webhookTelrRef, settleAnyModeFromPayload);
      if (claimed.ok) {
        console.log("[Telr:Webhook] Settled via PaymentSession fallback. orderRef:", orderRef);
      } else {
        console.log("[Telr:Webhook] PaymentSession fallback did not settle (reason:", claimed.reason || claimed.error, ") orderRef:", orderRef,
          "- payment may have already been processed via redirect, or session/row expired.");
      }
      return;
    }

    if (session.webhookProcessed) {
      console.log("[Telr:Webhook] Already processed via webhook, skipping. orderRef:", orderRef);
      return;
    }

    if (session.processed) {
      console.log("[Telr:Webhook] Already processed via redirect, skipping. orderRef:", orderRef);
      return;
    }

    // Same atomic claim the redirect and reconciler take: the in-memory flags
    // alone cannot stop a redirect that lands during this save.
    const webhookClaim = await claimForInlineSettle(orderRef);
    if (webhookClaim === "taken") {
      console.log("[Telr:Webhook] Already being settled by another path, skipping. orderRef:", orderRef);
      return;
    }
    webhookClaimed = webhookClaim === "claimed";

    // Mark as processed before the async work to prevent duplicate settlement
    session.webhookProcessed = true;

    const mode = session.mode || "pay-full";
    console.log("[Telr:Webhook] Processing payment. mode:", mode, "orderRef:", orderRef);

    const webhookTelrRef = {
      orderRef,
      tranRef: telrData?.transaction?.ref ?? null,
      authCode: telrData?.transaction?.auth ?? null,
    };

    if (!mode || mode === "pay-full") {
      // Pay Full — the redirect did not process it (browser closed), so we do it here
      const metaForSave = {
        billAmount:  session.billAmount ?? session.amount,
        tableId:     session.tableId,
        kotMasterID: session.kotMasterID,
        serviceFeeAmount: session.serviceFeeAmount ?? 0,
        tipAmount:   session.tipAmount ?? 0,
        ...webhookTelrRef,
      };

      if (metaForSave.billAmount && (metaForSave.tableId || metaForSave.kotMasterID)) {
        const result = await savePayFullPayment(metaForSave);
        console.log("[Telr:Webhook] Pay Full settled via webhook. orderRef:", orderRef);
        await markSessionSettled(orderRef, result?.paymentId ?? result?.PaymentID);
      } else {
        console.warn("[Telr:Webhook] Missing amount/tableId/kotMasterID — cannot settle.", metaForSave);
        if (webhookClaimed) await releaseClaim(orderRef);
      }
    } else {
      // Split payment — session.processed is already known false here (checked
      // above), meaning the redirect handler either hasn't run yet or its inline
      // settlement attempt failed (browser closed, sessionStorage lost, save
      // threw). Same settlement logic as the redirect handler uses, via the
      // shared helper.
      const settle = await settleSplitFromSession(session, webhookTelrRef);
      if (settle.ok) {
        session.processed = true;
        console.log(`[Telr:Webhook] ${mode} settled via webhook. orderRef:`, orderRef);
        await markSessionSettled(orderRef, settle.result?.paymentId ?? settle.result?.PaymentID);
      } else {
        console.warn(`[Telr:Webhook] Could not settle ${mode} — `, settle.error);
        if (webhookClaimed) await releaseClaim(orderRef);
      }
    }
  } catch (err) {
    console.error("[Telr:Webhook] Error processing notification:", err.message);
    // Our claim, our failure: hand it back so the reconciler retries.
    // (No-op once markSessionSettled / REFUND_DUE has moved the row on.)
    if (webhookClaimed) await releaseClaim(orderRef);
  }
});

export default router;
