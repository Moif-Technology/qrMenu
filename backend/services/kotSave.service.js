// backend/services/kotSave.service.js
import mssql from "mssql";
import { connectToDb } from "../config/dbConfig.js";
import { getSettings } from "./settings.service.js";
import { createCustomer, findCustomerByPhone } from "./reservation.service.js";
import { decodeOrderToken, makeOrderToken } from "../utils/qr.utils.js";
import { hasOpenPaymentSession } from "./paymentSessionStore.js";

const T_IDCTRL = "dbo.IDControlManager";
const T_KOTM = "dbo.KOTMaster";
const T_KOTC = "dbo.KOTChild";
const q = (n) => `[${n}]`;

/* ---------------- helpers ---------------- */

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function toInt(n, d = 0) {
  const v = Number.parseInt(n, 10);
  return Number.isFinite(v) ? v : d;
}
function toNum(n, d = 0) {
  const v = Number(n);
  return Number.isFinite(v) ? v : d;
}

// Matches the KOTMaster.Remarks column width exactly.
const REMARKS_MAX = 250;

const DEFAULT_COUNTRY_CODE = "971";

/**
 * Canonicalise a guest mobile to E.164 ("+971501234567") so the same human is
 * matched against one CustomerMaster row no matter how they typed it.
 * Returns "" when the number is absent or unusable - the phone is OPTIONAL,
 * so callers treat "" as "no customer" rather than as an error.
 */
function normalizeCustomerPhone(phone) {
  let raw = String(phone ?? "").trim().replace(/[^0-9+]/g, "");
  if (!raw) return "";

  // 00971... is the same as +971...
  if (raw.startsWith("00")) raw = `+${raw.slice(2)}`;

  let digits = raw.replace(/\D/g, "");
  if (!raw.startsWith("+")) {
    // Local forms: "0501234567" / "501234567" -> assume the default country.
    digits = digits.replace(/^0+/, "");
    if (!digits.startsWith(DEFAULT_COUNTRY_CODE)) {
      digits = `${DEFAULT_COUNTRY_CODE}${digits}`;
    }
  }

  // Outside E.164 bounds it is not a phone number - drop it instead of
  // failing the order.
  if (digits.length < 7 || digits.length > 15) return "";
  return `+${digits}`.slice(0, 25);
}

/** Extract a numeric TableID if QR sends like "TABLE-02" */
function resolveTableId(anyId) {
  if (anyId == null) return 0;
  // First digit run only. Concatenating every run silently routed labels like
  // "T-1 B-2" to table 12 and "VIP-2-A3" to table 23.
  const digits = String(anyId).match(/\d+/);
  if (!digits) return toInt(anyId, 0);
  return toInt(digits[0], 0);
}

// VB-style counter with row lock
async function getNextIdTx(controlName, tx) {
  const req = new mssql.Request(tx);
  req.input("name", mssql.VarChar, String(controlName));

  const sql = `
    IF EXISTS (
      SELECT 1
      FROM ${T_IDCTRL} WITH (UPDLOCK, HOLDLOCK)
      WHERE ${q("ControlName")} = @name
    )
    BEGIN
      UPDATE ${T_IDCTRL}
        SET ${q("ControlValue")} = ${q("ControlValue")} + 1
      WHERE ${q("ControlName")} = @name;

      SELECT ${q("ControlValue")} AS val
      FROM ${T_IDCTRL}
      WHERE ${q("ControlName")} = @name;
    END
    ELSE
    BEGIN
      INSERT INTO ${T_IDCTRL} (${q("ControlName")}, ${q("ControlValue")})
      VALUES (@name, 1);

      SELECT CAST(1 AS INT) AS val;
    END
  `;

  const rs = await req.query(sql);
  return Number(rs.recordset[0].val);
}

