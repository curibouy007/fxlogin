// Indicators and price-action structure detectors for trader-tick.
export type Candle = { o: number; h: number; l: number; c: number };
export const round2 = (x: number) => Math.round(x * 100) / 100;
export const r6 = (x: number | null) => (x == null ? null : Math.round(x * 1e6) / 1e6);
export function sma(v: number[], n: number) {
  return v.length >= n ? v.slice(-n).reduce((a, b) => a + b, 0) / n : null;
}
export function ema(v: number[], n: number) {
  if (v.length < n) return null;
  const k = 2 / (n + 1);
  let e = v.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < v.length; i++) e = v[i] * k + e * (1 - k);
  return e;
}
export function rsi(v: number[], n = 14) {
  if (v.length <= n) return null;
  let g = 0, l = 0;
  for (let i = v.length - n; i < v.length; i++) {
    const d = v[i] - v[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
export function atr(cs: Candle[], n = 14) {
  if (cs.length <= n) return null;
  let s = 0;
  for (let i = cs.length - n; i < cs.length; i++) {
    const c = cs[i], p = cs[i - 1];
    s += Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
  }
  return s / n;
}
export function bollinger(v: number[], n = 20) {
  if (v.length < n) return null;
  const s = v.slice(-n), m = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - m) ** 2, 0) / n);
  return { upper: r6(m + 2 * sd), lower: r6(m - 2 * sd), width_pct: r6((4 * sd / m) * 100) };
}
export function summary(cs: Candle[]) {
  const cl = cs.map((c) => c.c);
  const e12 = ema(cl, 12), e26 = ema(cl, 26);
  const recent = cs.slice(-50);
  return {
    last_price: cl.at(-1), sma20: r6(sma(cl, 20)), sma50: r6(sma(cl, 50)),
    rsi14: r6(rsi(cl)), atr14: r6(atr(cs)),
    macd: e12 != null && e26 != null ? r6(e12 - e26) : null,
    bollinger20: bollinger(cl),
    high_50: Math.max(...recent.map((c) => c.h)), low_50: Math.min(...recent.map((c) => c.l)),
    change_last_12_candles_pct: cl.length > 13 ? r6((cl.at(-1)! / cl.at(-13)! - 1) * 100) : null,
    last_30_candles_ohlc: cs.slice(-30).map((c) => [c.o, c.h, c.l, c.c]),
  };
}

// ---------- Price-action structure (CRT, SMC, Sniper, candlestick patterns) ----------
export type Swing = { i: number; p: number; kind: "H" | "L" };
export function swings(cs: Candle[], k = 2): Swing[] {
  const out: Swing[] = [];
  for (let i = k; i < cs.length - k; i++) {
    let hi = true, lo = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (cs[j].h >= cs[i].h) hi = false;
      if (cs[j].l <= cs[i].l) lo = false;
    }
    if (hi) out.push({ i, p: cs[i].h, kind: "H" });
    if (lo) out.push({ i, p: cs[i].l, kind: "L" });
  }
  return out;
}

