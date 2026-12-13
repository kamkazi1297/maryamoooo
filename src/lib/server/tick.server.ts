import { isRateLimitError, venueCooldownRemainingMs } from "@/lib/market/cooldown";
import { fetchKlinesCached } from "@/lib/market/klines";
import { FALLBACK_UNIVERSE, fetchVenueUniverse, filterByMinCap, minCapUsd, looksLikeFallbackUniverse } from "@/lib/market/universe";
import { fetchVenueLastPrice } from "@/lib/market/venues";
import { onlyClosedBars, scanBarClosed } from "@/lib/engine/run";
import { armedTimeframes, hasAnyArmedEngine, parseEngineGates, parseSideGates, scanNames, isSideOn } from "@/lib/engine/engine-gates";
import { applyMarketSlippage, origStopPx, pathExcursion, rebaseStopsFromFill, closeFromVenueTrades, sizePosition, walkPath, netClosePnl, netPnlR, openPositionMark, barsAfterFill, liveFillReverted } from "@/lib/engine/paper";
import { capitalPctForLeverage, DEFAULT_CAPITAL_PCT, parseCapitalBase, parseLevSizeTiers } from "@/lib/engine/lev-size";
import {
  barFillKey,
  fillCoin,
  heldCoins as coinsHeld,
  leverageOverCap,
  marginOverBudget,
  remainingSlots as slotsLeft,
  skipFill,
  countHtfOpen,
  clampHtfMaxPositions,
  isHtfTf,
} from "@/lib/engine/fill-gates";
import { FEE_BPS, HTF2_OF, HTF_OF, TF_MS, WARMUP, type KlineTf, type Timeframe, type VenueId } from "@/lib/engine/types";
import {
  dueTimeframes,
  interleaveSlices,
  isFreshSignal,
  latestClosedOpen,
  nextTfCursor,
  parseCursors,
  prefixCompleted,
  safeScanBatch,
  scanLastN,
  shouldSkipBackupTick,
  type TfCursor,
} from "@/lib/engine/scan-schedule";
import { bookVenue, chartHostLabel, getAdapter, resolveMaxLeverage, sameCoin, venueSymbol } from "@/lib/exchanges/registry";
import { venueMaxLeverage, loadPublicLeverageMaps } from "@/lib/exchanges/leverage";
import { capLeverage, stackedUserLevCap } from "@/lib/exchanges/lev-cap";
import type { ExchangeAccount, ExchangeAdapter, PlaceOrderResult, ProtectionSnapshot, WalletSnapshot } from "@/lib/exchanges/types";
import { readVenueWallet, usedMarginUsd, attachAvailable } from "@/lib/exchanges/wallet";
import {
  alreadyFilled,
  acquireTickLock,
  bumpEquity,
  closePosition,
  dropOrphanFill,
  getSettings,
  heartbeatTickLock,
  insertPosition,
  insertSignal,
  listBarFills,
  listOpenPositions,
  listOrphanFills,
  listUniverse,
  logScan,
  publicSettings,
  rememberOrphanFill,
  releaseTickLock,
  replaceUniverse,
  setScanCursor,
  setUniverseVenue,
  snapshotEquity,
  touchTick,
  updatePositionSl,
  markScanProgress,
  type PositionRow,
  type SettingsRow,
} from "./desk.server";
import { notifySignalsTelegram } from "./telegram.server";
import type { TelegramSignal } from "@/lib/telegram";
import { trexBeAtR } from "@/lib/engine/trex";

const SCAN_BARS = 360;
const MIN_BARS = WARMUP + 12;
const SCAN_CONCURRENCY = 8;
const TF_FETCH_CONCURRENCY = 3;
const MAX_BATCH = 250;
const UNIVERSE_TTL_MS = 30 * 60_000;
const LOCK_HEARTBEAT_MS = 5_000;

export function tickBudgetMs() {
  const override = Number(process.env.TICK_BUDGET_MS);
  if (Number.isFinite(override) && override >= 3_000) return Math.min(55_000, override);
  if (process.env.VERCEL) {
    const cap = Number(process.env.VERCEL_MAX_DURATION);
    if (Number.isFinite(cap) && cap >= 15) return Math.min(55_000, cap * 1000 - 2_000);
    return 8_000;
  }
  return 45_000;
}

type StampedAsset = Awaited<ReturnType<typeof fetchVenueUniverse>>[number];
let universeCache: { at: number; venue: VenueId; assets: StampedAsset[] } | null = null;
let fallbackRetryAt = 0;

export function clearUniverseCache() {
  universeCache = null;
  fallbackRetryAt = 0;
}

export function hasLiveKeys(s: SettingsRow, venue: VenueId) {
  if (venue === "hyperliquid") {
    const w = (s.hyperliquid_wallet_address ?? "").trim();
    return Boolean(s.hyperliquid_private_key) && /^0x[0-9a-fA-F]{40}$/.test(w);
  }
  if (venue === "lighter") return Boolean(s.lighter_api_private_key && s.lighter_account_index != null);
  if (venue === "aster") {
    const pk = (s.aster_api_secret ?? "").trim();
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(pk)) return true;
    return Boolean(s.aster_api_key && s.aster_api_secret);
  }
  if (venue === "ourbit") return Boolean(s.ourbit_api_key && s.ourbit_api_secret);
  return false;
}

export function accountFrom(s: SettingsRow, venue: VenueId): ExchangeAccount {
  if (venue === "aster") {
    return {
      venue,
      apiKey: s.aster_api_key ?? undefined,
      apiSecret: s.aster_api_secret ?? undefined,
      walletAddress: s.aster_api_key ?? undefined,
      privateKey: s.aster_api_secret ?? undefined,
    };
  }
  if (venue === "ourbit") {
    return { venue, apiKey: s.ourbit_api_key ?? undefined, apiSecret: s.ourbit_api_secret ?? undefined };
  }
  if (venue === "hyperliquid") {
    return {
      venue,
      privateKey: s.hyperliquid_private_key ?? undefined,
      walletAddress: s.hyperliquid_wallet_address ?? undefined,
    };
  }
  return {
    venue: "lighter",
    apiKey: s.lighter_api_key ?? undefined,
    privateKey: s.lighter_api_private_key ?? undefined,
    accountIndex: s.lighter_account_index ?? undefined,
    apiKeyIndex: s.lighter_api_key_index ?? 2,
  };
}

const ORPHAN_MARK = "UNPROTECTED flatten failed";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Overlay live venue balance, fill, and real-time mark-to-market PnL/R onto the desk payload. */
export async function overlayLiveSnapshot<
  T extends { mode: string; venue: string; liveEnabled: boolean; equityUsd: number; availableUsd?: number },