/** Compute one line (menu price is tax-inclusive; tax1 only) */
function computeLine(line) {
  const qty = toNum(line.qty, 1);
  const gross = toNum(line.unitPrice ?? line.lineTotal ?? line.price, 0);

  const raw = (line.product && (line.product._raw || {})) || {};

  // Authoritative per-unit values from ProductChild (menu query returns plain
  // `UnitPrice` = ex-tax base, `Tax1Amount` = per-unit tax amount).
  const baseFromData = toNum(
    raw["pc.UnitPrice"] ?? raw["pc_UnitPrice"] ?? raw.UnitPrice ??
    line.product?.pc?.UnitPrice
  );
  const taxAmtFromData = toNum(
    raw["pc.Tax1Amount"] ?? raw["pc_Tax1Amount"] ?? raw.Tax1Amount ??
    line.product?.pc?.Tax1Amount
  );

  // Direct percent rate, if some payload provides it.
  const tax1RateDirect =
    toNum(raw["pc.Tax1Rate"]) ||
    toNum(line.product?.pc?.Tax1Rate) ||
    toNum(line.product?.tax1Rate) ||
    0;

  const FIXED_TAX_RATE = 5; // 5% VAT forced on every item

  let unitBase, taxPerUnit, tax1Rate;

  if (baseFromData > 0) {
    unitBase = baseFromData;
    taxPerUnit = r2(unitBase * (FIXED_TAX_RATE / 100));
    tax1Rate = FIXED_TAX_RATE;
  } else if (gross > 0) {
    // Derive ex-tax base from inclusive gross using fixed 5%
    unitBase = r2(gross / (1 + FIXED_TAX_RATE / 100));
    taxPerUnit = r2(gross - unitBase);
    tax1Rate = FIXED_TAX_RATE;
  } else {
    unitBase = gross;
    taxPerUnit = 0;
    tax1Rate = 0;
  }

  const subTotal = r2(unitBase * qty);
  const tax1Amount = r2(taxPerUnit * qty);
  const lineTotal = r2((unitBase + taxPerUnit) * qty);

  return {
    qty,
    tax1Rate,
    unitBase: r2(unitBase),
    subTotal,
    tax1Amount,
    lineTotal,
  };
}

