// Claude Trader — one trading cycle. pg_cron calls this every 5 minutes.
import { createClient } from "jsr:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) || d;
const num = (k: string, d: number) => {
  const v = Deno.env.get(k);
  const n = v === undefined || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
};
const list = (k: string, d: string) => env(k, d).split(",").map((s) => s.trim()).filter(Boolean);
const CFG = {
  derivToken: env("DERIV_TOKEN"),
  derivAppId: env("DERIV_APP_ID"),
  claudeKey: env("ANTHROPIC_API_KEY"),
  model: env("CLAUDE_MODEL", "claude-haiku-5-5"),
  cronSecret: env("CRON_SECRET"),
  synthStakeFactor: num("SYNTH_STAKE_FACTOR", 0.5),
  scanTop: num("SCAN_TOP", 10),
  onlySymbols: list("ONLY_SYMBOLS", ""),
  candleSeconds: num("CANDLE_SECONDS", 300),
  riskPercent: num("RISK_PERCENT", 1),
  maxRiskPercent: num("MAX_RISK_PERCENT", 2),
  hardCapPercent: num("HARD_CAP_PERCENT", 5),
  maxStake: num("MAX_STAKE", 0),
  minStake: num("MIN_STAKE", 0.35),
  minConfidence: num("MIN_CONFIDENCE", 65),
  maxOpen: num("MAX_OPEN_TRADES", 3),
  lossLimitPercent: num("LOSS_LIMIT_PERCENT", 6),
  cooldownHours: num("COOLDOWN_HOURS", 3),
  maxCooldowns: num("MAX_COOLDOWNS_PER_DAY", 2),
  judgeAfter: num("STRATEGY_JUDGE_AFTER", 10),
  dropBelow: num("STRATEGY_DROP_BELOW", 45),
  boostAbove: num("STRATEGY_BOOST_ABOVE", 55),
  minDur: num("MIN_DURATION_MIN", 5),
  forexMinDur: num("FOREX_MIN_DURATION_MIN", 15),
  maxDur: num("MAX_DURATION_MIN", 60),
};

const sb = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"));

async function log(msg: string) {
  console.log(msg);
  await sb.from("log").insert({ msg });
}
async function getSetting<T>(k: string, d: T): Promise<T> {
  const { data } = await sb.from("settings").select("v").eq("k", k).maybeSingle();
  return (data?.v ?? d) as T;
}
async function setSetting(k: string, v: unknown) {
  await sb.from("settings").upsert({ k, v });
}
async function openTrades() {
  const { data } = await sb.from("trades").select("*").eq("status", "open").order("id");
  return data ?? [];
}
const nowIso = () => new Date().toISOString();
const utcDay = () => nowIso().slice(0, 10);

type Pending = { res: (m: any) => void; rej: (e: Error) => void };
class Socket {
  ws!: WebSocket;
  id = 0;
  waiting = new Map<number, Pending>();
  open(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(url);
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("Deriv WebSocket connection failed"));
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data));
        const w = this.waiting.get(m.req_id);
        if (!w) return;
        this.waiting.delete(m.req_id);
        if (m.error) w.rej(new Error(m.error.message || "Deriv error"));
        else w.res(m);
      };
      this.ws.onclose = () => {
        for (const w of this.waiting.values()) w.rej(new Error("Deriv connection closed"));
        this.waiting.clear();
      };
    });
  }
  call(req: Record<string, unknown>, timeoutMs = 20000): Promise<any> {
    const req_id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => {
        this.waiting.delete(req_id);
        rej(new Error("Deriv timeout"));
      }, timeoutMs);
      this.waiting.set(req_id, {
        res: (m) => { clearTimeout(t); res(m); },
        rej: (e) => { clearTimeout(t); rej(e); },
      });
      this.ws.send(JSON.stringify({ ...req, req_id }));
    });
  }
  close() {
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}

class Deriv {
  api = env("DERIV_API_BASE", "https://api.derivws.com");
  publicWs = env("DERIV_PUBLIC_WS", "wss://api.derivws.com/trading/v1/options/ws/public");
  trade = new Socket();
  market = new Socket();
  accountId = "";
  account: { loginid?: string; currency?: string; is_virtual?: boolean } = {};

