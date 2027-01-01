/**
 * Dexscreener Provider
 * Provides token pricing and liquidity data from DEX pools
 */

export interface DexPair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: {
    address: string;
    name: string;
    symbol: string;
  };
  quoteToken: {
    address: string;
    name: string;
    symbol: string;
  };
  priceNative: string;
  priceUsd: string;
  txns: {
    m5: { buys: number; sells: number };
    h1: { buys: number; sells: number };
    h24: { buys: number; sells: number };
  };
  volume: {
    h24: number;
    h6: number;
    h1: number;
    m5: number;
  };
  priceChange: {
    m5: number;
    h1: number;
    h24: number;
  };
  liquidity: {
    usd: number;
    base: number;
    quote: number;
  };
  pairCreatedAt?: number;
  fdv?: number;
  marketCap?: number;
}

export interface DexResponse {
  schemaVersion: string;
  pairs: DexPair[];
}

export interface TokenPriceInfo {
  symbol: string;
  address: string;
  price: number;
  priceNative: number;
  volume24h: number;
  change24h: number;
  change1h: number;
  liquidityUsd: number;
  liquidityBase: number;
  liquidityQuote: number;
  pairAge: number; // in days
  pairAddress: string;
  dexName: string;
  chainId: string;
  source: 'dexscreener';
  confidence: number;
  isLocked?: boolean;
  lockSchedule?: string;
}

export interface DexCacheEntry {
  priceInfo: TokenPriceInfo;
  timestamp: number;
  expiresAt: number;
}

export interface DexPairInfo {
  usd: number;
  liquidityUSD: number;
  source: string;
  confidence: number;
}

class DexscreenerProvider {
  private readonly TOKENS_URL = 'https://api.dexscreener.com/tokens/v1/ethereum';
  private readonly CACHE_DURATION = 5 * 60 * 1000; // 5 minutes for DEX data
  private cache = new Map<string, DexCacheEntry>();
  private missingUntil = new Map<string, number>();
  private inflight = new Map<string, Promise<TokenPriceInfo | null>>();
  private batchInflight = new Map<string, Promise<Map<string, TokenPriceInfo>>>();
  private readonly MAX_REQUESTS_PER_MINUTE = 60;
  private readonly TOKEN_BATCH_SIZE = 10;
  private requestCount = 0;
  private lastRequestReset = Date.now();
  private blockedUntil = 0;
  private consecutiveZeroBatches = 0;

  /**
   * Check rate limits and wait if necessary
   */
  private async checkRateLimit(): Promise<boolean> {
    const now = Date.now();
    if (now - this.lastRequestReset > 60000) {
      this.requestCount = 0;
      this.lastRequestReset = now;
    }
    if (this.requestCount >= this.MAX_REQUESTS_PER_MINUTE - 2) {
      return false;
    }
    return true;
  }

  isBlocked(): boolean {
    return Date.now() < this.blockedUntil;
  }

  /**
   * Get cached price info or return null if expired/not found
   */
  private getCachedPrice(address: string): TokenPriceInfo | null {
    if (!address) {
      console.warn('⚠️ Dexscreener: getCachedPrice called with undefined address');
      return null;
    }

    const entry = this.cache.get(address.toLowerCase());

    if (!entry || Date.now() > entry.expiresAt) {
      return null;
    }

    return entry.priceInfo;
  }

  /**
   * Cache price info with timestamp
   */
  private setCachedPrice(address: string, priceInfo: TokenPriceInfo): void {
    const cacheKey = address.toLowerCase();
    this.cache.set(cacheKey, {
      priceInfo,
      timestamp: Date.now(),
      expiresAt: Date.now() + this.CACHE_DURATION
    });
  }

  /**
   * Find the best pair with highest liquidity for a token
   */
  private findBestPair(pairs: DexPair[], tokenAddress: string): DexPair | null {
    // priceUsd describes the BASE token only. Never apply it to a quote token,
    // or match an identically addressed asset on another chain.
    const candidates = pairs.filter(pair =>
      pair.chainId === 'ethereum' &&
      pair.baseToken?.address?.toLowerCase() === tokenAddress.toLowerCase() &&
      Number.isFinite(Number(pair.priceUsd)) && Number(pair.priceUsd) > 0
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const aLiquidity = a.liquidity?.usd || 0;
      const bLiquidity = b.liquidity?.usd || 0;
      return bLiquidity - aLiquidity;
    });