/* 🔹 NEW: make a clean, trimmed, comma-separated modifier string (names only) */
function joinMods(mods, maxLen = 200) {
  if (!Array.isArray(mods) || mods.length === 0) return "";
  const names = mods
    .map(
      (m) =>
        m?.name ??
        m?.label ??
        m?.Modifier ??
        m?.raw?.Modifier ??
        (typeof m === "string" ? m : "")
    )
    .map((s) => String(s).trim())
    .filter(Boolean);

  if (names.length === 0) return "";

  let s = names.join(", ");
  // hard truncate to fit NVARCHAR column length
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

/* ---------------- service ---------------- */

/**
 * Save KOT (master + child) in a single transaction.
 * Payload:
 * {
 *   header: { tableId, subtotal, itemsCount, note, currency },
 *   items: [ { qty, unitPrice, lineTotal, product:{ ... , _raw:{...} }, mods:[] }, ... ]
 * }
 */
export async function saveKot(payload) {
  const header = payload?.header || {};
  const items = Array.isArray(payload?.items) ? payload.items : [];

  console.log("[KOT:SVC] start", {
    items: items.length,
    tableId: header?.tableId,
    areaId: header?.areaId,
    chairId: header?.chairId,
    chairNo: header?.chairNo,
  });
  if (!header || items.length === 0)
    throw new Error("header and at least one item are required");

  // A zero or negative quantity used to sail through and write a negative-value
  // KOT. Wording keeps "payload" so the controller maps it to 400, not 500.
  items.forEach((line, idx) => {
    if (toNum(line?.qty, 1) <= 0) {
      throw new Error(`Invalid quantity in payload for item index ${idx}`);
    }
  });

  // Festival / counter takeaway: saved the way the POS saves takeaway -
  // TableID 0, ChairNo 0, a fresh KOT every time, in a takeaway area
  // (AreaMaster.TableCreationType = 1).
  const isTakeaway = header?.orderType === "takeaway";

  const tableId = isTakeaway ? 0 : resolveTableId(header.tableId);
  if (!isTakeaway && !tableId) throw new Error("Valid numeric TableID required from QR");

  // Get AreaID from header
  const areaId = toInt(header?.areaId || header?.areaID || null);
  if (isTakeaway && !areaId) throw new Error("Takeaway areaId required in payload");

  // Get ChairNo from header, default to 1
  const chairNo = isTakeaway ? 0 : toInt(header?.chairId || header?.chairNo || 1, 1);

  // Optional: guests may skip the mobile number entirely.
  const customerPhone = normalizeCustomerPhone(
    header?.customerPhone ?? header?.mobileNo ?? header?.phone
  );
  // Take away needs both: the counter calls the name, the "order ready"
  // WhatsApp goes to the number. ("payload" -> the controller answers 400.)
  const takeawayCustomerName = String(header?.customerName || "").trim().slice(0, 40);

  // "Add more" from the guest's order page: append to their own takeaway KOT
  // (signed order token) instead of opening a new one. Name and mobile are
  // already on that KOT.
  let addTo = null;
  if (isTakeaway && header?.addToOrder) {
    try {
      addTo = decodeOrderToken(header.addToOrder);
    } catch {
      throw new Error("Invalid addToOrder token (payload)");
    }
    // An open Telr page still holds the old, smaller amount - paying it would
    // mark the bigger bill as paid. (Fails closed: see hasOpenPaymentSession.)
    if (await hasOpenPaymentSession(addTo.kotMasterID)) throw cannotAddError();
  }

  if (isTakeaway && !addTo && (!takeawayCustomerName || !customerPhone)) {
    throw new Error("Takeaway name and mobile are required (payload)");
  }

  // KOT routing (admin setting): "kitchen" -> HOLD (straight to kitchen),
  // "counter" -> SUBMIT (goes to POS/counter for approval first).
  // Androidprint: "T" prints to kitchen. In counter mode (SUBMIT) the counter
  // approves first, so the first KOT is marked "PENDING" (not printed yet).
  let kotStatus = "HOLD";
  try {
    const settings = await getSettings();
    kotStatus = settings.kotRouting === "counter" ? "SUBMIT" : "HOLD";
  } catch (e) {
    console.error("[KOT:SVC] settings read failed, defaulting KotStatus=HOLD:", e?.message || e);
  }
  // Takeaway always waits at the counter: it is approved there after cash/card
  // payment, or automatically once the online payment settles.
  if (isTakeaway) kotStatus = "SUBMIT";
  // Counter mode: first KOT waits for counter approval, so mark its children
  // "PENDING" (not printed yet). Kitchen mode prints immediately with "T".
  const androidPrint = kotStatus === "SUBMIT" ? "PENDING" : "T";

  const pool = await connectToDb();
  const tx = new mssql.Transaction(pool);
  await tx.begin();

  try {
    // 1 is the house "walk-in" customer, used whenever the guest skipped the
    // mobile number. Only look up / create a real customer when we have one.
    let customerID = 1;
    if (customerPhone) {
      customerID = await findCustomerByPhone(customerPhone, tx);
      if (!customerID) {
        customerID = await createCustomer(
          {
            name: header?.customerName || "QR Guest",
            phone: customerPhone,
            email: header?.customerEmail || "",
          },
          tx
        );
        console.log("[KOT:SVC] Created QR customer", { customerID });
      } else {
        console.log("[KOT:SVC] Reusing QR customer", { customerID });
        // Fill in the name of a returning customer saved without one.
        if (takeawayCustomerName) {
          const nameReq = new mssql.Request(tx);
          nameReq.input("CustomerID", mssql.BigInt, customerID);
          nameReq.input("CustomerName", mssql.VarChar(200), takeawayCustomerName);
          await nameReq.query(`
            UPDATE dbo.CustomerMaster
            SET CustomerName = @CustomerName, ContactPerson = @CustomerName
            WHERE CustomerID = @CustomerID
              AND (ISNULL(LTRIM(RTRIM(CustomerName)), '') IN ('', '0', 'QR Guest'))`);
        }
      }
    } else {
      console.log("[KOT:SVC] No mobile number given - using walk-in customer 1");
    }

    // The area decides the station (festival station 20 vs restaurant 10), so
    // POS reports split correctly. Takeaway must also point at a real
    // takeaway area, not a table area picked by a tampered payload.
    // Dine-in payloads can arrive without an areaId, so fall back to the
    // table's own area for the station lookup (AreaID on the KOT stays as sent).
    let areaStationId = 0;
    if (areaId || tableId) {
      const areaReq = new mssql.Request(tx);
      areaReq.input("AreaID", mssql.BigInt, areaId || 0);
      areaReq.input("TableID", mssql.BigInt, tableId || 0);
      const areaRs = await areaReq.query(
        `SELECT TOP 1 ${q("StationID")} AS s, ${q("TableCreationType")} AS tct
         FROM dbo.AreaMaster
         WHERE ${q("AreaID")} = CASE WHEN @AreaID > 0 THEN @AreaID
           ELSE (SELECT TOP 1 ${q("AreaId")} FROM dbo.TableMaster WHERE ${q("TableID")} = @TableID) END`
      );
      const area = areaRs.recordset[0];
      if (isTakeaway && (!area || toInt(area.tct) !== 1)) {
        throw new Error("Takeaway areaId is not a takeaway area (payload)");
      }
      areaStationId = toInt(area?.s, 0);
    }

    // 1) Check if there's an existing KOTMasterID for this TableID and ChairNo
    // Only check for unpaid KOTs (BillID = 0) that are not cancelled.
    // Takeaway never merges: every guest's order is its own KOT.
    const checkExistingReq = new mssql.Request(tx);
    checkExistingReq.input("TableID", mssql.BigInt, tableId);
    checkExistingReq.input("ChairNo", mssql.Int, chairNo);
    
    const checkExistingSql = `
      SELECT TOP 1 ${q("kotMasterID")}
      FROM ${T_KOTM}
      WHERE ${q("TableID")} = @TableID
        AND ${q("ChairNo")} = @ChairNo
        AND ISNULL(${q("BillID")}, 0) = 0
        AND ISNULL(${q("KotStatus")}, '') <> 'CANCELLED'
      ORDER BY ${q("kotMasterID")} DESC
    `;
    
    // Takeaway only appends while the order still waits at the counter unpaid:
    // once paid or in the kitchen, extra items are a new order.
    let existingKotResult = { recordset: [] };
    if (!isTakeaway) {
      existingKotResult = await checkExistingReq.query(checkExistingSql);
    } else if (addTo) {
      const addReq = new mssql.Request(tx);
      addReq.input("id", mssql.BigInt, addTo.kotMasterID);
      existingKotResult = await addReq.query(`
        SELECT ${q("kotMasterID")}
        FROM ${T_KOTM} WITH (UPDLOCK, ROWLOCK)
        WHERE ${q("kotMasterID")} = @id
          AND ${q("TableID")} = 0
          AND ${q("CrBy")} = 'DIGIMENU'
          AND ${q("KotStatus")} = 'SUBMIT'
          AND ISNULL(${q("BillID")}, 0) = 0
          AND ISNULL(${q("QrPaymentStatus")}, '') <> 'PAID'`);
      if (!existingKotResult.recordset.length) throw cannotAddError();
    }
    let kotMasterID = null;
    let isExistingKot = false;
    
    if (existingKotResult.recordset.length > 0) {
      kotMasterID = toInt(existingKotResult.recordset[0].kotMasterID);
      isExistingKot = true;
      console.log("[KOT:SVC] Found existing KOTMasterID =", kotMasterID, "for TableID:", tableId, "ChairNo:", chairNo);
    } else {
      // Generate new master ID via VB logic
      kotMasterID = await getNextIdTx("KOTMaster", tx);
      isExistingKot = false;
      console.log("[KOT:SVC] Creating new KOTMasterID =", kotMasterID);
    }

    // Existing open KOT means the counter already accepted this order, so any
    // newly added items should print straight to the kitchen (Androidprint "T")
    // even in counter mode. Only a brand-new KOT honours the SUBMIT/"0" routing.
    // Takeaway appends join a KOT that is still SUBMIT, so they stay "PENDING"
    // and print with the rest when the counter / online payment releases it.
    const childAndroidPrint = isExistingKot && !isTakeaway ? "S" : androidPrint;

    // Helper: an item already saved to KOTChild carries its KotChildID.
    // Mirrors Tablet Module saveKot — existing rows are never re-inserted or
    // reprinted; only brand-new items (no child id) go to the kitchen.
    const isExistingChild = (it) =>
      toInt(it?.kotChildId ?? it?.KotChildID ?? it?.kotChildID) > 0;

    // 2) Totals — only NEW items contribute. Existing children already counted
    // in the master totals from when they were first sent.
    let subTotalM = 0,
      tax1M = 0,
      amountM = 0;
    for (const it of items) {
      if (isExistingChild(it)) continue;
      const c = computeLine(it);
      subTotalM += c.subTotal;
      tax1M += c.tax1Amount;
      amountM += c.lineTotal;
    }
    subTotalM = r2(subTotalM);
    tax1M = r2(tax1M);
    amountM = r2(amountM);

    // Prefer station from first item if present
    const firstRaw = (items[0]?.product && (items[0].product._raw || {})) || {};
    const stationId =
      areaStationId || toInt(firstRaw["pm.StationID"]) || toInt(firstRaw["pc.StationID"]) || 0;

    // 🔹 KOTMaster.Remarks is NVARCHAR(250) - bounding it at 500 raised
    // "String or binary data would be truncated." and rolled back the order.
    // Takeaway puts the guest's name first so the counter can call it out.
    const takeawayName = isTakeaway && !isExistingKot ? takeawayCustomerName : "";
    let remarks = [takeawayName && `Name: ${takeawayName}`, String(header.note || "")]
      .filter(Boolean)
      .join(" | ");
    if (remarks.length > REMARKS_MAX) remarks = remarks.slice(0, REMARKS_MAX);

    // 3) Insert or Update Master
    if (!isExistingKot) {
      // --- Generate KotNumber + KotPrefix + CounterNo (mirror POS saveKot) ---
      // KotPrefix comes from AreaMaster; KotNumber is next-per-area-per-day.
      let kotPrefix = "";
      let kotNumber = 1;
      if (areaId) {
        const reqPfx = new mssql.Request(tx);
        reqPfx.input("AreaID", mssql.BigInt, areaId);
        const pfxRs = await reqPfx.query(
          `SELECT TOP 1 ${q("KotPrefix")} AS p FROM dbo.AreaMaster WHERE ${q("AreaID")} = @AreaID`
        );
        kotPrefix = pfxRs.recordset[0]?.p != null ? String(pfxRs.recordset[0].p) : "";

        const reqNo = new mssql.Request(tx);
        reqNo.input("AreaID", mssql.BigInt, areaId);
        const noRs = await reqNo.query(
          `SELECT ISNULL(MAX(${q("KotNumber")}), 0) + 1 AS n
           FROM ${T_KOTM}
           WHERE ${q("AreaID")} = @AreaID
             AND CONVERT(date, ${q("KotDate")}) = CONVERT(date, GETDATE())`
        );
        kotNumber = Number(noRs.recordset[0]?.n || 1);
      } else {
        const reqNo = new mssql.Request(tx);
        const noRs = await reqNo.query(
          `SELECT ISNULL(MAX(${q("KotNumber")}), 0) + 1 AS n
           FROM ${T_KOTM}
           WHERE CONVERT(date, ${q("KotDate")}) = CONVERT(date, GETDATE())`
        );
        kotNumber = Number(noRs.recordset[0]?.n || 1);
      }

      // Insert new Master record
      const reqM = new mssql.Request(tx);
      reqM.input("kotMasterID", mssql.BigInt, kotMasterID);
      reqM.input("KotNumber", mssql.BigInt, kotNumber);
      reqM.input("KotPrefix", mssql.VarChar(50), kotPrefix);
      reqM.input("CounterNo", mssql.VarChar(50), "55");
      reqM.input("KotStatus", mssql.VarChar(50), kotStatus);
      reqM.input("Dummy", mssql.VarChar(50), "PENDING");
      reqM.input("Upload", mssql.VarChar(50), "PENDING");
      reqM.input("TableID", mssql.BigInt, tableId);
      reqM.input("ChairNo", mssql.Int, chairNo);
      reqM.input("CustomerID", mssql.BigInt, customerID);
      if (areaId) {
        reqM.input("AreaID", mssql.BigInt, areaId);
      }
      reqM.input("SubTotalM", mssql.Decimal(18, 2), subTotalM);
      reqM.input("Tax1AmountM", mssql.Decimal(18, 2), tax1M);
      reqM.input("Amount", mssql.Decimal(18, 2), amountM);
      reqM.input("StationID", mssql.Int, stationId);
      reqM.input("CrBy", mssql.VarChar(50), "DIGIMENU");
      reqM.input("ModBy", mssql.VarChar(50), "DIGIMENU");
      reqM.input("Remarks", mssql.NVarChar(REMARKS_MAX), remarks);

      // Build INSERT statement with optional AreaID
      const areaIdField = areaId ? `${q("AreaID")},` : '';
      const areaIdValue = areaId ? '@AreaID,' : '';

      const sqlM = `
       DECLARE @now DATETIME2(0) = SYSDATETIME();  -- one precise timestamp
        INSERT INTO ${T_KOTM} (
          ${q("kotMasterID")}, ${q("KotNumber")}, ${q("KotPrefix")}, ${q("CounterNo")},
          ${q("KotStatus")}, ${q("KotDate")}, ${q("KotTime")},
          ${q("CustomerID")}, ${q("DeliveryBoyId")}, ${q("Deliverytime")},
          ${q("TableID")}, ${q("ChairNo")}, ${areaIdField}${q("WaiterID")}, ${q(
        "SalesManID"
      )},
          ${q("UploadStatusM")}, ${q("BillDiscount")},
          ${q("SubTotalM")}, ${q("Tax1AmountM")}, ${q("Tax2AmountM")}, ${q(
        "Tax3AmountM"
      )},
          ${q("Tax1RateM")}, ${q("Tax2RateM")}, ${q("Tax3RateM")},
          ${q("Amount")}, ${q("StationID")}, ${q("BillID")},
          ${q("CrBy")}, ${q("CrOn")}, ${q("ModBy")}, ${q("ModOn")},
          ${q("NofCustomer")}, ${q("Remarks")},
          ${q("RoundOffAdj")}, ${q("DummyBillPrintStatus")}, ${q("QrPaymentStatus")},
          ${q("QrPaidAmount")}, ${q("QrBalanceAmount")}
        )
        VALUES (
          @kotMasterID, @KotNumber, @KotPrefix, @CounterNo,
          @KotStatus,
          @now,
          @now,
          @CustomerID,
          0,
          CONVERT(time(1), '00:00:00'),
          @TableID, @ChairNo, ${areaIdValue}0, 0,
          @Upload, 0,
          @SubTotalM, @Tax1AmountM, 0, 0,
          0, 0, 0,
          @Amount, @StationID, 0,
          @CrBy, GETDATE(), @ModBy, GETDATE(),
          1, @Remarks,
          0, @Dummy, 'PENDING',
          0, @Amount
        )
      `;
      await reqM.query(sqlM);
      // expose for response
      payload.__kotNumber = kotNumber;
      payload.__kotPrefix = kotPrefix;
    } else {
      // Update existing Master record - add to totals
      const reqM = new mssql.Request(tx);
      reqM.input("kotMasterID", mssql.BigInt, kotMasterID);
      reqM.input("SubTotalM", mssql.Decimal(18, 2), subTotalM);
      reqM.input("Tax1AmountM", mssql.Decimal(18, 2), tax1M);
      reqM.input("Amount", mssql.Decimal(18, 2), amountM);
      reqM.input("ModBy", mssql.VarChar(50), "DIGIMENU");
      reqM.input("Remarks", mssql.NVarChar(REMARKS_MAX), remarks);
      reqM.input("CustomerID", mssql.BigInt, customerID);

      const updateSql = `
        UPDATE ${T_KOTM}
        SET ${q("SubTotalM")} = ${q("SubTotalM")} + @SubTotalM,
            ${q("Tax1AmountM")} = ${q("Tax1AmountM")} + @Tax1AmountM,
            ${q("Amount")} = ${q("Amount")} + @Amount,
            -- New items raise the bill total above, so the still-owed-online
            -- figure must grow with it here too - otherwise it stays frozen
            -- at its pre-addition value and POS's Split Payment screen ends up
            -- treating newly added, never-paid items as already covered online.
            ${q("QrBalanceAmount")} = (${q("Amount")} + @Amount) - ISNULL(${q("QrPaidAmount")}, 0),
            ${q("CustomerID")} = CASE
              WHEN ISNULL(${q("CustomerID")}, 0) IN (0, 1) THEN @CustomerID
              ELSE ${q("CustomerID")}
            END,
            ${q("ModBy")} = @ModBy,
            ${q("ModOn")} = GETDATE(),
            -- LEFT() caps the running total at the column width: appending
            -- note after note on one open KOT used to overflow NVARCHAR(250)
            -- and fail every later send on that table. ISNULL guards against
            -- a NULL Remarks swallowing the concatenation.
            ${q("Remarks")} = CASE
              WHEN @Remarks = '' THEN ${q("Remarks")}
              ELSE LEFT(
                CASE
                  WHEN ISNULL(${q("Remarks")}, '') = '' THEN @Remarks
                  ELSE ${q("Remarks")} + CHAR(13) + CHAR(10) + @Remarks
                END,
                ${REMARKS_MAX}
              )
            END
        WHERE ${q("kotMasterID")} = @kotMasterID
      `;
      await reqM.query(updateSql);
      console.log("[KOT:SVC] Updated existing KOTMaster totals");
    }

    // 4) Insert Child rows — NEW items only.
    for (const [idx, line] of items.entries()) {
      // Skip items already in KOTChild: do NOT re-insert, leave their
      // Androidprint / KOTDisplayStatus untouched so the kitchen does not
      // reprint previously-sent items. (Mirrors Tablet Module saveKot.)
      if (isExistingChild(line)) {
        console.log("[KOT:SVC] skip existing child", line.kotChildId ?? line.KotChildID);
        continue;
      }

      const raw = (line.product && (line.product._raw || {})) || {};

      // Accept your frontend’s product shape (MenuCard -> product.id)
      const productIdNum = toInt(
        line.product?.product_id ??
          line.product?.pm?.ProductID ??
          raw["pc.ProductID"] ??
          raw["pm.ProductID"] ??
          line.product?.id, // fallback
        0
      );

      if (!productIdNum) {
        throw new Error(`Missing ProductID for item index ${idx}`);
      }

      // barcode: keep as text to preserve leading zeros / avoid int range issues
      const barcodeRaw =
        (line.product?.pm?.BarCode != null
          ? String(line.product.pm.BarCode)
          : raw["pm.BarCode"] != null
          ? String(raw["pm.BarCode"])
          : "") || "";

      const uniqId = toInt(
        raw["pc.UniqueMultiProductID"] ?? raw["pm.UniqueMultiProductID"]
      );
      const shortDesc = String(
        line.product?.name ?? line.product?.pm?.ShortDescription ?? ""
      );
      const packQty = toNum(raw["pc.PackQty"] ?? 1, 1);

      // GroupID can also exceed Int32 in some datasets – bind as BigInt
      const groupIdNum = toInt(
        line.product?.group_id ?? line.product?.categoryId ?? raw["pm.GroupID"]
      );

      const { qty, tax1Rate, unitBase, subTotal, tax1Amount, lineTotal } =
        computeLine(line);

      // Child ID via VB counter
      const kotChildID = await getNextIdTx("KOTChild", tx);
      console.log("[KOT:SVC] child #", idx, "KotChildID =", kotChildID);

      const reqC = new mssql.Request(tx);
      reqC.input("KotChildID", mssql.BigInt, kotChildID);
      reqC.input("kotMasterID", mssql.BigInt, kotMasterID);

      // 🔑 BIG IDs here:
      reqC.input("ProductID", mssql.BigInt, productIdNum);
      reqC.input("GroupID", mssql.BigInt, groupIdNum || 0);

      // barcode as text (safer)
      reqC.input("BarCode", mssql.VarChar(50), barcodeRaw);

      // unique id can be large too
      reqC.input("UniqueProductID", mssql.BigInt, uniqId || 0);

      reqC.input("ShortDescription", mssql.NVarChar(200), shortDesc);
      reqC.input("Qty", mssql.Decimal(18, 3), qty);
      reqC.input("PackQty", mssql.Decimal(18, 3), packQty);
      reqC.input("UnitCost", mssql.Decimal(18, 3), 0);
      reqC.input("UnitPrice", mssql.Decimal(18, 3), unitBase); // pre-tax
      reqC.input("Amount", mssql.Decimal(18, 2), lineTotal); // tax-inclusive line value (matches POS)
      reqC.input("ItemDiscount", mssql.Decimal(18, 2), 0);
      reqC.input("SubTotalC", mssql.Decimal(18, 2), subTotal);
      reqC.input("Tax1AmountC", mssql.Decimal(18, 2), tax1Amount);
      reqC.input("Tax2AmountC", mssql.Decimal(18, 2), 0);
      reqC.input("Tax3AmountC", mssql.Decimal(18, 2), 0);
      reqC.input("Tax1RateC", mssql.Decimal(9, 3), tax1Rate);
      reqC.input("Tax2RateC", mssql.Decimal(9, 3), 0);
      reqC.input("Tax3RateC", mssql.Decimal(9, 3), 0);
      reqC.input("LineTotal", mssql.Decimal(18, 2), lineTotal);

      /* 🔹 CHANGED: build Modifier as names-only, comma-separated, max 200 chars */
      const modifierText = joinMods(line.mods, 200);
      reqC.input("Modifier", mssql.NVarChar(200), modifierText);

      reqC.input("Androidprint", mssql.VarChar(50), childAndroidPrint);
      reqC.input("PrintCount", mssql.Int, 0);
      reqC.input("UploadStatusC", mssql.VarChar(50), "PENDING");
      reqC.input("CrBy", mssql.VarChar(50), "DIGIMENU");
      reqC.input("ModBy", mssql.VarChar(50), "DIGIMENU");
      reqC.input("DescriptionArabic", mssql.NVarChar(200), "");
      reqC.input("KOTDisplayStatus", mssql.VarChar(50), "PENDING");
      reqC.input("TransactionID", mssql.Int, 0);

      const sqlC = `
        INSERT INTO ${T_KOTC} (
          ${q("KotChildID")}, ${q("kotMasterID")},
          ${q("ProductID")}, ${q("BarCode")}, ${q("UniqueProductID")},
          ${q("ShortDescription")}, ${q("Qty")}, ${q("PackQty")},
          ${q("UnitCost")}, ${q("UnitPrice")}, ${q("Amount")}, ${q(
        "ItemDiscount"
      )},
          ${q("SubTotalC")}, ${q("Tax1AmountC")}, ${q("Tax2AmountC")}, ${q(
        "Tax3AmountC"
      )},
          ${q("Tax1RateC")}, ${q("Tax2RateC")}, ${q("Tax3RateC")},
          ${q("LineTotal")}, ${q("GroupID")}, ${q("Modifier")},
          ${q("Androidprint")}, ${q("PrintCount")}, ${q("UploadStatusC")},
          ${q("CrBy")}, ${q("CrOn")}, ${q("ModBy")}, ${q("ModOn")},
          ${q("DescriptionArabic")}, ${q("KOTDisplayStatus")}, ${q(
        "TransactionID"
      )}
        )
        VALUES (
          @KotChildID, @kotMasterID,
          @ProductID, @BarCode, @UniqueProductID,
          @ShortDescription, @Qty, @PackQty,
          @UnitCost, @UnitPrice, @Amount, @ItemDiscount,
          @SubTotalC, @Tax1AmountC, @Tax2AmountC, @Tax3AmountC,
          @Tax1RateC, @Tax2RateC, @Tax3RateC,
          @LineTotal, @GroupID, @Modifier,
          @Androidprint, @PrintCount, @UploadStatusC,
          @CrBy, GETDATE(), @ModBy, GETDATE(),
          @DescriptionArabic, @KOTDisplayStatus, @TransactionID
        )
      `;
      await reqC.query(sqlC);
    }

    await tx.commit();
    console.log("[KOT:SVC] committed");

    const takeawayInfo = {};
    if (addTo) {
      takeawayInfo.orderNo = addTo.orderNo;
      takeawayInfo.orderToken = String(header.addToOrder);
    } else if (isTakeaway) {
      takeawayInfo.orderNo = `${payload.__kotPrefix || ""}-${payload.__kotNumber ?? kotMasterID}`.replace(/^-/, "");
      takeawayInfo.orderToken = makeOrderToken(kotMasterID, takeawayInfo.orderNo);
    }

    return {
      ...takeawayInfo,
      ok: true,
      kotMasterID,
      kotId: kotMasterID,
      kotNumber: payload.__kotNumber ?? null,
      kotPrefix: payload.__kotPrefix ?? null,
      tableId,
      totals: { subTotalM, tax1M, amountM },
      rows: items.filter((it) => !isExistingChild(it)).length,
    };
  } catch (err) {
    try {
      await tx.rollback();
      console.error("[KOT:SVC] rolled back");
    } catch {}
    console.error(
      "[KOT:SVC] ERROR:",
      err?.originalError?.info?.message || err?.message || err
    );
    throw err;
  }
}

function cannotAddError() {
  const err = new Error("This order is already being paid or prepared, so items can't be added to it");
  err.status = 409;
  return err;
}

// alias if you prefer
export const sendKot = saveKot;
