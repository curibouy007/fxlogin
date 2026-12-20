// Indicators and price-action structure detectors for trader-tick.
export type Candle = { o: number; h: number; l: number; c: number; t?: number }; // t = epoch seconds (candle open)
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
  if (body(c) / rng(c) > 0.9) out.push(up(c) ? "bullish marubozu (strong continuation)" : "bearish marubozu (strong continuation)");
  if (a.h > b.h && a.l < b.l && dn(a) && up(c) && c.c > a.o) out.push("three inside up (bullish reversal)");
  if (a.h > b.h && a.l < b.l && up(a) && dn(c) && c.c < a.o) out.push("three inside down (bearish reversal)");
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
  // CRT TBS ebook: C1 should be a big-bodied candle with small wicks; skip if price already sits near the 50% (poor room).
  const rng = Math.max(1e-12, c1.h - c1.l), mid = (c1.h + c1.l) / 2, price = cs.at(-1)!.c;
  const bodyRatio = Math.round((Math.abs(c1.c - c1.o) / rng) * 100) / 100;
  const roomTo50 = Math.round((Math.abs(price - mid) / rng) * 100) / 100;
  return {
    c1_high: r6(c1.h), c1_mid_50: r6(mid), c1_low: r6(c1.l), signal,
    c1_body_ratio: bodyRatio, c1_quality: bodyRatio >= 0.6 ? "strong (big body, small wicks)" : "weak C1",
    room_to_50pct: roomTo50, room: roomTo50 < 0.15 ? "price already near 50%: poor reward, skip" : "ok",
  };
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

// ---------- Batch 3: CRT TBS, candlestick bible, SLP, Lowkey, trendlines, Babypips ----------

// TBS (CRT TBS ebook): a completed candle CLOSES its body beyond an old swing high/low (formed 2-6 candles earlier = A+),
// then a later completed candle closes back on the other side. Model #1 confirmation: a later close beyond the TBS candle's opposite extreme.
export function tbs(cs: Candle[]) {
  const done = cs.slice(0, -1); // completed candles only
  if (done.length < 12) return "none";
  const sw = swings(done);
  for (let i = done.length - 1; i >= Math.max(3, done.length - 5); i--) {
    const c = done[i], prev = done[i - 1];
    for (const s of sw.filter((x) => x.i < i - 1).slice(-6)) {
      const gap = i - s.i, aplus = gap >= 2 && gap <= 6 ? " (A+: level 2-6 candles old)" : "";
      if (s.kind === "H" && c.c > s.p && prev.c <= s.p) {
        const back = done.slice(i + 1).some((x) => x.c < s.p);
        if (!back) continue;
        const model1 = done.slice(i + 1).some((x) => x.c < c.l);
        return `bearish TBS: body closed above old high ${r6(s.p)} then closed back below${aplus}; Model #1 sell confirmation ${model1 ? "CONFIRMED (close below TBS candle low)" : "pending"}`;
      }
      if (s.kind === "L" && c.c < s.p && prev.c >= s.p) {
        const back = done.slice(i + 1).some((x) => x.c > s.p);
        if (!back) continue;
        const model1 = done.slice(i + 1).some((x) => x.c > c.h);
        return `bullish TBS: body closed below old low ${r6(s.p)} then closed back above${aplus}; Model #1 buy confirmation ${model1 ? "CONFIRMED (close above TBS candle high)" : "pending"}`;
      }
    }
  }
  return "none";
}

