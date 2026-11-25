// backend/services/takeaway.service.js
//
// Festival / counter ordering with Dine in + Take away. There is no "event"
// record: the QR's area decides everything through AreaMaster.StationID
// (festival = its own station). Takeaway KOTs follow the POS pattern:
// takeaway area (TableCreationType = 1), TableID 0, ChairNo 0, one KOT each.
import mssql from "mssql";
import { connectToDb } from "../config/dbConfig.js";
import { decodeOrderToken, decodeToken, makeToken } from "../utils/qr.utils.js";

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const toTable = (row) => ({
  tableId: Number(row.TableID),
  tableNo: row.TableNO ?? row.TableID,
  tableName: row.TableName || "",
  // Same token shape as printed table QRs, so Dine in reuses /r/:token as-is.
  token: makeToken(row.TableID, row.AreaName || "DININ"),
});

/**
 * QR token -> what the guest can choose here.
 * Table QR: token = { table, area name }. Counter QR: token = { table 0, an AreaID of the station }.
 */
export async function resolveTakeawayContext(token) {
  const { tableId, area } = decodeToken(token);
  const tableNum = Number(String(tableId).replace(/\D/g, "")) || 0;
  const pool = await connectToDb();

  let table = null;
  let stationId = 0;
  if (tableNum > 0) {
    const rs = await pool.request().input("TableID", mssql.BigInt, tableNum).query(`
      SELECT TOP 1 t.TableID, t.TableNO, t.TableName, a.AreaName, a.StationID
      FROM dbo.TableMaster t
      JOIN dbo.AreaMaster a ON a.AreaID = t.AreaId
      WHERE t.TableID = @TableID`);
    const row = rs.recordset[0];
    if (!row) throw new Error("Unknown table");
    stationId = Number(row.StationID) || 0;
    table = toTable(row);
  } else {
    // Counter QR: token area = any AreaID of the festival station (the admin
    // QR page lists dine-in areas); the station's takeaway area is found below.
    const rs = await pool.request().input("AreaID", mssql.BigInt, Number(area) || 0).query(`
      SELECT TOP 1 StationID FROM dbo.AreaMaster WHERE AreaID = @AreaID`);
    if (!rs.recordset[0]) throw new Error("Unknown area");
    stationId = Number(rs.recordset[0].StationID) || 0;
  }

  const byStation = () => pool.request().input("StationID", mssql.BigInt, stationId);
  const [stationRs, takeawayRs, tablesRs] = await Promise.all([
    byStation().query(`SELECT TOP 1 StationName FROM dbo.INVStationMaster WHERE StationID = @StationID`),
    byStation().query(`
      SELECT TOP 1 AreaID FROM dbo.AreaMaster
      WHERE StationID = @StationID AND TableCreationType = 1 AND SupplyType = 'PARCEL'
      ORDER BY AreaID`),
    byStation().query(`
      SELECT t.TableID, t.TableNO, t.TableName, a.AreaName
      FROM dbo.TableMaster t
      JOIN dbo.AreaMaster a ON a.AreaID = t.AreaId
      WHERE a.StationID = @StationID AND a.TableCreationType = 0
      ORDER BY t.TableNO, t.TableID`),
  ]);

  const takeawayAreaId = Number(takeawayRs.recordset[0]?.AreaID) || 0;
  return {
    ok: true,
    placeName: String(stationRs.recordset[0]?.StationName || "").trim(),
    stationId,
    takeaway: takeawayAreaId ? { areaId: takeawayAreaId } : null,
    table,
    // Only a counter QR gets the table list (the guest picks where they sit).
    // A table QR must not hand out signed tokens for every other table.
    tables: table ? [] : tablesRs.recordset.map(toTable),
  };
}

/** Signed order token -> the guest's takeaway ticket. */
export async function getTakeawayOrder(orderToken) {
  const { kotMasterID, orderNo } = decodeOrderToken(orderToken);
  const pool = await connectToDb();
  const kmRs = await pool.request().input("id", mssql.BigInt, kotMasterID).query(`
    SELECT km.KotPrefix, km.KotNumber, km.KotStatus, km.Amount, km.Remarks,
           km.QrPaymentStatus, s.StationName
    FROM dbo.KOTMaster km
    LEFT JOIN dbo.INVStationMaster s ON s.StationID = km.StationID
    WHERE km.kotMasterID = @id`);
  const km = kmRs.recordset[0];

  // The counter closes a takeaway KOT on handover (POS moves it to sales and
  // the KOT row goes away), so a missing row means it was collected.
  if (!km) {
    return { kotMasterID, orderNo, status: "collected", placeName: "", customerName: "", items: [], subtotal: 0, total: 0 };
  }

  const kcRs = await pool.request().input("id", mssql.BigInt, kotMasterID).query(`
    SELECT ShortDescription, Qty, LineTotal
    FROM dbo.KOTChild
    WHERE kotMasterID = @id
    ORDER BY KotChildID`);

  const kotStatus = String(km.KotStatus || "").trim().toUpperCase();
  const paidOnline = String(km.QrPaymentStatus || "").trim().toUpperCase() === "PAID";
  // SUBMIT = still waiting at the counter. Leaving SUBMIT means the counter
  // approved it after taking payment, or the online payment released it.
  const status =
    kotStatus === "CANCELLED" ? "cancelled"
    : kotStatus === "COMPLETED" ? "collected"
    : kotStatus === "READY" ? "ready"
    : paidOnline || kotStatus !== "SUBMIT" ? "preparing"
    : "awaiting_payment";

  const total = r2(km.Amount);
  return {
    kotMasterID,
    orderNo: km.KotPrefix || km.KotNumber ? `${km.KotPrefix || ""}-${km.KotNumber}`.replace(/^-/, "") : orderNo,
    status,
    placeName: String(km.StationName || "").trim(),
    customerName: (String(km.Remarks || "").match(/^Name: ([^|]+)/)?.[1] || "").trim(),
    items: kcRs.recordset.map((c) => ({
      name: c.ShortDescription,
      qty: Number(c.Qty),
      lineTotal: r2(c.LineTotal),
    })),
    subtotal: total,
    total,
  };
}

/**
 * Takeaway is paid before it is cooked. When an online payment completes,
 * send the KOT to the kitchen (what the counter's approval does) instead of
 * settling it away - the counter closes it on handover like any POS takeaway.
 * Returns true when the KOT is a takeaway KOT (handled here).
 */
export async function releasePaidTakeawayKot(kotMasterID) {
  const pool = await connectToDb();
  const rs = await pool.request().input("id", mssql.BigInt, kotMasterID).query(`
    SELECT km.TableID, a.TableCreationType
    FROM dbo.KOTMaster km
    LEFT JOIN dbo.AreaMaster a ON a.AreaID = km.AreaID
    WHERE km.kotMasterID = @id`);
  const row = rs.recordset[0];
  if (!row || Number(row.TableID) !== 0 || Number(row.TableCreationType) !== 1) return false;

  // ponytail: mirrors kitchen-mode KOTs (HOLD + Androidprint 'T'); confirm with the POS team that this is what counter approval writes
  await pool.request().input("id", mssql.BigInt, kotMasterID).query(`
    UPDATE dbo.KOTMaster SET KotStatus = 'HOLD', ModBy = 'DIGIMENU', ModOn = GETDATE()
    WHERE kotMasterID = @id AND KotStatus = 'SUBMIT';
    UPDATE dbo.KOTChild SET Androidprint = 'T'
    WHERE kotMasterID = @id AND Androidprint = 'PENDING';`);
  return true;
}