// Market structure: trend from swing sequence, last break of structure / change of character.
export function marketStructure(cs: Candle[]) {
  const sw = swings(cs);
  const H = sw.filter((s) => s.kind === "H"), L = sw.filter((s) => s.kind === "L");
  let trend = "ranging";
  if (H.length >= 2 && L.length >= 2) {
    const hh = H.at(-1)!.p > H.at(-2)!.p, hl = L.at(-1)!.p > L.at(-2)!.p;
    const lh = H.at(-1)!.p < H.at(-2)!.p, ll = L.at(-1)!.p < L.at(-2)!.p;
    if (hh && hl) trend = "bullish (higher highs + higher lows)";
    else if (lh && ll) trend = "bearish (lower highs + lower lows)";
  }
  // Walk candles; a close beyond the latest swing is BOS if it agrees with the running bias, CHoCH if it flips it.
  let bias: "bull" | "bear" | null = null;
  let lastEvent: { type: string; dir: string; level: number; candles_ago: number } | null = null;
  for (let i = 1; i < cs.length; i++) {
    const prevH = H.filter((s) => s.i + 2 < i).at(-1), prevL = L.filter((s) => s.i + 2 < i).at(-1);
    if (prevH && cs[i].c > prevH.p && cs[i - 1].c <= prevH.p) {
      lastEvent = { type: bias === "bear" ? "CHoCH" : "BOS", dir: "bullish", level: r6(prevH.p)!, candles_ago: cs.length - 1 - i };
      bias = "bull";
    } else if (prevL && cs[i].c < prevL.p && cs[i - 1].c >= prevL.p) {
      lastEvent = { type: bias === "bull" ? "CHoCH" : "BOS", dir: "bearish", level: r6(prevL.p)!, candles_ago: cs.length - 1 - i };
      bias = "bear";
    }
  }
  return {
    trend,
    last_structure_break: lastEvent,
    recent_swing_highs: H.slice(-3).map((s) => r6(s.p)),
    recent_swing_lows: L.slice(-3).map((s) => r6(s.p)),
  };
}

// Unfilled fair value gaps (3-candle imbalance) in the last 40 candles.
export function fairValueGaps(cs: Candle[]) {
  const out: { dir: string; top: number; bottom: number; candles_ago: number }[] = [];
  const start = Math.max(2, cs.length - 40);
  for (let i = start; i < cs.length; i++) {
    const a = cs[i - 2], c = cs[i];
    let g: { dir: string; top: number; bottom: number } | null = null;
    if (c.l > a.h) g = { dir: "bullish", top: c.l, bottom: a.h };
    else if (c.h < a.l) g = { dir: "bearish", top: a.l, bottom: c.h };
    if (!g) continue;
    const later = cs.slice(i + 1);
    const filled = g.dir === "bullish" ? later.some((x) => x.l <= g!.bottom) : later.some((x) => x.h >= g!.top);
    if (!filled) out.push({ ...g, top: r6(g.top)!, bottom: r6(g.bottom)!, candles_ago: cs.length - 1 - i });
  }
  return out.slice(-3);
}

// Order blocks: last opposite candle before a move that broke structure (displacement > 1.5 ATR in 3 candles).
export function orderBlocks(cs: Candle[]) {
  const a = atr(cs) || 0, out: { dir: string; high: number; low: number; candles_ago: number; mitigated: boolean }[] = [];
  if (!a) return out;
  for (let i = Math.max(1, cs.length - 60); i < cs.length - 3; i++) {
    const move = cs[i + 3].c - cs[i].c;
    const bullOB = cs[i].c < cs[i].o && move > 1.5 * a;
    const bearOB = cs[i].c > cs[i].o && move < -1.5 * a;
    if (!bullOB && !bearOB) continue;
    const later = cs.slice(i + 4);
    const mitigated = bullOB ? later.some((x) => x.l <= cs[i].h) : later.some((x) => x.h >= cs[i].l);
    out.push({ dir: bullOB ? "bullish" : "bearish", high: r6(cs[i].h)!, low: r6(cs[i].l)!, candles_ago: cs.length - 1 - i, mitigated });
  }
  return out.slice(-3);
}