// Inside bar and inside-bar false breakout (Candlestick Trading Bible): mother bar, inside bar, then a candle pokes out of the
// mother/inside range but CLOSES back inside the mother bar -> trade the opposite way.
export function insideBarSetups(cs: Candle[]) {
  const done = cs.slice(0, -1);
  if (done.length < 4) return "none";
  for (let k = done.length - 1; k >= done.length - 3 && k >= 2; k--) {
    const m = done[k - 2], ib = done[k - 1], b = done[k];
    if (!(ib.h <= m.h && ib.l >= m.l)) continue;
    const insideMother = b.c < m.h && b.c > m.l;
    if (b.h > ib.h && insideMother && b.l >= ib.l) return `bearish inside-bar FALSE BREAKOUT (broke up, closed back inside mother bar ${r6(m.l)}-${r6(m.h)})`;
    if (b.l < ib.l && insideMother && b.h <= ib.h) return `bullish inside-bar FALSE BREAKOUT (broke down, closed back inside mother bar ${r6(m.l)}-${r6(m.h)})`;
    if (b.c > m.h) return "inside bar broke UP and closed above mother bar (continuation up)";
    if (b.c < m.l) return "inside bar broke DOWN and closed below mother bar (continuation down)";
  }
  const m = done.at(-2)!, ib = done.at(-1)!;
  if (ib.h <= m.h && ib.l >= m.l) return `inside bar forming (mother ${r6(m.l)}-${r6(m.h)}): wait for breakout or false breakout`;
  return "none";
}

// Lowkey "Type 1 engulfing" liquidity area: two same-colour candles, the second wicks through the first's range and closes beyond it.
export function type1Engulfing(cs: Candle[]) {
  const done = cs.slice(0, -1);
  for (let i = done.length - 1; i >= Math.max(1, done.length - 20); i--) {
    const a = done[i - 1], b = done[i];
    if (a.c < a.o && b.c < b.o && b.h > a.h && b.c < a.l) return { dir: "bearish", zone_high: r6(b.h), zone_low: r6(Math.min(a.o, a.c)), candles_ago: cs.length - 1 - i };
    if (a.c > a.o && b.c > b.o && b.l < a.l && b.c > a.h) return { dir: "bullish", zone_high: r6(Math.max(a.o, a.c)), zone_low: r6(b.l), candles_ago: cs.length - 1 - i };
  }
  return null;
}

// Dynamic levels (Bible: 8 and 21 SMA), Bollinger false breakout, choppiness, trendline from the last two swings.
export function dynamicLevels(cs: Candle[]) {
  const cl = cs.map((c) => c.c), last = cs.at(-1)!, prevDone = cs.at(-2)!;
  const s8 = sma(cl, 8), s21 = sma(cl, 21), a = atr(cs) || 0;
  const near = (lv: number | null) => lv != null && a > 0 && Math.min(Math.abs(last.l - lv), Math.abs(last.h - lv), Math.abs(last.c - lv)) < 0.3 * a;
  const bb = bollinger(cl.slice(0, -1));
  let bbFalse = "none";
  if (bb && prevDone.h > bb.upper! && prevDone.c < bb.upper!) bbFalse = "wick above upper band, closed back inside (bearish false breakout)";
  else if (bb && prevDone.l < bb.lower! && prevDone.c > bb.lower!) bbFalse = "wick below lower band, closed back inside (bullish false breakout)";
  // Kaufman efficiency ratio over 20 candles: low = choppy, high = clean trend.
  const n = Math.min(20, cl.length - 1);
  let path = 0;
  for (let i = cl.length - n; i < cl.length; i++) path += Math.abs(cl[i] - cl[i - 1]);
  const er = path > 0 ? Math.abs(cl.at(-1)! - cl.at(-1 - n)!) / path : 0;
  // Trendline through the last two swing lows (uptrend support) or highs (downtrend resistance).
  const sw = swings(cs), L = sw.filter((s) => s.kind === "L").slice(-2), H = sw.filter((s) => s.kind === "H").slice(-2);
  const line = (p: Swing[]) => p.length === 2 ? p[0].p + (p[1].p - p[0].p) * ((cs.length - 1 - p[0].i) / (p[1].i - p[0].i)) : null;
  const upTl = L.length === 2 && L[1].p > L[0].p ? line(L) : null, dnTl = H.length === 2 && H[1].p < H[0].p ? line(H) : null;
  return {
    sma8: r6(s8), sma21: r6(s21), touching_sma21: near(s21), touching_sma8: near(s8),
    bollinger_false_breakout: bbFalse,
    efficiency_ratio: Math.round(er * 100) / 100,
    choppiness: er < 0.2 ? "CHOPPY (stay away)" : er > 0.45 ? "clean directional move" : "normal",
    rising_trendline: upTl == null ? null : { value_now: r6(upTl), price: last.c > upTl ? "above" : "BROKEN below", touching: near(upTl) },
    falling_trendline: dnTl == null ? null : { value_now: r6(dnTl), price: last.c < dnTl ? "below" : "BROKEN above", touching: near(dnTl) },
  };
}