>(settings: T, open: PositionRow[]): Promise<{ settings: T; open: PositionRow[] }> {
  const venue = bookVenue(settings.venue);
  const canLive = settings.mode === "live" && venue !== "paper";
  const row = canLive ? await getSettings().catch(() => null) : null;
  const adapter = canLive && row && hasLiveKeys(row, venue) ? getAdapter(venue) : null;
  const acc = adapter && row ? accountFrom(row, venue) : null;

  let next = settings;
  if (adapter && acc) {
    try {
      const w = await withTimeout(readVenueWallet(adapter, acc), 5000);
      if (w) {
        next = { ...next, equityUsd: w.equity, availableUsd: w.available };
      } else {
        next = attachAvailable(next, open);
      }
    } catch {
      next = attachAvailable(next, open);
    }
  } else {
    next = attachAvailable(next, open);
  }

  if (!open.length) return { settings: next, open };

  let vpos: Awaited<ReturnType<ExchangeAdapter["fetchPositions"]>> = [];
  if (adapter && acc) {
    try {
      vpos = await withTimeout(adapter.fetchPositions(acc), 5000);
    } catch {
      vpos = [];
    }
  }

  const priceKeys = new Map<string, { sym: string; chartVenue: VenueId }>();
  const matchedHit = new Map<number, (typeof vpos)[number]>();
  for (const p of open) {
    const hit =
      p.mode === "live" && vpos.length
        ? vpos.find((x) => sameCoin(x.symbol, p.symbol) || sameCoin(x.symbol, venueSymbol(venue, p.symbol)))
        : undefined;
    if (hit) {
      matchedHit.set(p.id, hit);
    }
    if (!hit || !Number.isFinite(hit.upl)) {
      const chartVenue = p.venue && p.venue !== "paper" ? bookVenue(p.venue) : venue;
      const k = `${chartVenue}:${p.symbol}`;
      if (!priceKeys.has(k)) priceKeys.set(k, { sym: p.symbol, chartVenue });
    }
  }

  const lastPrices = new Map<string, number>();
  if (priceKeys.size) {
    await mapPool([...priceKeys.values()], 6, async ({ sym, chartVenue }) => {
      try {
        const px = await withTimeout(fetchVenueLastPrice(chartVenue, sym), 3500);
        if (Number.isFinite(px) && px > 0) {
          lastPrices.set(`${chartVenue}:${sym}`, px);
        }
      } catch {
        /* leave unpriced -> falls back to — */
      }
    });
  }

  const mapped = open.map((p) => {
    const hit = matchedHit.get(p.id);
    const entry = hit && hit.entry > 0 ? hit.entry : Number(p.entry);
    const qty = hit && hit.qty > 0 ? hit.qty : Number(p.qty);
    const leverage = hit && hit.leverage > 0 ? hit.leverage : p.leverage;
    const chartVenue = p.venue && p.venue !== "paper" ? bookVenue(p.venue) : venue;
    const markPrice = lastPrices.get(`${chartVenue}:${p.symbol}`);
    const mark = openPositionMark({
      side: p.side as "long" | "short",
      entry,
      sl: Number(p.sl),
      origSl: p.orig_sl,
      qty,
      riskUsd: p.risk_usd,
      openFee: p.fees_usd,
      markPrice,
      venueUpl: hit && Number.isFinite(hit.upl) ? hit.upl : null,
    });
    return {
      ...p,
      entry,
      qty,
      leverage,
      pnl_usd: mark ? mark.pnlUsd : hit && Number.isFinite(hit.upl) ? hit.upl : p.pnl_usd,
      pnl_r: mark ? mark.pnlR : p.pnl_r,
    };
  });

  return { settings: next, open: mapped };
}

async function resolveLiveExit(
  adapter: ExchangeAdapter,
  acc: ExchangeAccount,
  venue: VenueId,
  pos: {
    symbol: string;
    side: string;
    entry: number | string;
    sl: number | string;
    orig_sl?: number | null;
    qty: number | string;
    risk_usd: number | string;
    fees_usd: number | string;
    opened_at: string;
  },
  fallbackPx: number,
) {
  const side = pos.side as "long" | "short";
  const entry = Number(pos.entry);
  const origPx = origStopPx({
    side,
    entry,
    sl: Number(pos.sl),
    origSl: pos.orig_sl,
    qty: Number(pos.qty),
    risk: Number(pos.risk_usd),
  });
  const slDist = Math.abs(entry - origPx);
  let exit = fallbackPx;
  let pnl: number | null = null;
  let fees: number | null = null;
  if (adapter.fetchTrades) {
    try {
      const openedAt = new Date(pos.opened_at).getTime();
      const trades = await adapter.fetchTrades(acc, {
        symbol: venueSymbol(venue, pos.symbol),
        startTime: Math.max(0, openedAt - 15_000),
      });
      const hit = closeFromVenueTrades({ side, entry, trades, openedAt });
      if (hit) {
        exit = hit.exit;
        pnl = hit.pnl;
        fees = hit.fees;
      }
    } catch {
      /* paper fallback */
    }
  }
  if (pnl == null) {
    const settled = netClosePnl({
      side,
      entry,
      exit,
      qty: Number(pos.qty),
      riskUsd: Number(pos.risk_usd),
      openFee: Number(pos.fees_usd),
    });
    pnl = settled.pnl;
    if (fees == null) fees = settled.fees;
  }
  if (fees == null) {
    const settled = netClosePnl({
      side,
      entry,
      exit,
      qty: Number(pos.qty),
      riskUsd: Number(pos.risk_usd),
      openFee: Number(pos.fees_usd),
    });
    fees = settled.fees;
    if (pnl == null) pnl = settled.pnl;
  }
  const priceR = slDist > 0 ? (side === "long" ? exit - entry : entry - exit) / slDist : 0;
  const pnlR = netPnlR(pnl, Number(pos.risk_usd), priceR);
  return { exit, pnl, pnlR, fees };
}

async function confirmLiveFill(
  adapter: ExchangeAdapter,
  acc: ExchangeAccount,
  symbol: string,
  sl: number,
  tp: number,
  orderId?: string,
): Promise<PlaceOrderResult> {
  let last: ProtectionSnapshot = { onVenue: false, hasSl: false, hasTp: false, unknown: true };
  for (let i = 0; i < 5; i++) {
    try {
      last = await adapter.fetchProtection(acc, { symbol, sl, tp });
      if (!last.unknown && last.onVenue && last.hasSl && last.hasTp) {
        return { ok: true, orderId, message: "fill confirmed · SL/TP on venue" };
      }
      if (!last.unknown && !last.onVenue) break;
    } catch {
      last = { onVenue: false, hasSl: false, hasTp: false, unknown: true };
    }
    if (i < 4) await sleep(400);
  }
  const why = last.unknown
    ? "live fill unconfirmed (venue read failed)"
    : !last.onVenue
      ? "live fill not on venue"
      : `live fill missing ${[!last.hasSl && "SL", !last.hasTp && "TP"].filter(Boolean).join("+")}`;
  try {
    const closed = await adapter.closePosition(acc, symbol);
    const flat = closed.ok || closed.message === "flat";
    if (flat) return { ok: false, orderId, message: `${why} — flattened, no unprotected position left` };
    return { ok: false, liveOpen: true, orderId, message: `${why} — flatten failed (${closed.message})` };
  } catch (e) {
    return {
      ok: false,
      liveOpen: true,
      orderId,
      message: `${why} — flatten failed (${e instanceof Error ? e.message : "close threw"})`,
    };
  }
}

