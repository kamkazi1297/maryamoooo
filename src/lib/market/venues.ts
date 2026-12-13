import { type Bar, type KlineTf, type VenueId } from "@/lib/engine/types";
import { resolveHyperliquidCoin } from "@/lib/exchanges/hyperliquid";
import { fetchLighterMarkets } from "@/lib/exchanges/lighter";
import { coinOf, nativeSymbol } from "@/lib/exchanges/meta";
import { ourbitKlineInterval } from "@/lib/exchanges/ourbit-sign";
import { getAdapter } from "@/lib/exchanges/registry";
import type { ListedMarket } from "@/lib/exchanges/types";
import { fetchKlines as fetchPaperKlines, fetchLastPrice as fetchPaperLastPrice } from "./binance";
import { isRateLimitError, parseRetryAfterMs, RateLimitError } from "./cooldown";
import {
  barFromBinanceRow,
  barFromHlCandle,
  barFromLighterCandle,
  barsFromOurbitKline,
  klineWindow,
  sortBars,
} from "./ohlcv";

export type { ListedMarket };

export { barFromBinanceRow, barFromHlCandle, barFromLighterCandle, barsFromOurbitKline, klineWindow, sortBars };

const LIGHTER_TF: Record<KlineTf, string | null> = {
  "5m": "5m",
  "15m": "15m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1d",
  "1w": "1w",
};

type Cache<T> = { at: number; value: T };
const listedCache = new Map<VenueId, Cache<ListedMarket[]>>();
const LISTED_TTL_MS = 15 * 60_000;

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  let lastErr: Error | null = null;
  for (let i = 0; i < 2; i++) {
    const res = await fetch(url, {
      ...init,
      headers: { Accept: "application/json", ...(init?.headers ?? {}) },
      signal: init?.signal ?? AbortSignal.timeout(12_000),
    });
    if (res.status === 429 || res.status === 418) {
      throw new RateLimitError(`market ${res.status}`, {
        status: res.status,
        retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after"), res.status === 418 ? 180_000 : 60_000),
      });
    }
    if (res.status >= 500) {
      lastErr = new Error(`market ${res.status}`);
      if (i === 0) await new Promise((r) => setTimeout(r, 300));
      continue;
    }
    if (!res.ok) throw new Error(`market ${res.status}`);
    return res.json() as Promise<T>;
  }
  throw lastErr ?? new Error("market error");
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  return getJson<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
}

async function fetchPaperListed(): Promise<ListedMarket[]> {
  const adapter = getAdapter("aster");
  if (!adapter) throw new Error("aster listed markets empty");
  return adapter.listMarkets();
}

async function listedFromVenue(venue: VenueId): Promise<ListedMarket[]> {
  if (venue === "paper") return fetchPaperListed();
  const adapter = getAdapter(venue);
  if (!adapter) return fetchPaperListed();
  return adapter.listMarkets();
}

/** Public listed perps on that venue. Throws if the venue book cannot be read. */
export async function fetchListedMarkets(venue: VenueId, force = false): Promise<ListedMarket[]> {
  const hit = listedCache.get(venue);
  if (!force && hit && Date.now() - hit.at < LISTED_TTL_MS && hit.value.length) return hit.value;
  const rows = await listedFromVenue(venue);
  const cleaned = rows.filter((r) => r.base);
  if (cleaned.length < 8) throw new Error(`${venue} listed markets empty`);
  listedCache.set(venue, { at: Date.now(), value: cleaned });
  return cleaned;
}

export function clearListedCache(venue?: VenueId) {
  if (venue) listedCache.delete(venue);
  else listedCache.clear();
}

async function fetchAsterKlines(symbol: string, tf: KlineTf, limit: number): Promise<Bar[]> {
  const q = new URLSearchParams({
    symbol: nativeSymbol("aster", symbol),
    interval: tf,
    limit: String(Math.min(1500, limit)),
  });
  const rows = await getJson<Array<Array<number | string>>>(`https://fapi.asterdex.com/fapi/v1/klines?${q}`);
  return sortBars((rows ?? []).map(barFromBinanceRow).filter((b): b is Bar => Boolean(b)), limit);
}

