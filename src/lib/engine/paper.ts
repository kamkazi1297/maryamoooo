import { FEE_BPS, type Bar, type Signal, type Side } from "./types.ts";
import type { CapitalBase } from "./lev-size.ts";

const EPS = 1e-10;
export const MIN_NOTIONAL_USD = 0.25;

export type PaperFill = {
  side: Side;
  entry: number;
  sl: number;
  tp: number;
  qty: number;
  leverage: number;
  notional: number;
  risk: number;
  fees: number;
  indicator: string;
  timeframe: string;
  symbol: string;
  openedBarTime: number;
};

export type PaperExit = PaperFill & {
  exit: number;
  reason: "sl" | "tp" | "be";
  pnl: number;
  pnlR: number;
  closedBarTime: number;
};

/**
 * Margin = capitalPct of total equity or of free cash.
 * Always capped at free so a fill cannot spend locked margin.
 * Notional = margin × leverage.
 */
export function sizePosition(opts: {
  equity: number;
  capitalPct: number;
  entry: number;
  sl: number;
  leverage: number;
  usedMargin?: number;
  /** If set, this is the free pile (live wallet). Otherwise free = equity − usedMargin. */
  available?: number;
  /** total = % of whole account (default). free = % of leftover cash. */
  capitalBase?: CapitalBase;
}) {
  const lev = Math.max(1, opts.leverage);
  const pct = Math.min(100, Math.max(1, opts.capitalPct));
  const free =
    opts.available != null && Number.isFinite(opts.available)
      ? Math.max(0, opts.available)
      : Math.max(0, opts.equity - Math.max(0, opts.usedMargin ?? 0));
  const pile = opts.capitalBase === "free" ? free : Math.max(0, opts.equity);
  const want = pile * (pct / 100);
  if (!(want > 0) || !(opts.entry > 0) || !(free > 0)) return null;
  const margin = Math.min(want, free * 0.995);
  if (!(margin > 0)) return null;
  const notional = margin * lev;
  if (!(notional >= MIN_NOTIONAL_USD)) return null;
  const qty = notional / opts.entry;
  if (!(qty > 0)) return null;
  const slDist = Math.abs(opts.entry - opts.sl);
  return {
    qty,
    notional,
    margin,
    risk: qty * slDist,
    leverage: lev,
    fees: (notional * FEE_BPS) / 10000,
  };
}

/** Same-bar SL+TP = SL, matching the APEX header contract. */
export function pathExit(side: Side, sl: number, tp: number, bar: Bar): "sl" | "tp" | null {
  if (side === "long") {
    const hitSl = bar.low <= sl;
    const hitTp = bar.high >= tp;
    if (hitSl && hitTp) return "sl";
    if (hitSl) return "sl";
    if (hitTp) return "tp";
    return null;
  }
  const hitSl = bar.high >= sl;
  const hitTp = bar.low <= tp;
  if (hitSl && hitTp) return "sl";
  if (hitSl) return "sl";
  if (hitTp) return "tp";
  return null;
}

/**
 * Bars that can resolve a paper fill: strictly after the signal candle.
 * Never the signal bar itself — that would instant-close on the entry candle.
 * Empty means the next candle is still forming; leave the trade open.
 */
export function barsAfterFill(
  bars: Bar[],
  barTime: number,
  tfMs: number,
  openedAt?: number | null,
): Bar[] {
  const t = Number(barTime);
  const ms = Number(tfMs);
  if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(ms) || ms <= 0) return [];
  const start = t + ms;
  const openMs = openedAt != null && Number.isFinite(openedAt) && openedAt > 0 ? openedAt : 0;
  return bars.filter(
    (b) =>
      Number.isFinite(b.time) &&
      b.time >= start - 2000 &&
      (!openMs || b.time + 5 * 60_000 > openMs),
  );
}

export type PathHit = {
  reason: "sl" | "tp" | "be";
  exit: number;
  sl: number;
  barTime: number;
};

