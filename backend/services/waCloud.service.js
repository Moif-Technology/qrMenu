// backend/services/waCloud.service.js
//
// WhatsApp Business Cloud API (Meta): "order ready" messages for takeaway
// orders, admin replies, and the incoming-message / status webhook.
// All messages are logged in dbo.WaMessages (scripts/wa-messages-table.sql).
//
// Env (backend/.env):
//   WA_CLOUD_PHONE_NUMBER_ID   - WhatsApp > API Setup > Phone number ID
//   WA_CLOUD_TOKEN             - permanent system-user access token
//   WA_CLOUD_APP_SECRET        - Meta app secret (webhook signature check)
//   WA_CLOUD_VERIFY_TOKEN      - any string; same value in the Meta webhook setup
//   WA_TEMPLATE_ORDER_READY    - approved template name (default "order_ready")
//   WA_TEMPLATE_ORDER_PREPARING - approved "in the kitchen" template; unset = that message is off
//   WA_TEMPLATE_LANG           - template language code (default "en")
//   RESTAURANT_DISPLAY_NAME    - guest-facing name for this restaurant's POS database
// Without phone number id + token nothing is sent (the poller stays idle).
import crypto from "node:crypto";
import axios from "axios";
import mssql from "mssql";
import { connectToDb } from "../config/dbConfig.js";

const GRAPH = "https://graph.facebook.com/v21.0";
const env = (k, d = "") => String(process.env[k] ?? d).trim();
const cfg = () => ({
  phoneNumberId: env("WA_CLOUD_PHONE_NUMBER_ID"),
  token: env("WA_CLOUD_TOKEN"),
  appSecret: env("WA_CLOUD_APP_SECRET"),
  verifyToken: env("WA_CLOUD_VERIFY_TOKEN"),
  template: env("WA_TEMPLATE_ORDER_READY", "order_ready"),
  lang: env("WA_TEMPLATE_LANG", "en"),
});

export const isConfigured = () => Boolean(cfg().phoneNumberId && cfg().token);

// What the admin page shows (never the token itself).
export const cfgSummary = () => ({
  configured: isConfigured(),
  webhookReady: Boolean(cfg().appSecret && cfg().verifyToken),
  template: cfg().template,
  lang: cfg().lang,
});

/** "+971 50 123 4567" / "0501234567" -> "971501234567" (what the Cloud API wants). */
export function toWaPhone(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = `971${d.slice(1)}`;
  if (d.length === 9 && d.startsWith("5")) d = `971${d}`; // local UAE mobile without 0
  return d.length >= 8 && d.length <= 15 ? d : "";
}

// Keep the admin conversation and the positional Meta template in sync.
export function orderReadyMessage(name, orderNo, restaurant) {
  return {
    body: `Hi ${name}, your takeaway order ${orderNo} from ${restaurant} is ready. Please collect it at the counter.`,
    parameters: [name, orderNo, restaurant].map(text => ({ type: "text", text })),
  };
}

export function orderPreparingMessage(name, orderNo, restaurant) {
  return {
    body: `Hi ${name}, your takeaway order ${orderNo} from ${restaurant} is confirmed and now being prepared in the kitchen. We will message you when it is ready to collect.`,
    parameters: [name, orderNo, restaurant].map(text => ({ type: "text", text })),
  };
}

async function graphSend(payload) {
  const { phoneNumberId, token } = cfg();
  try {
    const { data } = await axios.post(`${GRAPH}/${phoneNumberId}/messages`, payload, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 15000,
    });
    return { ok: true, id: data?.messages?.[0]?.id || null };
  } catch (err) {
    const e = err?.response?.data?.error;
    return { ok: false, error: String(e?.error_data?.details || e?.message || err.message).slice(0, 500) };
  }
}

const sendTemplate = (to, message, name = cfg().template) =>
  graphSend({
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name,
      language: { code: cfg().lang },
      components: [{ type: "body", parameters: message.parameters }],
    },
  });

const sendText = (to, body) =>
  graphSend({ messaging_product: "whatsapp", to, type: "text", text: { preview_url: false, body } });

async function updateRow(id, { status, waId = null, error = null }) {
  const pool = await connectToDb();
  await pool
    .request()
    .input("id", mssql.Int, id)
    .input("status", mssql.VarChar(20), status)
    .input("waId", mssql.VarChar(128), waId)
    .input("error", mssql.NVarChar(500), error)
    .query(`UPDATE dbo.WaMessages SET Status = @status, WaMessageId = COALESCE(@waId, WaMessageId),
            Error = @error, UpdatedAt = GETDATE() WHERE ID = @id`);
}

