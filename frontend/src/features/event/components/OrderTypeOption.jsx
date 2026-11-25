// One choice tile: illustration panel on top, title and one short line below.
// Mobile first: two tiles sit side by side on a phone; a lone tile spans both.
export default function OrderTypeOption({ art, title, detail, onClick, style, wide = false }) {
  const Art = art;
  return (
    <button
      type="button"
      onClick={onClick}
      style={style}
      className={`ev-rise group flex flex-col overflow-hidden rounded-[20px] border border-[var(--ev-line)] bg-[var(--ev-card)] text-start shadow-[0_1px_2px_rgba(58,46,46,0.05)] transition-[transform,border-color] duration-150 hover:border-[rgba(58,46,46,0.22)] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ev-tan)] ${wide ? "col-span-2" : ""}`}
    >
      <span
        className="grid h-40 w-full place-items-center bg-[var(--ev-raised)] transition-colors duration-150 group-hover:bg-[#e9e1d4]"
      >
        <Art className="h-28 w-28" />
      </span>
      <span className="block px-4 pt-3 text-[17px] font-medium leading-6">{title}</span>
      <span className="block px-4 pb-4 pt-1 text-[13px] leading-[18px] text-[var(--ev-ink-2)]">{detail}</span>
    </button>
  );
}
