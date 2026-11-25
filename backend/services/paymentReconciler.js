// backend/services/paymentReconciler.js
//
// Finds Telr checkouts that were charged but never written to our DB and
// settles them. This is the safety net for everything the browser redirect can
// miss: guest closed the tab / lost signal after paying, the return page never
// loaded, or the backend restarted while they were at Telr.
//
// Runs INSIDE the backend (startPaymentReconciler) so it does not depend on a
// Windows scheduled task being set up on the server. The Telr webhook also
// calls it, because Telr's webhook body carries no order reference we can
// match directly (tran_order is only sent if Telr support enables it).
//
// Every settlement goes through claimAndSettle(), the same atomic claim the
// redirect uses, so a charge is never recorded twice.
import axios from "axios";
import { queryPaymentDb } from "../config/dbConfig.js";
import { settleAnyModeFromPayload } from "./payment.service.js";
import { claimAndSettle, markSessionExpired } from "./paymentSessionStore.js";

const TELR_ENDPOINT = "https://secure.telr.com/gateway/order.json";
const env = (k) => String(process.env[k] ?? "").trim();

async function telrCheck(orderRef) {
  const form = new URLSearchParams({
    ivp_method: "check",
    ivp_store: env("TELR_STORE_ID"),
    ivp_authkey: env("TELR_AUTH_KEY"),
    order_ref: String(orderRef),
  });
  if (["1", "true"].includes(env("TELR_TEST_MODE").toLowerCase())) form.set("ivp_test", "1");
  const { data } = await axios.post(TELR_ENDPOINT, form, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    timeout: 20000,
  });
  if (!data?.order?.ref) throw new Error("Unexpected Telr response for " + orderRef);
  return data;
}

async function recordExpiredAttempt(row) {
  try {
    await queryPaymentDb(
      `INSERT INTO dbo.PaymentAttempts (ShopID, TransID, TableID, Amount, Mode, Status, OrderRef, CreatedAt)
       VALUES (@ShopID, @TransID, @TableID, @Amount, @Mode, 'CANCELLED', @OrderRef, GETDATE())`,
      { ShopID: row.ShopID, TransID: row.TransID, TableID: row.TableID, Amount: row.Amount, Mode: row.Mode, OrderRef: row.OrderRef }
    );
  } catch (err) {
    console.error("[Reconcile] Failed to record PaymentAttempts row for expired session:", row.OrderRef, err.message);
  }
}

async function reconcileOne(row) {
  let telrData;
  try {
    telrData = await telrCheck(row.OrderRef);
  } catch (err) {
    console.error(`[Reconcile] telrCheck failed for ${row.OrderRef}, leaving for next run:`, err.message);
    return "error";
  }

  // Telr order status: 3 = paid, 1/2 = still open (card page, 3-D Secure/OTP),
  // negative = expired / cancelled / declined.
  const orderStatusCode = Number(telrData?.order?.status?.code);
  // Telr nests the transaction inside the order.
  const tran = telrData?.order?.transaction ?? telrData?.transaction ?? null;
  const tranStatus = tran?.status;
  const authorised = orderStatusCode === 3 || tranStatus === "A" || tranStatus?.code === "A";

  if (authorised) {
    const telrRef = {
      orderRef: row.OrderRef,
      tranRef: tran?.ref ?? null,
      authCode: tran?.code ?? tran?.auth ?? null,
    };
    const claimed = await claimAndSettle(row.OrderRef, telrRef, settleAnyModeFromPayload);
    if (claimed.ok) {
      console.log(`[Reconcile] SETTLED ${row.OrderRef} mode=${row.Mode} kot=${row.TransID} (charged at Telr, was stuck ${row.Status}).`);
      return "settled";
    }
    console.log(`[Reconcile] ${row.OrderRef} not settled here (${claimed.reason || claimed.error}).`);
    return claimed.reason ? "taken" : "error";
  }

  // Already written off: it was only here in case Telr now says paid.
  if (!["PENDING", "AUTHORISED"].includes(row.Status)) return "closed";

  // Only write a session off when Telr itself says it is over, or the card
  // page (code 1) has sat untouched for hours. Never a guest waiting for an
  // OTP, and never code 2 (authorised / on hold at Telr): that is money.
  if (orderStatusCode < 0 || (orderStatusCode === 1 && row.AgeMinutes > 180)) {
    await markSessionExpired(row.OrderRef);
    await recordExpiredAttempt(row);
    return "expired";
  }
  return "open";
}