// Candle Range Theory: the previous completed candle is the range; did the newest candles purge one side and close back inside?
export function crt(cs: Candle[]) {
  if (cs.length < 8) return null;
  // Find the range candle: the most recent candle that the following candles stayed mostly inside (inside bars).
  let rIdx = cs.length - 2, inside = 0;
  for (let i = cs.length - 2; i >= Math.max(0, cs.length - 12); i--) {
    const after = cs.slice(i + 1, -1);
    const n = after.filter((x) => x.h <= cs[i].h && x.l >= cs[i].l).length;
    if (n > inside) { inside = n; rIdx = i; }
  }
  const R = cs[rIdx], mid = (R.h + R.l) / 2, after = cs.slice(rIdx + 1), last = cs.at(-1)!;
  const purgedHigh = after.some((x) => x.h > R.h), purgedLow = after.some((x) => x.l < R.l);
  const closedInside = last.c < R.h && last.c > R.l;
  let signal = "none";
  if (purgedHigh && !purgedLow && closedInside) signal = "high purged and closed back inside: bearish draw to 50% then range low";
  else if (purgedLow && !purgedHigh && closedInside) signal = "low purged and closed back inside: bullish draw to 50% then range high";
  else if (last.c > R.h) signal = "closed above range (expansion up, no purge-reversal)";
  else if (last.c < R.l) signal = "closed below range (expansion down, no purge-reversal)";
  return { range_high: r6(R.h), range_mid_50: r6(mid), range_low: r6(R.l), inside_bars: inside, range_candles_ago: cs.length - 1 - rIdx, signal };
}

// M (double top) / W (double bottom) on the last two swings of the same kind, within 0.3 ATR.
export function mwPattern(cs: Candle[]) {
  const sw = swings(cs), a = atr(cs) || 0;
  const H = sw.filter((s) => s.kind === "H").slice(-2), L = sw.filter((s) => s.kind === "L").slice(-2);
  const out: string[] = [];
  if (a && H.length === 2 && Math.abs(H[0].p - H[1].p) < 0.3 * a && cs.length - 1 - H[1].i <= 12) out.push(`M pattern (double top ~${r6(H[1].p)})`);
  if (a && L.length === 2 && Math.abs(L[0].p - L[1].p) < 0.3 * a && cs.length - 1 - L[1].i <= 12) out.push(`W pattern (double bottom ~${r6(L[1].p)})`);
  return out;
}

// Classic candlestick patterns on the last 3 completed candles.
export function candlePatterns(cs: Candle[]) {
  if (cs.length < 4) return [];
  const [a, b, c] = cs.slice(-3);
  const body = (x: Candle) => Math.abs(x.c - x.o), rng = (x: Candle) => Math.max(1e-12, x.h - x.l);
  const up = (x: Candle) => x.c > x.o, dn = (x: Candle) => x.c < x.o;
  const upper = (x: Candle) => x.h - Math.max(x.o, x.c), lower = (x: Candle) => Math.min(x.o, x.c) - x.l;
  const out: string[] = [];
  if (body(c) / rng(c) < 0.1) out.push("doji (indecision)");
  if (lower(c) > 2 * body(c) && upper(c) < body(c) + 0.1 * rng(c)) out.push("hammer / bullish pin bar");
  if (upper(c) > 2 * body(c) && lower(c) < body(c) + 0.1 * rng(c)) out.push("shooting star / bearish pin bar");
  if (dn(b) && up(c) && c.c >= b.o && c.o <= b.c) out.push("bullish engulfing");
  if (up(b) && dn(c) && c.c <= b.o && c.o >= b.c) out.push("bearish engulfing");
  if (dn(b) && up(c) && c.o < b.c && c.c > (b.o + b.c) / 2 && c.c < b.o) out.push("piercing line");
  if (up(b) && dn(c) && c.o > b.c && c.c < (b.o + b.c) / 2 && c.c > b.o) out.push("dark cloud cover");
  if (dn(a) && body(b) < body(a) * 0.4 && up(c) && c.c > (a.o + a.c) / 2) out.push("morning star");
  if (up(a) && body(b) < body(a) * 0.4 && dn(c) && c.c < (a.o + a.c) / 2) out.push("evening star");
  if (up(a) && up(b) && up(c) && b.c > a.c && c.c > b.c) out.push("three white soldiers");
  if (dn(a) && dn(b) && dn(c) && b.c < a.c && c.c < b.c) out.push("three black crows");
  if (b.h > c.h && b.l < c.l) out.push(dn(b) && up(c) ? "bullish harami" : up(b) && dn(c) ? "bearish harami" : "inside bar");
  if (Math.abs(b.l - c.l) < 0.05 * rng(c) && dn(b) && up(c)) out.push("tweezer bottom");
  if (Math.abs(b.h - c.h) < 0.05 * rng(c) && up(b) && dn(c)) out.push("tweezer top");
  return out;
}

