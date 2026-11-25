// Page frame for the event screens: logo, language switch, one narrow column.
// The textured paper body from index.css shows through on purpose.
import { useTranslation } from "react-i18next";
import { useUI } from "../../../store/uiStore";
import "../event.css";
import "../i18n";

export default function EventShell({ children }) {
  const { t } = useTranslation();
  const lang = useUI((s) => s.lang);
  const setLang = useUI((s) => s.setLang);

  return (
    <div className="ev-root flex min-h-[100dvh] flex-col">
      <header className="flex h-14 items-center justify-between border-b border-[var(--ev-line)] px-5">
        <img
          src="/opaia-logo.png"
          alt="Opaia"
          className="h-7 w-auto object-contain"
          style={{ filter: "brightness(0) saturate(100%)", opacity: 0.85 }}
        />
        <button
          type="button"
          onClick={() => setLang(lang === "ar" ? "en" : "ar")}
          className="h-8 rounded-lg px-3 text-sm text-[var(--ev-ink-2)] transition-colors duration-150 hover:bg-[var(--ev-raised)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-tan)]"
        >
          {t("event.switch_lang")}
        </button>
      </header>
      <main className="mx-auto w-full max-w-md flex-1 px-5 pb-10 pt-8">{children}</main>
    </div>
  );
}