// RSI series and regular/hidden divergence (Babypips divergence cheat sheet).
function rsiSeries(cl: number[], n = 14): (number | null)[] {
  return cl.map((_, i) => (i >= n ? rsi(cl.slice(0, i + 1), n) : null));
}
export function rsiDivergence(cs: Candle[]) {
  const r = rsiSeries(cs.map((c) => c.c));
  const sw = swings(cs);
  const H = sw.filter((s) => s.kind === "H" && r[s.i] != null).slice(-2), L = sw.filter((s) => s.kind === "L" && r[s.i] != null).slice(-2);
  const out: string[] = [];
  if (H.length === 2) {
    if (H[1].p > H[0].p && r[H[1].i]! < r[H[0].i]!) out.push("regular bearish (price HH, RSI LH): reversal warning");
    if (H[1].p < H[0].p && r[H[1].i]! > r[H[0].i]!) out.push("hidden bearish (price LH, RSI HH): downtrend continuation, sell the rally");
  }
  if (L.length === 2) {
    if (L[1].p < L[0].p && r[L[1].i]! > r[L[0].i]!) out.push("regular bullish (price LL, RSI HL): reversal warning");
    if (L[1].p > L[0].p && r[L[1].i]! < r[L[0].i]!) out.push("hidden bullish (price HL, RSI LL): uptrend continuation, buy the dip");
  }
  return out;
}

// Breaker blocks (SLP / SMC): an order block that price later CLOSED through; it flips role.
export function breakerBlocks(cs: Candle[]) {
  return orderBlocks(cs).map((ob) => {
    const i = cs.length - 1 - ob.candles_ago, later = cs.slice(i + 4);
    const failed = ob.dir === "bullish" ? later.some((x) => x.c < ob.low) : later.some((x) => x.c > ob.high);
    return failed ? { ...ob, breaker: ob.dir === "bullish" ? "failed bullish OB -> bearish breaker (resistance)" : "failed bearish OB -> bullish breaker (support)" } : null;
  }).filter(Boolean);
}

// Daily pivot points from the previous completed daily candle (Babypips).
export function pivots(daily: Candle[]) {
  if (daily.length < 2) return null;
  const d = daily.at(-2)!, pp = (d.h + d.l + d.c) / 3;
  return { pp: r6(pp), r1: r6(2 * pp - d.l), s1: r6(2 * pp - d.h), r2: r6(pp + (d.h - d.l)), s2: r6(pp - (d.h - d.l)) };
}

// Forex session from UTC time (Babypips market hours): overlaps are busiest; Friday afternoon / Sunday are poor.
export function sessionInfo(now = new Date()) {
  const h = now.getUTCHours(), day = now.getUTCDay();
  const s: string[] = [];
  if (h >= 0 && h < 9) s.push("Tokyo");
  if (h >= 7 && h < 16) s.push("London");
  if (h >= 12 && h < 21) s.push("New York");
  if (h >= 21 || h < 1) s.push("Sydney");
  let quality = s.length >= 2 && s.includes("London") ? "BEST (London/NY or Tokyo/London overlap)" : s.includes("London") || s.includes("New York") ? "good" : "quiet";
  if (day === 5 && h >= 17) quality = "poor (Friday afternoon)";
  if (day === 0) quality = "poor (Sunday open)";
  if (day === 1 && h < 12) quality += " | Monday morning: often consolidation/manipulation (Alchemist: avoid Monday trades)";
  // ICT kill zones in New York time: London 02:00-05:00, NY AM 07:00-10:00 (incl. 08:30 news open).
  const nyH = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(now));
  const killzone = nyH >= 2 && nyH < 5 ? "London kill zone" : nyH >= 7 && nyH < 10 ? "New York AM kill zone" : nyH >= 19 || nyH < 0 ? "Asian range forming" : "outside kill zones";
  return { sessions: s, quality, ict_killzone: killzone };
}

