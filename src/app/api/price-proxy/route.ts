import { Interface } from 'ethers'
import { isEthereumAddress } from '@/lib/api/request-validation'
import { NextRequest, NextResponse } from 'next/server'
export const runtime = 'nodejs'
import { WHITELIST_MAINNET } from '@/lib/config/tokenWhitelist'
import { cmcProvider } from '@/lib/providers/cmc'
import { dexscreenerProvider } from '@/lib/providers/dexscreener'

type ProviderHealth = { cooldownUntil: number }
const health: Record<string, ProviderHealth> = {}
const wlCache: Map<string, { usd: number; source: string; ts: number; confidence: number }> = new Map()
const tokenCache: Map<string, { usd: number; source: string; ts: number; confidence: number; liquidityUsd?: number }> = new Map()
const tokenMissUntil = new Map<string, number>()
const tokenInflight = new Map<string, Promise<Record<string, { usd: number; source: string; confidence?: number; liquidityUsd?: number }>>>()
let ethQuote: { usd: number; source: string; timestamp: number } | null = null
let ethRequest: Promise<{ usd: number; source: string } | null> | null = null

function inCooldown(provider: string) {
  const h = health[provider]
  return h && Date.now() < h.cooldownUntil
}

function setCooldown(provider: string, seconds: number) {
  health[provider] = { cooldownUntil: Date.now() + seconds * 1000 }
}

async function coingeckoTokenBatch(addresses: string[]) {
  const map: Record<string, { usd: number; source: string; confidence: number }> = {}
  const apiKey = process.env.COINGECKO_API_KEY || ''
  // The public CoinGecko token_price endpoint accepts one contract address.
  // A keyed request may send a documented batch; never fan out one call per token.
  const chunks = apiKey
    ? Array.from({ length: Math.ceil(addresses.length / 30) }, (_, i) => addresses.slice(i * 30, i * 30 + 30))
    : addresses.length === 1 ? [addresses] : []
  for (const chunk of chunks) {
    const url = `https://api.coingecko.com/api/v3/simple/token_price/ethereum?contract_addresses=${chunk.join(',')}&vs_currencies=usd`
    try {
      const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'EtherView/1.0' }
      if (apiKey) headers['x-cg-demo-api-key'] = apiKey
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(6000) })
      if (res.status === 429) { setCooldown('coingecko', 20); break }
      if (!res.ok) { continue }
      const data = await res.json()
      for (const addr of chunk) {
        const usd = data[addr.toLowerCase()]?.usd || 0
        if (usd > 0) map[addr.toLowerCase()] = { usd, source: 'coingecko', confidence: 0.7 }
      }
    } catch {}
  }
  return map
}

async function coinbaseSpot(symbol: string) {
  const res = await fetch(`https://api.coinbase.com/v2/prices/${symbol}-USD/spot`, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(4000) })
  if (!res.ok) throw new Error(`coinbase ${res.status}`)
  const data = await res.json()
  const amount = parseFloat(data?.data?.amount)
  if (Number.isFinite(amount) && amount > 0) return { usd: amount, source: 'coinbase' }
  throw new Error('coinbase invalid')
}

async function cryptocompareSpot(symbol: string) {
  const headers: Record<string, string> = { 'Accept': 'application/json' }
  const apiKey = process.env.CRYPTOCOMPARE_API_KEY || ''
  if (apiKey) headers['authorization'] = `Apikey ${apiKey}`
  const res = await fetch(`https://min-api.cryptocompare.com/data/price?fsym=${symbol}&tsyms=USD`, { headers, signal: AbortSignal.timeout(4000) })
  if (!res.ok) throw new Error(`cryptocompare ${res.status}`)
  const data = await res.json()
  const usd = data?.USD
  if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) return { usd, source: 'cryptocompare' }
  throw new Error('cryptocompare invalid')
}

// Helper function to fetch from CMC using address mapping
async function fetchFromCMC(addresses: string[]): Promise<Record<string, { usd: number; source: string; confidence: number }>> {
  const result: Record<string, { usd: number; source: string; confidence: number }> = {}

  // Map addresses to symbols using whitelist
  const symbolMap = new Map<string, string>()
  addresses.forEach(addr => {
    const meta = WHITELIST_MAINNET[addr.toLowerCase()]
    if (meta) {
      const symbol = (meta.canonicalSymbol || meta.symbol).toUpperCase()
      symbolMap.set(addr, symbol)
    }
  })

  if (symbolMap.size === 0) {
    return {}
  }

  const symbols = Array.from(symbolMap.values())
  const cmcQuotes = await cmcProvider.getWhitelistQuotes(symbols)

  symbolMap.forEach((symbol, address) => {
    const quote = cmcQuotes.get(symbol)
    if (quote) {
      result[address.toLowerCase()] = {
        usd: quote.price,
        source: 'cmc',
        confidence: quote.confidence
      }
    }
  })

  return result
}