function isOrphanPosition(pos: { signal_reason?: string | null }) {
  return typeof pos.signal_reason === "string" && pos.signal_reason.includes(ORPHAN_MARK);
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

export async function refreshUniverse(minMcap: number, venue: VenueId = "paper", force = false) {
  const floor = minCapUsd(minMcap);
  const book = bookVenue(venue);
  if (
    !force &&
    universeCache &&
    universeCache.venue === book &&
    Date.now() - universeCache.at < UNIVERSE_TTL_MS &&
    universeCache.assets.length
  ) {
    return filterByMinCap(universeCache.assets, floor, (a) => a.marketCapUsd);
  }
  const existing = await listUniverse().catch(() => []);
  const stored = await getSettings().catch(() => null);
  const storedVenue = stored?.universe_venue ? bookVenue(stored.universe_venue) : null;
  const existingAsAssets = (rows: typeof existing): StampedAsset[] =>
    rows.map((a) => ({
      symbol: a.symbol,
      base: a.base,
      name: a.name,
      marketCapUsd: Number(a.market_cap_usd),
      volume24hUsd: Number(a.volume_24h_usd),
      maxLeverage: Number(a.max_leverage),
      venueSymbol: a.venue_symbol ?? a.symbol,
    }));
  if (!force && fallbackRetryAt && Date.now() < fallbackRetryAt && existing.length) {
    return filterByMinCap(existingAsAssets(existing), floor, (a) => a.marketCapUsd);
  }

  let listed: StampedAsset[] = [];
  let listedErr: Error | null = null;
  try {
    listed = await fetchVenueUniverse(book, force);
    fallbackRetryAt = 0;
  } catch (e) {
    listedErr = e instanceof Error ? e : new Error(`${book} listed markets empty`);
    listed = [];
  }
  if (!listed.length && universeCache && universeCache.venue === book && universeCache.assets.length) {
    return filterByMinCap(universeCache.assets, floor, (a) => a.marketCapUsd);
  }
  if (!listed.length) {
    const existingValid = existing.length > 0 && !looksLikeFallbackUniverse(existing);
    if (existing.length && (storedVenue === book || (book === "paper" && existingValid))) {
      fallbackRetryAt = Date.now() + 60_000;
      return filterByMinCap(existingAsAssets(existing), floor, (a) => a.marketCapUsd);
    }
    if (book === "paper") {
      fallbackRetryAt = Date.now() + 60_000;
      if (existing.length) {
        return filterByMinCap(existingAsAssets(existing), floor, (a) => a.marketCapUsd);
      }
      listed = FALLBACK_UNIVERSE.slice();
    } else {
      throw listedErr ?? new Error(`${book} listed markets empty`);
    }
  }
  try {
    await loadPublicLeverageMaps();
  } catch {
    /* stamp with defaults */
  }
  const stamped = await Promise.all(
    listed.map(async (a) => ({
      ...a,
      maxLeverage: a.maxLeverage > 0 ? capLeverage(a.maxLeverage) : await venueMaxLeverage(book, a.symbol),
    })),
  );
  // Never replace an existing >10-coin universe with the 10-coin emergency list.
  if (looksLikeFallbackUniverse(stamped) && existing.length && !looksLikeFallbackUniverse(existing)) {
    return filterByMinCap(existingAsAssets(existing), floor, (a) => a.marketCapUsd);
  }
  await replaceUniverse(stamped);
  if (looksLikeFallbackUniverse(stamped)) {
    universeCache = null;
    await setUniverseVenue("");
  } else {
    await setUniverseVenue(book);
    universeCache = { at: Date.now(), venue: book, assets: stamped };
  }
  return filterByMinCap(stamped, floor, (a) => a.marketCapUsd);
}

export async function restampUniverseLeverage(venue: VenueId) {
  const rows = await listUniverse();
  if (!rows.length) return [];
  const stamped = await Promise.all(
    rows.map(async (a) => ({
      symbol: a.symbol,
      base: a.base,
      name: a.name,
      marketCapUsd: Number(a.market_cap_usd),
      volume24hUsd: Number(a.volume_24h_usd),
      maxLeverage: await venueMaxLeverage(venue, a.symbol),
      venueSymbol: a.venue_symbol ?? a.symbol,
    })),
  );
  await replaceUniverse(stamped);
  await setUniverseVenue(venue);
  return stamped;
}

export async function runTick(opts?: { forceUniverse?: boolean; batch?: number; source?: string }) {
  const t0 = Date.now();
  const source = opts?.source ?? "manual";
  const lock = await acquireTickLock();
  if (!lock) {
    return {
      ok: true,
      skipped: true,
      reason: "tick already running",
      public: publicSettings(await getSettings()),
    };
  }
  const hb = setInterval(() => {
    void heartbeatTickLock(lock);
  }, LOCK_HEARTBEAT_MS);
  hb.unref?.();
  try {
    return await runTickBody({ ...opts, source, t0, lock });
  } finally {
    clearInterval(hb);
    await releaseTickLock(lock);
  }
}

async function runTickBody(opts: { forceUniverse?: boolean; batch?: number; source: string; t0: number; lock: string }) {
  const t0 = opts.t0;
  const settings = await getSettings();
  if (!settings.bot_enabled) {
    await touchTick(opts.source).catch(() => undefined);
    return { ok: true, skipped: true, reason: "bot off", public: publicSettings(await getSettings()) };
  }
  if (shouldSkipBackupTick(opts.source, settings.last_tick_at)) {
    return {
      ok: true,
      skipped: true,
      reason: "recent tick",
      scanned: 0,
      signals: 0,
      opened: 0,
      closed: 0,
      durationMs: Date.now() - t0,
      public: publicSettings(settings),
    };
  }

  const venue = bookVenue(settings.venue);
  const minMcap = minCapUsd(settings.min_market_cap_usd);

  let universe: Array<{
    symbol: string;
    base: string;
    name: string;
    market_cap_usd: number;
    volume_24h_usd: number;
    max_leverage: number;
    venue_symbol?: string | null;
  }>;
  const existingStored = await listUniverse().catch(() => []);
  const storedVenueOk =
    Boolean(settings.universe_venue) &&
    bookVenue(settings.universe_venue) === venue &&
    existingStored.length > 0 &&
    !looksLikeFallbackUniverse(existingStored);
  try {
    const refreshPromise = refreshUniverse(minMcap, venue, Boolean(opts?.forceUniverse));
    // Keep universe refresh from eating the Vercel scan budget when we already have this venue's stored book.
    const fresh =
      storedVenueOk && !opts?.forceUniverse
        ? await withTimeout(refreshPromise, 4_000)
        : await refreshPromise;
    universe = fresh.map((a) => ({
      symbol: a.symbol,
      base: a.base,
      name: a.name,
      market_cap_usd: a.marketCapUsd,
      volume_24h_usd: a.volume24hUsd,
      max_leverage: a.maxLeverage,
      venue_symbol: a.venueSymbol ?? a.symbol,
    }));
  } catch {
    if (storedVenueOk) {
      universe = filterByMinCap(existingStored, minMcap, (a) => Number(a.market_cap_usd));
    } else if (existingStored.length && venue === "paper" && !looksLikeFallbackUniverse(existingStored)) {
      universe = filterByMinCap(existingStored, minMcap, (a) => Number(a.market_cap_usd));
    } else {
      universe = [];
    }
  }

  const open = await listOpenPositions();
  let closed = 0;
  let opened = 0;
  let signals = 0;
  let scanned = 0;

  const openPosChartVenue = (pos: PositionRow): VenueId =>
    pos.venue && pos.venue !== "paper" ? bookVenue(pos.venue) : venue;
  const lastBars = new Map<string, Awaited<ReturnType<typeof fetchKlinesCached>>>();
  const openKeys = new Map<string, { sym: string; chartVenue: VenueId }>();
  for (const pos of open) {
    const chartVenue = openPosChartVenue(pos);
    const k = `${chartVenue}:${pos.symbol}`;
    if (!openKeys.has(k)) openKeys.set(k, { sym: pos.symbol, chartVenue });
  }
  await mapPool([...openKeys.values()], 4, async ({ sym, chartVenue }) => {
    try {
      const bars = await fetchKlinesCached(sym, "5m", 480, chartVenue);
      lastBars.set(`${chartVenue}:${sym}`, bars);
    } catch {
      /* skip */
    }
  });

  let equity = Number(settings.equity_usd);
  let usedMargin = usedMarginUsd(open);
  let available = Math.max(0, equity - usedMargin);
  const wantLive = settings.mode === "live" && venue !== "paper";
  const live =
    wantLive &&
    Boolean(settings.live_enabled) &&
    hasLiveKeys(settings, venue);
  const liveBlock = wantLive && !live
    ? !hasLiveKeys(settings, venue)
      ? `${venue} keys incomplete — live blocked, not opening paper`
      : `live not armed — not opening paper`
    : "";
  const acc = accountFrom(settings, venue === "paper" ? "lighter" : venue);
  const adapter = live ? getAdapter(venue) : null;
  let liveBalReady = !live;
  let liveBookReady = !live;
  if (live && adapter) {
    try {
      const w = await withTimeout(readVenueWallet(adapter, acc), 8000);
      if (w) {
        equity = w.equity;
        available = w.available;
        liveBalReady = true;
      }
    } catch {
      liveBalReady = false;
    }
    if (!liveBalReady) {
      equity = 0;
      available = 0;
    }
    try {
      const pending = await listOrphanFills();
      for (const o of pending) {
        try {
          const res = await adapter.closePosition(acc, venueSymbol(venue, o.symbol));
          if (res.ok || res.message === "flat") {
            await dropOrphanFill(o.symbol);
            continue;
          }
        } catch {
          /* book a desk row so the open-loop retry can flatten */
        }
        try {
          const id = await insertPosition({
            mode: "live",
            venue,
            symbol: o.symbol,
            timeframe: o.timeframe || "5m",
            indicator: o.indicator || "ORPHAN",
            side: o.side,
            entry: o.entry,
            sl: o.sl,
            tp: o.tp,
            qty: o.qty,
            leverage: o.leverage,
            notional: o.notional,
            risk: o.risk,
            fees: o.fees,
            orderId: o.orderId,
            barTime: o.barTime,
            origSl: o.origSl ?? o.sl,
            signalReason: `${o.reason ?? ""} · ${ORPHAN_MARK}`,
            margin: o.notional / Math.max(1, o.leverage),
          });
          if (id) await dropOrphanFill(o.symbol);
        } catch {
          /* keep the JSON breadcrumb */
        }
      }
    } catch {
      /* orphan column may be missing until migrate */
    }
  }

  for (const pos of open) {
    if (pos.mode === "live") {
      if (!live || !adapter) continue;
      if (pos.venue && pos.venue !== "paper" && bookVenue(pos.venue) !== venue) continue;
    }
    if (live && adapter && pos.mode === "live" && isOrphanPosition(pos)) {
      try {
        const res = await adapter.closePosition(acc, venueSymbol(venue, pos.symbol));
        if (res.ok || res.message === "flat") {
          let exitPx = Number(pos.entry);
          try {
            const last = await fetchVenueLastPrice(venue, pos.symbol);
            if (Number.isFinite(last)) exitPx = last;
          } catch {
            /* keep entry */
          }
          const resolved = await resolveLiveExit(adapter, acc, venue, pos, exitPx);
          const holdMs = Math.max(0, Date.now() - new Date(pos.opened_at).getTime());
          await closePosition(pos.id, resolved.exit, "flatten retry", resolved.pnl, resolved.pnlR, {
            holdMs,
            beMoved: false,
            feesUsd: resolved.fees,
          });
          closed += 1;
          continue;
        }
      } catch {
        /* still walk SL/TP below; retry flatten next tick */
      }
    }
    if (live && adapter && pos.mode === "live") {
      const vs = venueSymbol(venue, pos.symbol);
      const side = pos.side as "long" | "short";
      const deskSl = Number(pos.sl);
      const tpNow = Number(pos.tp);
      const qtyNow = Number(pos.qty);
      const entryPx = Number(pos.entry);
      // Venue stop stays the signal stop. Never the entry — a mark tick there is a fee, not a BE.
      const venueSl = origStopPx({
        side,
        entry: entryPx,
        sl: deskSl,
        origSl: pos.orig_sl,
        qty: pos.qty,
        risk: pos.risk_usd,
      });
      try {
        const prot = await adapter.fetchProtection(acc, { symbol: vs, sl: venueSl, tp: tpNow });
        const deskAtEntry = Math.abs(deskSl - entryPx) <= 1e-8 * Math.max(1, entryPx);
        const restoreOrig = deskAtEntry && Math.abs(venueSl - entryPx) > 1e-8 * Math.max(1, entryPx);
        if (!prot.unknown && prot.onVenue && (restoreOrig || !prot.hasSl || !prot.hasTp)) {
          try {
            await adapter.updateStop(acc, {
              symbol: vs,
              side,
              sl: venueSl,
              tp: tpNow,
              qty: qtyNow,
            });
            if (restoreOrig) {
              try {
                await updatePositionSl(pos.id, venueSl);
              } catch {
                /* desk catches up next tick */
              }
            }
          } catch {
            /* retry next tick — do not flatten at entry because the stop read blipped */
          }
        }
      } catch {
        /* next tick retries protection */
      }
    }
    const rawBars = lastBars.get(`${openPosChartVenue(pos)}:${pos.symbol}`);
    if (!rawBars?.length) continue;
    const livePos = Boolean(live && adapter && pos.mode === "live");
    // Both live and paper exit on finished 5m candles; the forming bar is unclosed noise.
    const bars = onlyClosedBars(rawBars, "5m");
    if (!bars.length) continue;
    const side = pos.side as "long" | "short";
    const entry = Number(pos.entry);
    const deskSl = Number(pos.sl);
    let slNow = origStopPx({
      side,
      entry,
      sl: deskSl,
      origSl: pos.orig_sl,
      qty: pos.qty,
      risk: pos.risk_usd,
    });
    const tpNow = Number(pos.tp);
    const tf = (pos.timeframe as Timeframe) in TF_MS ? (pos.timeframe as Timeframe) : "5m";
    const tfMs = TF_MS[tf];
    const openedMs = new Date(pos.opened_at).getTime();
    const barTime = Number(pos.bar_time);
    const start = Number.isFinite(barTime) && barTime > 0 ? barTime + tfMs : openedMs;
    const openFloor = Number.isFinite(openedMs) && openedMs > 0 ? openedMs : undefined;
    const path = Number.isFinite(barTime) && barTime > 0
      ? barsAfterFill(bars, barTime, tfMs, openFloor)
      : bars.filter((b) => b.time >= start - 2000 && (!openFloor || b.time + TF_MS["5m"] > openFloor));
    if (!path.length) continue;
    const initialBeMoved =
      Boolean(Number(pos.be_moved)) && path[0]!.time > start + TF_MS["5m"];
    const walked = walkPath({
      side,
      entry,
      sl: slNow,
      tp: tpNow,
      bars: path,
      beAtR: trexBeAtR(pos.indicator),
      initialBeMoved,
    });
    if (walked.beMoved && (Math.abs(walked.sl - deskSl) > 1e-12 || !Number(pos.be_moved))) {
      const atEntry = Math.abs(walked.sl - entry) <= 1e-8 * Math.max(1, entry);
      // TREX BE is applied inside walkPath on the closed candle. Do not rest that stop
      // on the venue — one tick back through entry would flatten before the target.
      if (!(livePos && atEntry)) {
      let venueOk = true;
      if (live && adapter && pos.mode === "live") {
        try {
          const res = await adapter.updateStop(acc, {
            symbol: venueSymbol(venue, pos.symbol),
            side,
            sl: walked.sl,
            tp: tpNow,
            qty: Number(pos.qty),
          });
          venueOk = res.ok;
        } catch {
          venueOk = false;
        }
      }
      if (venueOk) {
        try {
          await updatePositionSl(pos.id, walked.sl, { beMoved: true });
          slNow = walked.sl;
        } catch {
          /* keep original stop */
        }
      }
      }
    }
    const reason = walked.hit?.reason ?? null;
    if (reason) {
      const why = reason;
      const paperExit = walked.hit!.exit;
      if (live && adapter && pos.mode === "live") {
        let last = paperExit;
        try {
          const px = await fetchVenueLastPrice(venue, pos.symbol);
          if (Number.isFinite(px) && px > 0) last = px;
        } catch {
          /* if the last price is unread, do not market-flatten at a guess */
          continue;
        }
        // Wick tagged the paper level and came back to entry. Leave the resting
        // limit stop; a market close here is the fee loop, not the paper result.
        if (liveFillReverted({ entry, exit: paperExit, last })) continue;
        try {
          const res = await adapter.closePosition(acc, venueSymbol(venue, pos.symbol));
          if (!res.ok) continue;
        } catch {
          continue;
        }
      }
      const origPx = origStopPx({
        side,
        entry,
        sl: Number(pos.sl),
        origSl: pos.orig_sl,
        qty: pos.qty,
        risk: pos.risk_usd,
      });
      const until = walked.hit ? path.filter((b) => b.time <= walked.hit!.barTime) : path;
      const { maeR, mfeR } = pathExcursion({ side, entry, origSl: origPx, bars: until });
      const openMs = Number.isFinite(barTime) && barTime > 0 ? barTime : openedMs;
      const closeMs = walked.hit?.barTime ?? Date.now();
      let exit = walked.hit!.exit;
      const settled = netClosePnl({
        side,
        entry,
        exit,
        qty: Number(pos.qty),
        riskUsd: Number(pos.risk_usd),
        openFee: Number(pos.fees_usd),
      });
      let pnl = settled.pnl;
      let pnlR = settled.pnlR;
      let fees = settled.fees;
      if (live && adapter && pos.mode === "live") {
        const resolved = await resolveLiveExit(adapter, acc, venue, pos, exit);
        exit = resolved.exit;
        pnl = resolved.pnl;
        pnlR = resolved.pnlR;
        fees = resolved.fees;
      }
      await closePosition(pos.id, exit, why, pnl, pnlR, {
        maeR,
        mfeR,
        barsHeld: walked.barsHeld,
        holdMs: Math.max(0, closeMs - openMs),
        beMoved: walked.beMoved,
        feesUsd: fees,
      });
      if (live && pos.mode === "live") {
        /* equity comes from the venue wallet, not the paper delta */
      } else {
        equity += pnl;
        await bumpEquity(pnl);
      }
      closed += 1;
    }
  }

  let venueBook: Array<{ symbol: string; side: "long" | "short"; qty: number }> | null = null;
  let walletAfterClose = false;
  if (live && adapter) {
    try {
      const exPos = await adapter.fetchPositions(acc);
      venueBook = exPos;
      liveBookReady = true;
      const still = await listOpenPositions();
      for (const pos of still) {
        if (pos.mode !== "live") continue;
        if (pos.venue && pos.venue !== "paper" && bookVenue(pos.venue) !== venue) continue;
        const age = Date.now() - new Date(pos.opened_at).getTime();
        if (age < 45_000) continue;
        const onEx = exPos.some((p) => sameCoin(p.symbol, pos.symbol) || sameCoin(p.symbol, venueSymbol(venue, pos.symbol)));
        if (onEx) continue;
        let exitPx = Number(pos.entry);
        try {
          const last = await fetchVenueLastPrice(venue, pos.symbol);
          if (Number.isFinite(last)) exitPx = last;
        } catch {
          /* keep entry */
        }
        const resolved = await resolveLiveExit(adapter, acc, venue, pos, exitPx);
        const holdMs = Math.max(0, Date.now() - new Date(pos.opened_at).getTime());
        await closePosition(pos.id, resolved.exit, "venue", resolved.pnl, resolved.pnlR, {
          holdMs,
          beMoved: false,
          feesUsd: resolved.fees,
        });
        closed += 1;
      }
    } catch {
      liveBookReady = false;
      /* venue read failed — keep desk rows, do not treat as all-flat */
    }
    if (liveBalReady) {
      try {
        const w = await withTimeout(readVenueWallet(adapter, acc), 5000);
        if (w) {
          equity = w.equity;
          available = w.available;
          walletAfterClose = true;
        }
      } catch {
        /* keep last live wallet */
      }
    }
  }

  const stillOpen = await listOpenPositions();
  const held = coinsHeld(
    stillOpen.map((p) => p.symbol),
    venueBook?.map((p) => p.symbol),
  );
  const filledBars = new Set<string>();
  try {
    const recent = await listBarFills(Date.now() - TF_MS["4h"] * 2);
    for (const row of recent) {
      filledBars.add(barFillKey(row.symbol, row.timeframe, Number(row.bar_time)));
    }
  } catch {
    for (const p of stillOpen) {
      if (p.bar_time) filledBars.add(barFillKey(p.symbol, p.timeframe, Number(p.bar_time)));
    }
  }
  usedMargin = usedMarginUsd(stillOpen);
  if (!walletAfterClose) {
    available = Math.max(0, equity - usedMargin);
  }

  const scanDone = {
    "5m": Number(settings.scan_done_5m) || 0,
    "15m": Number(settings.scan_done_15m) || 0,
    "1h": Number(settings.scan_done_1h) || 0,
    "4h": Number(settings.scan_done_4h) || 0,
  };
  const nowMs = Date.now();
  const engineGates = parseEngineGates(settings.engine_gates);
  const sideGates = parseSideGates(settings.engine_gates);
  const tfs = armedTimeframes(dueTimeframes(nowMs, scanDone, opts.source), engineGates);
  const anyArmed = hasAnyArmedEngine(engineGates);
  if (!tfs.length) {
    const ms = Date.now() - t0;
    const reason = anyArmed ? "waiting for next closed bar" : "all engines off";
    if (closed > 0) {
      await logScan(
        0,
        0,
        0,
        closed,
        ms,
        `closed ${closed} on bar · ${reason} · ${venue} (${universe.length} perps)`,
        opts.source,
      ).catch(() => touchTick(opts.source));
    } else {
      await touchTick(opts.source).catch(() => undefined);
    }
    return {
      ok: true,
      skipped: true,
      reason,
      scanned: 0,
      signals: 0,
      opened: 0,
      closed,
      durationMs: ms,
      coins: 0,
      universe: universe.length,
      tfs,
      public: publicSettings(await getSettings()),
    };
  }

  const tradeable = universe;
  const batch = safeScanBatch(opts?.batch ?? Number(settings.scan_batch), tradeable.length, tfs, venue, MAX_BATCH);
  const coolingMs = venueCooldownRemainingMs(venue);
  if (coolingMs > 0 && tradeable.length && batch > 0) {
    const ms = Date.now() - t0;
    if (closed > 0) {
      await logScan(
        0,
        0,
        0,
        closed,
        ms,
        `closed ${closed} on bar · cooldown ${Math.ceil(coolingMs / 1000)}s · ${venue} (${tradeable.length} perps)`,
        opts.source,
      ).catch(() => touchTick(opts.source));
    } else {
      await touchTick(opts.source).catch(() => undefined);
    }
    return {
      ok: true,
      skipped: true,
      reason: "rate limited",
      retryAfterMs: coolingMs,
      scanned: 0,
      signals: 0,
      opened: 0,
      closed,
      durationMs: ms,
      coins: 0,
      universe: universe.length,
      tfs,
      public: publicSettings(await getSettings()),
    };
  }
  const closed5m = latestClosedOpen(TF_MS["5m"], nowMs);
  const cursors = parseCursors(settings.scan_cursors);
  if (!settings.scan_cursors) {
    const legacy = Number(settings.scan_cursor) || 0;
    const epoch = Number(settings.scan_epoch_ms) || 0;
    cursors["5m"] = { c: legacy, e: epoch };
  }
  type TfWork = { tf: Timeframe; closedOpen: number; cur: number; slice: typeof tradeable; done: boolean[] };
  const tfWork: TfWork[] = tfs.map((tf) => {
    const closedOpen = latestClosedOpen(TF_MS[tf], nowMs);
    const saved = cursors[tf] ?? { c: 0, e: 0 };
    const cur = saved.e !== closedOpen && closedOpen > 0 ? 0 : saved.c;
    const slice: typeof tradeable = [];
    const n = Math.min(batch, tradeable.length);
    for (let k = 0; k < n; k++) slice.push(tradeable[(cur + k) % Math.max(1, tradeable.length)]!);
    return { tf, closedOpen, cur, slice, done: slice.map(() => false) };
  });
  const planned = new Map<string, Timeframe[]>();
  const slice: typeof tradeable = [];
  const tagged = tfWork.map((w) => w.slice.map((a) => ({ a, tf: w.tf })));
  for (const row of interleaveSlices(tagged)) {
    const list = planned.get(row.a.symbol);
    if (list) {
      if (!list.includes(row.tf)) list.push(row.tf);
    } else {
      planned.set(row.a.symbol, [row.tf]);
      slice.push(row.a);
    }
  }

  type Found = {
    symbol: string;
    timeframe: Timeframe;
    indicator: string;
    side: "long" | "short";
    entry: number;
    sl: number;
    tp: number;
    rr: number;
    atr: number;
    reason: string;
    barTime: number;
  };
  const found: Found[] = [];
  const seenSig = new Set<string>();
  const deadline = Math.max(Date.now() + 2_500, t0 + tickBudgetMs());
  let scannedCoins = 0;
  const lastN = scanLastN(opts.source);
  const finished = new Set<string>();
  const attempted = new Set<string>();
  let rateLimited = false;

  if (Date.now() + 1_500 < deadline) {
  await mapPool(slice, SCAN_CONCURRENCY, async (asset) => {
    if (Date.now() > deadline || rateLimited || venueCooldownRemainingMs(venue) > 0) return;
    attempted.add(asset.symbol);
    try {
    const tfsHere = planned.get(asset.symbol) ?? tfs;
    const need = new Set<KlineTf>(tfsHere);
    for (const tf of tfsHere) {
      need.add(HTF_OF[tf]);
      need.add(HTF2_OF[tf]);
    }
    const loaded = new Map<KlineTf, Awaited<ReturnType<typeof fetchKlinesCached>>>();
    await mapPool([...need], TF_FETCH_CONCURRENCY, async (tf) => {
      if (rateLimited || Date.now() > deadline) {
        loaded.set(tf, []);
        return;
      }
      const limit = tf === "1d" || tf === "1w" ? 80 : SCAN_BARS;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const bars = await fetchKlinesCached(asset.symbol, tf, limit, venue);
          if (bars.length) {
            loaded.set(tf, bars);
            return;
          }
        } catch (err) {
          if (isRateLimitError(err)) {
            rateLimited = true;
            throw err;
          }
          /* retry once — empty is not cached */
        }
      }
      loaded.set(tf, []);
    });
    let any = false;
    const scannedTf = new Set<Timeframe>();
    for (const tf of tfsHere) {
      const names = scanNames(tf, engineGates);
      if (!names.length) continue;
      const raw = loaded.get(tf) ?? [];
      const closedBars = onlyClosedBars(raw, tf);
      if (closedBars.length < MIN_BARS) {
        if (raw.length) scannedTf.add(tf);
        continue;
      }
      scannedTf.add(tf);
      const htfTf = HTF_OF[tf];
      const htf2Tf = HTF2_OF[tf];
      const htfClosed = onlyClosedBars(loaded.get(htfTf) ?? [], htfTf);
      const htf2Closed = onlyClosedBars(loaded.get(htf2Tf) ?? [], htf2Tf);
      scanned += 1;
      any = true;
      const sigs = scanBarClosed(
        closedBars,
        tf,
        htfClosed.length > 20 ? htfClosed : undefined,
        lastN,
        htf2Closed.length > 10 ? htf2Closed : undefined,
        names,
      );
      for (const s of sigs) {
        const key = `${asset.symbol}|${tf}|${s.indicator}|${s.barTime}`;
        if (seenSig.has(key)) continue;
        seenSig.add(key);
        found.push({
          symbol: asset.symbol,
          timeframe: tf,
          indicator: s.indicator,
          side: s.side,
          entry: s.entry,
          sl: s.sl,
          tp: s.tp,
          rr: s.rr,
          atr: s.atr,
          reason: s.reason,
          barTime: s.barTime,
        });
      }
    }
    if (any) scannedCoins += 1;
    finished.add(asset.symbol);
    for (const work of tfWork) {
      const idx = work.slice.findIndex((a) => a.symbol === asset.symbol);
      if (idx >= 0 && scannedTf.has(work.tf)) work.done[idx] = true;
    }
    } catch (err) {
      if (isRateLimitError(err)) rateLimited = true;
      /* timeout/kline throw: handled below if isolated */
    }
  });
  }
  const scanIncomplete = Boolean(slice.length) && finished.size < slice.length;
  if (tradeable.length && slice.length) {
    const nextCursors: Record<string, TfCursor> = { ...cursors };
    const done: { "5m"?: number; "15m"?: number; "1h"?: number; "4h"?: number } = {};
    let next = Number(settings.scan_cursor) || 0;
    for (const work of tfWork) {
      // If at least one coin in this TF succeeded, don't let one bad/empty coin at index 0 wedge prefixCompleted at 0.
      if (work.done.some(Boolean)) {
        for (let idx = 0; idx < work.slice.length; idx++) {
          const sym = work.slice[idx]?.symbol;
          if (!work.done[idx] && sym && attempted.has(sym) && finished.has(sym)) {
            work.done[idx] = true;
          }
        }
      }
      const prefix = prefixCompleted(work.done);
      const stepped = nextTfCursor({
        cur: work.cur,
        epoch: work.closedOpen,
        closedOpen: work.closedOpen,
        universeLen: tradeable.length,
        prefixDone: prefix,
      });
      nextCursors[work.tf] = stepped.cursor;
      if (work.tf === "5m") next = stepped.cursor.c;
      if (stepped.wrapped) done[work.tf] = work.closedOpen;
    }
    try {
      await markScanProgress({
        cursor: next,
        epochMs: closed5m,
        cursors: nextCursors,
        done: Object.keys(done).length ? done : undefined,
      });
    } catch {
      await setScanCursor(next);
    }
  }

  signals = found.length;
  const remainingSlots = slotsLeft(settings.max_positions, stillOpen.length, venueBook?.length ?? 0);
  let used = 0;
  const htfMax = clampHtfMaxPositions(settings.htf_max_positions);
  let htfOpen = countHtfOpen(stillOpen.map((p) => p.timeframe));
  const capitalPctDefault = Number(settings.capital_pct) || DEFAULT_CAPITAL_PCT;
  const capitalBase = parseCapitalBase(settings.capital_base);
  const levSizeTiers = parseLevSizeTiers(settings.lev_size_tiers);
  const userLevCap = Math.min(200, Math.max(1, Math.round(Number(settings.max_leverage) || 200)));
  const rawStackCount = Number(settings.stack_lev_count);
  const stackCount = Number.isFinite(rawStackCount) ? Math.max(0, Math.round(rawStackCount)) : 2;
  const stackCap = Math.min(200, Math.max(1, Math.round(Number(settings.stack_lev_cap) || 75)));
  const levMemo = new Map<string, number>();
  const openLevs = stillOpen.map((p) => Number(p.leverage) || 0);
  const pendingTelegram: TelegramSignal[] = [];

  async function coinMaxLev(sym: string) {
    let n = levMemo.get(sym);
    if (!n) {
      n = capLeverage(await resolveMaxLeverage(venue, venue === "paper" ? sym : venueSymbol(venue, sym), acc));
      levMemo.set(sym, n);
    }
    return n;
  }

  for (const s of found) {
    let taken = false;
    let skip = "";
    const coin = fillCoin(s.symbol);
    const barKey = barFillKey(s.symbol, s.timeframe, s.barTime);
    const stale = !isFreshSignal(s.barTime, s.timeframe, Date.now());
    skip = skipFill({
      stale,
      sideOn: isSideOn(sideGates, s.indicator, s.side),
      coin,
      barKey,
      held,
      filledBars,
      used,
      remaining: remainingSlots,
      htf: isHtfTf(s.timeframe),
      htfOpen,
      htfMax,
      liveUnread:
        live && (!liveBalReady || !liveBookReady)
          ? !liveBalReady
            ? "live balance unread — not sending"
            : "live positions unread — not sending"
          : "",
    });
    if (!skip && (await alreadyFilled({
      symbol: s.symbol,
      timeframe: s.timeframe,
      indicator: s.indicator,
      side: s.side,
      entry: s.entry,
      barTime: s.barTime,
    }))) {
      skip = "already filled";
      filledBars.add(barKey);
    }
    if (!skip) {
      if (live && adapter && liveBalReady) {
        try {
          const w = await withTimeout(readVenueWallet(adapter, acc), 5000);
          if (w) {
            equity = w.equity;
            available = Math.min(available, w.available);
          }
        } catch {
          /* keep the last free pile */
        }
      }
      let paperFillPx = 0;
      if (!live && !liveBlock) {
        let marketPx = s.entry;
        try {
          const last = await withTimeout(fetchVenueLastPrice(venue, s.symbol), 5000);
          if (Number.isFinite(last) && last > 0) marketPx = last;
        } catch {
          /* fall back to signal entry if ticker read fails */
        }
        paperFillPx = applyMarketSlippage({ price: marketPx, side: s.side });
      }
      const coinMax = await coinMaxLev(s.symbol);
      const lev = Math.min(stackedUserLevCap(userLevCap, openLevs, stackCount, stackCap), coinMax);
      // Bucket on the coin's venue max, not the used (user/stack-capped) leverage.
      const capitalPct = capitalPctForLeverage(coinMax, capitalPctDefault, levSizeTiers);
      const entryForSizing = !live && paperFillPx > 0 ? paperFillPx : s.entry;
      const sized = sizePosition({
        equity,
        capitalPct,
        entry: entryForSizing,
        sl: s.sl,
        leverage: lev,
        usedMargin,
        available,
        capitalBase,
      });
      if (!sized) skip = available <= 0 ? "no free capital" : "size too small";
      else {
        let orderId: string | undefined;
        let placedLive = false;
        let orphan = false;
        let liveFillPx = 0;
        let liveFillQty = 0;
        let liveFillSl = s.sl;
        let liveFillTp = s.tp;
        let liveFillFees = sized.fees;
        let liveStopsPlaced = false;
        let liveLevActual = 0;
        if (liveBlock) skip = liveBlock;
        else if (live) {
          const ad = getAdapter(venue);
          if (!ad) skip = "no adapter";
          else if (!hasLiveKeys(settings, venue)) skip = `${venue} keys missing`;
          else if (!(await heartbeatTickLock(opts.lock))) skip = "tick lock lost";
          else {
            held.add(coin);
            try {
              const res = await ad.placeOrder(acc, {
                symbol: venueSymbol(venue, s.symbol),
                side: s.side,
                qty: sized.qty,
                leverage: lev,
                sl: s.sl,
                tp: s.tp,
                entry: s.entry,
              });
              if (res.fillPrice && res.fillPrice > 0) liveFillPx = res.fillPrice;
              if (res.filledQty && res.filledQty > 0) liveFillQty = res.filledQty;
              if (res.sl && res.sl > 0) {
                liveFillSl = res.sl;
                liveStopsPlaced = true;
              }
              if (res.tp && res.tp > 0) {
                liveFillTp = res.tp;
                liveStopsPlaced = true;
              }
              if (res.feeUsd != null && Number.isFinite(res.feeUsd)) liveFillFees = res.feeUsd;
              let final = res;
              if (res.ok || res.liveOpen || res.orderId) {
                if (res.ok || (!res.liveOpen && res.orderId)) {
                  final = await confirmLiveFill(
                    ad,
                    acc,
                    venueSymbol(venue, s.symbol),
                    liveFillSl,
                    liveFillTp,
                    res.orderId,
                  );
                }
              }
              if (final.ok) {
                orderId = final.orderId ?? res.orderId;
                placedLive = true;
              } else if (final.liveOpen) {
                orderId = final.orderId ?? res.orderId;
                placedLive = true;
                orphan = true;
              } else {
                skip = final.message;
              }
            } catch (e) {
              skip = e instanceof Error ? e.message : "order threw";
              try {
                const vs = venueSymbol(venue, s.symbol);
                const prot = await ad.fetchProtection(acc, { symbol: vs, sl: liveFillSl, tp: liveFillTp });
                if (!prot.unknown && prot.onVenue) {
                  const check = await confirmLiveFill(ad, acc, vs, liveFillSl, liveFillTp);
                  if (check.ok) {
                    orderId = check.orderId;
                    placedLive = true;
                    skip = "";
                  } else if (check.liveOpen) {
                    orderId = check.orderId;
                    placedLive = true;
                    orphan = true;
                    skip = "";
                  } else {
                    skip = check.message;
                  }
                }
              } catch {
                /* keep skip; nothing confirmed on venue */
              }
            }
            if (!placedLive) held.delete(coin);
          }
        } else if (paperFillPx > 0) {
          if ((s.side === "long" && paperFillPx <= s.sl) || (s.side === "short" && paperFillPx >= s.sl)) {
            skip = "sl already breached";
          } else {
            const rebased = rebaseStopsFromFill({
              paperEntry: s.entry,
              fill: paperFillPx,
              sl: s.sl,
              tp: s.tp,
            });
            const minTpMove = paperFillPx * ((2 * FEE_BPS) / 10_000);
            if (!(Math.abs(rebased.tp - paperFillPx) > minTpMove)) {
              skip = "sl too close";
            } else {
              liveFillPx = paperFillPx;
              liveFillSl = rebased.sl;
              liveFillTp = rebased.tp;
            }
          }
        }
        if (placedLive && adapter) {
          try {
            const book = await adapter.fetchPositions(acc);
            const hit = book.find(
              (p) => sameCoin(p.symbol, s.symbol) || sameCoin(p.symbol, venueSymbol(venue, s.symbol)),
            );
            if (hit) {
              if (hit.entry > 0) liveFillPx = hit.entry;
              if (hit.qty > 0) liveFillQty = hit.qty;
              if (hit.leverage > 0) liveLevActual = hit.leverage;
            }
          } catch {
            /* keep order result */
          }
          if (liveFillPx > 0) {
            const rebased = rebaseStopsFromFill({
              paperEntry: s.entry,
              fill: liveFillPx,
              sl: s.sl,
              tp: s.tp,
            });
            const px = Math.max(1e-8, liveFillPx);
            const slDrift = Math.abs(rebased.sl - liveFillSl) / px;
            const tpDrift = Math.abs(rebased.tp - liveFillTp) / px;
            liveFillSl = rebased.sl;
            liveFillTp = rebased.tp;
            if (!liveStopsPlaced || slDrift > 1e-4 || tpDrift > 1e-4) {
              try {
                await adapter.updateStop(acc, {
                  symbol: venueSymbol(venue, s.symbol),
                  side: s.side,
                  sl: liveFillSl,
                  tp: liveFillTp,
                  qty: liveFillQty || sized.qty,
                });
                liveStopsPlaced = true;
              } catch {
                /* SL/TP already on book at fill prices (Aster rebases inside placeOrder) */
              }
            }
          }
        }
        if (!skip) {
          const fillEntry = liveFillPx > 0 ? liveFillPx : s.entry;
          const fillQty = liveFillQty > 0 ? liveFillQty : sized.qty;
          const fillSl = liveFillSl;
          const fillTp = liveFillTp;
          const fillNotional = fillQty * fillEntry;
          const fillLev = liveLevActual > 0 ? liveLevActual : lev;
          const fillMargin = fillNotional / Math.max(1, fillLev);
          const fillRisk = fillQty * Math.abs(fillEntry - fillSl);
          const fillFees = liveFillPx > 0 ? (liveFillFees || (fillNotional * FEE_BPS) / 10000) : sized.fees;
          const fill = {
            mode: live ? "live" : "paper",
            venue,
            symbol: s.symbol,
            timeframe: s.timeframe,
            indicator: s.indicator,
            side: s.side,
            entry: fillEntry,
            sl: fillSl,
            tp: fillTp,
            qty: fillQty,
            leverage: Math.min(fillLev, lev),
            notional: fillNotional || sized.notional,
            risk: fillRisk || sized.risk,
            fees: fillFees,
            orderId,
            barTime: s.barTime,
            origSl: fillSl,
            atr: s.atr,
            equityAtOpen: equity,
            rrPlanned: s.rr,
            margin: fillMargin,
          };
          const reason = orphan ? `${s.reason} · ${ORPHAN_MARK}` : s.reason;
          async function flattenLive() {
            if (!adapter) return false;
            try {
              const res = await adapter.closePosition(acc, venueSymbol(venue, s.symbol));
              return res.ok || res.message === "flat";
            } catch {
              return false;
            }
          }
          let bookFill = true;
          if (placedLive && (leverageOverCap(fillLev, lev) || marginOverBudget(fillMargin, sized.margin))) {
            skip = leverageOverCap(fillLev, lev) ? "leverage over cap" : "margin over cap";
            const flat = await flattenLive();
            if (flat) {
              bookFill = false;
              held.delete(coin);
              filledBars.add(barKey);
            } else {
              orphan = true;
            }
          }
          function markTaken() {
            held.add(coin);
            filledBars.add(barKey);
            openLevs.push(Math.min(fillLev, lev));
            used += 1;
            opened += 1;
            if (isHtfTf(s.timeframe)) htfOpen += 1;
            usedMargin += fillMargin;
            available = Math.max(0, available - fillMargin);
            taken = true;
          }
          async function bookOrphan() {
            return insertPosition({ ...fill, signalReason: `${s.reason} · ${ORPHAN_MARK}` });
          }
          async function stashOrphan() {
            try {
              await rememberOrphanFill({
                venue: fill.venue,
                symbol: fill.symbol,
                side: fill.side,
                qty: fill.qty,
                entry: fill.entry,
                sl: fill.sl,
                tp: fill.tp,
                leverage: fill.leverage,
                notional: fill.notional,
                risk: fill.risk,
                fees: fill.fees,
                timeframe: fill.timeframe,
                indicator: fill.indicator,
                barTime: fill.barTime,
                orderId: fill.orderId,
                origSl: fill.origSl,
                reason: s.reason,
              });
              return true;
            } catch {
              try {
                await logScan(0, 0, 0, 0, 0, `${ORPHAN_MARK} ${fill.symbol}`, opts.source, { touch: false });
              } catch {
                /* venue fetchPositions still retries next tick */
              }
              return false;
            }
          }
          if (bookFill) {
          try {
            const id = await insertPosition({
              ...fill,
              signalReason: orphan ? `${s.reason} · ${ORPHAN_MARK}` : reason,
            });
            if (!id) {
              skip = "already filled";
              filledBars.add(barKey);
              if (placedLive) {
                const flat = await flattenLive();
                if (!flat) {
                  const retry = await bookOrphan().catch(() => 0);
                  if (retry) {
                    markTaken();
                    skip = ORPHAN_MARK;
                  } else {
                    await stashOrphan();
                    skip = ORPHAN_MARK;
                  }
                } else {
                  held.delete(coin);
                }
              }
            } else {
              markTaken();
              if (orphan) skip = ORPHAN_MARK;
            }
          } catch (e) {
            skip = e instanceof Error ? e.message : "position insert failed";
            if (placedLive) {
              const flat = await flattenLive();
              if (!flat) {
                try {
                  const retry = await bookOrphan();
                  if (retry) {
                    markTaken();
                    skip = ORPHAN_MARK;
                  } else {
                    await stashOrphan();
                    skip = ORPHAN_MARK;
                  }
                } catch {
                  await stashOrphan();
                  skip = ORPHAN_MARK;
                }
              } else {
                held.delete(coin);
              }
            }
          }
          }
        }
      }
    }
    try {
      const saved = await insertSignal({
        barTime: s.barTime,
        symbol: s.symbol,
        timeframe: s.timeframe,
        indicator: s.indicator,
        side: s.side,
        entry: s.entry,
        sl: s.sl,
        tp: s.tp,
        rr: s.rr,
        atr: s.atr,
        reason: s.reason,
        taken,
        skipReason: skip || undefined,
      });
      if (saved.created) {
        pendingTelegram.push({
          symbol: s.symbol,
          timeframe: s.timeframe,
          indicator: s.indicator,
          side: s.side,
          entry: s.entry,
          sl: s.sl,
          tp: s.tp,
          rr: s.rr,
          reason: s.reason,
          taken,
          skip: skip || "",
        });
      }
    } catch {
      /* schema mismatch must not abort the rest of the tick */
    }
  }

  if (pendingTelegram.length) {
    try {
      await notifySignalsTelegram(settings, venue, pendingTelegram);
    } catch {
      /* a telegram outage must not change the tick */
    }
  }

  const freshSettings = await getSettings();
  let snapshotEqu = Number(freshSettings.equity_usd);
  if (live && adapter && liveBalReady) {
    try {
      const w = await withTimeout(readVenueWallet(adapter, acc), 5000);
      if (w) {
        snapshotEqu = w.equity;
      }
    } catch {
      /* snapshot whatever is stored */
    }
  }
  await snapshotEquity(snapshotEqu, (await listOpenPositions()).length, freshSettings.mode);
  const ms = Date.now() - t0;
  if (rateLimited && scanned === 0 && closed === 0 && signals === 0) {
    await touchTick(opts.source).catch(() => undefined);
    return {
      ok: true,
      skipped: true,
      reason: "rate limited",
      retryAfterMs: venueCooldownRemainingMs(venue) || 60_000,
      scanned: 0,
      signals: 0,
      opened: 0,
      closed: 0,
      durationMs: ms,
      coins: 0,
      universe: universe.length,
      tfs,
      public: publicSettings(await getSettings()),
    };
  }
  const heads = slice.slice(0, 8).map((s) => s.base).join(",");
  const sweepSuffix = rateLimited
    ? " · paused on 429"
    : scanIncomplete
      ? " · sweep continues next minute"
      : " · fresh close";
  const note = `${scannedCoins}/${tradeable.length} ${venue} perps · chart ${chartHostLabel(venue)} · ${tfs.join("/")}${sweepSuffix} · ${heads}${slice.length > 8 ? "…" : ""}${liveBlock ? ` · ${liveBlock}` : ""}`;
  await logScan(scanned, signals, opened, closed, ms, note, opts.source);

  return {
    ok: true,
    skipped: false,
    scanned,
    signals,
    opened,
    closed,
    durationMs: ms,
    coins: scannedCoins,
    universe: universe.length,
    tfs,
    batch: slice.map((s) => s.symbol),
    public: publicSettings(await getSettings()),
  };
}

export async function markToMarket(symbol: string, venue: VenueId = "paper") {
  return fetchVenueLastPrice(venue, symbol);
}