/**
 * Walk every bar after the fill (oldest first). First touch of SL/TP wins.
 * TREX: once price travels beAtR in favor, stop moves to entry on that bar
 * before the same-bar SL/TP check — same as the paper simulator.
 */
export function walkPath(opts: {
  side: Side;
  entry: number;
  sl: number;
  tp: number;
  bars: Bar[];
  beAtR?: number | null;
  initialBeMoved?: boolean;
}): { sl: number; beMoved: boolean; hit: PathHit | null; barsHeld: number } {
  const origSl = opts.sl;
  const canStartBe = Boolean(opts.initialBeMoved) && Math.abs(opts.entry - origSl) > 0;
  let sl = canStartBe ? opts.entry : opts.sl;
  let beMoved = canStartBe;
  let i = 0;
  for (const bar of opts.bars) {
    i += 1;
    let hit = pathExit(opts.side, sl, opts.tp, bar);
    if (!hit && opts.beAtR && !beMoved) {
      const dist = Math.abs(opts.entry - origSl);
      const fav = opts.side === "long" ? bar.high - opts.entry : opts.entry - bar.low;
      if (dist > 0 && fav >= opts.beAtR * dist) {
        sl = opts.entry;
        beMoved = true;
        hit = pathExit(opts.side, sl, opts.tp, bar);
      }
    }
    if (hit) {
      const atBe = beMoved && Math.abs(sl - opts.entry) <= EPS * Math.max(1, opts.entry);
      const reason: PathHit["reason"] = hit === "tp" ? "tp" : atBe ? "be" : "sl";
      const exit = hit === "sl" ? sl : opts.tp;
      return { sl, beMoved, hit: { reason, exit, sl, barTime: bar.time }, barsHeld: i };
    }
  }
  return { sl, beMoved, hit: null, barsHeld: i };
}

/** Reconstruct original stop if BE already pulled SL to entry. */
export function origStopPx(opts: {
  side: Side;
  entry: number;
  sl: number;
  origSl?: number | null;
  qty?: number | null;
  risk?: number | null;
}) {
  const orig = Number(opts.origSl);
  if (Number.isFinite(orig) && orig > 0 && Math.abs(opts.entry - orig) > 1e-12) return orig;
  if (Math.abs(opts.entry - opts.sl) > 1e-8) return opts.sl;
  const qty = Number(opts.qty);
  const risk = Number(opts.risk);
  const dist = qty > 0 && risk > 0 ? risk / qty : 0;
  if (!(dist > 0)) return opts.sl;
  return opts.side === "long" ? opts.entry - dist : opts.entry + dist;
}

/** Max adverse / favorable excursion in R, using the original stop distance. */
export function pathExcursion(opts: {
  side: Side;
  entry: number;
  origSl: number;
  bars: Bar[];
}): { maeR: number; mfeR: number } {
  const dist = Math.abs(opts.entry - opts.origSl);
  if (!(dist > 0) || !opts.bars.length) return { maeR: 0, mfeR: 0 };
  let mae = 0;
  let mfe = 0;
  for (const bar of opts.bars) {
    if (opts.side === "long") {
      mae = Math.max(mae, (opts.entry - bar.low) / dist);
      mfe = Math.max(mfe, (bar.high - opts.entry) / dist);
    } else {
      mae = Math.max(mae, (bar.high - opts.entry) / dist);
      mfe = Math.max(mfe, (opts.entry - bar.low) / dist);
    }
  }
  return { maeR: mae, mfeR: mfe };
}

export function pnlAt(side: Side, entry: number, exit: number, qty: number, openFee: number) {
  const gross = side === "long" ? (exit - entry) * qty : (entry - exit) * qty;
  const closeFee = estimatedCloseFee(exit, qty);
  return gross - Math.abs(openFee) - closeFee;
}

export function estimatedCloseFee(exit: number, qty: number) {
  return (Math.abs(exit * qty) * FEE_BPS) / 10000;
}