// Helper function to fetch from Dexscreener using new provider
async function rpcEthCall(to: string, data: string): Promise<string | null> {
  const endpoints = [
    process.env.ALCHEMY_API_KEY ? `https://eth-mainnet.g.alchemy.com/v2/${process.env.ALCHEMY_API_KEY}` : null,
    'https://ethereum.publicnode.com',
    'https://cloudflare-eth.com',
    'https://eth.llamarpc.com',
  ].filter((endpoint): endpoint is string => !!endpoint)
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'EtherView/1.0' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
        signal: AbortSignal.timeout(8000),
        cache: 'no-store',
      })
      if (!response.ok) continue
      const body = await response.json() as { result?: unknown }
      if (typeof body.result === 'string' && body.result.startsWith('0x')) return body.result
    } catch {
      // Try the next read-only RPC. A rate-limited endpoint is not retried here.
    }
  }
  return null
}

async function fillUniswapQuotes(addresses: string[], ethUsd: number, deadline: number): Promise<Record<string, { usd: number; liquidityUsd: number }>> {
  const quotes: Record<string, { usd: number; liquidityUsd: number }> = {}
  if (!(ethUsd > 0) || addresses.length === 0) return quotes
  const factory = '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f'
  const weth = 'c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
  let index = 0
  const workers = Array.from({ length: Math.min(3, addresses.length) }, async () => {
    while (index < addresses.length && Date.now() < deadline) {
      const address = addresses[index++]
      const token = address.toLowerCase().slice(2)
      const pairWord = await rpcEthCall(factory, `0xe6a43905${token.padStart(64, '0')}${weth.padStart(64, '0')}`)
      const pair = pairWord ? `0x${pairWord.slice(-40)}` : ''
      if (!/^0x[0-9a-f]{40}$/.test(pair) || pair === '0x0000000000000000000000000000000000000000') continue
      const [reserves, token0Word, decimalsWord] = await Promise.all([
        rpcEthCall(pair, '0x0902f1ac'),
        rpcEthCall(pair, '0x0dfe1681'),
        rpcEthCall(address, '0x313ce567'),
      ])
      if (!reserves || !token0Word || !decimalsWord || reserves.length < 130) continue
      const reserve0 = Number(BigInt(`0x${reserves.slice(2, 66)}`))
      const reserve1 = Number(BigInt(`0x${reserves.slice(66, 130)}`))
      const decimals = Number(BigInt(decimalsWord))
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) continue
      const tokenIs0 = token0Word.slice(-40) === token
      const tokenReserve = tokenIs0 ? reserve0 : reserve1
      const wethReserve = tokenIs0 ? reserve1 : reserve0
      if (!(tokenReserve > 0) || !(wethReserve > 0)) continue
      const usd = (wethReserve / 1e18) / (tokenReserve / 10 ** decimals) * ethUsd
      const liquidityUsd = 2 * (wethReserve / 1e18) * ethUsd
      if (Number.isFinite(usd) && usd > 0 && Number.isFinite(liquidityUsd) && liquidityUsd > 0) {
        quotes[address.toLowerCase()] = { usd, liquidityUsd }
      }
    }
  })
  await Promise.all(workers)
  return quotes
}

const MULTICALL2 = '0x5ba1e12693dc8f9c48aad8770482f4739beed696'
const multicallInterface = new Interface([
  'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) returns (tuple(bool success, bytes returnData)[] returnData)',
])

async function rpcMulticall(calls: Array<{ target: string; callData: string }>): Promise<Array<string | null>> {
  if (calls.length === 0) return []
  const data = multicallInterface.encodeFunctionData('tryAggregate', [false, calls])
  const raw = await rpcEthCall(MULTICALL2, data)
  if (!raw) return calls.map(() => null)
  try {
    const decoded = multicallInterface.decodeFunctionResult('tryAggregate', raw)[0] as Array<{ success: boolean; returnData: string }>
    return calls.map((_, index) => decoded[index]?.success ? decoded[index].returnData : null)
  } catch {
    return calls.map(() => null)
  }
}