/* ---------------- "in the kitchen" + "order ready" (automatic) ---------------- */

// Same rules as the guest's order page (takeaway.service.js getTakeawayOrder):
// leaving SUBMIT or paying online = preparing; READY = ready.
const NOTIFY = {
  order_preparing: {
    where: `km.KotStatus NOT IN ('READY', 'COMPLETED', 'CANCELLED')
            AND (km.KotStatus <> 'SUBMIT' OR km.QrPaymentStatus = 'PAID')`,
    template: () => env("WA_TEMPLATE_ORDER_PREPARING"),
    message: orderPreparingMessage,
  },
  order_ready: {
    where: `km.KotStatus = 'READY'`,
    template: () => cfg().template,
    message: orderReadyMessage,
  },
};

/**
 * Takeaway QR orders that reached this stage and have no message of this kind
 * yet. The unique index on (KotMasterID) per Kind makes the claim atomic, so
 * a KOT is never messaged twice.
 */
async function notifyTakeaways(kind) {
  const { where, template, message: makeMessage } = NOTIFY[kind];
  const templateName = template();
  if (!templateName) return { sent: 0, skipped: "template not set" };
  const restaurant = env("RESTAURANT_DISPLAY_NAME");
  const pool = await connectToDb();
  const rs = await pool.request().input("kind", mssql.VarChar(30), kind).query(`
    SELECT TOP 20 km.kotMasterID, km.KotPrefix, km.KotNumber, km.Remarks, c.MobileNo, c.CustomerName
    FROM dbo.KOTMaster km
    JOIN dbo.AreaMaster a ON a.AreaID = km.AreaID
    LEFT JOIN dbo.CustomerMaster c ON c.CustomerID = km.CustomerID
    WHERE km.TableID = 0 AND a.TableCreationType = 1
      AND km.CrBy = 'DIGIMENU'
      AND ${where}
      AND km.KotDate >= DATEADD(day, -1, GETDATE())
      AND NOT EXISTS (SELECT 1 FROM dbo.WaMessages w
                      WHERE w.KotMasterID = km.kotMasterID AND w.Kind = @kind)
    ORDER BY km.kotMasterID`);

  let sent = 0;
  for (const k of rs.recordset) {
    const orderNo = `${String(k.KotPrefix || "").trim()}-${k.KotNumber}`.replace(/^-/, "");
    // The name is typed by the guest and goes out from our WhatsApp number to
    // a number they also typed: allow only a plain name (letters, spaces,
    // ' and -), never links, digits or free text.
    const rawName = (String(k.Remarks || "").match(/^Name: ([^|]+)/)?.[1] || String(k.CustomerName || "")).trim();
    const name = /^[\p{L}\p{M} '-]{1,30}$/u.test(rawName) ? rawName : "there";
    const to = toWaPhone(k.MobileNo);
    const message = makeMessage(name, orderNo, restaurant);

    let claim;
    try {
      claim = await pool
        .request()
        .input("kind", mssql.VarChar(30), kind)
        .input("phone", mssql.VarChar(25), to || "unknown")
        .input("name", mssql.NVarChar(100), name)
        .input("body", mssql.NVarChar(2000), message.body)
        .input("kot", mssql.BigInt, k.kotMasterID)
        .input("orderNo", mssql.VarChar(20), orderNo)
        .input("status", mssql.VarChar(20), to ? "sending" : "failed")
        .input("error", mssql.NVarChar(500), to ? null : "No valid mobile number on the order")
        .query(`INSERT INTO dbo.WaMessages (Direction, Kind, Phone, CustomerName, Body, KotMasterID, OrderNo, Status, Error)
                OUTPUT INSERTED.ID VALUES ('out', @kind, @phone, @name, @body, @kot, @orderNo, @status, @error)`);
    } catch (err) {
      if (err?.number === 2601 || err?.number === 2627) continue; // claimed by another instance
      throw err;
    }
    if (!to) continue;

    const rowId = claim.recordset[0].ID;
    const res = await sendTemplate(to, message, templateName);
    await updateRow(rowId, res.ok ? { status: "sent", waId: res.id } : { status: "failed", error: res.error });
    if (res.ok) sent++;
    else console.error(`[WA] ${kind} ${orderNo} failed:`, res.error);
  }
  return { sent };
}

// Ready runs second: an order that went straight to READY in one poll gets
// only "ready" (the preparing query skips READY rows).
export async function notifyTakeawayUpdates() {
  if (!isConfigured() || !env("RESTAURANT_DISPLAY_NAME")) return;
  await notifyTakeaways("order_preparing");
  await notifyTakeaways("order_ready");
}

let pollTimer = null;
// ponytail: 10s polling of KOTMaster; switch to a POS-side trigger if this ever needs to be instant
export function startReadyPoller(intervalMs = 10000) {
  if (pollTimer) return;
  if (!isConfigured()) {
    console.log("[WA] Cloud API not configured - order ready messages are off");
    return;
  }
  if (!env("RESTAURANT_DISPLAY_NAME")) {
    console.error("[WA] Set RESTAURANT_DISPLAY_NAME before sending order ready messages");
    return;
  }
  pollTimer = setInterval(() => {
    notifyTakeawayUpdates().catch((err) => console.error("[WA] poll failed:", err?.message || err));
  }, intervalMs);
  pollTimer.unref?.();
  console.log("[WA] order ready poller started");
}

/* ---------------- admin chat ---------------- */

export async function listConversations() {
  const pool = await connectToDb();
  const rs = await pool.request().query(`
    WITH last AS (
      SELECT Phone, Body, Direction, Status, CreatedAt,
             ROW_NUMBER() OVER (PARTITION BY Phone ORDER BY CreatedAt DESC, ID DESC) AS rn
      FROM dbo.WaMessages
    )
    SELECT l.Phone AS phone, l.Body AS lastBody, l.Direction AS lastDirection, l.Status AS lastStatus,
           l.CreatedAt AS lastAt,
           (SELECT TOP 1 CustomerName FROM dbo.WaMessages n
             WHERE n.Phone = l.Phone AND n.CustomerName IS NOT NULL AND n.CustomerName <> ''
             ORDER BY n.CreatedAt DESC) AS name,
           (SELECT COUNT(*) FROM dbo.WaMessages u
             WHERE u.Phone = l.Phone AND u.Direction = 'in' AND u.ReadByAdmin = 0) AS unread,
           (SELECT MAX(CreatedAt) FROM dbo.WaMessages i
             WHERE i.Phone = l.Phone AND i.Direction = 'in') AS lastInboundAt
    FROM last l WHERE l.rn = 1
    ORDER BY l.CreatedAt DESC`);
  return rs.recordset;
}

export async function getThread(phone) {
  const pool = await connectToDb();
  const p = toWaPhone(phone) || String(phone);
  await pool.request().input("p", mssql.VarChar(25), p)
    .query(`UPDATE dbo.WaMessages SET ReadByAdmin = 1 WHERE Phone = @p AND Direction = 'in' AND ReadByAdmin = 0`);
  const rs = await pool.request().input("p", mssql.VarChar(25), p).query(`
    SELECT TOP 200 ID AS id, Direction AS direction, Kind AS kind, Body AS body, OrderNo AS orderNo,
           Status AS status, Error AS error, CreatedAt AS createdAt
    FROM dbo.WaMessages WHERE Phone = @p ORDER BY CreatedAt DESC, ID DESC`);
  return rs.recordset.reverse();
}

/** Free-text reply. WhatsApp only allows it within 24h of the customer's last message. */
export async function sendReply(phone, text) {
  const to = toWaPhone(phone);
  const body = String(text || "").trim().slice(0, 2000);
  if (!to || !body) return { ok: false, status: 400, error: "Phone and message are required" };
  if (!isConfigured()) return { ok: false, status: 503, error: "WhatsApp Cloud API is not configured" };

  const pool = await connectToDb();
  const win = await pool.request().input("p", mssql.VarChar(25), to).query(`
    SELECT CASE WHEN MAX(CreatedAt) >= DATEADD(hour, -24, GETDATE()) THEN 1 ELSE 0 END AS isOpen
    FROM dbo.WaMessages WHERE Phone = @p AND Direction = 'in'`);
  if (!win.recordset[0]?.isOpen) {
    return { ok: false, status: 409, error: "The customer hasn't messaged in the last 24 hours, so WhatsApp only allows template messages" };
  }

  const ins = await pool.request()
    .input("p", mssql.VarChar(25), to)
    .input("body", mssql.NVarChar(2000), body)
    .query(`INSERT INTO dbo.WaMessages (Direction, Kind, Phone, Body, Status)
            OUTPUT INSERTED.ID VALUES ('out', 'reply', @p, @body, 'sending')`);
  const rowId = ins.recordset[0].ID;
  const res = await sendText(to, body);
  await updateRow(rowId, res.ok ? { status: "sent", waId: res.id } : { status: "failed", error: res.error });
  return res.ok ? { ok: true } : { ok: false, status: 502, error: res.error };
}

/** Retry a failed "order ready" message (same row, so it stays one per order). */
export async function resendOrderReady(id) {
  if (!isConfigured()) return { ok: false, status: 503, error: "WhatsApp Cloud API is not configured" };
  const restaurant = env("RESTAURANT_DISPLAY_NAME");
  if (!restaurant) return { ok: false, status: 503, error: "Restaurant name is missing" };
  const pool = await connectToDb();
  const rs = await pool.request().input("id", mssql.Int, id).query(`
    SELECT Phone, CustomerName, OrderNo, Status FROM dbo.WaMessages WHERE ID = @id AND Kind = 'order_ready'`);
  const row = rs.recordset[0];
  if (!row) return { ok: false, status: 404, error: "Message not found" };
  if (row.Status !== "failed") return { ok: false, status: 409, error: "Only failed messages can be resent" };
  if (!toWaPhone(row.Phone)) return { ok: false, status: 400, error: "No valid mobile number" };
  const message = orderReadyMessage(row.CustomerName || "there", row.OrderNo, restaurant);
  const claim = await pool.request()
    .input("id", mssql.Int, id)
    .input("body", mssql.NVarChar(2000), message.body)
    .query(`UPDATE dbo.WaMessages SET Status = 'sending', Body = @body, Error = NULL, UpdatedAt = GETDATE()
            WHERE ID = @id AND Status = 'failed'`);
  if (!claim.rowsAffected[0]) return { ok: false, status: 409, error: "Message is already being retried" };
  const res = await sendTemplate(row.Phone, message);
  await updateRow(id, res.ok ? { status: "sent", waId: res.id } : { status: "failed", error: res.error });
  return res.ok ? { ok: true } : { ok: false, status: 502, error: res.error };
}

/* ---------------- webhook (Meta -> us) ---------------- */

export function verifySubscription(query) {
  const { verifyToken } = cfg();
  return verifyToken && query["hub.mode"] === "subscribe" && query["hub.verify_token"] === verifyToken
    ? String(query["hub.challenge"] || "")
    : null;
}

/** X-Hub-Signature-256 = "sha256=" + HMAC(app secret, raw body). */
export function isValidSignature(rawBody, header) {
  const { appSecret } = cfg();
  if (!appSecret || !rawBody || !header) return false;
  const expected = `sha256=${crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const STATUS_RANK = { sending: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

export async function handleWebhook(body) {
  const pool = await connectToDb();
  for (const entry of body?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value || {};
      const names = Object.fromEntries((value.contacts || []).map((c) => [c.wa_id, c?.profile?.name || null]));

      for (const m of value.messages || []) {
        const text =
          m.type === "text" ? m.text?.body
          : m.type === "button" ? m.button?.text
          : m.type === "interactive" ? (m.interactive?.button_reply?.title || m.interactive?.list_reply?.title)
          : `[${m.type}]`;
        const exists = await pool.request().input("id", mssql.VarChar(128), m.id)
          .query(`SELECT 1 AS x FROM dbo.WaMessages WHERE WaMessageId = @id AND Direction = 'in'`);
        if (exists.recordset.length) continue; // Meta retries deliveries
        await pool.request()
          .input("p", mssql.VarChar(25), toWaPhone(m.from) || String(m.from))
          .input("name", mssql.NVarChar(100), names[m.from] || null)
          .input("body", mssql.NVarChar(2000), String(text || "").slice(0, 2000))
          .input("id", mssql.VarChar(128), m.id)
          .query(`INSERT INTO dbo.WaMessages (Direction, Phone, CustomerName, Body, WaMessageId, Status)
                  VALUES ('in', @p, @name, @body, @id, 'received')`);
      }

      for (const s of value.statuses || []) {
        const next = String(s.status || "");
        if (!(next in STATUS_RANK)) continue;
        // Only move forward (sent -> delivered -> read); webhooks can arrive out of order.
        await pool.request()
          .input("id", mssql.VarChar(128), s.id)
          .input("status", mssql.VarChar(20), next)
          .input("rank", mssql.Int, STATUS_RANK[next])
          .input("error", mssql.NVarChar(500), s.errors?.[0] ? String(s.errors[0].title || s.errors[0].message).slice(0, 500) : null)
          .query(`UPDATE dbo.WaMessages SET Status = @status, Error = COALESCE(@error, Error), UpdatedAt = GETDATE()
                  WHERE WaMessageId = @id AND Direction = 'out'
                    AND (CASE Status WHEN 'sending' THEN 0 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2
                                     WHEN 'read' THEN 3 ELSE 4 END) < @rank`);
      }
    }
  }
}
