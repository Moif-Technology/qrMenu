// backend/utils/qr.utils.js
import "dotenv/config";
import crypto from "crypto";

function getSecret() {
  const s = process.env.QR_SECRET;
  if (!s) throw new Error("QR_SECRET is missing – set it in backend/.env");
  return s;
}

function sign(payload) {
  return crypto
    .createHmac("sha256", getSecret())
    .update(payload)
    .digest("base64url")
    .slice(0, 22);
}

// Make opaque token for { table, area? }
export function makeToken(table, area = "DININ") {
  const payloadObj = { t: String(table), a: String(area) };
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = sign(payload);
  return `${sig}.${payload}`;
}

// Takeaway order token: signed kotMasterID + order number, so a guest can open
// only their own ticket. The "o_" prefix keeps it apart from table tokens
// (the Telr return redirect uses it to send the guest back to /o/ not /r/).
export function makeOrderToken(kotMasterID, orderNo = "") {
  const payload = Buffer.from(JSON.stringify({ k: String(kotMasterID), n: String(orderNo) })).toString("base64url");
  return `o_${sign(`o:${payload}`)}.${payload}`;
}

export const isOrderToken = (token) => String(token || "").startsWith("o_");

export function decodeOrderToken(token) {
  const raw = decodeURIComponent(String(token || "").trim());
  if (!isOrderToken(raw)) throw new Error("Bad order token");
  const [sig, payload] = raw.slice(2).split(".");
  if (!sig || !payload || sig !== sign(`o:${payload}`)) throw new Error("Invalid order token");
  const obj = JSON.parse(Buffer.from(payload, "base64url").toString());
  const kotMasterID = Number(obj?.k);
  if (!Number.isFinite(kotMasterID) || kotMasterID <= 0) throw new Error("Invalid order token");
  return { kotMasterID, orderNo: String(obj?.n || "") };
}

// Validate and decode token
export function decodeToken(token) {
  const raw = decodeURIComponent(String(token || "").trim());
  const parts = raw.split(".");
  if (parts.length !== 2) throw new Error("Bad token format");
  const [sig, payload] = parts;

  const expected = sign(payload);
  if (sig !== expected) throw new Error("Invalid token signature");

  const obj = JSON.parse(Buffer.from(payload, "base64url").toString());
  const table = obj?.t;
  const area = obj?.a || "DININ";
  if (!table) throw new Error("Missing table");
  return { tableId: table, area };
}