  async rest(path: string, method = "GET") {
    const r = await fetch(this.api + path, {
      method,
      headers: { "Authorization": `Bearer ${CFG.derivToken}`, "Deriv-App-ID": CFG.derivAppId, "Content-Type": "application/json" },
    });
    const text = await r.text();
    let j: any = {};
    try { j = JSON.parse(text); } catch { /* not json */ }
    if (!r.ok) {
      const msg = j?.errors?.[0]?.message || j?.error?.message || j?.message || text.slice(0, 160);
      throw new Error(`Deriv ${method} ${path.split("/").slice(-1)[0] || path} ${r.status}: ${msg}`);
    }
    return j;
  }

  async accounts() {
    return ((await this.rest("/trading/v1/options/accounts")).data ?? []) as any[];
  }

  async connect() {
    const want = env("DERIV_ACCOUNT_TYPE", "demo");
    const list = await this.accounts();
    const acc = list.find((a) => a.account_type === want && a.status !== "inactive") ?? list.find((a) => a.account_type === want);
    if (!acc) throw new Error(`No ${want} Options account found on this Deriv login (found: ${list.map((a) => a.account_type).join(", ") || "none"})`);
    this.accountId = acc.account_id;
    this.account = { loginid: acc.account_id, currency: acc.currency || "USD", is_virtual: acc.account_type === "demo" };
    const otp = await this.rest(`/trading/v1/options/accounts/${encodeURIComponent(acc.account_id)}/otp`, "POST");
    const url = otp?.data?.url;
    if (!url) throw new Error("Deriv did not return a trading link");
    await this.trade.open(url);
    await this.market.open(this.publicWs);
  }

  async activeSymbols() {
    const r = await this.market.call({ active_symbols: "brief", contract_type: ["CALL", "PUT"] }, 30000);
    return ((r.active_symbols || []) as any[])
      .filter((a) => a.exchange_is_open !== 0 && !a.is_trading_suspended)
      .map((a) => ({ symbol: String(a.underlying_symbol || a.symbol), name: String(a.underlying_symbol_name || a.display_name || ""), market: String(a.market || "") }));
  }

  async balance(): Promise<number> {
    const acc = (await this.accounts()).find((a) => a.account_id === this.accountId);
    return Number(acc?.balance ?? 0);
  }
  async candles(symbol: string, granularity: number, count = 120) {
    const r = await this.market.call({ ticks_history: symbol, style: "candles", granularity, count, end: "latest" });
    return (r.candles || []).map((c: any) => ({ o: +c.open, h: +c.high, l: +c.low, c: +c.close }));
  }
  async buy(symbol: string, direction: string, stake: number, minutes: number): Promise<number> {
    const p = await this.trade.call({
      proposal: 1, amount: round2(stake), basis: "stake", contract_type: direction,
      currency: this.account.currency || "USD", duration: minutes, duration_unit: "m", underlying_symbol: symbol,
    });
    const b = await this.trade.call({ buy: p.proposal.id, price: round2(stake) });
    return Number(b.buy.contract_id);
  }
  async contract(id: number) {
    const c = (await this.trade.call({ proposal_open_contract: 1, contract_id: id })).proposal_open_contract;
    return { sold: !!c.is_sold, profit: Number(c.profit || 0) };
  }
  close() {
    this.trade.close();
    this.market.close();
  }
}

async function tgChat(token: string): Promise<string | null> {
  const fixed = env("TELEGRAM_CHAT_ID") || (await getSetting<string | null>("telegram_chat_id", null));
  if (fixed) return String(fixed);
  const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
  const j = await r.json();
  const u = (j.result || []).reverse().find((x: any) => x.message?.chat?.id);
  if (!u) return null;
  const chat = String(u.message.chat.id);
  await setSetting("telegram_chat_id", chat);
  await tgSend(token, chat, "✅ Claude Trader is connected. You'll get a message every time I open a trade, plus wins, losses and safety stops.");
  await log("Telegram alerts connected");
  return chat;
}
async function tgSend(token: string, chat: string, text: string) {
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text }),
  });
}
async function notify(text?: string) {
  const token = env("TELEGRAM_BOT_TOKEN");
  if (!token) return;
  try {
    const chat = await tgChat(token);
    if (chat && text) await tgSend(token, chat, text);
  } catch (e) {
    console.log("telegram failed", (e as Error).message);
  }
}