async function fillUniswapLiquidity(addresses: string[], ethUsd: number): Promise<Record<string, number>> {
  const liquidity: Record<string, number> = {}
  if (!(ethUsd > 0) || addresses.length === 0) return liquidity
  const factory = '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f'
  const weth = 'c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
  const pairCalls = addresses.map(address => ({
    target: factory,
    callData: `0xe6a43905${address.toLowerCase().slice(2).padStart(64, '0')}${weth.padStart(64, '0')}`,
  }))
  const pairWords = await rpcMulticall(pairCalls)
  const found: Array<{ address: string; pair: string }> = []
  pairWords.forEach((word, index) => {
    const pair = word ? `0x${word.slice(-40)}` : ''
    if (/^0x[0-9a-f]{40}$/.test(pair) && pair !== '0x0000000000000000000000000000000000000000') {
      found.push({ address: addresses[index].toLowerCase(), pair })
    }
  })
  if (found.length === 0) return liquidity
  const detailCalls = found.flatMap(item => ([
    { target: item.pair, callData: '0x0902f1ac' },
    { target: item.pair, callData: '0x0dfe1681' },
  ]))
  const details = await rpcMulticall(detailCalls)
  found.forEach((item, index) => {
    const reserves = details[index * 2]
    const token0 = details[index * 2 + 1]
    if (!reserves || !token0 || reserves.length < 130) return
    const reserve0 = Number(BigInt(`0x${reserves.slice(2, 66)}`))
    const reserve1 = Number(BigInt(`0x${reserves.slice(66, 130)}`))
    const wethReserve = token0.slice(-40) === weth ? reserve0 : reserve1
    const liquidityUsd = 2 * (wethReserve / 1e18) * ethUsd
    if (Number.isFinite(liquidityUsd) && liquidityUsd >= 1) liquidity[item.address] = liquidityUsd
  })
  return liquidity
}

async function fillUniswapLiquidityDirect(addresses: string[], ethUsd: number): Promise<Record<string, number>> {
  const liquidity: Record<string, number> = {}
  if (!(ethUsd > 0)) return liquidity
  const factory = '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f'
  const weth = 'c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
  for (const address of addresses) {
    const token = address.toLowerCase().slice(2).padStart(64, '0')
    const pairWord = await rpcEthCall(factory, `0xe6a43905${token}${weth.padStart(64, '0')}`)
    const pair = pairWord ? `0x${pairWord.slice(-40)}` : ''
    if (!/^0x[0-9a-f]{40}$/.test(pair) || pair === '0x0000000000000000000000000000000000000000') continue
    const reserves = await rpcEthCall(pair, '0x0902f1ac')
    const token0 = await rpcEthCall(pair, '0x0dfe1681')
    if (!reserves || !token0 || reserves.length < 130) continue
    const reserve0 = Number(BigInt(`0x${reserves.slice(2, 66)}`))
    const reserve1 = Number(BigInt(`0x${reserves.slice(66, 130)}`))
    const wethReserve = token0.slice(-40) === weth ? reserve0 : reserve1
    const liquidityUsd = 2 * (wethReserve / 1e18) * ethUsd
    if (Number.isFinite(liquidityUsd) && liquidityUsd >= 1) liquidity[address.toLowerCase()] = liquidityUsd
  }
  return liquidity
}

async function fillUniswapV3Liquidity(addresses: string[], ethUsd: number, deadline: number): Promise<Record<string, number>> {
  const liquidity: Record<string, number> = {}
  if (!(ethUsd > 0) || addresses.length === 0) return liquidity
  const factory = '0x1f98431c8ad98523631ae4a59f267346ea31f984'
  const weth = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
  const fees = [500, 3000, 10000]
  let index = 0
  const workers = Array.from({ length: Math.min(3, addresses.length) }, async () => {
    while (index < addresses.length && Date.now() < deadline) {
      const address = addresses[index++]
      const token = address.toLowerCase().slice(2).padStart(64, '0')
      let best = 0
      for (const fee of fees) {
        const poolWord = await rpcEthCall(factory, `0x1698ee82${token}${weth.slice(2).padStart(64, '0')}${fee.toString(16).padStart(64, '0')}`)
        const pool = poolWord ? `0x${poolWord.slice(-40)}` : ''
        if (!/^0x[0-9a-f]{40}$/.test(pool) || pool === '0x0000000000000000000000000000000000000000') continue
        const balanceWord = await rpcEthCall(weth, `0x70a08231${pool.slice(2).padStart(64, '0')}`)
        if (!balanceWord) continue
        const wethBalance = Number(BigInt(balanceWord)) / 1e18
        const liquidityUsd = 2 * wethBalance * ethUsd
        if (Number.isFinite(liquidityUsd) && liquidityUsd >= 1 && liquidityUsd > best) best = liquidityUsd
      }
      if (best > 0) liquidity[address.toLowerCase()] = best
    }
  })
  await Promise.all(workers)
  return liquidity
}