export function ema47State(cs: Candle[]) {
  const cl = cs.map((c) => c.c), e = ema(cl, 47);
  if (e == null) return null;
  const last = cs.at(-1)!, prev = cs.at(-2)!, ePrev = ema(cl.slice(0, -1), 47)!;
  let cross = "none";
  if (prev.c >= ePrev && last.c < e && last.c < last.o) cross = "red candle just closed BELOW 47 EMA";
  else if (prev.c <= ePrev && last.c > e && last.c > last.o) cross = "green candle just closed ABOVE 47 EMA";
  return { ema47: r6(e), price_vs_ema47: last.c > e ? "above" : "below", cross };
}

// EMA as a full series (null until enough data).
export function emaSeries(v: number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(v.length).fill(null);
  if (v.length < n) return out;
  const k = 2 / (n + 1);
  let e = v.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = e;
  for (let i = n; i < v.length; i++) { e = v[i] * k + e * (1 - k); out[i] = e; }
  return out;
}

// MACD histogram (12,26,9): slope tick and divergences against price swings (Killer Patterns).
export function macdHistogram(cs: Candle[]) {
  const cl = cs.map((c) => c.c);
  const e12 = emaSeries(cl, 12), e26 = emaSeries(cl, 26);
  const macd = cl.map((_, i) => (e12[i] != null && e26[i] != null ? e12[i]! - e26[i]! : null));
  const firstIdx = macd.findIndex((x) => x != null);
  if (firstIdx < 0 || cl.length - firstIdx < 12) return null;
  const sig = emaSeries(macd.slice(firstIdx) as number[], 9);
  const hist: (number | null)[] = macd.map((m, i) => (i >= firstIdx && sig[i - firstIdx] != null ? m! - sig[i - firstIdx]! : null));
  const h0 = hist.at(-1), h1 = hist.at(-2), h2 = hist.at(-3);
  if (h0 == null || h1 == null || h2 == null) return null;
  let tick = "flat";
  if (h1 <= h2 && h0 > h1) tick = h0 < 0 ? "ticked UP from below zero (bears tiring: buy signal)" : "ticked up";
  else if (h1 >= h2 && h0 < h1) tick = h0 > 0 ? "ticked DOWN from above zero (bulls tiring: sell signal)" : "ticked down";
  else if (h0 > h1) tick = "rising"; else if (h0 < h1) tick = "falling";
  // Divergence: compare last two price swings with the histogram at those swings.
  const sw = swings(cs);
  const H = sw.filter((s) => s.kind === "H" && hist[s.i] != null).slice(-3);
  const L = sw.filter((s) => s.kind === "L" && hist[s.i] != null).slice(-3);
  let divergence = "none";
  if (H.length >= 2) {
    const [a, b] = H.slice(-2);
    if (b.p > a.p && hist[b.i]! < hist[a.i]!) divergence = "bearish (price higher high, histogram lower top)";
    if (H.length === 3 && H[2].p > H[1].p && H[1].p > H[0].p && hist[H[2].i]! < hist[H[1].i]! && hist[H[1].i]! < hist[H[0].i]!) divergence = "TRIPLE bearish (strongest)";
  }
  if (L.length >= 2 && divergence === "none") {
    const [a, b] = L.slice(-2);
    if (b.p < a.p && hist[b.i]! > hist[a.i]!) divergence = "bullish (price lower low, histogram higher bottom)";
    if (L.length === 3 && L[2].p < L[1].p && L[1].p < L[0].p && hist[L[2].i]! > hist[L[1].i]! && hist[L[1].i]! > hist[L[0].i]!) divergence = "TRIPLE bullish (strongest)";
  }
  return { histogram: r6(h0), side: h0 > 0 ? "above zero" : "below zero", tick, divergence };
}

