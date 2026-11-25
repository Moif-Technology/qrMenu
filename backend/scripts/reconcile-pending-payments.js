// backend/scripts/reconcile-pending-payments.js
//
// Manual / scheduled run of the stuck-payment reconciler. The backend already
// runs the same pass every minute (services/paymentReconciler.js); this is for
// a one-off sweep, e.g. after an outage:
//   node scripts/reconcile-pending-payments.js
// Env: RECONCILE_STALE_MINUTES (default 5), RECONCILE_MAX_AGE_HOURS (default 24)
import "dotenv/config";
import { reconcilePendingPayments } from "../services/paymentReconciler.js";
import { waitForSettlements } from "../services/payment.service.js";

const counts = await reconcilePendingPayments({
  minAgeMinutes: Number(process.env.RECONCILE_STALE_MINUTES) || 5,
  maxAgeMinutes: (Number(process.env.RECONCILE_MAX_AGE_HOURS) || 24) * 60,
});
console.log("[Reconcile] Done:", counts);
// The SalesMaster write runs in the background after a payment is saved.
// Exiting before it finishes left a payment with no sale and the table open.
await waitForSettlements();
process.exit(0);