    return candidates[0];
  }

  /**
   * Calculate confidence based on liquidity and other factors
   */
  private calculateConfidence(pair: DexPair): number {
    let confidence = 0.5; // Base confidence

    const liquidity = pair.liquidity?.usd || 0;
    const volume24h = pair.volume?.h24 || 0;
    const pairAge = pair.pairCreatedAt ? Date.now() - pair.pairCreatedAt : 0;

    // Liquidity confidence (higher liquidity = higher confidence)
    if (liquidity > 1000000) confidence += 0.3; // $1M+
    else if (liquidity > 100000) confidence += 0.2; // $100K+
    else if (liquidity > 10000) confidence += 0.1; // $10K+

    // Volume confidence
    if (volume24h > liquidity * 0.5) confidence += 0.1;

    // Age confidence (older pairs are more reliable)
    const pairAgeDays = pairAge / (1000 * 60 * 60 * 24);
    if (pairAgeDays > 30) confidence += 0.1;
    else if (pairAgeDays > 7) confidence += 0.05;

    // Prefer pairs with established quote tokens (WETH, USDC, USDT)
    const establishedQuoteTokens = ['WETH', 'USDC', 'USDT', 'DAI', 'WBTC', 'BUSD'];
    if (establishedQuoteTokens.includes(pair.quoteToken?.symbol) ||
        establishedQuoteTokens.includes(pair.baseToken?.symbol)) {
      confidence += 0.1;
    }

    return Math.min(1.0, confidence);
  }

  /**
   * Normalize pair data to our TokenPriceInfo format
   */
  private normalizePairData(pair: DexPair, tokenAddress: string): TokenPriceInfo {
    const isBaseToken = pair.baseToken.address.toLowerCase() === tokenAddress.toLowerCase();
    const token = isBaseToken ? pair.baseToken : pair.quoteToken;

    const price = parseFloat(pair.priceUsd);
    const priceNative = parseFloat(pair.priceNative);
    const pairAge = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / (1000 * 60 * 60 * 24) : 0; // days

    return {
      symbol: token.symbol,
      address: token.address,
      price,
      priceNative,
      volume24h: pair.volume?.h24 || 0,
      change24h: pair.priceChange?.h24 || 0,
      change1h: pair.priceChange?.h1 || 0,
      liquidityUsd: pair.liquidity?.usd || 0,
      liquidityBase: pair.liquidity?.base || 0,
      liquidityQuote: pair.liquidity?.quote || 0,
      pairAge,
      pairAddress: pair.pairAddress,
      dexName: pair.dexId,
      chainId: pair.chainId,
      source: 'dexscreener' as const,
      confidence: this.calculateConfidence(pair)
    };
  }

  /**
   * Get token pairs and price for a specific token address
   */
  async getTokenPairs(address: string): Promise<TokenPriceInfo | null> {
    if (!/^0x[\da-f]{40}$/i.test(address)) return null;
    address = address.toLowerCase();
    const cached = this.getCachedPrice(address);
    if (cached) return cached;
    if ((this.missingUntil.get(address) || 0) > Date.now()) return null;
    const pending = this.inflight.get(address);
    if (pending) return pending;
    const task = this.loadTokenPairs(address);
    this.inflight.set(address, task);
    try {
      const result = await task;
      if (!result) {
        if (this.missingUntil.size >= 1000) this.missingUntil.delete(this.missingUntil.keys().next().value!);
        this.missingUntil.set(address, Date.now() + 30_000);
      }
      return result;
    } finally {
      if (this.inflight.get(address) === task) this.inflight.delete(address);
    }
  }

  private async loadTokenPairs(address: string): Promise<TokenPriceInfo | null> {
    if (this.isBlocked()) {
      return null;
    }
    // If running in the browser, use the server proxy to avoid CORS/HTML errors
    if (typeof window !== 'undefined') {
      try {
        const origin = window.location.origin
        const res = await fetch(`${origin}/api/price-proxy?type=token&addresses=${address}`, {
          headers: { 'Accept': 'application/json' },
          signal: AbortSignal.timeout(7000)
        })
        if (!res.ok) return null
        const data = await res.json()
        const entry = data[address.toLowerCase()]
        const usd = entry?.usd || 0
        if (typeof usd === 'number' && usd > 0) {
          const info: TokenPriceInfo = {
            symbol: entry.symbol || '',
            address: address.toLowerCase(),
            price: usd,
            priceNative: 0,
            volume24h: 0,
            change24h: 0,
            change1h: 0,
            liquidityUsd: 0,
            liquidityBase: 0,
            liquidityQuote: 0,
            pairAge: 0,
            pairAddress: address,
            dexName: 'dexscreener',
            chainId: 'ethereum',
            source: 'dexscreener',
            confidence: entry.confidence || 0.6
          }
          this.setCachedPrice(address, info)
          return info
        }
        return null
      } catch {
        return null
      }
    }
    const batch = await this.getBatchTokenPrices([address]);
    return batch.get(address) || null;
  }

  private pairsFromPayload(payload: unknown): DexPair[] {
    if (Array.isArray(payload)) return payload as DexPair[];
    if (payload && typeof payload === 'object' && Array.isArray((payload as DexResponse).pairs)) {
      return (payload as DexResponse).pairs;
    }
    return [];
  }

  private async fetchTokenBatch(addresses: string[]): Promise<DexPair[] | null> {
    const ok = await this.checkRateLimit();
    if (!ok) return null;
    for (let attempt = 0; attempt < 3; attempt++) {
      this.requestCount++;
      const response = await fetch(
        `${this.TOKENS_URL}/${addresses.join(',')}`,
        {
          method: 'GET',
          headers: {
            'Accept': 'application/json'
          },
          signal: AbortSignal.timeout(8000)
        }
      );
      if (response.status === 429 && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 1500 * (attempt + 1)));
        continue;
      }
      if (!response.ok) {
        if (response.status === 429) this.blockedUntil = Date.now() + 8_000;
        return null;
      }
      return this.pairsFromPayload(await response.json());
    }
    this.blockedUntil = Date.now() + 8_000;
    return null;
  }

  /**
   * Get multiple token prices in batch
   */
  async getBatchTokenPrices(addresses: string[]): Promise<Map<string, TokenPriceInfo>> {
    const normalized = Array.from(new Set(addresses.filter(address => /^0x[\da-f]{40}$/i.test(address)).map(address => address.toLowerCase())));
    const key = normalized.slice().sort().join(',');
    const pending = this.batchInflight.get(key);
    if (pending) return pending;
    const task = this.loadBatchTokenPrices(normalized);
    this.batchInflight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.batchInflight.get(key) === task) this.batchInflight.delete(key);
    }
  }

  private async loadBatchTokenPrices(addresses: string[]): Promise<Map<string, TokenPriceInfo>> {
    const results = new Map<string, TokenPriceInfo>();
    const missing: string[] = [];
    for (const address of addresses) {
      const cached = this.getCachedPrice(address);
      if (cached) {
        results.set(address, cached);
        continue;
      }
      if ((this.missingUntil.get(address) || 0) > Date.now()) continue;
      missing.push(address);
    }

    for (let i = 0; i < missing.length; i += this.TOKEN_BATCH_SIZE) {
      if (this.isBlocked()) break;
      const batch = missing.slice(i, i + this.TOKEN_BATCH_SIZE);
      console.log(`🔄 Processing Dexscreener token batch ${Math.floor(i / this.TOKEN_BATCH_SIZE) + 1}/${Math.ceil(missing.length / this.TOKEN_BATCH_SIZE)}`);
      let pairs: DexPair[] | null = null;
      try {
        pairs = await this.fetchTokenBatch(batch);
      } catch {
        pairs = null;
      }
      // A failed batch is often a rate limit. Retry the tokens one at a time
      // before leaving them unpriced.
      if (!pairs) {
        pairs = [];
        for (const address of batch) {
          if (this.isBlocked()) break;
          try {
            const single = await this.fetchTokenBatch([address]);
            if (single) pairs.push(...single);
          } catch {
            // Keep going so one failed token does not drop the rest.
          }
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        if (pairs.length === 0) continue;
      }

      let priced = 0;
      for (const address of batch) {
        const bestPair = this.findBestPair(pairs, address);
        if (!bestPair) {
          if (this.missingUntil.size >= 1000) this.missingUntil.delete(this.missingUntil.keys().next().value!);
          this.missingUntil.set(address, Date.now() + 30_000);
          continue;
        }
        const priceInfo = this.normalizePairData(bestPair, address);
        if (!(priceInfo.price > 0)) {
          this.missingUntil.set(address, Date.now() + 30_000);
          continue;
        }
        this.setCachedPrice(address, priceInfo);
        results.set(address, priceInfo);
        priced++;
      }

      if (priced === 0 && batch.length >= 5) this.consecutiveZeroBatches++;
      else this.consecutiveZeroBatches = 0;
      if (this.consecutiveZeroBatches >= 6) {
        this.blockedUntil = Date.now() + 20_000;
        break;
      }
      if (priced < batch.length) {
        console.log(`⚠️ Dexscreener partial batch: ${priced}/${batch.length} priced`);
      }
    }

    console.log(`✅ Dexscreener batch complete: ${results.size}/${addresses.length} tokens priced`);
    return results;
  }

  /**
   * Get liquidity information for a token (detailed)
   */
  async getLiquidityInfo(address: string): Promise<{
    liquidityUsd: number;
    liquidityBase: number;
    liquidityQuote: number;
    volume24h: number;
    pairAge: number;
    isLocked: boolean;
    lockSchedule?: string;
    confidence: number;
  } | null> {
    const priceInfo = await this.getTokenPairs(address);

    if (!priceInfo) {
      return null;
    }

    return {
      liquidityUsd: priceInfo.liquidityUsd,
      liquidityBase: priceInfo.liquidityBase,
      liquidityQuote: priceInfo.liquidityQuote,
      volume24h: priceInfo.volume24h,
      pairAge: priceInfo.pairAge,
      isLocked: false, // Would need additional API calls for lock verification
      confidence: priceInfo.confidence
    };
  }

  /**
   * Get provider statistics
   */
  getStats() {
    return {
      name: 'Dexscreener',
      cacheSize: this.cache.size,
      requestsThisMinute: this.requestCount,
      maxRequestsPerMinute: this.MAX_REQUESTS_PER_MINUTE,
      cacheDuration: this.CACHE_DURATION
    };
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.cache.clear();
    this.missingUntil.clear();
    console.log('🗑️ Dexscreener cache cleared');
  }

  /**
   * Check if a token has sufficient liquidity
   */
  hasSufficientLiquidity(address: string, minLiquidityUSD: number = 10000): boolean {
    const cached = this.getCachedPrice(address);
    if (!cached) {
      return false;
    }

    return cached.liquidityUsd >= minLiquidityUSD;
  }

  /**
   * Get the best trading pair for a token
   */
  async getBestPair(address: string): Promise<{
    pairAddress: string;
    dexName: string;
    chainId: string;
    liquidityUsd: number;
    confidence: number;
  } | null> {
    const priceInfo = await this.getTokenPairs(address);

    if (!priceInfo) {
      return null;
    }

    return {
      pairAddress: priceInfo.pairAddress,
      dexName: priceInfo.dexName,
      chainId: priceInfo.chainId,
      liquidityUsd: priceInfo.liquidityUsd,
      confidence: priceInfo.confidence
    };
  }
}

export const dexscreenerProvider = new DexscreenerProvider();

// Legacy exports for compatibility
import { fetchDexscreenerToken } from '@/lib/ai/shared/fetcher'

export async function getDexTokenQuote(address: string): Promise<DexPairInfo | null> {
  try {
    // Try new provider first
    const priceInfo = await dexscreenerProvider.getTokenPairs(address);
    if (priceInfo) {
      return {
        usd: priceInfo.price,
        liquidityUSD: priceInfo.liquidityUsd,
        source: priceInfo.source,
        confidence: priceInfo.confidence
      };
    }
  } catch (error) {
    console.error('❌ New Dexscreener provider failed, falling back to fetcher:', error);
  }

  // Fallback to legacy fetcher
  const info = await fetchDexscreenerToken(address);
  if (!info) return null;
  return {
    usd: info.usd,
    liquidityUSD: info.liquidityUSD,
    source: info.source,
    confidence: info.confidence
  };
}
