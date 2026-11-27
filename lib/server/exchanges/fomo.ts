import { HyperliquidAPI } from "./hyperliquid";

/**
 * fomo (https://fomo.family/perps) routes perpetual orders directly to
 * Hyperliquid and Trade[XYZ] (the `xyz` HIP-3 sub-dex on Hyperliquid)
 * using a Hyperliquid builder code:
 *   - Orderbook, mid price, slippage, and max leverage are 100% shared with
 *     Hyperliquid `xyz:*` (`POST https://api.hyperliquid.xyz/info`).
 *   - fomo adds a 0.05% (5.0 bps = 50 dbps) builder fee per leg on top of
 *     Hyperliquid's protocol taker/maker fee (`builderRate = 50 / 1e5`).
 *     Ref: https://help.fomo.family/en/articles/15453645-perps-trading-fees
 */
export const FOMO_BUILDER_FEE_BPS = 5.0;

export class FomoAPI {
  private hyperliquid: HyperliquidAPI;

  constructor(hyperliquid?: HyperliquidAPI) {
    this.hyperliquid = hyperliquid ?? new HyperliquidAPI();
  }

  static isSupportedSymbol(symbol: string | null | undefined): symbol is string {
    if (!symbol) return false;
    return !symbol.toLowerCase().startsWith("flx:");
  }

  async getFees(
    symbol: string
  ): Promise<[number | null, number | null]> {
    if (!FomoAPI.isSupportedSymbol(symbol)) return [null, null];
    const [hlTaker, hlMaker] = await this.hyperliquid.getFees(symbol);
    if (hlTaker === null || hlMaker === null) return [null, null];
    return [
      Number((hlTaker + FOMO_BUILDER_FEE_BPS).toFixed(4)),
      Number((hlMaker + FOMO_BUILDER_FEE_BPS).toFixed(4)),
    ];
  }

  async getMaxLeverage(symbol: string): Promise<number | null> {
    if (!FomoAPI.isSupportedSymbol(symbol)) return null;
    return this.hyperliquid.getMaxLeverage(symbol);
  }

  fromHyperliquidExecution(
    hlResult: Record<string, any> | null
  ): Record<string, any> | null {
    if (!hlResult) return null;

    const baseTaker = Number(hlResult.fee_bps ?? hlResult.open_fee_bps);
    if (!Number.isFinite(baseTaker)) return null;

    const baseMaker =
      hlResult.maker_fee_bps != null ? Number(hlResult.maker_fee_bps) : null;

    const openFeeBps = Number((baseTaker + FOMO_BUILDER_FEE_BPS).toFixed(4));
    const closeFeeBps = Number((baseTaker + FOMO_BUILDER_FEE_BPS).toFixed(4));
    const makerFeeBps =
      baseMaker !== null && Number.isFinite(baseMaker)
        ? Number((baseMaker + FOMO_BUILDER_FEE_BPS).toFixed(4))
        : null;

    const avgSlippageBps = Number(hlResult.slippage_bps ?? 0);

    return {
      ...hlResult,
      buy: hlResult.buy ? { ...hlResult.buy } : undefined,
      sell: hlResult.sell ? { ...hlResult.sell } : undefined,
      open_fee_bps: openFeeBps,
      close_fee_bps: closeFeeBps,
      fee_bps: openFeeBps,
      maker_fee_bps: makerFeeBps,
      builder_fee_bps: FOMO_BUILDER_FEE_BPS,
      total_cost_bps: avgSlippageBps + openFeeBps + closeFeeBps,
    };
  }

  async getOptimalExecution(
    symbol: string,
    orderSizeUsd: number
  ): Promise<Record<string, any> | null> {
    if (!FomoAPI.isSupportedSymbol(symbol)) return null;
    const hlResult = await this.hyperliquid.getOptimalExecution(
      symbol,
      orderSizeUsd
    );
    return this.fromHyperliquidExecution(hlResult);
  }
}