// ---------- Batch 4: ICT handbook + Alchemist (MSNR) ----------
const nyParts = (t: number) => {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23" })
    .formatToParts(new Date(t * 1000));
  const g = (k: string) => p.find((x) => x.type === k)?.value ?? "";
  return { day: `${g("year")}-${g("month")}-${g("day")}`, hour: Number(g("hour")) };
};

// ICT: New York midnight open (premium above / discount below), Asian range (19:00-00:00 NY) and whether it was swept and reclaimed (Judas swing).
export function ictSessions(m15: Candle[]) {
  const withT = m15.filter((c) => c.t != null);
  if (withT.length < 40) return null;
  const last = withT.at(-1)!, today = nyParts(last.t!).day;
  const todays = withT.filter((c) => nyParts(c.t!).day === today);
  const midnight = todays.find((c) => nyParts(c.t!).hour === 0);
  // Asian range: from 19:00 NY the previous evening up to midnight.
  const asia = withT.filter((c) => { const p = nyParts(c.t!); return p.day !== today && p.hour >= 19; }).slice(-20);
  const out: Record<string, unknown> = {};
  if (midnight) {
    out.ny_midnight_open = r6(midnight.o);
    out.price_vs_midnight_open = last.c > midnight.o ? "premium (above) - favour sells in a bearish bias" : "discount (below) - favour buys in a bullish bias";
  }
  if (asia.length >= 8) {
    const ah = Math.max(...asia.map((c) => c.h)), al = Math.min(...asia.map((c) => c.l));
    const after = todays;
    const sweptH = after.some((c) => c.h > ah), sweptL = after.some((c) => c.l < al);
    const inside = last.c < ah && last.c > al;
    let sig = "no sweep yet";
    if (sweptH && !sweptL) sig = inside ? "Asian HIGH swept then back inside: Judas swing up -> bearish, target Asian low" : "Asian high broken, holding above";
    else if (sweptL && !sweptH) sig = inside ? "Asian LOW swept then back inside: Judas swing down -> bullish, target Asian high" : "Asian low broken, holding below";
    else if (sweptH && sweptL) sig = "both sides of Asian range taken";
    out.asian_range = { high: r6(ah), low: r6(al), signal: sig };
  }
  // Previous day's range: premium/discount relative to its 50% equilibrium.
  const prevDay = withT.filter((c) => nyParts(c.t!).day !== today);
  if (prevDay.length >= 20) {
    const ph = Math.max(...prevDay.slice(-96).map((c) => c.h)), pl = Math.min(...prevDay.slice(-96).map((c) => c.l)), eq = (ph + pl) / 2;
    out.previous_day = { high: r6(ph), low: r6(pl), equilibrium: r6(eq), price_zone: last.c > eq ? "premium" : "discount" };
  }
  return out;
}