async function fetchFromLlama(addresses: string[]): Promise<Record<string, { usd: number; source: string; confidence: number }>> {
  const result: Record<string, { usd: number; source: string; confidence: number }> = {}
  if (addresses.length === 0) return result
  const coins = addresses.map(address => `ethereum:${address.toLowerCase()}`).join(',')
  const response = await fetch(`https://coins.llama.fi/prices/current/${coins}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  })
  if (!response.ok) throw new Error('Llama price provider unavailable')
  const body = await response.json() as { coins?: Record<string, { price?: unknown; confidence?: unknown }> }
  for (const address of addresses) {
    const quote = body.coins?.[`ethereum:${address.toLowerCase()}`]
    const usd = Number(quote?.price)
    if (Number.isFinite(usd) && usd > 0) {
      const confidence = Number(quote?.confidence)
      result[address.toLowerCase()] = {
        usd,
        source: 'llama',
        confidence: Number.isFinite(confidence) && confidence > 0 ? confidence : 0.7,
      }
    }
  }
  return result
}

async function fetchFromBlockscout(addresses: string[]): Promise<Record<string, { usd: number; source: string; confidence: number }>> {
  const result: Record<string, { usd: number; source: string; confidence: number }> = {}
  const apiKey = process.env.BLOCKSCOUT_API_KEY || ''
  if (!apiKey || addresses.length === 0) return result
  let index = 0
  const workers = Array.from({ length: Math.min(3, addresses.length) }, async () => {
    while (index < addresses.length) {
      const address = addresses[index++]
      try {
        const response = await fetch(`https://api.blockscout.com/1/api/v2/tokens/${address}`, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'EtherView/1.0',
            Authorization: `Bearer ${apiKey}`,
          },
          signal: AbortSignal.timeout(8000),
          cache: 'no-store',
        })
        if (!response.ok) continue
        const body = await response.json() as { exchange_rate?: unknown }
        const usd = Number(body?.exchange_rate)
        if (Number.isFinite(usd) && usd > 0) {
          result[address.toLowerCase()] = { usd, source: 'blockscout', confidence: 0.65 }
        }
      } catch {
        // A stalled token lookup leaves that address unpriced.
      }
    }
  })
  await Promise.all(workers)
  return result
}

