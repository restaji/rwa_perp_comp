import {
  ExecutionCalculator,
  floorLeverage,
  OrderbookLevel,
  StandardizedOrderbook,
} from "../models";

const BASE_URL = "https://api.gum.ag/app/perps";
const MARKETS_TTL_MS = 300_000;
const DEPTH_LIMIT = 1000;

interface JupiterMarketMeta {
  symbol: string;
  taker_fee_bps: number | null;
  maker_fee_bps: number | null;
  max_leverage: number | null;
  active: boolean;
}

function parseFeeBps(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : null;
}

export class JupiterAPI {
  // Veranta-anchored asset key -> Jupiter Perps symbol (api.gum.ag)
  static readonly SYMBOLS: Record<string, string> = {
    SPCX: "SPCX",
    SKHY: "SKHYNIX",
    SNDK: "SNDK",
    ANT: "ANT",
  };

  public metaCache: Record<string, JupiterMarketMeta> = {};
  private metaTs = 0;

  resolveSymbol(assetOrSymbol: string): string | null {
    const up = assetOrSymbol.toUpperCase();
    if (up in JupiterAPI.SYMBOLS) return JupiterAPI.SYMBOLS[up];
    if (Object.values(JupiterAPI.SYMBOLS).includes(up)) return up;
    return null;
  }

  async loadMeta(): Promise<void> {
    if (
      Object.keys(this.metaCache).length > 0 &&
      Date.now() - this.metaTs < MARKETS_TTL_MS
    ) {
      return;
    }
    try {
      const resp = await fetch(`${BASE_URL}/markets`, {
        headers: {
          Accept: "application/json",
          "User-Agent": "splitting-comparator/1.0",
        },
        cache: "no-store",
      });
      if (!resp.ok) return;
      const json = await resp.json();
      const markets: any[] = Array.isArray(json)
        ? json
        : json?.markets || json?.data || [];
      if (!Array.isArray(markets) || markets.length === 0) return;

      const cache: Record<string, JupiterMarketMeta> = {};
      for (const m of markets) {
        const symbol = String(m?.symbol || "").toUpperCase();
        if (!symbol) continue;

        const entry: JupiterMarketMeta = {
          symbol,
          taker_fee_bps: parseFeeBps(m?.takerFeeBps),
          maker_fee_bps: parseFeeBps(m?.makerFeeBps),
          max_leverage: floorLeverage(m?.maxLeverage),
          active: String(m?.status || "").toLowerCase() === "active",
        };
        cache[symbol] = entry;
      }

      if (Object.keys(cache).length > 0) {
        this.metaCache = cache;
        this.metaTs = Date.now();
      }
    } catch {
      // ignore
    }
  }

  private async resolveMarket(
    assetOrSymbol: string
  ): Promise<JupiterMarketMeta | null> {
    await this.loadMeta();
    const resolved =
      this.resolveSymbol(assetOrSymbol) || assetOrSymbol.toUpperCase();
    return this.metaCache[resolved] || null;
  }

  async getFees(
    assetOrSymbol: string
  ): Promise<[number | null, number | null]> {
    const meta = await this.resolveMarket(assetOrSymbol);
    if (!meta) return [null, null];
    return [meta.taker_fee_bps, meta.maker_fee_bps];
  }

  async getMaxLeverage(assetOrSymbol: string): Promise<number | null> {
    const meta = await this.resolveMarket(assetOrSymbol);
    return floorLeverage(meta?.max_leverage);
  }

  async getOrderbook(
    assetOrSymbol: string,
    depth: number = DEPTH_LIMIT
  ): Promise<Record<string, any> | null> {
    const symbol =
      this.resolveSymbol(assetOrSymbol) || assetOrSymbol.toUpperCase();
    try {
      const resp = await fetch(
        `${BASE_URL}/orderbook/${encodeURIComponent(symbol)}?depth=${depth}`,
        {
          headers: {
            Accept: "application/json",
            "User-Agent": "splitting-comparator/1.0",
          },
          cache: "no-store",
        }
      );
      if (!resp.ok) return null;
      return await resp.json();
    } catch {
      return null;
    }
  }

  normalizeOrderbook(
    orderbook: Record<string, any> | null
  ): StandardizedOrderbook | null {
    if (!orderbook) return null;
    const rawBids = orderbook.bids || [];
    const rawAsks = orderbook.asks || [];
    if (!rawBids.length || !rawAsks.length) return null;

    const parse = (entries: any[]): OrderbookLevel[] =>
      entries
        .map((e) => ({
          price: Number(Array.isArray(e) ? e[0] : e?.price ?? e?.px ?? 0),
          qty: Number(Array.isArray(e) ? e[1] : e?.size ?? e?.sz ?? 0),
        }))
        .filter(
          (e) =>
            Number.isFinite(e.price) &&
            e.price > 0 &&
            Number.isFinite(e.qty) &&
            e.qty > 0
        );

    const bids = parse(rawBids).sort((a, b) => b.price - a.price);
    const asks = parse(rawAsks).sort((a, b) => a.price - b.price);
    if (!bids.length || !asks.length) return null;

    const bestBid = bids[0].price;
    const bestAsk = asks[0].price;
    if (bestBid <= 0 || bestAsk <= 0) return null;

    const rawTs = Number(orderbook.timestamp);
    let timestamp = Date.now() / 1000;
    if (Number.isFinite(rawTs) && rawTs > 0) {
      if (rawTs > 1e14) {
        timestamp = rawTs / 1e6; // microseconds
      } else if (rawTs > 1e11) {
        timestamp = rawTs / 1e3; // milliseconds
      } else {
        timestamp = rawTs;
      }
    }

    return {
      bids,
      asks,
      best_bid: bestBid,
      best_ask: bestAsk,
      mid_price: (bestBid + bestAsk) / 2,
      timestamp,
    };
  }

  async getOptimalExecution(
    assetOrSymbol: string,
    orderSizeUsd: number
  ): Promise<Record<string, any> | null> {
    const symbol = this.resolveSymbol(assetOrSymbol);
    if (!symbol) return null;

    const [meta, raw] = await Promise.all([
      this.resolveMarket(symbol),
      this.getOrderbook(symbol, DEPTH_LIMIT),
    ]);
    if (!meta || !meta.active || meta.taker_fee_bps === null || !raw) {
      return null;
    }

    const std = this.normalizeOrderbook(raw);
    if (!std) return null;

    const result = ExecutionCalculator.calculateExecutionCost(
      std,
      orderSizeUsd,
      meta.taker_fee_bps,
      meta.taker_fee_bps
    );
    if (!result) return null;

    result.symbol = meta.symbol;
    result.max_leverage = floorLeverage(meta.max_leverage);
    result.fee_bps = meta.taker_fee_bps;
    result.maker_fee_bps = meta.maker_fee_bps;
    result.true_mid = result.mid_price;
    return result;
  }
}
