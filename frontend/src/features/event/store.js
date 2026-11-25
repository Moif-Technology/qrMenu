// Event (festival stall) ordering mode.
//
// Dine in reuses the normal table flow (/r/:token); take away needs the
// takeaway area to file the KOT under. Both remember the station so the menu
// shows that station's dishes and prices.
// Kept per tab in sessionStorage: a fresh scan always starts a fresh choice.
import { create } from "zustand";
import { useCart } from "../../store/cartStore";
import "./i18n"; // registers the event.* strings for every screen that reads this store

const KEY = "qr.eventOrder";
// addTo = { token, orderNo } while the guest is adding items to their unpaid
// takeaway order from its ticket page; null = the cart becomes a new order.
const EMPTY = { orderType: null, placeName: null, takeawayAreaId: null, stationId: null, preview: false, addTo: null };

function read() {
  try {
    return { ...EMPTY, ...JSON.parse(sessionStorage.getItem(KEY) || "{}") };
  } catch {
    return EMPTY;
  }
}

export const useEventOrder = create((set) => {
  const save = (next) => {
    const data = Object.fromEntries(Object.keys(EMPTY).map((k) => [k, next[k] ?? EMPTY[k]]));
    sessionStorage.setItem(KEY, JSON.stringify(data));
    set(data);
  };
  return {
    ...read(),
    startTakeaway: ({ placeName, takeawayAreaId, stationId = null, preview = false }) =>
      save({ orderType: "takeaway", placeName, takeawayAreaId, stationId, preview }),
    setAddTo: (addTo) => save({ ...useEventOrder.getState(), addTo }),
    startDineIn: ({ placeName, stationId = null }) =>
      save({ ...EMPTY, orderType: "dinein", placeName, stationId }),
    reset: () => {
      sessionStorage.removeItem(KEY);
      set(EMPTY);
    },
  };
});

// Read outside React (menu requests). Null = normal restaurant menu.
export const getEventStationId = () => useEventOrder.getState().stationId || null;

// A table in the cart always wins: scanning a table QR after choosing take
// away puts the guest back on the normal dine-in flow.
export function useIsTakeaway() {
  const takeaway = useEventOrder((s) => s.orderType === "takeaway");
  const tableId = useCart((s) => s.tableId);
  return takeaway && !tableId;
}
