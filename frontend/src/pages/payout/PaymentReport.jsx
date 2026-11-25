// frontend/src/pages/payout/PaymentReport.jsx
// Settled-payment ledger for the admin payout console (the "Report" tab).
//
// Read-only by design: one row per payment leg, never per order. A split bill
// produces several legs, and grouping them under an order header would print a
// subtotal that silently excludes any sibling leg falling outside the date
// range. Flat rows plus a split badge tell the same story without the lie.
//
// Owns its own date range and restaurant filter. It deliberately does NOT read
// AdminDashboard's `filters` state: that object drives the paginated
// Transactions list, and sharing it would make changing the report's range
// refetch two unrelated endpoints.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, ArrowDown, ArrowRight, ArrowUp, ArrowUpDown, CalendarDays, Check, ChevronLeft, ChevronRight,
  Clock, Copy, FileDown, FileSpreadsheet, RefreshCw
} from "lucide-react";
import api from "../../lib/payoutApi.js";
import { exportPayoutsPdf, exportPayoutsExcel } from "../../lib/exportPayouts.js";

const CURRENCY = "AED";
const PAGE_SIZE = 50;
// Matches MAX_EXPORT_ROWS in backend/routes/payout/transactions.routes.js.
const ROW_CAP = 20000;

const fmt = (n) =>
  Number(n || 0).toLocaleString("en-AE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Backend timestamps are "wall clock tagged UTC" (see backend/utils/payoutDates.js) -
// timeZone: "UTC" reads those digits literally instead of shifting them again.
const fmtDateTime = (d) => {
  if (!d) return "-";
  const dt = new Date(d);
  return Number.isNaN(dt.getTime()) ? "-" : dt.toLocaleString("en-AE", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC"
  });
};

