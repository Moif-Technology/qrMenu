// backend/routes/qr.routes.js
import { Router } from "express";
import QRCode from "qrcode";
import { makeToken } from "../utils/qr.utils.js";
import "dotenv/config";

const router = Router();

// Get frontend URL from environment variable
const FRONT = process.env.FRONTEND_URL || process.env.VITE_FRONTEND_URL || "https://deynoqr.com";
// Restaurant base path (e.g. opaia) – all frontend URLs start with /opaia
const BASE_PATH = (process.env.RESTAURANT_BASE_PATH || "opaia").replace(/^\/|\/$/g, "");

// POST /api/qr/generate -> { tableId, area? } => { qrCode: base64, url, token }
router.post("/qr/generate", async (req, res) => {
  try {
    // kind "event": festival QR that opens the Dine in / Take away choice (/e/).
    // A counter (takeaway-only) event QR has no table: tableId 0 + area = takeaway AreaID.
    const { tableId, area = "DININ", kind } = req.body || {};
    const isEvent = kind === "event";

    if (!tableId && !(isEvent && area)) {
      return res.status(400).json({
        ok: false,
        error: "tableId is required"
      });
    }

    // Generate token and URL (include restaurant base path so QR opens correct frontend route)
    const token = makeToken(tableId || 0, area);
    const base = FRONT.replace(/\/$/, "");
    const url = `${base}/${BASE_PATH}/${isEvent ? "e" : "r"}/${token}`;

    // Debug: confirm URL has tableId and area (token encodes both)
    console.log("[QR generate]", { tableId: String(tableId), area: String(area), url });

    // Generate QR code as data URL (base64)
    const qrCodeDataUrl = await QRCode.toDataURL(url, { 
      width: 512, 
      margin: 1,
      color: {
        dark: "#000000",
        light: "#FFFFFF"
      }
    });

    res.json({
      ok: true,
      qrCode: qrCodeDataUrl,
      url,
      token,
      tableId: String(tableId),
      area: String(area)
    });
  } catch (error) {
    console.error("[/qr/generate]", error?.message || error);
    res.status(500).json({ 
      ok: false, 
      error: error?.message || "Failed to generate QR code" 
    });
  }
});

export default router;
