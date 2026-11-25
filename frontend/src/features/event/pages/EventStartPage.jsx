// /opaia/e/:token - festival QR landing. Table QR: Dine in goes straight to
// that table. Counter QR: Dine in opens the table picker. Take away switches
// the menu into takeaway mode.
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useCart } from "../../../store/cartStore";
import { isPreviewToken, resolveEvent } from "../api";
import { useEventOrder } from "../store";
import EventShell from "../components/EventShell";
import OrderTypeOption from "../components/OrderTypeOption";
import { DineInArt, TakeawayArt } from "../components/OrderTypeArt";
import TablePicker from "../components/TablePicker";

export default function EventStartPage() {
  const { token } = useParams();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const startTakeaway = useEventOrder((s) => s.startTakeaway);
  const startDineIn = useEventOrder((s) => s.startDineIn);
  const [state, setState] = useState({ status: "loading" });
  const [picking, setPicking] = useState(false);
  const preview = isPreviewToken(token);

  useEffect(() => {
    let active = true;
    resolveEvent(token).then(
      (event) => active && setState({ status: "ready", event }),
      () => active && setState({ status: "error" })
    );
    return () => {
      active = false;
    };
  }, [token]);

  if (state.status === "loading") {
    return (
      <EventShell>
        <div aria-busy="true">
          <div className="h-4 w-28 rounded bg-[var(--ev-raised)]" />
          <div className="mt-3 h-10 w-64 rounded-lg bg-[var(--ev-raised)]" />
          <div className="mt-8 grid grid-cols-2 gap-3">
            <div className="h-[252px] rounded-[20px] bg-[var(--ev-raised)]" />
            <div className="h-[252px] rounded-[20px] bg-[var(--ev-raised)]" />
          </div>
        </div>
      </EventShell>
    );
  }

  if (state.status === "error") {
    return (
      <EventShell>
        <div className="ev-rise">
          <h1 className="ev-display text-[28px] font-normal leading-[1.15]">{t("event.start.invalid_title")}</h1>
          <p className="mt-3 text-[15px] leading-6 text-[var(--ev-ink-2)]">{t("event.start.invalid_body")}</p>
          <button
            type="button"
            onClick={() => navigate("/menu")}
            className="mt-6 h-11 rounded-xl border border-[var(--ev-line)] bg-[var(--ev-card)] px-5 text-[15px] font-medium transition-colors duration-150 hover:bg-[var(--ev-raised)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-tan)]"
          >
            {t("event.start.open_menu")}
          </button>
        </div>
      </EventShell>
    );
  }

  const { event } = state;
  const canDineIn = Boolean(event.table || event.tables?.length);

  // Dine in is exactly the normal table flow, so hand over to /r/:token.
  const goDineIn = (table) => {
    startDineIn({ placeName: event.placeName, stationId: event.stationId });
    // ponytail: preview tables have no signed token, so the preview stops at the menu
    navigate(preview ? "/menu" : `/r/${table.token}`);
  };

  const goTakeaway = () => {
    const cart = useCart.getState();
    cart.clearTableMeta();
    // Lines already on a table's open KOT don't belong to a new takeaway order.
    useCart.setState({ items: cart.items.filter((x) => !x.isExistingOrder) });
    startTakeaway({
      placeName: event.placeName,
      takeawayAreaId: event.takeaway.areaId,
      stationId: event.stationId,
      preview,
    });
    navigate("/menu");
  };

  if (picking) {
    return (
      <EventShell>
        <TablePicker tables={event.tables || []} onPick={goDineIn} onBack={() => setPicking(false)} />
      </EventShell>
    );
  }

  return (
    <EventShell>
      <div className="ev-rise">
        <p className="text-sm text-[var(--ev-muted)]">{event.placeName}</p>
        <h1 className="ev-display mt-2 text-[34px] font-normal leading-[1.1]">{t("event.start.title")}</h1>
      </div>

      <div className="mt-8 grid grid-cols-2 gap-3">
        {canDineIn && (
          <OrderTypeOption
            art={DineInArt}
            wide={!event.takeaway}
            title={t("event.start.dine_in")}
            detail={
              event.table
                ? t("event.start.dine_in_table", { table: event.table.tableNo })
                : t("event.start.dine_in_pick")
            }
            onClick={() => (event.table ? goDineIn(event.table) : setPicking(true))}
            style={{ animationDelay: "60ms" }}
          />
        )}
        {event.takeaway && (
          <OrderTypeOption
            art={TakeawayArt}
            wide={!canDineIn}
            title={t("event.start.take_away")}
            detail={t("event.start.take_away_detail")}
            onClick={goTakeaway}
            style={{ animationDelay: "120ms" }}
          />
        )}
      </div>
    </EventShell>
  );
}