// "2026-08-14 13:45" - the one datetime shape Excel and Sheets both parse
// without asking. Reads the same UTC-literal digits as fmtDateTime.
const sheetDateTime = (d) => {
  if (!d) return "";
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())} ${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}`;
};

// A real JS number, not a formatted string. Thousands separators make Excel
// store the cell as text, which is what breaks summing after a paste.
const money2 = (v) => Number((Number(v || 0)).toFixed(2));

// Tabs and newlines inside a value would invent columns and rows.
const tsvCell = (v) => (v === null || v === undefined ? "" : String(v).replace(/[\t\r\n]+/g, " "));

const escHtml = (v) =>
  String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Build the ISO day from LOCAL parts. toISOString() would give the UTC day,
// which between 00:00 and 04:00 Dubai is yesterday - so "Today" would quietly
// report the wrong day for anyone working late.
function toISODate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Range values are datetime-local strings ("YYYY-MM-DDTHH:mm"), the exact
// shape parseWallClock accepts, so they go to the API untouched.
const dayRange = (fromDay, toDay) => ({ from: `${toISODate(fromDay)}T00:00`, to: `${toISODate(toDay)}T23:59` });

function presetRange(key) {
  const now = new Date();
  if (key === "today") return dayRange(now, now);
  if (key === "yesterday") {
    const y = new Date(now);
    y.setDate(y.getDate() - 1);
    return dayRange(y, y);
  }
  if (key === "7d") {
    const start = new Date(now);
    start.setDate(start.getDate() - 6);
    return dayRange(start, now);
  }
  // "month" - first of the current month to today.
  return dayRange(new Date(now.getFullYear(), now.getMonth(), 1), now);
}

// "T23:59" alone would stop at 23:59:00 and drop that minute's payments.
const toParam = (v) => (v && v.length === 16 ? `${v}:59` : v || undefined);

// Money arrives as SQL `money` decoded to a JS float, so adding the raw values
// accumulates binary drift (12345.674999...). Summing whole fils and dividing
// once at the end keeps the footer exact.
function sumFils(rows, pick) {
  return rows.reduce((acc, r) => acc + Math.round(Number(pick(r) || 0) * 100), 0) / 100;
}

// One column spec, three consumers: the clipboard, the Excel sheet and the PDF.
// `text` is for human documents, `raw` is the real value (numbers stay numbers)
// for anything that will be summed. `excelType` drives the mso hint below:
// reference-style columns must paste as text or Excel eats leading zeros and
// turns long digit strings into scientific notation.
const FIELDS = [
  { header: "Charged", text: (r) => fmtDateTime(r.createdAt), raw: (r) => sheetDateTime(r.createdAt), excelType: "text" },
  { header: "Restaurant", text: (r) => r.restaurantName || "-", raw: (r) => r.restaurantName || "", excelType: "text" },
  { header: "Order (KOT)", text: (r) => r.kotMasterId ?? "-", raw: (r) => r.kotMasterId ?? "", excelType: "text" },
  { header: "Bill no", text: (r) => r.billNo ?? "-", raw: (r) => r.billNo ?? "", excelType: "text" },
  { header: "Table", text: (r) => (r.tableId != null ? `T${r.tableId}` : "-"), raw: (r) => r.tableId ?? "", excelType: "text" },
  { header: "Method", text: (r) => r.methodName || "-", raw: (r) => r.methodName || "", excelType: "text" },
  { header: "Split", text: (r) => (r.isSplitLeg ? `${r.splitLegIndex}/${r.splitLegCount}` : "-"), raw: (r) => (r.isSplitLeg ? `${r.splitLegIndex}/${r.splitLegCount}` : ""), excelType: "text" },
  { header: "Telr ref", text: (r) => r.tranRef || "-", raw: (r) => r.tranRef || "", excelType: "text" },
  { header: "Bill paid", text: (r) => fmt(r.paidBillAmount), raw: (r) => money2(r.paidBillAmount), align: "right", excelType: "money" },
  { header: "Tip", text: (r) => fmt(r.tipAmount), raw: (r) => money2(r.tipAmount), align: "right", excelType: "money" },
  { header: "Service charge", text: (r) => fmt(r.serviceFeeAmount), raw: (r) => money2(r.serviceFeeAmount), align: "right", excelType: "money" },
  { header: "Paid", text: (r) => fmt(r.paidAmount), raw: (r) => money2(r.paidAmount), align: "right", excelType: "money" },
  { header: "Platform fee", text: (r) => fmt(r.platformFeeAmount), raw: (r) => money2(r.platformFeeAmount), align: "right", excelType: "money" },
  { header: "Restaurant gets", text: (r) => fmt(r.restaurantPayoutAmount), raw: (r) => money2(r.restaurantPayoutAmount), align: "right", excelType: "money" }
];

const MSO_FORMAT = { text: "\\@", money: "0.00" };

// Sort key -> row field. Every money column sorts; "date" is handled apart.
const MONEY_FIELDS = {
  bill: "paidBillAmount",
  tip: "tipAmount",
  fee: "serviceFeeAmount",
  paid: "paidAmount",
  platform: "platformFeeAmount",
  payout: "restaurantPayoutAmount"
};

const dateCmp = (a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0);

function sumAll(rows) {
  return {
    billPaid: sumFils(rows, (r) => r.paidBillAmount),
    tip: sumFils(rows, (r) => r.tipAmount),
    serviceFee: sumFils(rows, (r) => r.serviceFeeAmount),
    paid: sumFils(rows, (r) => r.paidAmount),
    platformFee: sumFils(rows, (r) => r.platformFeeAmount),
    payout: sumFils(rows, (r) => r.restaurantPayoutAmount),
    count: rows.length
  };
}

// "Sat, 14 Aug 2026" from the "YYYY-MM-DD" day key, read as UTC like the rest.
const fmtDay = (key) =>
  new Date(`${key}T00:00:00Z`).toLocaleDateString("en-AE", {
    weekday: "short", day: "2-digit", month: "short", year: "numeric", timeZone: "UTC"
  });

function SortTh({ label, k, sort, onSort, align = "left" }) {
  const active = sort.key === k;
  const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th className={`px-4 py-2.5 font-medium whitespace-nowrap ${align === "right" ? "text-right" : ""}`}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className={`inline-flex items-center gap-1 hover:text-zinc-600 transition ${active ? "text-zinc-600" : ""}`}
      >
        {label} <Icon className="w-3 h-3" />
      </button>
    </th>
  );
}

function Stat({ label, value, tone = "default", sub }) {
  const valueCls =
    tone === "emerald" ? "text-emerald-400"
      : tone === "sky" ? "text-sky-300"
        : tone === "zinc" ? "text-zinc-300"
          : "text-white";
  return (
    <div className="min-w-0 px-3 py-3 sm:px-5 sm:py-4">
      <p className="text-[10px] sm:text-xs text-zinc-400 truncate">{label}</p>
      <p className={`num text-[15px] sm:text-xl font-semibold mt-0.5 sm:mt-1 leading-tight ${valueCls}`}>{value}</p>
      {sub && <p className="text-[10px] sm:text-xs text-zinc-500 mt-0.5 truncate">{sub}</p>}
    </div>
  );
}

const PRESETS = [
  { key: "today", label: "Today" },
  { key: "yesterday", label: "Yesterday" },
  { key: "7d", label: "Last 7 days" },
  { key: "month", label: "This month" }
];

// Service windows for a single day. Ends at :59 so neighbours never overlap.
const SHIFTS = [
  { key: "all", label: "Whole day", from: "00:00", to: "23:59" },
  { key: "breakfast", label: "Breakfast", from: "06:00", to: "10:59" },
  { key: "lunch", label: "Lunch", from: "11:00", to: "15:59" },
  { key: "dinner", label: "Dinner", from: "16:00", to: "23:59" }
];

const minutesOf = (v) => new Date(`${v}:00Z`).getTime() / 60000;

function coverage(from, to) {
  const mins = minutesOf(to) - minutesOf(from) + 1; // inclusive of the last minute
  if (!Number.isFinite(mins)) return "";
  if (mins <= 0) return null;
  if (mins % 1440 === 0) return `Covers ${mins / 1440} day${mins === 1440 ? "" : "s"}`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `Covers ${h ? `${h} h` : ""}${h && m ? " " : ""}${m ? `${m} min` : ""}`;
}

// A styled button that opens the browser's own date or time picker. The real
// input stays in the DOM (transparent, under the button) so showPicker() can
// anchor to it; older browsers without showPicker fall back to focusing it.
function PickField({ type, value, onChange, min, max, icon, label, children }) {
  const ref = useRef(null);
  const Icon = icon;
  function open() {
    try { ref.current.showPicker(); } catch { ref.current.focus(); }
  }
  return (
    <div className="relative">
      <input
        ref={ref}
        type={type}
        value={value}
        min={min}
        max={max}
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => e.target.value && onChange(e.target.value)}
        className="absolute inset-0 w-full h-full opacity-0 pointer-events-none"
      />
      <button
        type="button"
        onClick={open}
        aria-label={`${label}: ${value}. Change`}
        className="relative inline-flex items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 transition group"
      >
        <Icon className="w-4 h-4 text-zinc-400 group-hover:text-emerald-600 transition" />
        {children}
      </button>
    </div>
  );
}

function RangeEnd({ label, value, onDate, onTime, minDate, maxDate }) {
  const day = value.slice(0, 10);
  const time = value.slice(11, 16);
  return (
    <div className="flex-1 min-w-0 rounded-xl bg-white border border-zinc-200 px-2 pt-2 pb-1.5 focus-within:border-emerald-500 focus-within:ring-2 focus-within:ring-emerald-500/15 transition">
      <p className="px-2 text-[11px] font-medium text-zinc-400">{label}</p>
      <div className="flex flex-wrap items-center">
        <PickField type="date" value={day} onChange={onDate} min={minDate} max={maxDate} icon={CalendarDays} label={`${label} date`}>
          <span className="text-sm font-semibold text-zinc-900 whitespace-nowrap">{day ? fmtDay(day) : "Pick a date"}</span>
        </PickField>
        <PickField type="time" value={time} onChange={onTime} icon={Clock} label={`${label} time`}>
          <span className="num text-sm font-semibold text-zinc-900">{time || "--:--"}</span>
        </PickField>
      </div>
    </div>
  );
}

function RangePicker({ range, onChange }) {
  const fromDay = range.from.slice(0, 10);
  const toDay = range.to.slice(0, 10);
  const singleDay = fromDay && fromDay === toDay;
  const activePreset = PRESETS.find((p) => {
    const r = presetRange(p.key);
    return r.from === range.from && r.to === range.to;
  })?.key;
  const activeShift = singleDay
    ? SHIFTS.find((s) => range.from.slice(11) === s.from && range.to.slice(11) === s.to)?.key
    : null;
  const span = coverage(range.from, range.to);

  const set = (patch) => onChange({ ...range, ...patch });
  const chip = (active) =>
    `px-3 py-1.5 text-xs font-semibold rounded-lg border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 ${
      active
        ? "bg-emerald-600 text-white border-emerald-600 shadow-sm"
        : "bg-white text-zinc-600 border-zinc-200 hover:border-zinc-300 hover:text-zinc-900"
    }`;

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick ranges">
        {PRESETS.map((p) => (
          <button key={p.key} type="button" aria-pressed={activePreset === p.key} onClick={() => onChange(presetRange(p.key))} className={chip(activePreset === p.key)}>
            {p.label}
          </button>
        ))}
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center gap-2 rounded-2xl bg-zinc-50 border border-zinc-100 p-1.5">
        <RangeEnd
          label="From"
          value={range.from}
          maxDate={toDay || undefined}
          onDate={(d) => set({ from: `${d}T${range.from.slice(11, 16) || "00:00"}` })}
          onTime={(t) => set({ from: `${fromDay}T${t}` })}
        />
        <ArrowRight className="w-4 h-4 text-zinc-300 shrink-0 self-center rotate-90 sm:rotate-0" aria-hidden="true" />
        <RangeEnd
          label="To"
          value={range.to}
          minDate={fromDay || undefined}
          onDate={(d) => set({ to: `${d}T${range.to.slice(11, 16) || "23:59"}` })}
          onTime={(t) => set({ to: `${toDay}T${t}` })}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 min-h-8">
        {/* Shifts only make sense inside one day: across a week, "Lunch" would
            mean Monday 11:00 through Sunday 15:59, not seven lunches. */}
        {singleDay ? (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Shift">
            <span className="text-xs text-zinc-400 mr-1">Shift</span>
            {SHIFTS.map((s) => (
              <button
                key={s.key}
                type="button"
                aria-pressed={activeShift === s.key}
                onClick={() => set({ from: `${fromDay}T${s.from}`, to: `${toDay}T${s.to}` })}
                className={`px-2.5 py-1 text-xs font-medium rounded-full border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/40 ${
                  activeShift === s.key
                    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                    : "text-zinc-500 border-transparent hover:bg-zinc-100 hover:text-zinc-800"
                }`}
              >
                {s.label}
                <span className="num ml-1 text-[10px] opacity-60">{s.from}-{s.to}</span>
              </button>
            ))}
          </div>
        ) : (
          <span className="text-xs text-zinc-400">Pick a single day to filter by shift.</span>
        )}
        {span === null ? (
          <span className="text-xs font-medium text-rose-600">End is before start - move the end time later.</span>
        ) : (
          <span className="text-xs text-zinc-500">{span}</span>
        )}
      </div>
    </div>
  );
}

export default function PaymentReport({ restaurants = [], onRowClick }) {
  const [range, setRange] = useState(() => presetRange("month"));
  const [shopId, setShopId] = useState("");
  const [rows, setRows] = useState([]);
  const [meta, setMeta] = useState({ total: 0, truncated: false, appliedFrom: null, appliedTo: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ key: "date", dir: "desc" });
  const [view, setView] = useState("payments");
  const [exporting, setExporting] = useState("");
  const [copiedId, setCopiedId] = useState(null);
  const abortRef = useRef(null);

  const load = useCallback(async () => {
    // The range is applied as the user types, so a slow wide-range query can
    // still be in flight when a newer one starts. Drop the older one rather
    // than letting whichever finishes last win.
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError("");
    try {
      const { data } = await api.get("/transactions/export", {
        signal: controller.signal,
        params: {
          status: "PAID",
          from: range.from || undefined,
          to: toParam(range.to),
          shopId: shopId || undefined
        }
      });
      setRows(data.transactions || []);
      setMeta({
        total: Number(data.total || 0),
        truncated: Boolean(data.truncated),
        appliedFrom: data.appliedFrom || null,
        appliedTo: data.appliedTo || null
      });
      setPage(1);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err.response?.data?.error || "Could not load the report.");
      setRows([]);
      setMeta({ total: 0, truncated: false, appliedFrom: null, appliedTo: null });
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [range.from, range.to, shopId]);

  // Date inputs fire on partial values, so a typed year would otherwise launch
  // a full unpaginated scan per keystroke. Same debounce the console already
  // uses for its search and amount filters.
  useEffect(() => {
    // Same fixed-width format on both ends, so string order is time order.
    // A backwards range is mid-edit; the picker already says so.
    if (range.from && range.to && range.from > range.to) return undefined;
    const t = setTimeout(load, 500);
    return () => clearTimeout(t);
  }, [load, range.from, range.to]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const sorted = useMemo(() => {
    const f = MONEY_FIELDS[sort.key];
    // Equal amounts fall back to time order so ties read chronologically.
    const cmp = f ? (a, b) => Number(a[f] || 0) - Number(b[f] || 0) || dateCmp(a, b) : dateCmp;
    const out = [...rows].sort(cmp);
    return sort.dir === "desc" ? out.reverse() : out;
  }, [rows, sort]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const pageRows = useMemo(
    () => sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [sorted, page]
  );

  // Totals cover the whole fetched range, not the visible page. They are
  // withheld entirely when the result was capped: a partial total on a money
  // screen gets quoted to a restaurant no matter how it is labelled.
  const totals = useMemo(() => (meta.truncated ? null : sumAll(rows)), [rows, meta.truncated]);

  // Day-by-day rollup. Days follow the date sort direction; any other sort
  // key sorts days by that money total instead.
  const days = useMemo(() => {
    const groups = new Map();
    for (const r of rows) {
      const key = sheetDateTime(r.createdAt).slice(0, 10) || "unknown";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const sumKey = { bill: "billPaid", tip: "tip", fee: "serviceFee", paid: "paid", platform: "platformFee", payout: "payout" }[sort.key];
    const out = [...groups].map(([key, list]) => ({ key, ...sumAll(list) }));
    out.sort(sumKey ? (a, b) => a[sumKey] - b[sumKey] : (a, b) => a.key.localeCompare(b.key));
    return sort.dir === "desc" ? out.reverse() : out;
  }, [rows, sort]);
  const maxDayPaid = useMemo(() => Math.max(0, ...days.map((d) => d.paid)), [days]);

  // The four money columns are written from one another at payment time, so
  // they normally foot by construction. A row that does not foot is a genuine
  // data fault worth surfacing rather than hiding.
  const varianceCount = useMemo(
    () => rows.filter((r) => Math.abs(
      Number(r.paidBillAmount || 0) + Number(r.tipAmount || 0) +
      Number(r.serviceFeeAmount || 0) - Number(r.paidAmount || 0)
    ) > 0.01).length,
    [rows]
  );

  function toggleSort(k) {
    setPage(1);
    setSort((s) => (s.key === k ? { key: k, dir: s.dir === "asc" ? "desc" : "asc" } : { key: k, dir: "desc" }));
  }

  function runExport(kind) {
    if (!rows.length) return;
    setExporting(kind);
    try {
      const shopName = shopId
        ? restaurants.find((r) => String(r.RestaurantID) === String(shopId))?.Name
        : null;
      const args = {
        title: shopName ? `${shopName} - Settled Payments` : "Settled Payments Report",
        // Print the range the server applied, with times - range.from is a
        // local datetime string and rangeLabel would shift it a day.
        rangeText: `${meta.appliedFrom ? fmtDateTime(meta.appliedFrom) : "..."} - ${meta.appliedTo ? fmtDateTime(meta.appliedTo) : "..."}`,
        rows: sorted,
        fileName: `settled-payments-${range.from.slice(0, 10) || "all"}-to-${range.to.slice(0, 10) || "all"}`
      };
      if (kind === "pdf") {
        // A PDF is read, not summed - formatted strings are right here.
        exportPayoutsPdf({
          ...args,
          columns: FIELDS.map((f) => ({
            header: f.excelType === "money" ? `${f.header} (${CURRENCY})` : f.header,
            key: f.text,
            align: f.align
          })),
          footerNote:
            "Successful = settled through Telr or marked paid. Dates are the QR charge time, not the bank settlement date."
        });
      } else {
        // Raw values so XLSX writes real numbers. Handing it fmt() strings put
        // "1,234.56" in the cell as text, which will not sum in Excel.
        exportPayoutsExcel({
          ...args,
          columns: FIELDS.map((f) => ({
            header: f.excelType === "money" ? `${f.header} (${CURRENCY})` : f.header,
            key: f.raw,
            align: f.align
          }))
        });
      }
    } catch (err) {
      console.error("Report export failed:", err.message);
      setError("Export failed. Try a narrower date range.");
    } finally {
      setExporting("");
    }
  }

  // Copy one row, ready to paste across a line of spreadsheet cells. The whole
  // range is the Excel button's job; this is for pulling a single payment out
  // to drop into an email, a ticket or an existing sheet.
  //
  // Two clipboard flavours are written at once: tab-separated text (the
  // universal fallback) and HTML carrying mso-number-format hints, so Excel
  // keeps the Telr ref and bill number as text rather than mangling them into
  // scientific notation, and still treats the money columns as numbers.
  async function copyRow(row) {
    const tsv = FIELDS.map((f) => tsvCell(f.raw(row))).join("\t");
    const html =
      `<table><tr>${FIELDS.map(
        (f) => `<td style="mso-number-format:'${MSO_FORMAT[f.excelType]}'">${escHtml(f.raw(row))}</td>`
      ).join("")}</tr></table>`;

    try {
      if (navigator.clipboard?.write && typeof window.ClipboardItem === "function") {
        await navigator.clipboard.write([
          new window.ClipboardItem({
            "text/plain": new Blob([tsv], { type: "text/plain" }),
            "text/html": new Blob([html], { type: "text/html" })
          })
        ]);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(tsv);
      } else {
        // Non-secure origins get neither Clipboard API branch.
        const ta = document.createElement("textarea");
        ta.value = tsv;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedId(row.paymentId);
      setTimeout(() => setCopiedId((id) => (id === row.paymentId ? null : id)), 1500);
    } catch (err) {
      console.error("Copy failed:", err.message);
      setError("Could not copy to the clipboard. Use the Excel export instead.");
    }
  }

  const inputCls =
    "w-full rounded-xl bg-white border border-zinc-200 px-3.5 py-2.5 text-sm text-zinc-900 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/15 transition";

  return (
    <div className="space-y-4">
      {/* Range-scoped money position. The page-level stat block is all-time, so
          it is hidden on this tab - two totals on one screen that never
          reconcile is worse than one. */}
      <section className="rounded-2xl bg-ink-950 shadow-sm overflow-hidden">
        <div className="px-3 pt-3 sm:px-5 sm:pt-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            Selected range
          </p>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 divide-x divide-y divide-ink-700">
          {loading && !rows.length ? (
            [0, 1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="px-3 py-3 sm:px-5 sm:py-4">
                <div className="h-3 w-20 rounded bg-ink-800 animate-pulse" />
                <div className="h-6 w-28 rounded bg-ink-800 animate-pulse mt-2" />
              </div>
            ))
          ) : (
            <>
              <Stat
                label="Bill paid"
                value={totals ? `${CURRENCY} ${fmt(totals.billPaid)}` : "-"}
                sub={totals ? `${totals.count} payments` : "Range too large"}
              />
              <Stat
                label="Tip"
                value={totals ? `${CURRENCY} ${fmt(totals.tip)}` : "-"}
                tone="emerald"
              />
              <Stat
                label="Service charge"
                value={totals ? `${CURRENCY} ${fmt(totals.serviceFee)}` : "-"}
                tone="sky"
              />
              <Stat
                label="Paid (total charged)"
                value={totals ? `${CURRENCY} ${fmt(totals.paid)}` : "-"}
              />
              <Stat
                label="Platform fee (incl. VAT)"
                value={totals ? `${CURRENCY} ${fmt(totals.platformFee)}` : "-"}
                tone="zinc"
              />
              <Stat
                label="Restaurants receive"
                value={totals ? `${CURRENCY} ${fmt(totals.payout)}` : "-"}
                tone="emerald"
                sub="Before AED 5 transfer fee"
              />
            </>
          )}
        </div>
      </section>

      <section className="rounded-2xl bg-white border border-zinc-200 shadow-sm overflow-hidden">
        <div className="px-5 py-3.5 border-b border-zinc-100">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-zinc-800">
                Settled payments{" "}
                <span className="num text-zinc-400 font-normal">({meta.total})</span>
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                One row per payment. A split bill appears as several rows sharing an order number.
                Successful means settled through Telr or marked paid; dates are the QR charge time,
                not the bank settlement date.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                onClick={load}
                className="p-2 rounded-lg text-zinc-500 hover:text-zinc-800 hover:bg-zinc-50 border border-zinc-200 transition"
                title="Refresh"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              </button>
              <button
                onClick={() => runExport("pdf")}
                disabled={!!exporting || loading || !rows.length}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-600 border border-zinc-200 hover:bg-zinc-50 disabled:opacity-40 transition"
              >
                <FileDown className="w-3.5 h-3.5" /> PDF
              </button>
              <button
                onClick={() => runExport("excel")}
                disabled={!!exporting || loading || !rows.length}
                className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-600 border border-zinc-200 hover:bg-zinc-50 disabled:opacity-40 transition"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" /> Excel
              </button>
            </div>
          </div>

          {/* Range controls live here, not in the page filter bar: that bar is
              scoped to the Transactions tab and its other controls (search,
              method, settlement, batch, amount) mean nothing for this report. */}
          <div className="mt-4">
            <p className="text-xs font-medium text-zinc-500 mb-2">When the payment was charged</p>
            <RangePicker range={range} onChange={setRange} />
          </div>

          <div className="mt-3 pt-3 border-t border-zinc-100 flex flex-wrap items-end gap-3">
            <div className="w-full sm:w-64">
              <label htmlFor="report-restaurant" className="block text-xs text-zinc-400 mb-1">Restaurant</label>
              <select id="report-restaurant" value={shopId} onChange={(e) => setShopId(e.target.value)} className={inputCls}>
                <option value="">All restaurants</option>
                {restaurants.map((r) => (
                  <option key={r.RestaurantID} value={r.RestaurantID}>{r.Name}</option>
                ))}
              </select>
            </div>
            <div className="ml-auto inline-flex rounded-lg border border-zinc-200 p-0.5 bg-zinc-50" role="tablist">
              {[
                { key: "payments", label: "Every payment" },
                { key: "days", label: "By day" }
              ].map((v) => (
                <button
                  key={v.key}
                  role="tab"
                  aria-selected={view === v.key}
                  onClick={() => setView(v.key)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition ${
                    view === v.key ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800"
                  }`}
                >
                  {v.label}
                </button>
              ))}
            </div>
          </div>

          {meta.truncated && (
            <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <p className="text-xs text-amber-700">
                This range holds <span className="num font-semibold">{meta.total}</span> payments, above the{" "}
                <span className="num">{ROW_CAP}</span> row limit. Only the most recent{" "}
                <span className="num">{ROW_CAP}</span> were loaded, so the oldest part of the range is
                missing and totals are hidden. Narrow the dates to see totals.
              </p>
            </div>
          )}

          {varianceCount > 0 && (
            <p className="mt-2 text-xs text-amber-600">
              {varianceCount} payment{varianceCount === 1 ? "" : "s"} where bill + tip + service charge
              does not equal the amount paid. Worth checking.
            </p>
          )}
        </div>

        {error ? (
          <div className="px-5 py-12 text-center">
            <p className="text-sm text-zinc-600">{error}</p>
            <button
              onClick={load}
              className="mt-3 px-4 py-2 text-sm rounded-xl bg-ink-950 text-white font-semibold hover:bg-ink-800 transition"
            >
              Retry
            </button>
          </div>
        ) : loading ? (
          <div className="px-5 py-12 text-center text-zinc-400 text-sm">Loading report...</div>
        ) : rows.length === 0 ? (
          <div className="px-5 py-12 text-center text-zinc-400 text-sm">
            No settled payments in this date range.
          </div>
        ) : view === "days" ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1100px] text-sm">
              <thead>
                <tr className="text-left text-xs text-zinc-400 border-b border-zinc-100">
                  <SortTh label="Day" k="date" sort={sort} onSort={toggleSort} />
                  <th className="px-4 py-2.5 font-medium text-right">Payments</th>
                  <SortTh label="Bill paid" k="bill" sort={sort} onSort={toggleSort} align="right" />
                  <SortTh label="Tip" k="tip" sort={sort} onSort={toggleSort} align="right" />
                  <SortTh label="Service charge" k="fee" sort={sort} onSort={toggleSort} align="right" />
                  <SortTh label="Paid" k="paid" sort={sort} onSort={toggleSort} align="right" />
                  <SortTh label="Platform fee" k="platform" sort={sort} onSort={toggleSort} align="right" />
                  <SortTh label="Restaurant gets" k="payout" sort={sort} onSort={toggleSort} align="right" />
                  <th className="px-4 py-2.5 font-medium w-40">Share of paid</th>
                </tr>
              </thead>
              <tbody>
                {days.map((d) => (
                  <tr key={d.key} className="border-b border-zinc-50 last:border-0 hover:bg-zinc-50 transition">
                    <td className="px-4 py-3 text-zinc-800 font-medium whitespace-nowrap">
                      {d.key === "unknown" ? "No date" : fmtDay(d.key)}
                    </td>
                    <td className="num px-4 py-3 text-right text-zinc-500">{d.count}</td>
                    <td className="num px-4 py-3 text-right text-zinc-700">{fmt(d.billPaid)}</td>
                    <td className="num px-4 py-3 text-right text-emerald-600">{fmt(d.tip)}</td>
                    <td className="num px-4 py-3 text-right text-zinc-500">{fmt(d.serviceFee)}</td>
                    <td className="num px-4 py-3 text-right text-zinc-900 font-semibold">{fmt(d.paid)}</td>
                    <td className="num px-4 py-3 text-right text-zinc-500">{fmt(d.platformFee)}</td>
                    <td className="num px-4 py-3 text-right text-zinc-700">{fmt(d.payout)}</td>
                    <td className="px-4 py-3">
                      <div className="h-2 rounded-full bg-zinc-100 overflow-hidden" title={`${CURRENCY} ${fmt(d.paid)}`}>
                        <div
                          className="h-full rounded-full bg-emerald-500"
                          style={{ width: `${maxDayPaid ? (d.paid / maxDayPaid) * 100 : 0}%` }}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-zinc-200 bg-zinc-50/60 text-sm">
                  <td className="px-4 py-3 font-semibold text-zinc-700">
                    {totals ? `${days.length} day${days.length === 1 ? "" : "s"}` : "Totals hidden - narrow the range"}
                  </td>
                  <td className="num px-4 py-3 text-right font-semibold text-zinc-700">{totals ? totals.count : "-"}</td>
                  <td className="num px-4 py-3 text-right font-semibold text-zinc-900">{totals ? fmt(totals.billPaid) : "-"}</td>
                  <td className="num px-4 py-3 text-right text-zinc-700">{totals ? fmt(totals.tip) : "-"}</td>
                  <td className="num px-4 py-3 text-right text-zinc-700">{totals ? fmt(totals.serviceFee) : "-"}</td>
                  <td className="num px-4 py-3 text-right font-bold text-zinc-900">{totals ? `${CURRENCY} ${fmt(totals.paid)}` : "-"}</td>
                  <td className="num px-4 py-3 text-right text-zinc-700">{totals ? fmt(totals.platformFee) : "-"}</td>
                  <td className="num px-4 py-3 text-right font-semibold text-zinc-900">{totals ? fmt(totals.payout) : "-"}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <>
            {/* One table at every width. A separate mobile card list would be a
                second place to render the same money, and this report is scoped
                to laptops and up. */}
            <p className="lg:hidden px-5 pt-3 text-xs text-zinc-400">
              Best viewed on a laptop - scroll sideways for all columns.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1480px] text-sm">
                <thead>
                  <tr className="text-left text-xs text-zinc-400 border-b border-zinc-100">
                    <SortTh label="Charged" k="date" sort={sort} onSort={toggleSort} />
                    <th className="px-4 py-2.5 font-medium">Restaurant</th>
                    <th className="px-4 py-2.5 font-medium">Order (KOT)</th>
                    <th className="px-4 py-2.5 font-medium whitespace-nowrap">Bill no</th>
                    <th className="px-4 py-2.5 font-medium">Method</th>
                    <th className="px-4 py-2.5 font-medium whitespace-nowrap">Telr ref</th>
                    <SortTh label="Bill paid" k="bill" sort={sort} onSort={toggleSort} align="right" />
                    <SortTh label="Tip" k="tip" sort={sort} onSort={toggleSort} align="right" />
                    <SortTh label="Service charge" k="fee" sort={sort} onSort={toggleSort} align="right" />
                    <SortTh label="Paid" k="paid" sort={sort} onSort={toggleSort} align="right" />
                    <SortTh label="Platform fee" k="platform" sort={sort} onSort={toggleSort} align="right" />
                    <SortTh label="Restaurant gets" k="payout" sort={sort} onSort={toggleSort} align="right" />
                    <th className="px-3 py-2.5 w-10">
                      <span className="sr-only">Copy row</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((t) => (
                    <tr
                      key={t.paymentId}
                      onClick={() => onRowClick?.(t)}
                      className={`border-b border-zinc-50 last:border-0 hover:bg-zinc-50 cursor-pointer transition ${t.isSplitLeg ? "bg-indigo-50/40" : ""}`}
                      title="Click for full details"
                    >
                      <td className="px-4 py-3 text-zinc-500 text-xs whitespace-nowrap">{fmtDateTime(t.createdAt)}</td>
                      <td className="px-4 py-3 text-zinc-800 font-medium">{t.restaurantName}</td>
                      <td className="num px-4 py-3 text-zinc-600 whitespace-nowrap">
                        {t.kotMasterId ?? "-"}
                        {t.tableId != null && <span className="text-zinc-400"> · T{t.tableId}</span>}
                      </td>
                      {/* BillNo only exists once the KOT has been settled into
                          SalesMaster, so a paid-but-still-open bill has none. */}
                      <td className="num px-4 py-3 text-zinc-600 whitespace-nowrap">
                        {t.billNo ?? <span className="text-zinc-300">-</span>}
                      </td>
                      <td className="px-4 py-3 text-zinc-600 whitespace-nowrap">
                        {t.methodName}
                        {t.isSplitLeg && (
                          <span className="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-indigo-100 text-indigo-700 border border-indigo-200 align-middle">
                            Split {t.splitLegIndex}/{t.splitLegCount}
                          </span>
                        )}
                      </td>
                      <td className="num px-4 py-3 text-xs whitespace-nowrap">
                        {t.tranRef || <span className="text-zinc-300">-</span>}
                      </td>
                      <td className="num px-4 py-3 text-right text-zinc-700">{fmt(t.paidBillAmount)}</td>
                      <td className="num px-4 py-3 text-right text-zinc-500">{fmt(t.tipAmount)}</td>
                      <td className="num px-4 py-3 text-right text-zinc-500">{fmt(t.serviceFeeAmount)}</td>
                      <td className="num px-4 py-3 text-right text-zinc-900 font-semibold">{fmt(t.paidAmount)}</td>
                      <td className="num px-4 py-3 text-right text-zinc-500">{fmt(t.platformFeeAmount)}</td>
                      <td className="num px-4 py-3 text-right text-zinc-700">{fmt(t.restaurantPayoutAmount)}</td>
                      {/* stopPropagation: the row itself opens the detail modal. */}
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => copyRow(t)}
                          className={`p-1.5 rounded-lg border transition ${
                            copiedId === t.paymentId
                              ? "border-emerald-300 text-emerald-600 bg-emerald-50"
                              : "border-transparent text-zinc-300 hover:text-zinc-600 hover:border-zinc-200 hover:bg-white"
                          }`}
                          title="Copy this row for a spreadsheet"
                          aria-label={`Copy payment ${t.paymentId}`}
                        >
                          {copiedId === t.paymentId
                            ? <Check className="w-3.5 h-3.5" />
                            : <Copy className="w-3.5 h-3.5" />}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="border-t border-zinc-200 bg-zinc-50/60 text-sm">
                    <td className="px-4 py-3 font-semibold text-zinc-700" colSpan={6}>
                      {totals
                        ? `Range total · ${totals.count} payment${totals.count === 1 ? "" : "s"}`
                        : "Totals hidden - narrow the date range"}
                    </td>
                    <td className="num px-4 py-3 text-right font-semibold text-zinc-900">
                      {totals ? fmt(totals.billPaid) : "-"}
                    </td>
                    <td className="num px-4 py-3 text-right text-zinc-700">
                      {totals ? fmt(totals.tip) : "-"}
                    </td>
                    <td className="num px-4 py-3 text-right text-zinc-700">
                      {totals ? fmt(totals.serviceFee) : "-"}
                    </td>
                    <td className="num px-4 py-3 text-right font-bold text-zinc-900">
                      {totals ? `${CURRENCY} ${fmt(totals.paid)}` : "-"}
                    </td>
                    <td className="num px-4 py-3 text-right text-zinc-700">
                      {totals ? fmt(totals.platformFee) : "-"}
                    </td>
                    <td className="num px-4 py-3 text-right font-semibold text-zinc-900">
                      {totals ? fmt(totals.payout) : "-"}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>

            <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-zinc-100">
              <p className="text-xs text-zinc-400">
                Showing{" "}
                <span className="num">{(page - 1) * PAGE_SIZE + 1}-{Math.min(page * PAGE_SIZE, sorted.length)}</span>{" "}
                of <span className="num">{sorted.length}</span>
              </p>
              <div className="flex items-center gap-2 text-sm text-zinc-500">
                <button
                  disabled={page <= 1}
                  onClick={() => setPage((p) => p - 1)}
                  className="p-1.5 rounded-lg border border-zinc-200 disabled:opacity-40 hover:bg-zinc-50 transition"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="num">{page} / {totalPages}</span>
                <button
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => p + 1)}
                  className="p-1.5 rounded-lg border border-zinc-200 disabled:opacity-40 hover:bg-zinc-50 transition"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
