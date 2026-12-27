// Synthetic figures in pesos (CLP magnitude, so the fit tests are honest). Nothing here is real data.
// Δ = P/L of the period; pct = that P/L over the period's opening value.
window.MOCK = {
  buckets: [
    { slug: "nw", label: "Net worth", value: 271480316, day: 1219504, dayPct: 0.45, month: 5912126, monthPct: 2.23,
      monthDep: 812400, year: 41204880, yearPct: 17.9, yearDep: 9840210, total: 92118450, totalDep: 179361866, off: 38210,
      kids: [] },
    { slug: "inv", label: "Investments", value: 124570700, day: 1188300, dayPct: 0.96, month: 4883408, monthPct: 4.08,
      monthDep: 376700, year: 17402220, yearPct: 16.2, yearDep: 11233600, total: 88889797, totalDep: 35680903, off: 38210,
      kids: [] },
    { slug: "re", label: "Real estate", value: 152880410, day: 31204, dayPct: 0.02, month: 1240118, monthPct: 0.82,
      monthDep: 1379591, year: 2182159, yearPct: 1.45, yearDep: 28322593, total: -2456737, totalDep: 155337147,
      kids: [["Centro", 64210300], ["Vitacura", 88670110]] },
    { slug: "ret", label: "Retirement", value: 98699895, day: 77410, dayPct: 0.08, month: 1402330, monthPct: 1.44,
      monthDep: 432129, year: 15639813, yearPct: 18.8, yearDep: -486131, total: 55763773, totalDep: 42936122, off: 2867,
      kids: [["APV", 61408900], ["AFP + AFC", 37290995]] },
    { slug: "brk", label: "Brokerage", value: 25870805, day: 1110890, dayPct: 4.49, month: 3481078, monthPct: 15.55,
      monthDep: -10, year: 1762407, yearPct: 7.31, yearDep: 11719772, total: 33126024, totalDep: -7255219, off: 35343,
      kids: [["Stocks", 18204611], ["Crypto", 7666194]] },
    { slug: "cash", label: "Cash", value: 14229106, day: 0, dayPct: 0, month: -211400, monthPct: -1.46,
      monthDep: 2140300, year: 380122, yearPct: 2.8, yearDep: 3302100, total: 1420880, totalDep: 12808226,
      kids: [["Savings", 9102300], ["Checking", 5126806]] },
    { slug: "cc", label: "Credit card", value: -3904120, day: 0, dayPct: 0, month: 0, monthPct: 0, liability: true,
      kids: [["Visa 4417", -1712400], ["MC 8823", -2191720]] },
  ],
  upcoming: [
    ["Close · Visa Platinum 4417", "on the 22nd", "$1.712.400", "cc"],
    ["Salary · Northwind Labs", "on the 24th", "+$4.180.000", "in"],
    ["Close · Mastercard Black 8823", "on the 25th", "$2.191.720", "cc"],
    ["Mortgage · Centro", "on the 11th", "$378.210", "out"],
  ],
  moves: [
    ["Lider Express Alerce", "Today · Visa 4417", "−$22.870", "neg"],
    ["Northwind Labs · salary", "Yesterday · Checking", "+$4.180.000", "pos"],
    ["Buy SPY · 3 shares", "Yesterday · Broker USD", "US$1.812,30", ""],
    ["Uber Trip", "Dec 17 · Mastercard 8823", "−$6.910", "neg"],
    ["Netflix.com", "Dec 16 · Visa 4417", "−$9.390", "neg"],
  ],
  activity: [
    ["attn", "Bank login latched: Lider", "open since 08:02"],
    ["attn", "Document not received: Checking · 2026-11", "open 3 days"],
    ["ok", "Hourly poll", "12:00 · 4 units ok"],
    ["ok", "Deploy 81aa84a", "11:41 · tests passed"],
    ["ok", "Nightly poll", "yesterday 22:14 · 23 units ok"],
  ],
};

// Chilean formatting: dots for thousands, comma for decimals (the app's default here).
window.fmt = (n, { sign = false, cur = "$" } = {}) => {
  const a = Math.abs(Math.round(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const s = n < 0 ? (sign ? "▼" : "−") : sign ? (n === 0 ? "◆" : "▲") : "";
  return s + (sign ? "" : cur) + a;
};
window.pct = (p, { arrow = true, plus = false } = {}) => {
  const a = Math.abs(p).toFixed(2).replace(".", ",");
  const s = p < 0 ? (arrow ? "▼" : "−") : p === 0 ? (arrow ? "◆" : "") : arrow ? "▲" : plus ? "+" : "";
  return s + a + " %";
};
window.cls = (n) => (n > 0 ? "pos" : n < 0 ? "neg" : "muted");
window.short = (n) => {
  const a = Math.abs(n);
  const s = n < 0 ? "−" : "";
  if (a >= 1e6) return s + "$" + (a / 1e6).toFixed(1).replace(".", ",") + " M";
  if (a >= 1e3) return s + "$" + Math.round(a / 1e3) + " mil";
  return s + "$" + a;
};