let running = false;

/**
 * One pass over unsettled sessions aged between minAgeMinutes and maxAgeMinutes.
 * Safe to call from anywhere, any number of times: passes never overlap.
 */
export async function reconcilePendingPayments({ minAgeMinutes = 1, maxAgeMinutes = 24 * 60 } = {}) {
  if (running) return { skipped: true };
  if (!env("TELR_STORE_ID") || !env("TELR_AUTH_KEY")) return { skipped: true };
  running = true;
  const counts = {};
  try {
    // A crash between "claimed" and "saved" leaves a row in SETTLING that no
    // path would ever pick up again. Safe to retry: assertPayable returns the
    // existing Payment row if the save had in fact completed.
    await queryPaymentDb(
      `UPDATE dbo.PaymentSession SET Status = 'AUTHORISED', UpdatedAt = GETDATE()
       WHERE Status = 'SETTLING' AND UpdatedAt < DATEADD(minute, -5, GETDATE())
         AND CreatedAt >= DATEADD(minute, -@MaxAge, GETDATE())`,
      { MaxAge: maxAgeMinutes }
    );
    const rows = await queryPaymentDb(
      // Written-off rows stay in for an hour, settle-only: Telr lets a guest
      // retry another card on the same page after a decline, and a session we
      // expired can still be paid.
      `SELECT TOP 300 ShopID, OrderRef, TransID, TableID, Mode, Amount, Status,
              DATEDIFF(minute, CreatedAt, GETDATE()) AS AgeMinutes
       FROM dbo.PaymentSession
       WHERE (Status IN ('PENDING', 'AUTHORISED')
              OR (Status IN ('DECLINED', 'CANCELLED', 'EXPIRED') AND CreatedAt >= DATEADD(minute, -60, GETDATE())))
         AND CreatedAt <= DATEADD(minute, -@MinAge, GETDATE())
         AND CreatedAt >= DATEADD(minute, -@MaxAge, GETDATE())
       ORDER BY CreatedAt DESC`,
      { MinAge: minAgeMinutes, MaxAge: maxAgeMinutes }
    );
    for (const row of rows) {
      let outcome;
      try {
        outcome = await reconcileOne(row);
      } catch (err) {
        // One bad row must not stop the rest of the pass.
        console.error(`[Reconcile] ${row.OrderRef} failed:`, err?.message || err);
        outcome = "error";
      }
      counts[outcome] = (counts[outcome] || 0) + 1;
    }
  } catch (err) {
    console.error("[Reconcile] pass failed:", err?.message || err);
  } finally {
    running = false;
  }
  return counts;
}

let timer = null;
let tick = 0;
// ponytail: polling Telr per open session. Fresh sessions (1-20 min, where
// almost every lost payment sits) every minute; older ones every 10 minutes so
// an abandoned checkout costs ~150 Telr calls a day, not 1440.
export function startPaymentReconciler(intervalMs = 60000) {
  if (timer) return;
  timer = setInterval(() => {
    tick++;
    const pass = tick % 10 === 0 ? { minAgeMinutes: 1 } : { minAgeMinutes: 1, maxAgeMinutes: 20 };
    reconcilePendingPayments(pass).catch((err) => console.error("[Reconcile] tick failed:", err?.message || err));
  }, intervalMs);
  timer.unref?.();
  console.log("[Reconcile] payment reconciler started (every", intervalMs / 1000, "s)");
}