// Alchemist / MSNR: A levels (bullish close followed by bearish close = line-chart peak) and V levels (troughs),
// "fresh" if no later wick has touched them. Plus Quasimodo (QM) reversal pattern.
export function msnr(cs: Candle[]) {
  const done = cs.slice(0, -1), price = cs.at(-1)!.c, a = atr(cs) || 0;
  const A: { p: number; fresh: boolean }[] = [], V: { p: number; fresh: boolean }[] = [];
  for (let i = 1; i < done.length - 1; i++) {
    const p = done[i - 1], c = done[i], n = done[i + 1];
    const later = done.slice(i + 2);
    if (c.c > c.o && n.c < n.o && c.c >= p.c) A.push({ p: c.c, fresh: !later.some((x) => x.h >= c.c) });
    if (c.c < c.o && n.c > n.o && c.c <= p.c) V.push({ p: c.c, fresh: !later.some((x) => x.l <= c.c) });
  }
  const above = A.filter((x) => x.p > price).sort((x, y) => x.p - y.p)[0];
  const below = V.filter((x) => x.p < price).sort((x, y) => y.p - x.p)[0];
  // QM: bearish = H, L, HH, then a lower low breaking L; level to sell = the first H (left shoulder). Mirror for bullish.
  const sw = swings(cs);
  let qm = "none";
  const last4 = sw.slice(-4);
  if (last4.length === 4) {
    const [s1, s2, s3, s4] = last4;
    if (s1.kind === "H" && s2.kind === "L" && s3.kind === "H" && s4.kind === "L" && s3.p > s1.p && s4.p < s2.p)
      qm = `bearish Quasimodo: sell zone at left shoulder ~${r6(s1.p)}${a && Math.abs(price - s1.p) < 0.5 * a ? " (price AT the zone)" : ""}`;
    if (s1.kind === "L" && s2.kind === "H" && s3.kind === "L" && s4.kind === "H" && s3.p < s1.p && s4.p > s2.p)
      qm = `bullish Quasimodo: buy zone at left shoulder ~${r6(s1.p)}${a && Math.abs(price - s1.p) < 0.5 * a ? " (price AT the zone)" : ""}`;
  }
  return {
    nearest_A_resistance: above ? { level: r6(above.p), fresh: above.fresh } : null,
    nearest_V_support: below ? { level: r6(below.p), fresh: below.fresh } : null,
    quasimodo: qm,
  };
}

// ICT algorithmic order flow: bullish when up-close candles keep getting broken through and down-close candles hold as support.
export function orderFlow(cs: Candle[]) {
  const d = cs.slice(-13, -1);
  if (d.length < 8) return "n/a";
  let bull = 0, bear = 0;
  for (let i = 0; i < d.length - 2; i++) {
    const c = d[i], later = d.slice(i + 1, i + 4);
    if (c.c > c.o && later.some((x) => x.c > c.h)) bull++;        // up-close candle pierced upward
    if (c.c < c.o && later.every((x) => x.c > c.l)) bull++;       // down-close candle supported price
    if (c.c < c.o && later.some((x) => x.c < c.l)) bear++;
    if (c.c > c.o && later.every((x) => x.c < c.h)) bear++;
  }
  return bull > bear * 1.5 ? "bullish order flow" : bear > bull * 1.5 ? "bearish order flow" : "mixed order flow";
}

// How many timeframes agree on direction (Lowkey: trade only when at least two timeframes speak the same language).
export function alignment(views: Record<string, ReturnType<typeof marketStructure> | null>) {
  const bull: string[] = [], bear: string[] = [];
  for (const [tf, v] of Object.entries(views)) {
    if (!v) continue;
    if (v.trend.startsWith("bullish")) bull.push(tf); else if (v.trend.startsWith("bearish")) bear.push(tf);
  }
  return { bullish: bull, bearish: bear, verdict: bull.length >= 2 && !bear.length ? "aligned bullish" : bear.length >= 2 && !bull.length ? "aligned bearish" : "mixed / not aligned" };
}

export function timeframeView(cs: Candle[], ohlcCount: number) {
  if (!cs.length) return null;
  return {
    last_close: cs.at(-1)!.c,
    structure: marketStructure(cs),
    structure_sequence: structureSequence(cs),
    tbs: tbs(cs),
    msnr: msnr(cs),
    order_flow: orderFlow(cs),
    inside_bar: insideBarSetups(cs),
    type1_engulfing_zone: type1Engulfing(cs),
    dynamic_levels: dynamicLevels(cs),
    rsi_divergence: rsiDivergence(cs),
    breaker_blocks: breakerBlocks(cs),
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