async function fetchFromDexscreener(addresses: string[]): Promise<Record<string, { usd: number; source: string; confidence: number; liquidityUsd?: number }>> {
  const result: Record<string, { usd: number; source: string; confidence: number; liquidityUsd?: number }> = {}

  // Use the new Dexscreener provider for batch processing
  const dexPrices = await dexscreenerProvider.getBatchTokenPrices(addresses)

  dexPrices.forEach((priceInfo, address) => {
    result[address.toLowerCase()] = {
      usd: priceInfo.price,
      source: 'dexscreener',
      confidence: priceInfo.confidence,
      liquidityUsd: priceInfo.liquidityUsd
    }
  })

  return result
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url)
  const type = url.searchParams.get('type') || 'token'
  try {
    
    if (type === 'whitelist') {
      const symbolsParam = url.searchParams.get('symbols') || ''
      const symbols = Array.from(new Set(symbolsParam.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)))
      if (symbols.length > 50 || symbols.some(s => !/^[A-Z0-9.-]{1,15}$/.test(s))) return NextResponse.json({ error: 'Invalid symbols or more than 50 symbols' }, { status: 400 })
      if (symbols.length === 0) return NextResponse.json({}, { status: 200 })
      const out: Record<string, { usd: number; source: string; confidence: number }> = {}
      const now = Date.now()
      const toFetch: string[] = []
      for (const s of symbols) {
        const c = wlCache.get(s)
        if (c && now - c.ts < 10 * 60 * 1000) {
          out[s] = { usd: c.usd, source: c.source, confidence: c.confidence }
        } else {
          toFetch.push(s)
        }
      }
      if (toFetch.length > 0) {
        try {
          const quotes = await cmcProvider.getWhitelistQuotes(toFetch)
          for (const s of toFetch) {
            const q = quotes.get(s)
            if (q && q.price > 0) {
              wlCache.set(s, { usd: q.price, source: 'cmc', ts: now, confidence: q.confidence })
              out[s] = { usd: q.price, source: 'cmc', confidence: q.confidence }
            }
          }
        } catch {
          // Missing keys and CMC outages fall through to public spot quotes.
        }
        const stillMissingSyms = toFetch.filter(s => !out[s])
        await Promise.all(stillMissingSyms.map(async (s) => {
          let filled: { usd: number; source: string } | null = null
          if (!inCooldown('cryptocompare')) {
            try { filled = await cryptocompareSpot(s) } catch {}
          }
          if (!filled && !inCooldown('coinbase')) {
            try { filled = await coinbaseSpot(s) } catch {}
          }
          if (filled && filled.usd > 0) {
            wlCache.set(s, { usd: filled.usd, source: filled.source, ts: now, confidence: 0.7 })
            out[s] = { usd: filled.usd, source: filled.source, confidence: 0.7 }
          }
        }))
      }
      return NextResponse.json(out, { status: 200 })
    }
    if (type === 'token') {
      const budgetStart = Date.now()
      const BUDGET_MS = 8000
      const addressesParam = url.searchParams.get('addresses') || ''
      const addresses = Array.from(new Set(addressesParam.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)))
      if (addresses.length > 100 || addresses.some(a => !isEthereumAddress(a))) return NextResponse.json({ error: 'Invalid Ethereum addresses or more than 100 addresses' }, { status: 400 })
      if (addresses.length === 0) return NextResponse.json({}, { status: 200 })

      const inflightKey = addresses.slice().sort().join(',')
      const pending = tokenInflight.get(inflightKey)
      if (pending) return NextResponse.json(await pending, { status: 200 })

      const work = (async () => {
      const result: Record<string, { usd: number; source: string; confidence?: number; liquidityUsd?: number }> = {}

      // Use cache first to avoid rate limits
      const now = Date.now()
      const fresh: string[] = []
      for (const a of addresses) {
        const key = a.toLowerCase()
        const cached = tokenCache.get(key)
        if (cached) {
          const ttl = cached.source === 'cmc' ? 10 * 60 * 1000 : 5 * 60 * 1000
          const cachedLiquidity = typeof cached.liquidityUsd === 'number' && cached.liquidityUsd >= 5_000
          if (now - cached.ts < ttl && cached.usd > 0 && (cachedLiquidity || WHITELIST_MAINNET[key])) {
            result[key] = { usd: cached.usd, source: cached.source, confidence: cached.confidence, liquidityUsd: cached.liquidityUsd }
            continue
          }
        }
        if ((tokenMissUntil.get(key) || 0) > now) continue
        fresh.push(a)
      }

      if (fresh.length === 0) {
        return result
      }

      // Provider rotation strategy with adaptive cooldowns
      let dexAttempted = false
      const providerOrder = [
        { name: 'llama', fn: () => fetchFromLlama(fresh) },
        { name: 'coingecko', fn: () => coingeckoTokenBatch(fresh) },
        { name: 'cmc', fn: () => fetchFromCMC(fresh) },
        { name: 'dexscreener', fn: () => fetchFromDexscreener(fresh) }
      ]

  for (const provider of providerOrder) {
    if (Date.now() - budgetStart >= BUDGET_MS) break
    if (inCooldown(provider.name)) {
      console.log(`⏳ Skipping ${provider.name} - in cooldown`)
      continue
    }
    if (provider.name === 'coingecko' && fresh.length !== 1 && !process.env.COINGECKO_API_KEY) {
      continue
    }
    if (provider.name === 'cmc' && !process.env.COINMARKETCAP_API_KEY) {
      continue
    }
    if (provider.name === 'dexscreener' && dexscreenerProvider.isBlocked()) {
      console.log('⏳ Skipping dexscreener - provider blocked')
      continue
    }

        try {
          console.log(`🔄 Trying ${provider.name} for ${addresses.length} addresses`)
          if (provider.name === 'dexscreener') dexAttempted = true
          const providerResult = await provider.fn()

          // Merge results, preferring higher confidence values
          Object.entries(providerResult).forEach(([addr, data]) => {
            const key = addr.toLowerCase()
            const existing = result[key]
            const newConfidence = data.confidence || 0.7

            const liquidityUsd = 'liquidityUsd' in data && typeof data.liquidityUsd === 'number' ? data.liquidityUsd : undefined
            if (!existing || (newConfidence > (existing.confidence || 0.7))) {
              result[key] = {
                usd: data.usd,
                source: data.source,
                confidence: newConfidence,
                liquidityUsd: liquidityUsd ?? existing?.liquidityUsd
              }
            } else if (existing && liquidityUsd && !(existing.liquidityUsd && existing.liquidityUsd > 0)) {
              existing.liquidityUsd = liquidityUsd
            }
          })

          // Keep going after a price-only provider so Dexscreener can attach pool liquidity.
      const coverage = Object.keys(result).length / addresses.length
      if (coverage >= 0.6 && provider.name === 'dexscreener') {
        console.log(`✅ ${provider.name} provided ${coverage * 100}% coverage`)
        break
      }
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : 'unknown error'
          console.warn(`Pricing provider ${provider.name} unavailable`)
          // Adaptive cooldown based on error type
          const cooldownSeconds = typeof message === 'string' && message.includes('rate limit') ? 30 : 15
          setCooldown(provider.name, cooldownSeconds)
        }
      }

      // Fill missing with batch Dexscreener calls for remaining tokens
      const missing = fresh.filter(a => !result[a.toLowerCase()])
      if (missing.length > 0) {
        // Respect time budget to avoid long waits
        if (!dexAttempted && Date.now() - budgetStart < BUDGET_MS && !dexscreenerProvider.isBlocked()) {
          console.log(`🔍 Filling ${missing.length} missing tokens with Dexscreener batch call`)
          try {
            const dexPrices = await dexscreenerProvider.getBatchTokenPrices(missing)
            dexPrices.forEach((priceInfo, address) => {
              if (priceInfo.price > 0) {
                result[address.toLowerCase()] = {
                  usd: priceInfo.price,
                  source: 'dexscreener',
                  confidence: priceInfo.confidence,
                  liquidityUsd: priceInfo.liquidityUsd
                }
              }
            })
          } catch (error) {
            console.warn('DEX pricing temporarily unavailable'); void error
          }
        } else {
          console.log('⏳ Skipping Dexscreener batch')
        }
      }

      const needsLiquidity = addresses.filter(a => {
        const quote = result[a.toLowerCase()]
        return quote && quote.usd > 0 && !(typeof quote.liquidityUsd === 'number' && quote.liquidityUsd > 0) && !WHITELIST_MAINNET[a.toLowerCase()]
      })
      if (needsLiquidity.length > 0 && Date.now() - budgetStart < BUDGET_MS) {
        try {
          const dexPrices = await dexscreenerProvider.getBatchTokenPrices(needsLiquidity)
          dexPrices.forEach((priceInfo, address) => {
            const quote = result[address.toLowerCase()]
            if (quote && priceInfo.liquidityUsd && priceInfo.liquidityUsd >= 1 && priceInfo.liquidityUsd > (quote.liquidityUsd || 0)) quote.liquidityUsd = priceInfo.liquidityUsd
          })
        } catch {
          // A missing liquidity reading leaves the unverified quote uncounted.
        }
      }
      const stillNeedsLiquidity = addresses.filter(a => {
        const quote = result[a.toLowerCase()]
        return quote && quote.usd > 0 && !(typeof quote.liquidityUsd === 'number' && quote.liquidityUsd > 0) && !WHITELIST_MAINNET[a.toLowerCase()]
      })
      if (stillNeedsLiquidity.length > 0 && Date.now() - budgetStart < BUDGET_MS) {
        const ethUsd = ethQuote && ethQuote.usd > 0 ? ethQuote.usd : 0
        const rpcLiquidity = await fillUniswapLiquidity(stillNeedsLiquidity, ethUsd || 1600)
        for (const [address, liquidityUsd] of Object.entries(rpcLiquidity)) {
          if (result[address] && (!(result[address].liquidityUsd) || liquidityUsd > (result[address].liquidityUsd || 0))) {
            result[address].liquidityUsd = liquidityUsd
          }
        }
      }
      const thinLiquidity = addresses.filter(a => {
        const quote = result[a.toLowerCase()]
        return quote && quote.usd > 0 && !WHITELIST_MAINNET[a.toLowerCase()] && (!(typeof quote.liquidityUsd === 'number') || quote.liquidityUsd < 5_000)
      })
      if (thinLiquidity.length > 0 && addresses.length <= 2 && Date.now() - budgetStart < BUDGET_MS) {
        const ethUsd = ethQuote && ethQuote.usd > 0 ? ethQuote.usd : 1600
        const directLiquidity = await fillUniswapLiquidityDirect(thinLiquidity, ethUsd)
        for (const [address, liquidityUsd] of Object.entries(directLiquidity)) {
          if (result[address] && liquidityUsd > (result[address].liquidityUsd || 0)) result[address].liquidityUsd = liquidityUsd
        }
      }
      // A thin Uniswap V2 pair is not the whole market. Keep the deeper V3 WETH pool when it is larger.
      const missingV3 = addresses.filter(a => {
        const quote = result[a.toLowerCase()]
        return quote && quote.usd > 0 && !WHITELIST_MAINNET[a.toLowerCase()] && (!(typeof quote.liquidityUsd === 'number') || quote.liquidityUsd < 5_000)
      })
      if (missingV3.length > 0 && addresses.length <= 2 && Date.now() - budgetStart < BUDGET_MS) {
        const ethUsd = ethQuote && ethQuote.usd > 0 ? ethQuote.usd : 0
        const v3Liquidity = await fillUniswapV3Liquidity(missingV3, ethUsd || 1600, budgetStart + BUDGET_MS)
        for (const [address, liquidityUsd] of Object.entries(v3Liquidity)) {
          if (result[address] && liquidityUsd > (result[address].liquidityUsd || 0)) result[address].liquidityUsd = liquidityUsd
        }
      }
      const stillMissingLiquidity = addresses.filter(a => {
        const quote = result[a.toLowerCase()]
        return quote && quote.usd > 0 && !(typeof quote.liquidityUsd === 'number' && quote.liquidityUsd > 0) && !WHITELIST_MAINNET[a.toLowerCase()]
      })
      if (stillMissingLiquidity.length > 0 && addresses.length <= 2 && Date.now() - budgetStart < BUDGET_MS) {
        const ethUsd = ethQuote && ethQuote.usd > 0 ? ethQuote.usd : 1600
        for (const address of stillMissingLiquidity) {
          if (Date.now() - budgetStart >= BUDGET_MS) break
          const retry = await fillUniswapV3Liquidity([address], ethUsd, budgetStart + BUDGET_MS)
          const liquidityUsd = retry[address.toLowerCase()]
          if (result[address.toLowerCase()] && liquidityUsd > 0) result[address.toLowerCase()].liquidityUsd = liquidityUsd
        }
      }

      const dexMissing = fresh.filter(a => !result[a.toLowerCase()])
      if (dexMissing.length > 0 && Date.now() - budgetStart < BUDGET_MS) {
        const blockscoutPrices = await fetchFromBlockscout(dexMissing)
        Object.entries(blockscoutPrices).forEach(([addr, data]) => {
          if (!result[addr]) result[addr] = data
        })
      }

      const stillUnquoted = fresh.filter(a => !result[a.toLowerCase()])
      // A full portfolio batch can contain hundreds of unquoted dust tokens.
      // Reserve-price those only for a small retry, so the holding list is not blocked on RPC reads.
      if (stillUnquoted.length > 0 && stillUnquoted.length <= 5 && Date.now() - budgetStart < BUDGET_MS) {
        const ethUsd = ethQuote && ethQuote.usd > 0 ? ethQuote.usd : 1600
        const uniswapQuotes = await fillUniswapQuotes(stillUnquoted, ethUsd, budgetStart + BUDGET_MS)
        for (const [address, quote] of Object.entries(uniswapQuotes)) {
          if (!result[address]) {
            result[address] = { usd: quote.usd, source: 'uniswap', confidence: 0.6, liquidityUsd: quote.liquidityUsd }
          }
        }
      }

      // Final fallback - symbol-based pricing for whitelist tokens
      const stillMissing = fresh.filter(a => {
        const key = a.toLowerCase()
        const r = result[key]
        return !r || !(typeof r.usd === 'number' && r.usd > 0)
      })
      for (const addr of stillMissing) {
        if (Date.now() - budgetStart >= BUDGET_MS) break
        const meta = WHITELIST_MAINNET[addr.toLowerCase()]
        if (!meta) continue

        const symbol = (meta.canonicalSymbol || meta.symbol).toUpperCase()
        let filled: { usd: number; source: string } | null = null

        // Try secondary symbol providers
        if (!inCooldown('cryptocompare')) {
          try { filled = await cryptocompareSpot(symbol) } catch {}
        }
        if (!filled && !inCooldown('coinbase')) {
          try { filled = await coinbaseSpot(symbol) } catch {}
        }


        if (filled && filled.usd > 0) {
          result[addr.toLowerCase()] = {
            usd: filled.usd,
            source: filled.source,
            confidence: 0.8
          }
        }
      }

      const sanityAddresses = fresh.filter(a => !!WHITELIST_MAINNET[a.toLowerCase()])
      if (sanityAddresses.length > 0) {
        const symbols = Array.from(new Set(sanityAddresses.map(a => {
          const m = WHITELIST_MAINNET[a.toLowerCase()]
          const s = (m?.canonicalSymbol || m?.symbol || '').toUpperCase()
          return s
        }).filter(Boolean)))
        if (symbols.length > 0) {
          try {
            const quotes = await cmcProvider.getWhitelistQuotes(symbols)
            for (const addr of sanityAddresses) {
              const key = addr.toLowerCase()
              const meta = WHITELIST_MAINNET[key]
              const sym = (meta.canonicalSymbol || meta.symbol).toUpperCase()
              const r = result[key]
              const q = quotes.get(sym)
              if (!r || !q) continue
              const price = r.usd
              const ref = q.price
              if (typeof price === 'number' && price > 0 && typeof ref === 'number' && ref > 0) {
                const ratio = price > ref ? price / ref : ref / price
                if (ratio > 10) {
                  result[key] = { usd: ref, source: 'cmc', confidence: q.confidence }
                }
              }
            }
          } catch {}
        }
      }

      // A batch can contain many thin spam pools. Recheck only a couple directly so the quote pass can finish.
      const dustLiquidity = addresses.filter(a => {
        const quote = result[a.toLowerCase()]
        return quote && quote.usd > 0 && !WHITELIST_MAINNET[a.toLowerCase()] && (!(typeof quote.liquidityUsd === 'number') || quote.liquidityUsd < 5_000)
      }).slice(0, 2)
      if (dustLiquidity.length > 0 && addresses.length <= 2) {
        const ethUsd = ethQuote && ethQuote.usd > 0 ? ethQuote.usd : 1600
        const recovered = await fillUniswapLiquidityDirect(dustLiquidity, ethUsd)
        for (const [address, liquidityUsd] of Object.entries(recovered)) {
          if (result[address] && liquidityUsd >= 1) result[address].liquidityUsd = liquidityUsd
        }
      }

      // Cache results (5-10 minutes based on source)
      for (const a of addresses) {
        const key = a.toLowerCase()
        const r = result[key]
        if (r && r.usd > 0) {
          tokenCache.set(key, {
            usd: r.usd,
            source: r.source,
            ts: now,
            confidence: r.confidence || 0.7,
            liquidityUsd: r.liquidityUsd
          })
          tokenMissUntil.delete(key)
        } else if (!dexscreenerProvider.isBlocked()) {
          if (tokenMissUntil.size >= 1000) tokenMissUntil.delete(tokenMissUntil.keys().next().value!)
          tokenMissUntil.set(key, Date.now() + 30_000)
        }
      }

      console.log(`📊 Token pricing complete: ${Object.keys(result).length}/${addresses.length} tokens priced`)
      return result
      })()
      tokenInflight.set(inflightKey, work)
      try {
        return NextResponse.json(await work, { status: 200 })
      } finally {
        if (tokenInflight.get(inflightKey) === work) tokenInflight.delete(inflightKey)
      }
    }

    if (type === 'eth') {
      if (ethQuote && Date.now() - ethQuote.timestamp < 30_000) {
        return NextResponse.json({ ethereum: { usd: ethQuote.usd, source: ethQuote.source } }, { headers: { 'Cache-Control': 'no-store' } })
      }
      if (!ethRequest) {
        const tasks: Array<Promise<{ usd: number; source: string }>> = []
        if (!inCooldown('coinbase')) tasks.push(coinbaseSpot('ETH'))
        if (!inCooldown('cryptocompare')) tasks.push(cryptocompareSpot('ETH'))
        const pending = Promise.any(tasks).then(quote => {
          ethQuote = { ...quote, timestamp: Date.now() }
          return quote
        }).catch(() => {
          setCooldown('coinbase', 15); setCooldown('cryptocompare', 15)
          return null
        })
        ethRequest = pending
        void pending.finally(() => { if (ethRequest === pending) ethRequest = null })
      }
      const quote = await ethRequest
      return NextResponse.json({ ethereum: quote ?? { usd: 0, source: 'unavailable' } }, { headers: { 'Cache-Control': 'no-store' } })
    }
    return NextResponse.json({}, { status: 400 })
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'proxy failed'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
