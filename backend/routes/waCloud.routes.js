// backend/routes/waCloud.routes.js
// Meta webhook (public, signature-checked) + admin chat API (admin JWT).
import { Router } from "express";
import { requireAdmin } from "../middleware/adminAuth.middleware.js";
import {
  cfgSummary,
  getThread,
  handleWebhook,
  isValidSignature,
  listConversations,
  resendOrderReady,
  sendReply,
  verifySubscription,
} from "../services/waCloud.service.js";

/* ---- Meta -> us: GET /api/wa/webhook (setup check), POST (messages + statuses) ---- */
export const waWebhookRouter = Router();

waWebhookRouter.get("/webhook", (req, res) => {
  const challenge = verifySubscription(req.query);
  return challenge ? res.status(200).send(challenge) : res.sendStatus(403);
});

waWebhookRouter.post("/webhook", async (req, res) => {
  if (!isValidSignature(req.rawBody, req.get("x-hub-signature-256"))) return res.sendStatus(403);
  // Answer fast; Meta retries on slow or failed responses.
  res.sendStatus(200);
  try {
    await handleWebhook(req.body);
  } catch (err) {
    console.error("[WA] webhook handling failed:", err?.message || err);
  }
});

/* ---- admin chat: /api/admin/wa-chat/* ---- */
export const waChatRouter = Router();
waChatRouter.use(requireAdmin);

waChatRouter.get("/status", (_req, res) => res.json({ ok: true, ...cfgSummary() }));

waChatRouter.get("/conversations", async (_req, res, next) => {
  try {
    res.json({ ok: true, data: await listConversations() });
  } catch (err) {
    next(err);
  }
});

waChatRouter.get("/messages/:phone", async (req, res, next) => {
  try {
    res.json({ ok: true, data: await getThread(req.params.phone) });
  } catch (err) {
    next(err);
  }
});

waChatRouter.post("/messages/:phone", async (req, res, next) => {
  try {
    const r = await sendReply(req.params.phone, req.body?.text);
    res.status(r.ok ? 200 : r.status).json(r.ok ? { ok: true } : { ok: false, error: r.error });
  } catch (err) {
    next(err);
  }
});

waChatRouter.post("/resend/:id", async (req, res, next) => {
  try {
    const r = await resendOrderReady(Number(req.params.id));
    res.status(r.ok ? 200 : r.status).json(r.ok ? { ok: true } : { ok: false, error: r.error });
  } catch (err) {
    next(err);
  }
});
