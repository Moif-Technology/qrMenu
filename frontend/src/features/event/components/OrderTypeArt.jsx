// Illustrations for the Dine in / Take away choice. One family: 3px ink line
// on a 96 grid, paper and kraft fills, one tan detail each. The take away bag
// carries the same notched ticket the guest gets on the order page.
const ink = {
  fill: "none",
  stroke: "#3a2e2e",
  strokeWidth: 3,
  strokeLinecap: "round",
  strokeLinejoin: "round",
};

export function DineInArt({ className }) {
  return (
    <svg viewBox="0 0 96 96" className={className} aria-hidden="true" focusable="false" {...ink}>
      <circle cx="48" cy="48" r="25" fill="#fdfbf7" />
      <circle cx="48" cy="48" r="16.5" stroke="#8b6f47" strokeWidth="2" />
      <path d="M12.5 20v11a4.5 4.5 0 0 0 9 0V20M17 20v15.5M17 35.5V76" />
      <path d="M80 76V20c4.5 3.5 6.5 10.5 6.5 19.5 0 3-2 5-6.5 5" />
    </svg>
  );
}

export function TakeawayArt({ className }) {
  return (
    <svg viewBox="0 0 96 96" className={className} aria-hidden="true" focusable="false" {...ink}>
      <path d="M62 26l6-4 6 4v48a4 4 0 0 1-4 4h-8z" fill="#d6c3a2" />
      <path d="M68 26v40m0 0-6 10m6-10 6 10" strokeWidth="2" />
      <path d="M22 26l4-4 4 4 4-4 4 4 4-4 4 4 4-4 4 4 4-4 4 4v52H26a4 4 0 0 1-4-4z" fill="#e9dcc6" />
      <path d="M29 44h26v4.5a3 3 0 0 0 0 6V59H29v-4.5a3 3 0 0 0 0-6z" fill="#fdfbf7" strokeWidth="2.5" />
      <path d="M35 51.5h14" stroke="#8b6f47" strokeWidth="2" strokeDasharray="2 3" />
    </svg>
  );
}