/** Open fee (given or estimated) + close fee. Round-trip commission for the journal. */
export function roundTripFees(opts: { qty: number; entry: number; exit: number; openFee?: number }) {
  const open =
    opts.openFee != null && Number.isFinite(opts.openFee)
      ? Math.abs(opts.openFee)
      : (Math.abs(opts.entry * opts.qty) * FEE_BPS) / 10000;
  return open + estimatedCloseFee(opts.exit, opts.qty);
}

/** Net R after fees: dollars made / dollars risked. Falls back to price R if risk is missing. */
export function netPnlR(pnlUsd: number, riskUsd: number, fallback = 0) {
  if (Number.isFinite(pnlUsd) && Number.isFinite(riskUsd) && riskUsd > 0) return pnlUsd / riskUsd;
  return fallback;
}

/** Gross price move minus round-trip commission. This is what the journal stores. */
export function netClosePnl(opts: {
  side: Side;
  entry: number;
  exit: number;
  qty: number;
  riskUsd: number;
  openFee?: number;
}) {
  const openFee =
    opts.openFee != null && Number.isFinite(opts.openFee)
      ? Math.abs(opts.openFee)
      : (Math.abs(opts.entry * opts.qty) * FEE_BPS) / 10000;
  const fees = openFee + estimatedCloseFee(opts.exit, opts.qty);
  const pnl = pnlAt(opts.side, opts.entry, opts.exit, opts.qty, openFee);
  return { pnl, fees, pnlR: netPnlR(pnl, opts.riskUsd) };
}

/**
 * Mark-to-market net PnL ($) and R for an open position (paper or live).
 * Subtracts open commission and estimated close commission so Net $ matches
 * what closing at the current price would realize.
 */
export function openPositionMark(opts: {
  side: Side;
  entry: number;
  sl: number;
  origSl?: number | null;
  qty: number;
  riskUsd?: number | null;
  openFee?: number | null;
  markPrice?: number | null;
  venueUpl?: number | null;
}): { pnlUsd: number; pnlR: number } | null {
  const entry = Number(opts.entry);
  const qty = Number(opts.qty);
  if (!(entry > 0) || !(qty > 0) || !Number.isFinite(entry) || !Number.isFinite(qty)) {
    return null;
  }
  const origPx = origStopPx({
    side: opts.side,
    entry,
    sl: Number(opts.sl),
    origSl: opts.origSl,
    qty,
    risk: opts.riskUsd,
  });
  const storedRisk = Number(opts.riskUsd);
  const risk =
    Number.isFinite(storedRisk) && storedRisk > 0 ? storedRisk : Math.abs(entry - origPx) * qty;
  const openFee =
    opts.openFee != null && Number.isFinite(Number(opts.openFee))
      ? Math.abs(Number(opts.openFee))
      : (Math.abs(entry * qty) * FEE_BPS) / 10000;

  if (opts.venueUpl != null && Number.isFinite(Number(opts.venueUpl))) {
    const upl = Number(opts.venueUpl);
    const mark =
      opts.markPrice != null && Number.isFinite(Number(opts.markPrice)) && Number(opts.markPrice) > 0
        ? Number(opts.markPrice)
        : Math.max(0, entry + (opts.side === "long" ? upl : -upl) / qty);
    const closeFee = estimatedCloseFee(mark > 0 ? mark : entry, qty);
    const pnlUsd = upl - openFee - closeFee;
    const priceR =
      Math.abs(entry - origPx) > 0
        ? ((opts.side === "long" ? mark - entry : entry - mark) / Math.abs(entry - origPx))
        : 0;
    return { pnlUsd, pnlR: netPnlR(pnlUsd, risk, priceR) };
  }

  const mark = Number(opts.markPrice);
  if (Number.isFinite(mark) && mark > 0) {
    const settled = netClosePnl({
      side: opts.side,
      entry,
      exit: mark,
      qty,
      riskUsd: risk,
      openFee,
    });
    const priceR =
      Math.abs(entry - origPx) > 0
        ? ((opts.side === "long" ? mark - entry : entry - mark) / Math.abs(entry - origPx))
        : 0;
    return {
      pnlUsd: settled.pnl,
      pnlR: risk > 0 ? settled.pnlR : priceR,
    };
  }

  return null;
}

