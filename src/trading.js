// Extra checks for backtest / trading research pages.
// Run only on pages that report results: naming a metric, or giving a pass mark ("Sharpe >= 1.0"), is not enough.
const METRICS = [/sharpe|sortino/i, /draw-?down|max dd/i, /total return|net return|annuali[sz]ed return|\bCAGR\b/i, /win rate/i];
// Text between a metric and its value: no comparison signs, and no digits except a year.
const GAP = String.raw`(?:[^\d<>≤≥]|\b(?:19|20)\d\d\b){0,30}?`;
const VALUES = METRICS.map((m, i) => new RegExp(`(?:${m.source})${GAP}[+\\-−]?\\d+${i ? String.raw`(?:\.\d+)?\s?%` : String.raw`\.\d+`}`, 'i'));

export function looksLikeResearch({ text, rows }) {
  // A results table: a header naming two metrics, then a row of figures.
  const table = rows.some((row, i) => METRICS.filter((m) => m.test(row)).length >= 2 && (rows[i + 1]?.match(/\d\.\d|\d\s?%/g)?.length ?? 0) >= 2);
  return table || VALUES.filter((re) => re.test(text)).length >= 2;
}

const DATE = String.raw`(?:(?:19|20)\d\d(?:-\d\d(?:-\d\d)?)?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]{0,6}\.? (?:\d{1,2}, )?(?:19|20)\d\d)`;
const RANGE = new RegExp(String.raw`\b${DATE}\s{0,3}(?:\.\.|–|—|-|to|through|until)\s{0,3}(?:${DATE}|present|today)`, 'i');
const OOS = /(out[- ]of[- ]sample|walk[- ]forward|hold-?out (period|window|set))/i;
const NO_OOS = /\b(no|not|without|never)\b[^.]{0,40}(out[- ]of[- ]sample|walk[- ]forward|hold-?out)/i;

export function tradingChecks({ text, rows, hasDate, hasAuthor }) {
  const besideEachOther = /(return|CAGR)[^\n]{0,250}draw-?down|draw-?down[^\n]{0,250}(return|CAGR)/i;
  return [
    ['simulated', 3, /(not (financial |investment |trading )advice|simulated|hypothetical)/i.test(text),
      'Simulated / not-advice label', 'State near the results: "Simulated historical results, not investment advice."'],
    ['fees', 2, /\b(fees?|commissions?|transaction costs?)\b/i.test(text),
      'Fees stated', 'State the fee or commission assumed per trade (say "0" if none).'],
    ['slippage', 2, /slippage|market impact/i.test(text),
      'Slippage stated', 'State the slippage assumption per side, in basis points.'],
    ['date-range', 2, RANGE.test(text),
      'Test date range', 'Give the exact start and end dates of the data tested.'],
    ['out-of-sample', 3, OOS.test(text) && !NO_OOS.test(text),
      'Out-of-sample period', 'Name a period that was not used to pick the rules (dates and results), or say plainly that there is none.'],
    ['buy-and-hold', 2, /buy[- ](and|&)[- ]hold/i.test(text),
      'Buy-and-hold comparison', 'Show buy and hold of the same asset over the same dates and costs.'],
    ['drawdown', 2, /draw-?down/i.test(text) && (besideEachOther.test(text) || rows.some((r) => besideEachOther.test(r))),
      'Drawdown beside return', 'Put max drawdown in the same table or block as each return figure.'],
    ['research-author', 1, hasAuthor && hasDate,
      'Author and update date', 'Name the author and show a published / last-updated date (and add them to the JSON-LD).'],
  ].map(([id, weight, ok, title, fix]) => ({
    id, area: 'trading', weight, status: ok ? 'pass' : 'fail', title,
    detail: ok ? 'Found in the page text.' : 'Not found in the page text.', fix: ok ? '' : fix,
  }));
}