type Candle = { o: number; h: number; l: number; c: number };
const round2 = (x: number) => Math.round(x * 100) / 100;
const r6 = (x: number | null) => (x == null ? null : Math.round(x * 1e6) / 1e6);
function sma(v: number[], n: number) {
  return v.length >= n ? v.slice(-n).reduce((a, b) => a + b, 0) / n : null;
}
function ema(v: number[], n: number) {
  if (v.length < n) return null;
  const k = 2 / (n + 1);
  let e = v.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < v.length; i++) e = v[i] * k + e * (1 - k);
  return e;
}
function rsi(v: number[], n = 14) {
  if (v.length <= n) return null;
  let g = 0, l = 0;
  for (let i = v.length - n; i < v.length; i++) {
    const d = v[i] - v[i - 1];
    if (d > 0) g += d; else l -= d;
  }
  return l === 0 ? 100 : 100 - 100 / (1 + g / l);
}
function atr(cs: Candle[], n = 14) {
  if (cs.length <= n) return null;
  let s = 0;
  for (let i = cs.length - n; i < cs.length; i++) {
    const c = cs[i], p = cs[i - 1];
    s += Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
  }
  return s / n;
}
function bollinger(v: number[], n = 20) {
  if (v.length < n) return null;
  const s = v.slice(-n), m = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - m) ** 2, 0) / n);
  return { upper: r6(m + 2 * sd), lower: r6(m - 2 * sd), width_pct: r6((4 * sd / m) * 100) };
}
function summary(cs: Candle[]) {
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
type Swing = { i: number; p: number; kind: "H" | "L" };
function swings(cs: Candle[], k = 2): Swing[] {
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
function marketStructure(cs: Candle[]) {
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
function fairValueGaps(cs: Candle[]) {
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
function orderBlocks(cs: Candle[]) {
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
function crt(cs: Candle[]) {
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
function mwPattern(cs: Candle[]) {
  const sw = swings(cs), a = atr(cs) || 0;
  const H = sw.filter((s) => s.kind === "H").slice(-2), L = sw.filter((s) => s.kind === "L").slice(-2);
  const out: string[] = [];
  if (a && H.length === 2 && Math.abs(H[0].p - H[1].p) < 0.3 * a && cs.length - 1 - H[1].i <= 12) out.push(`M pattern (double top ~${r6(H[1].p)})`);
  if (a && L.length === 2 && Math.abs(L[0].p - L[1].p) < 0.3 * a && cs.length - 1 - L[1].i <= 12) out.push(`W pattern (double bottom ~${r6(L[1].p)})`);
  return out;
}

// Classic candlestick patterns on the last 3 completed candles.
function candlePatterns(cs: Candle[]) {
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

function ema47State(cs: Candle[]) {
  const cl = cs.map((c) => c.c), e = ema(cl, 47);
  if (e == null) return null;
  const last = cs.at(-1)!, prev = cs.at(-2)!, ePrev = ema(cl.slice(0, -1), 47)!;
  let cross = "none";
  if (prev.c >= ePrev && last.c < e && last.c < last.o) cross = "red candle just closed BELOW 47 EMA";
  else if (prev.c <= ePrev && last.c > e && last.c > last.o) cross = "green candle just closed ABOVE 47 EMA";
  return { ema47: r6(e), price_vs_ema47: last.c > e ? "above" : "below", cross };
}

function timeframeView(cs: Candle[], ohlcCount: number) {
  if (!cs.length) return null;
  return {
    last_close: cs.at(-1)!.c,
    structure: marketStructure(cs),
    ema47: ema47State(cs),
    crt: crt(cs),
    fair_value_gaps: fairValueGaps(cs),
    order_blocks: orderBlocks(cs),
    m_w_patterns: mwPattern(cs),
    candle_patterns: candlePatterns(cs),
    atr14: r6(atr(cs)),
    rsi14: r6(rsi(cs.map((c) => c.c))),
    [`last_${ohlcCount}_ohlc`]: cs.slice(-ohlcCount).map((c) => [c.o, c.h, c.l, c.c]),
  };
}

function setupScore(cs: Candle[]) {
  const cl = cs.map((c) => c.c), last = cl.at(-1)!;
  const a = atr(cs), s20 = sma(cl, 20), s50 = sma(cl, 50), r = rsi(cl);
  if (!a || !s20 || !s50 || r == null) return 0;
  const trend = Math.abs(s20 - s50) / a;
  const stretch = Math.abs(last - s20) / a;
  const extreme = Math.max(0, Math.abs(r - 50) - 15) / 10;
  const recent = cs.slice(-51, -1);
  const hi = Math.max(...recent.map((c) => c.h)), lo = Math.min(...recent.map((c) => c.l));
  const breakout = last > hi || last < lo ? 1.5 : 0;
  return Math.round((trend + 0.5 * stretch + extreme + breakout) * 100) / 100;
}
const isSynthetic = (market: string) => /synthetic/i.test(market);

type StratStat = { n: number; wins: number; profit: number; win_rate: number; state: "testing" | "boosted" | "dropped" };
function judge(n: number, wins: number): StratStat["state"] {
  if (n < CFG.judgeAfter) return "testing";
  const wr = (wins / n) * 100;
  if (wr < CFG.dropBelow) return "dropped";
  if (wr >= CFG.boostAbove) return "boosted";
  return "testing";
}
async function strategyStats(): Promise<Record<string, StratStat>> {
  const { data } = await sb.from("trades").select("strategy,status,profit")
    .neq("status", "open").order("id", { ascending: false }).limit(1000);
  const out: Record<string, StratStat> = {};
  for (const t of data ?? []) {
    const k = t.strategy || "unlabelled";
    const s = out[k] ??= { n: 0, wins: 0, profit: 0, win_rate: 0, state: "testing" };
    s.n++;
    if (t.status === "won") s.wins++;
    s.profit = round2(s.profit + Number(t.profit || 0));
  }
  for (const s of Object.values(out)) {
    s.win_rate = Math.round((s.wins / s.n) * 100);
    s.state = judge(s.n, s.wins);
  }
  return out;
}

async function claude(user: string, maxTokens: number, system?: string): Promise<string> {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": CFG.claudeKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: CFG.model, max_tokens: maxTokens,
      ...(system ? { system } : {}),
      messages: [{ role: "user", content: user }],
    }),
  });
  if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return (j.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
}

const SYSTEM = `You are the decision engine of an automated trading bot on Deriv, trading Rise/Fall contracts (you win if price is higher/lower at expiry; there is no stop loss or take profit, so the move must happen within the chosen duration).
Goal: make as much profit as possible over time while protecting the account. A skipped trade costs nothing; a bad trade costs real money.

You get the same market at several timeframes (daily, 4h, 15m, 5m), with structure already computed: swing highs/lows, trend, last BOS/CHoCH, fair value gaps, order blocks, CRT ranges, M/W patterns, 47 EMA, candlestick patterns. Read them top-down.

PLAYBOOK (the trader's own strategies; prefer these):
1. "crt-purge" (Candle Range Theory): a candle is a range (high, 50%, low). When price purges (wicks beyond) ONE side of the range and closes back inside, trade toward the 50% level and then the opposite end. Stronger with: more inside bars in the range, the range sitting at a higher-timeframe key level (order block, FVG), a 4h/daily CRT agreeing with the 15m/5m one, and a structure break on the lower timeframe confirming the purge. Each extra confluence adds quality.
2. "smc-ob-retest" / "smc-choch" (Smart Money Concepts): find the trend from market structure (BOS = continuation, CHoCH = possible reversal). Trade WITH the higher-timeframe structure when price returns into an unmitigated order block or unfilled fair value gap, ideally after liquidity (an equal high/low or prior swing) has been swept. A fresh CHoCH on 15m against a 4h/daily level can signal a reversal.
3. "sniper-m-ema47" / "sniper-w-ema47" (Sniper Entry): daily trend from higher highs/lows decides direction. On 4h mark support/resistance (swing levels). On 15m wait for price at resistance + an M pattern + a red candle CLOSING below the 47 EMA → Fall. Mirror: at support + W pattern + green candle closing above the 47 EMA → Rise. If the candle fails to close through the 47 EMA, no trade.
4. Candlestick patterns (engulfing, hammer/pin bar, shooting star, morning/evening star, piercing, dark cloud, three soldiers/crows, tweezers, harami) are CONFIRMATION only, at a key level and in context of the trend — never a reason alone.
Discipline: don't rush setups; if the rules are not met, HOLD. Trade with the higher timeframe unless a clear CRT purge or CHoCH says otherwise.

Duration: pick it from the timeframe your setup lives on — 5m setups 5-15 min, 15m setups 15-60 min — and long enough for price to reach the 50%/target level given the ATR.
Confidence: be honest and calibrated, 0-100. Roughly: one weak signal 30-45, a playbook setup with all its rules met 60-70, setup plus 2+ extra confluences across timeframes 70-85. Never inflate confidence to force a trade. Synthetic indices are random by design: price-action patterns carry little or no edge there, so rate them accordingly.
You may use other strategies you know if they clearly fit better.
Name the strategy in short lowercase words with hyphens, reusing the playbook names above (or existing names) when it is the same idea.
Strategies marked "dropped" have lost too often: do not use them. Prefer "boosted" ones when they fit.
Read the lessons from past losses and do not repeat those mistakes.
Answer with ONLY a JSON object, no other text, and keep "reason" under 25 words:
{"action":"CALL|PUT|HOLD","strategy":"name","confidence":0-100,"duration_minutes":integer,"reason":"one short sentence"}`;

type Decision = { action: string; strategy: string; confidence: number; duration_minutes: number; reason: string; at?: string };

function cleanStrategy(s: unknown) {
  return String(s || "unlabelled").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "unlabelled";
}

function parseDecision(text: string, minDur = CFG.minDur): Decision {
  const hold = (reason: string) => ({ action: "HOLD", strategy: "none", confidence: 0, duration_minutes: 0, reason });
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return hold("No valid answer");
  let d: any;
  try { d = JSON.parse(m[0]); } catch { return hold("Unreadable answer"); }
  let action = String(d.action || "HOLD").toUpperCase();
  if (!["CALL", "PUT", "HOLD"].includes(action)) action = "HOLD";
  const conf = Math.max(0, Math.min(100, Math.round(Number(d.confidence) || 0)));
  const dur = Math.max(minDur, Math.min(CFG.maxDur, Math.round(Number(d.duration_minutes) || minDur)));
  return { action, strategy: cleanStrategy(d.strategy), confidence: conf, duration_minutes: dur, reason: String(d.reason || "").slice(0, 300) };
}

async function decide(symbol: string, kind: string, cs: Candle[], stats: Record<string, StratStat>, d: Deriv): Promise<Decision> {
  const safe = async (g: number, n: number) => { try { return await d.candles(symbol, g, n) as Candle[]; } catch { return [] as Candle[]; } };
  const [daily, h4, m15] = await Promise.all([safe(86400, 60), safe(14400, 120), safe(900, 120)]);
  const mtf = {
    daily: timeframeView(daily, 10),
    h4: timeframeView(h4, 12),
    m15: timeframeView(m15, 20),
    m5: timeframeView(cs, 20),
  };
  const { data: hist } = await sb.from("trades").select("direction,strategy,confidence,status,profit")
    .eq("symbol", symbol).neq("status", "open").order("id", { ascending: false }).limit(10);
  const { data: les } = await sb.from("lessons").select("lesson").order("id", { ascending: false }).limit(10);
  const minDur = kind === "forex" ? CFG.forexMinDur : CFG.minDur;
  const board = Object.fromEntries(Object.entries(stats).map(([k, s]) => [k, `${s.state}, ${s.win_rate}% of ${s.n}`]));
  const prompt =
    `Symbol: ${symbol} (${kind === "forex" ? "real market (forex, commodity, index or similar)" : "Deriv synthetic index, random by design"})\n` +
    `Time (UTC): ${nowIso()}\nCandle size: ${CFG.candleSeconds / 60} minutes\n` +
    `Allowed duration: ${minDur}-${CFG.maxDur} minutes\n` +
    `5m indicators: ${JSON.stringify({ ...summary(cs), last_30_candles_ohlc: undefined })}\n` +
    `Multi-timeframe structure (oldest to newest OHLC): ${JSON.stringify(mtf)}\n` +
    `Strategy scoreboard: ${JSON.stringify(board)}\n` +
    `My last results on this symbol (newest first): ${JSON.stringify(hist ?? [])}\n` +
    `Lessons learned so far: ${JSON.stringify((les ?? []).map((l: any) => l.lesson))}`;
  return parseDecision(await claude(prompt, 700, SYSTEM), minDur);
}

async function learnFromLoss(t: any) {
  try {
    const lesson = (await claude(
      "A trade lost. Write ONE short, specific rule (max 25 words) to avoid this next time.\n" +
        `Symbol ${t.symbol}, strategy ${t.strategy}, direction ${t.direction}, duration ${t.duration_min}m, ` +
        `confidence ${t.confidence}, reason given: ${t.reason}`,
      120,
    )).trim();
    if (lesson) {
      await sb.from("lessons").insert({ symbol: t.symbol, lesson: lesson.slice(0, 200) });
      await log(`Lesson learned: ${lesson.slice(0, 120)}`);
    }
  } catch (e) {
    await log(`Could not write lesson: ${(e as Error).message}`);
  }
}

function stakeFor(balance: number, confidence: number, state: StratStat["state"], kind: string) {
  let pct = CFG.riskPercent;
  if (state === "boosted") pct = confidence >= 80 ? CFG.maxRiskPercent : CFG.riskPercent * 1.5;
  pct = Math.min(pct, CFG.maxRiskPercent, CFG.hardCapPercent);
  let stake = balance * pct / 100;
  if (kind === "synthetic") stake *= CFG.synthStakeFactor;
  stake = Math.min(stake, balance * CFG.hardCapPercent / 100);
  if (CFG.maxStake > 0) stake = Math.min(stake, CFG.maxStake);
  return round2(Math.max(CFG.minStake, stake));
}

async function profitSince(iso: string) {
  const { data } = await sb.from("trades").select("profit").neq("status", "open").gte("closed_at", iso);
  return (data ?? []).reduce((s: number, r: any) => s + Number(r.profit || 0), 0);
}

async function tick() {
  if (!CFG.derivToken || !CFG.claudeKey || !CFG.derivAppId) {
    await setSetting("state", { status: "missing keys: add DERIV_TOKEN, DERIV_APP_ID and ANTHROPIC_API_KEY secrets", last_check: nowIso() });
    return "missing keys";
  }

  const lock = await getSetting<string | null>("tick_lock", null);
  if (lock && Date.now() - Date.parse(lock) < 4 * 60 * 1000) return "previous cycle still running";
  await setSetting("tick_lock", nowIso());

  const d = new Deriv();
  const decisions = await getSetting<Record<string, Decision>>("decisions", {});
  try {
    await d.connect();
    await notify();
    let balance = await d.balance();

    if ((await getSetting("day", "")) !== utcDay()) {
      await setSetting("day", utcDay());
      await setSetting("day_start_balance", balance);
      await setSetting("risk_window_start", nowIso());
      await setSetting("risk_window_balance", balance);
      await setSetting("cooldowns_today", 0);
      await setSetting("cooldown_until", null);
      if ((await getSetting("paused_reason", "")) === "daily limit") {
        await setSetting("paused", false);
        await setSetting("paused_reason", "");
        await log("New day: safety stop reset, trading resumed");
      }
    }
    const dayStart = Number(await getSetting("day_start_balance", balance));

    for (const t of await openTrades()) {
      try {
        const s = await d.contract(Number(t.contract_id));
        if (!s.sold) continue;
        await sb.from("trades").update({
          closed_at: nowIso(), profit: s.profit, status: s.profit > 0 ? "won" : "lost",
        }).eq("id", t.id);
        await log(`${s.profit > 0 ? "WON" : "LOST"} ${t.symbol} ${t.direction} (${t.strategy}) ${s.profit >= 0 ? "+" : ""}${s.profit.toFixed(2)}`);
        await notify(`${s.profit > 0 ? "🟢 WON" : "🔴 LOST"} ${t.symbol} ${t.direction === "CALL" ? "Rise" : "Fall"} ${s.profit >= 0 ? "+" : ""}${s.profit.toFixed(2)} ${d.account.currency || ""}\nStrategy: ${t.strategy}`);
        if (s.profit <= 0) await learnFromLoss(t);
      } catch (e) {
        await log(`Status check failed for ${t.contract_id}: ${(e as Error).message}`);
      }
    }
    balance = await d.balance();

    let paused = await getSetting("paused", false);
    let cooldownUntil = await getSetting<string | null>("cooldown_until", null);
    const cooling = !!cooldownUntil && Date.parse(cooldownUntil) > Date.now();
    if (!paused && !cooling) {
      const windowStart = await getSetting("risk_window_start", `${utcDay()}T00:00:00Z`);
      const windowBal = Number(await getSetting("risk_window_balance", dayStart));
      if ((await profitSince(windowStart)) <= -(windowBal * CFG.lossLimitPercent / 100)) {
        const n = Number(await getSetting("cooldowns_today", 0)) + 1;
        await setSetting("cooldowns_today", n);
        await setSetting("risk_window_start", nowIso());
        await setSetting("risk_window_balance", balance);
        if (n >= CFG.maxCooldowns) {
          paused = true;
          await setSetting("paused", true);
          await setSetting("paused_reason", "daily limit");
          await log(`Lost ${CFG.lossLimitPercent}% again: resting until tomorrow (UTC)`);
          await notify(`🛑 Lost ${CFG.lossLimitPercent}% again today. Trading stopped until tomorrow to protect the account.`);
        } else {
          cooldownUntil = new Date(Date.now() + CFG.cooldownHours * 3600e3).toISOString();
          await setSetting("cooldown_until", cooldownUntil);
          await log(`Lost ${CFG.lossLimitPercent}%: cooling down for ${CFG.cooldownHours} hours`);
          await notify(`⏸️ Lost ${CFG.lossLimitPercent}% — cooling down for ${CFG.cooldownHours} hours, then trading resumes automatically.`);
        }
      }
    }
    const inCooldown = !!cooldownUntil && Date.parse(cooldownUntil) > Date.now();

    const stats = await strategyStats();
    const scanned: Record<string, { name: string; market: string; score: number }> = {};
    if (!paused && !inCooldown) {
      let universe = await d.activeSymbols();
      if (CFG.onlySymbols.length) universe = universe.filter((u) => CFG.onlySymbols.includes(u.symbol));
      const openSyms = new Set((await openTrades()).map((t: any) => t.symbol));
      const scored: { symbol: string; name: string; market: string; score: number; cs: Candle[] }[] = [];
      for (let i = 0; i < universe.length; i += 10) {
        await Promise.all(universe.slice(i, i + 10).map(async (u) => {
          if (openSyms.has(u.symbol)) return;
          try {
            const cs = await d.candles(u.symbol, CFG.candleSeconds);
            if (cs.length >= 60) scored.push({ ...u, score: setupScore(cs), cs });
          } catch { /* skip markets without data */ }
        }));
      }
      scored.sort((x, y) => y.score - x.score);
      const top = scored.slice(0, CFG.scanTop);
      for (const t of top) scanned[t.symbol] = { name: t.name, market: t.market, score: t.score };
      for (const k of Object.keys(decisions)) delete decisions[k];
      await log(`Scanned ${universe.length} open markets, sending top ${top.length} to Claude: ${top.map((t) => t.symbol).join(", ")}`);

      const decided = await Promise.all(top.map(async (t) => {
        const kind = isSynthetic(t.market) ? "synthetic" : "forex";
        try { return { t, kind, dec: await decide(t.symbol, kind, t.cs, stats, d) }; }
        catch (e) { return { t, kind, dec: { action: "SKIP", strategy: "", confidence: 0, duration_minutes: 0, reason: `Claude error: ${(e as Error).message}` } as Decision }; }
      }));
      decided.sort((x, y) => y.dec.confidence - x.dec.confidence);

      for (const { t, kind, dec } of decided) {
        const symbol = t.symbol, at = nowIso();
        decisions[symbol] = { ...dec, at };
        if (dec.action === "HOLD" || dec.action === "SKIP" || dec.confidence < CFG.minConfidence) continue;
        if ((await openTrades()).length >= CFG.maxOpen) { decisions[symbol] = { ...dec, action: "SKIP", reason: `max ${CFG.maxOpen} open trades reached (${dec.reason})`, at }; continue; }
        const state = stats[dec.strategy]?.state ?? "testing";
        if (state === "dropped") {
          decisions[symbol] = { ...dec, action: "SKIP", reason: `strategy "${dec.strategy}" is dropped (loses too often)`, at };
          continue;
        }

        const stake = stakeFor(balance, dec.confidence, state, kind);
        try {
          const cid = await d.buy(symbol, dec.action, stake, dec.duration_minutes);
          await sb.from("trades").insert({
            symbol, direction: dec.action, strategy: dec.strategy, stake, duration_min: dec.duration_minutes,
            confidence: dec.confidence, reason: dec.reason, contract_id: cid,
          });
          await notify(`📈 NEW TRADE: ${symbol} ${dec.action === "CALL" ? "Rise ⬆️" : "Fall ⬇️"}\nStake: ${stake} ${d.account.currency || ""} for ${dec.duration_minutes} min\nStrategy: ${dec.strategy}${state === "boosted" ? " (boosted)" : ""} · ${dec.confidence}% sure\nWhy: ${dec.reason}\nAccount: ${d.account.is_virtual ? "DEMO" : "REAL"}`);
          await log(`OPENED ${symbol} ${dec.action === "CALL" ? "RISE" : "FALL"} [${dec.strategy}${state === "boosted" ? ", boosted" : ""}] stake ${stake} for ${dec.duration_minutes}m (${dec.confidence}%) - ${dec.reason}`);
        } catch (e) {
          await log(`Buy refused on ${symbol}: ${(e as Error).message}`);
        }
      }
    }

    await setSetting("decisions", decisions);
    await setSetting("strategies", await strategyStats());
    await setSetting("scanned", scanned);
    const status = paused ? "resting until tomorrow" : inCooldown ? `cooling down until ${cooldownUntil}` : `scanning all open markets`;
    await setSetting("state", {
      status, connected: true, account: d.account, market: "all",
      balance: await d.balance(), day_start_balance: dayStart, last_check: nowIso(),
      cooldown_until: inCooldown ? cooldownUntil : null,
    });
    return "ok";
  } catch (e) {
    await log(`Cycle error: ${(e as Error).message}`);
    await setSetting("state", { status: `error: ${(e as Error).message}`, connected: false, last_check: nowIso() });
    return "error";
  } finally {
    d.close();
    await setSetting("tick_lock", null);
    const { data: last } = await sb.from("log").select("id").order("id", { ascending: false }).range(500, 500);
    if (last && last[0]) await sb.from("log").delete().lt("id", last[0].id);
  }
}

Deno.serve(async (req) => {
  const expected = CFG.cronSecret || (await getSetting<string | null>("cron_secret", null));
  if (!expected || req.headers.get("x-cron-secret") !== expected) {
    return new Response("forbidden", { status: 403 });
  }
  const result = await tick();
  return new Response(JSON.stringify({ result }), { headers: { "content-type": "application/json" } });
});