export const PAPER_SLIP_BPS = 5;

/** Simulate market-order slippage in bps in the adverse trade direction. */
export function applyMarketSlippage(opts: {
  price: number;
  side: Side;
  bps?: number;
}): number {
  const px = Number(opts.price);
  if (!(px > 0) || !Number.isFinite(px)) return opts.price;
  const bps = opts.bps != null && Number.isFinite(opts.bps) ? Math.max(0, Number(opts.bps)) : PAPER_SLIP_BPS;
  if (bps === 0) return px;
  const slip = bps / 10_000;
  return opts.side === "long" ? px * (1 + slip) : px * (1 - slip);
}

/**
 * Keep SL fixed at the intended signal level (as if filled with zero gap at paperEntry),
 * while placing TP from the actual market fill price using the signal's reward ratio so
 * the fill gap is reflected in the target.
 */
export function rebaseStopsFromFill(opts: {
  paperEntry: number;
  fill: number;
  sl: number;
  tp: number;
}): { sl: number; tp: number } {
  const paper = Number(opts.paperEntry);
  const fill = Number(opts.fill);
  const sl = Number(opts.sl);
  const tp = Number(opts.tp);
  if (
    !(paper > 0) ||
    !(fill > 0) ||
    !(sl > 0) ||
    !(tp > 0) ||
    !Number.isFinite(paper) ||
    !Number.isFinite(fill) ||
    !Number.isFinite(sl) ||
    !Number.isFinite(tp)
  ) {
    return { sl: opts.sl, tp: opts.tp };
  }
  const d = fill - paper;
  if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return { sl: opts.sl, tp: opts.tp };

  const isLong = tp > paper || sl < paper;
  const paperRisk = Math.abs(paper - sl);
  const paperReward = Math.abs(tp - paper);
  const validSide = isLong ? fill > sl : fill < sl;
  if (paperRisk > 0 && paperReward > 0 && validSide) {
    const rr = paperReward / paperRisk;
    const fillRisk = Math.abs(fill - sl);
    return {
      sl: opts.sl,
      tp: isLong ? fill + rr * fillRisk : fill - rr * fillRisk,
    };
  }

  return { sl: opts.sl, tp: opts.tp + d };
}

/**
 * Live market-close guard. True when the last price is closer to entry than to
 * the paper stop/target — a thin-book wick already reverted, and a market
 * flatten would book a fee instead of the paper exit. Break-even (exit == entry)
 * is not reverted; that exit is the entry on purpose.
 */
export function liveFillReverted(opts: { entry: number; exit: number; last: number }) {
  const entry = Number(opts.entry);
  const exit = Number(opts.exit);
  const last = Number(opts.last);
  if (!(entry > 0) || !(exit > 0) || !(last > 0)) return false;
  if (Math.abs(exit - entry) <= 1e-8 * Math.max(1, entry)) return false;
  return Math.abs(last - exit) > Math.abs(last - entry);
}

export type VenueTradeLite = {
  time: number;
  side: string;
  price: number;
  qty: number;
  realizedPnl: number;
  commission: number;
};