// Strict 3-candle CRT (FXUpdates): C1 = range, C2 sweeps one side and CLOSES back inside C1, C3 (current) = trade.
export function crt3(cs: Candle[]) {
  if (cs.length < 3) return null;
  const c1 = cs.at(-3)!, c2 = cs.at(-2)!;
  const insideClose = c2.c < c1.h && c2.c > c1.l;
  const sweptHigh = c2.h > c1.h, sweptLow = c2.l < c1.l;
  let signal = "no valid CRT (no CRT, no trade)";
  if (insideClose && sweptHigh && !sweptLow) signal = "VALID bearish CRT: C2 swept C1 high and closed inside; target C1 50% then C1 low";
  else if (insideClose && sweptLow && !sweptHigh) signal = "VALID bullish CRT: C2 swept C1 low and closed inside; target C1 50% then C1 high";
  return { c1_high: r6(c1.h), c1_mid_50: r6((c1.h + c1.l) / 2), c1_low: r6(c1.l), signal };
}

// Turtle Soup: the last completed candle ran an old swing high/low and closed back on the other side (false breakout).
export function turtleSoup(cs: Candle[]) {
  if (cs.length < 10) return "none";
  const c = cs.at(-2)!;
  const sw = swings(cs.slice(0, -2));
  const oldH = sw.filter((s) => s.kind === "H").at(-1), oldL = sw.filter((s) => s.kind === "L").at(-1);
  if (oldH && c.h > oldH.p && c.c < oldH.p) return `bearish turtle soup: swept old high ${r6(oldH.p)} and closed back below`;
  if (oldL && c.l < oldL.p && c.c > oldL.p) return `bullish turtle soup: swept old low ${r6(oldL.p)} and closed back above`;
  return "none";
}

// Last two structure breaks, so a CHoCH followed by a BOS in the same direction (double confirmation) is visible.
export function structureSequence(cs: Candle[]) {
  const sw = swings(cs);
  const H = sw.filter((s) => s.kind === "H"), L = sw.filter((s) => s.kind === "L");
  let bias: "bull" | "bear" | null = null;
  const ev: { type: string; dir: string; candles_ago: number }[] = [];
  for (let i = 1; i < cs.length; i++) {
    const prevH = H.filter((s) => s.i + 2 < i).at(-1), prevL = L.filter((s) => s.i + 2 < i).at(-1);
    if (prevH && cs[i].c > prevH.p && cs[i - 1].c <= prevH.p) { ev.push({ type: bias === "bear" ? "CHoCH" : "BOS", dir: "bullish", candles_ago: cs.length - 1 - i }); bias = "bull"; }
    else if (prevL && cs[i].c < prevL.p && cs[i - 1].c >= prevL.p) { ev.push({ type: bias === "bull" ? "CHoCH" : "BOS", dir: "bearish", candles_ago: cs.length - 1 - i }); bias = "bear"; }
  }
  const last2 = ev.slice(-2);
  const confirmed = last2.length === 2 && last2[0].type === "CHoCH" && last2[1].type === "BOS" && last2[0].dir === last2[1].dir
    ? `${last2[1].dir} double confirmation (CHoCH then BOS), ${last2[1].candles_ago} candles ago` : "none";
  return { last_two_breaks: last2, choch_then_bos: confirmed };
}

// Fibonacci retracement of the latest swing leg: where is price inside it? (50-61.8% = entry zone).
export function fibonacci(cs: Candle[]) {
  const sw = swings(cs);
  const h = sw.filter((s) => s.kind === "H").at(-1), l = sw.filter((s) => s.kind === "L").at(-1);
  if (!h || !l || h.p <= l.p) return null;
  const price = cs.at(-1)!.c, legUp = l.i < h.i;
  const retr = legUp ? (h.p - price) / (h.p - l.p) : (price - l.p) / (h.p - l.p);
  const pct = Math.round(retr * 1000) / 10;
  const zone = pct >= 50 && pct <= 61.8 ? "INSIDE 50-61.8% entry zone" : pct > 100 ? "leg fully retraced (structure broken)" : pct < 0 ? "beyond the leg extreme (new move)" : pct > 78.6 ? "beyond 78.6% (setup weakening)" : pct < 38.2 ? "shallow (<38.2%)" : "between levels";
  return { leg: legUp ? `up leg ${r6(l.p)} -> ${r6(h.p)}` : `down leg ${r6(h.p)} -> ${r6(l.p)}`, retracement_pct: pct, zone };
}