async function fetchOurbitKlines(symbol: string, tf: KlineTf, limit: number): Promise<Bar[]> {
  const { start, end, count } = klineWindow(tf, Math.min(2000, limit));
  const q = new URLSearchParams({
    interval: ourbitKlineInterval(tf),
    start: String(Math.floor(start / 1000)),
    end: String(Math.floor(end / 1000)),
  });
  const json = await getJson<{
    data?: { time?: number[]; open?: number[]; high?: number[]; low?: number[]; close?: number[]; vol?: number[] };
  }>(`https://futures.ourbit.com/api/v1/contract/kline/${nativeSymbol("ourbit", symbol)}?${q}`, {
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  return barsFromOurbitKline(json.data, count);
}

async function fetchHyperliquidKlines(symbol: string, tf: KlineTf, limit: number): Promise<Bar[]> {
  const { start, end } = klineWindow(tf, Math.min(5000, limit));
  const coin = await resolveHyperliquidCoin(symbol);
  const rows = await postJson<Array<Parameters<typeof barFromHlCandle>[0]>>("https://api.hyperliquid.xyz/info", {
    type: "candleSnapshot",
    req: { coin, interval: tf, startTime: start, endTime: end },
  });
  return sortBars((Array.isArray(rows) ? rows : []).map(barFromHlCandle).filter((b): b is Bar => Boolean(b)), limit);
}

async function fetchLighterKlines(symbol: string, tf: KlineTf, limit: number): Promise<Bar[]> {
  const resolutions = tf === "1w" ? ["1w", "7d", "1d"] : [LIGHTER_TF[tf]];
  const markets = await fetchLighterMarkets();
  const base = coinOf(symbol);
  const row = markets.find((m) => m.coin === base);
  if (!row) return [];
  for (const resolution of resolutions) {
    if (!resolution) continue;
    try {
      const { start, end, count } = klineWindow(tf, Math.min(500, limit));
      const q = new URLSearchParams({
        market_id: String(row.marketIndex),
        resolution,
        start_timestamp: String(start),
        end_timestamp: String(end),
        count_back: String(count),
      });
      const json = await getJson<{ c?: Array<Parameters<typeof barFromLighterCandle>[0]> }>(
        `https://mainnet.zklighter.elliot.ai/api/v1/candles?${q}`,
      );
      const bars = sortBars((json.c ?? []).map(barFromLighterCandle).filter((b): b is Bar => Boolean(b)), limit);
      if (bars.length) return bars;
    } catch (err) {
      if (isRateLimitError(err)) throw err;
      /* try next resolution */
    }
  }
  return [];
}

export async function fetchVenueKlines(
  venue: VenueId,
  symbol: string,
  tf: KlineTf,
  limit = 360,
): Promise<Bar[]> {
  if (venue === "hyperliquid") return fetchHyperliquidKlines(symbol, tf, limit);
  if (venue === "lighter") return fetchLighterKlines(symbol, tf, limit);
  if (venue === "aster") return fetchAsterKlines(symbol, tf, limit);
  if (venue === "ourbit") return fetchOurbitKlines(symbol, tf, limit);
  return fetchPaperKlines(symbol, tf, limit);
}

export async function fetchVenueLastPrice(venue: VenueId, symbol: string): Promise<number> {
  const base = coinOf(symbol);
  if (venue === "hyperliquid") {
    const [mids, coin] = await Promise.all([
      postJson<Record<string, string>>("https://api.hyperliquid.xyz/info", { type: "allMids" }),
      resolveHyperliquidCoin(symbol),
    ]);
    let raw = mids[coin] ?? mids[base] ?? mids[nativeSymbol("hyperliquid", symbol)];
    if (raw === undefined) {
      const hitKey = Object.keys(mids).find((k) => k.toUpperCase() === base);
      if (hitKey) raw = mids[hitKey];
    }
    const n = Number(raw ?? NaN);
    if (Number.isFinite(n)) return n;
  } else if (venue === "lighter") {
    const markets = await fetchLighterMarkets();
    const row = markets.find((m) => m.coin === base);
    if (row) {
      try {
        const json = await getJson<{ trades?: Array<{ price?: string | number }> }>(
          `https://mainnet.zklighter.elliot.ai/api/v1/recentTrades?market_id=${row.marketIndex}&limit=1`,
        );
        const px = Number(json.trades?.[0]?.price ?? NaN);
        if (Number.isFinite(px) && px > 0) return px;
      } catch {
        /* fall back to live Lighter 5m candle below, never 10-minute cached lastPrice */
      }
    }
  } else if (venue === "aster") {
    const t = await getJson<{ price: string }>(
      `https://fapi.asterdex.com/fapi/v1/ticker/price?symbol=${nativeSymbol("aster", symbol)}`,
    );
    const n = Number(t.price);
    if (Number.isFinite(n)) return n;
  } else if (venue === "ourbit") {
    const t = await getJson<{
      data?: { lastPrice?: number | string; symbol?: string } | Array<{ lastPrice?: number | string; symbol?: string }>;
    }>(`https://futures.ourbit.com/api/v1/contract/ticker?symbol=${nativeSymbol("ourbit", symbol)}`, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    const row = Array.isArray(t.data) ? t.data.find((r) => r.symbol?.toUpperCase() === nativeSymbol("ourbit", symbol)) ?? t.data[0] : t.data;
    const n = Number(row?.lastPrice);
    if (Number.isFinite(n)) return n;
  } else {
    return fetchPaperLastPrice(symbol);
  }
  const bars = await fetchVenueKlines(venue, symbol, "5m", 2);
  return bars[bars.length - 1]?.close ?? NaN;
}