/** VWAP of closing fills + realized PnL actually booked on the venue. */
export function closeFromVenueTrades(opts: {
  side: Side;
  entry: number;
  trades: VenueTradeLite[];
  openedAt: number;
}): { exit: number; pnl: number; fees: number } | null {
  const closeSide = opts.side === "long" ? "SELL" : "BUY";
  const after = opts.trades.filter((t) => Number(t.time) >= opts.openedAt - 15_000);
  const closes = after.filter((t) => String(t.side).toUpperCase() === closeSide);
  if (!closes.length) return null;
  let notional = 0;
  let qty = 0;
  let pnl = 0;
  let fees = 0;
  let sawPnl = false;
  for (const t of after) {
    fees += Math.abs(Number(t.commission) || 0);
  }
  for (const t of closes) {
    const q = Math.abs(Number(t.qty) || 0);
    const px = Number(t.price) || 0;
    if (q > 0 && px > 0) {
      notional += px * q;
      qty += q;
    }
    const r = Number(t.realizedPnl);
    if (Number.isFinite(r) && r !== 0) {
      pnl += r;
      sawPnl = true;
    }
  }
  if (!(qty > 0)) return null;
  const exit = notional / qty;
  if (!sawPnl) {
    const gross = opts.side === "long" ? (exit - opts.entry) * qty : (opts.entry - exit) * qty;
    pnl = gross - fees;
  } else {
    pnl -= fees;
  }
  return { exit, pnl, fees };
}

export function simulateTrades(
  signals: Signal[],
  bars: Bar[],
  opts: { equity: number; capitalPct: number; leverage: number; symbol: string; timeframe: string },
) {
  const trades: PaperExit[] = [];
  let equity = opts.equity;
  let open: (PaperFill & { sigIndex: number; origSl: number; beAtR?: number; beMoved: boolean }) | null = null;
  const byBar = new Map<number, Signal[]>();
  for (const s of signals) {
    const list = byBar.get(s.barIndex) ?? [];
    list.push(s);
    byBar.set(s.barIndex, list);
  }

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    if (open) {
      let hit = pathExit(open.side, open.sl, open.tp, bar);
      if (!hit && open.beAtR && !open.beMoved) {
        const dist = Math.abs(open.entry - open.origSl);
        const fav = open.side === "long" ? bar.high - open.entry : open.entry - bar.low;
        if (dist > 0 && fav >= open.beAtR * dist) {
          open.sl = open.entry;
          open.beMoved = true;
          hit = pathExit(open.side, open.sl, open.tp, bar);
        }
      }
      if (hit) {
        const atBe = open.beMoved && Math.abs(open.sl - open.entry) <= EPS * Math.max(1, open.entry);
        const reason: PaperExit["reason"] = hit === "tp" ? "tp" : atBe ? "be" : "sl";
        const exit = hit === "sl" ? open.sl : open.tp;
        const pnl = pnlAt(open.side, open.entry, exit, open.qty, open.fees);
        const slDist = Math.abs(open.entry - open.origSl);
        const pnlR = slDist > 0 ? ((open.side === "long" ? exit - open.entry : open.entry - exit) / slDist) : 0;
        equity += pnl;
        trades.push({
          ...open,
          exit,
          reason,
          pnl,
          pnlR,
          closedBarTime: bar.time,
        });
        open = null;
      }
    }
    if (!open) {
      const sigs = byBar.get(i);
      if (sigs && sigs[0]) {
        const s = sigs[0]!;
        const sized = sizePosition({
          equity,
          capitalPct: opts.capitalPct,
          entry: s.entry,
          sl: s.sl,
          leverage: opts.leverage,
        });
        if (sized) {
          open = {
            side: s.side,
            entry: s.entry,
            sl: s.sl,
            tp: s.tp,
            qty: sized.qty,
            leverage: sized.leverage,
            notional: sized.notional,
            risk: sized.risk,
            fees: sized.fees,
            indicator: s.indicator,
            timeframe: opts.timeframe,
            symbol: opts.symbol,
            openedBarTime: s.barTime,
            sigIndex: i,
            origSl: s.sl,
            beAtR: s.beAtR,
            beMoved: false,
          };
        }
      }
    }
  }

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
  const netR = trades.reduce((a, t) => a + t.pnlR, 0);
  let peak = 0;
  let dd = 0;
  let run = 0;
  for (const t of trades) {
    run += t.pnlR;
    peak = Math.max(peak, run);
    dd = Math.min(dd, run - peak);
  }

  return {
    trades,
    equity,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (100 * wins.length) / trades.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0,
    expectR: trades.length ? netR / trades.length : 0,
    netR,
    maxDdR: dd,
  };
}