// Classic chart patterns from the last swings (Chart Patterns sheet): triple top/bottom, head & shoulders, triangles, wedges.
export function chartPatterns(cs: Candle[]) {
  const sw = swings(cs), a = atr(cs) || 0, out: string[] = [];
  if (!a) return out;
  const H = sw.filter((s) => s.kind === "H").slice(-3), L = sw.filter((s) => s.kind === "L").slice(-3);
  const near = (x: number, y: number, k: number) => Math.abs(x - y) < k * a;
  if (H.length === 3) {
    if (near(H[0].p, H[1].p, 0.4) && near(H[1].p, H[2].p, 0.4)) out.push("triple top");
    else if (H[1].p > H[0].p && H[1].p > H[2].p && near(H[0].p, H[2].p, 0.6)) out.push("head and shoulders (bearish)");
  }
  if (L.length === 3) {
    if (near(L[0].p, L[1].p, 0.4) && near(L[1].p, L[2].p, 0.4)) out.push("triple bottom");
    else if (L[1].p < L[0].p && L[1].p < L[2].p && near(L[0].p, L[2].p, 0.6)) out.push("inverse head and shoulders (bullish)");
  }
  if (H.length >= 2 && L.length >= 2) {
    const hs = H.at(-1)!.p - H.at(-2)!.p, ls = L.at(-1)!.p - L.at(-2)!.p, flat = 0.3 * a;
    if (Math.abs(hs) < flat && ls > flat) out.push("ascending triangle (bullish bias)");
    else if (Math.abs(ls) < flat && hs < -flat) out.push("descending triangle (bearish bias)");
    else if (hs < -flat && ls > flat) out.push("symmetrical triangle (breakout pending)");
    else if (hs > flat && ls > flat && ls > hs) out.push("rising wedge (bearish bias)");
    else if (hs < -flat && ls < -flat && ls > hs) out.push("falling wedge (bullish bias)");
  }
  return out;
}

// Market phase hint: compression (accumulation) vs expansion, from short vs long ATR.
export function marketPhase(cs: Candle[]) {
  const a10 = atr(cs, 10), a50 = atr(cs, 50);
  if (!a10 || !a50) return null;
  const r = a10 / a50;
  return r < 0.7 ? "compression / accumulation (be patient)" : r > 1.3 ? "expansion (strong move)" : "normal";
}

export function timeframeView(cs: Candle[], ohlcCount: number) {
  if (!cs.length) return null;
  return {
    last_close: cs.at(-1)!.c,
    structure: marketStructure(cs),
    structure_sequence: structureSequence(cs),
    phase: marketPhase(cs),
    fibonacci: fibonacci(cs),
    macd_histogram: macdHistogram(cs),
    ema47: ema47State(cs),
    crt: crt(cs),
    crt_3candle: crt3(cs),
    turtle_soup: turtleSoup(cs),
    chart_patterns: chartPatterns(cs),
    fair_value_gaps: fairValueGaps(cs),
    order_blocks: orderBlocks(cs),
    m_w_patterns: mwPattern(cs),
    candle_patterns: candlePatterns(cs),
    atr14: r6(atr(cs)),
    rsi14: r6(rsi(cs.map((c) => c.c))),
    [`last_${ohlcCount}_ohlc`]: cs.slice(-ohlcCount).map((c) => [c.o, c.h, c.l, c.c]),
  };
}

