// Dine in from a counter QR: the guest picks their table number, the same way
// staff pick area + table on the POS.
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";

export default function TablePicker({ tables, onPick, onBack }) {
  const { t } = useTranslation();

  return (
    <section aria-labelledby="ev-table-title" className="ev-rise">
      <button
        type="button"
        onClick={onBack}
        className="-ms-2 inline-flex h-9 items-center gap-2 rounded-lg px-2 text-sm text-[var(--ev-ink-2)] transition-colors duration-150 hover:bg-[var(--ev-raised)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-tan)]"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" strokeWidth={1.5} aria-hidden />
        {t("event.start.back")}
      </button>

      <h1 id="ev-table-title" className="ev-display mt-4 text-[32px] font-normal leading-[1.1]">
        {t("event.start.choose_table")}
      </h1>
      <p className="mt-2 text-sm leading-5 text-[var(--ev-ink-2)]">{t("event.start.choose_table_hint")}</p>

      <ul className="mt-6 grid grid-cols-4 gap-2">
        {tables.map((table) => (
          <li key={table.tableId}>
            <button
              type="button"
              onClick={() => onPick(table)}
              aria-label={t("event.start.table_aria", { table: table.tableNo })}
              className="h-14 w-full rounded-[10px] border border-[var(--ev-line)] bg-[var(--ev-card)] text-lg font-medium tabular-nums transition-[transform,background-color] duration-150 hover:bg-[var(--ev-raised)] active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-tan)]"
            >
              {table.tableNo}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
