// backend/routes/takeaway.routes.js
// Public guest routes for festival / counter ordering. Placing the order goes
// through the normal POST /api/pos/kot (header.orderType = "takeaway"); paying
// lives in telr.routes.js next to the Telr session code it reuses.
import { Router } from "express";
import { getServiceFeeRatePercent } from "../services/payment.service.js";
import { getTakeawayOrder, resolveTakeawayContext } from "../services/takeaway.service.js";

const router = Router();

// POST /api/takeaway/resolve { token } -> place name, takeaway area, table / table list
router.post("/takeaway/resolve", async (req, res) => {
  try {
    res.json(await resolveTakeawayContext(req.body?.token));
  } catch (err) {
    console.warn("[TAKEAWAY] resolve failed:", err?.message || err);
    res.status(404).json({ ok: false, error: "This QR code is not valid" });
  }
});

// GET /api/takeaway/orders/:token -> the guest's ticket + the online fee they'd pay
router.get("/takeaway/orders/:token", async (req, res) => {
  try {
    const { kotMasterID: _id, ...order } = await getTakeawayOrder(req.params.token);
    // Same formula /api/telr/create charges with (no tip on takeaway).
    const rate = await getServiceFeeRatePercent();
    const onlineFee = order.total > 0 ? Math.round(order.total * rate) / 100 : 0;
    res.json({ ok: true, ...order, onlineFee });
  } catch (err) {
    console.warn("[TAKEAWAY] order lookup failed:", err?.message || err);
    res.status(404).json({ ok: false, error: "Order not found" });
  }
});

export default router;
