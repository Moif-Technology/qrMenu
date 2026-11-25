// Event (festival / counter) ordering API.
//
// POST /takeaway/resolve                  { token }
//   -> { placeName, stationId, takeaway: { areaId } | null,
//        table: { tableId, tableNo, tableName, token } | null,   // set when the QR is a table QR
//        tables: [{ tableId, tableNo, tableName, token }] }      // dine-in tables for the picker
// POST /pos/kot                           KOT payload, header.orderType = "takeaway"
//   -> { orderToken, orderNo, ... }
// GET  /takeaway/orders/:orderToken
//   -> { orderNo, status, placeName, customerName, items: [{ name, qty, lineTotal }],
//        subtotal, total, onlineFee }
//   status: awaiting_payment | preparing | ready | collected | cancelled
// POST /takeaway/orders/:orderToken/pay  -> { url }  (Telr payment page)
//
// ponytail: tokens starting with "preview" return local sample data so the
// screens can be reviewed without a festival QR. Remove PREVIEW_* when done.
import { API } from "../../lib/api";

export const isPreviewToken = (token) => String(token || "").startsWith("preview");

const PREVIEW_TABLES = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15].map((n) => ({
  tableId: 900 + n,
  tableNo: n,
  tableName: `Table ${n}`,
  token: "preview-table",
}));

const PREVIEW_ORDER = {
  orderNo: "ZT-12",
  status: "awaiting_payment",
  placeName: "Zayed Festival",
  customerName: "Mariam",
  items: [
    { name: "Chicken shawarma plate", qty: 2, lineTotal: 58 },
    { name: "Luqaimat", qty: 1, lineTotal: 18 },
    { name: "Karak chai", qty: 2, lineTotal: 14 },
  ],
  subtotal: 90,
  total: 90,
  onlineFee: 3.15,
};

export async function resolveEvent(token) {
  if (isPreviewToken(token)) {
    // /e/preview = scanned at a table, /e/preview-counter = poster at the counter
    return {
      placeName: "Zayed Festival",
      takeaway: { areaId: 0 },
      table: token === "preview" ? PREVIEW_TABLES[9] : null,
      tables: PREVIEW_TABLES,
    };
  }
  const { data } = await API.post("/takeaway/resolve", { token });
  return data;
}

export async function placeTakeawayOrder(payload, { preview = false } = {}) {
  if (preview) return { orderToken: "preview", orderNo: PREVIEW_ORDER.orderNo };
  const { data } = await API.post("/pos/kot", payload);
  return data;
}

export async function getTakeawayOrder(orderToken, { previewStatus } = {}) {
  if (isPreviewToken(orderToken)) {
    return { ...PREVIEW_ORDER, status: previewStatus || PREVIEW_ORDER.status };
  }
  const { data } = await API.get(`/takeaway/orders/${encodeURIComponent(orderToken)}`);
  return data;
}

export async function startTakeawayPayment(orderToken) {
  // Lets the same guest restart their own checkout (see /telr/create guard).
  const KEY = "telr:lastTakeawayKey";
  const { data } = await API.post(`/takeaway/orders/${encodeURIComponent(orderToken)}/pay`, {
    replacesSessionKey: sessionStorage.getItem(KEY),
  });
  if (data?.sessionKey) sessionStorage.setItem(KEY, data.sessionKey);
  return data;
}
