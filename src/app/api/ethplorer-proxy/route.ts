import { isEthereumAddress } from '@/lib/api/request-validation'
import { NextRequest, NextResponse } from 'next/server'

export const runtime = 'nodejs'

type TokenRow = {
  id: string
  address: string
  symbol: string
  name: string
  decimals: number
  amount: number
  price: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function mapEthplorerTokens(json: unknown): TokenRow[] {
  const rawTokens: unknown[] = Array.isArray(asRecord(json)?.tokens) ? asRecord(json)!.tokens as unknown[] : []
  return rawTokens.flatMap(entry => {
    const token = asRecord(entry)
    const info = asRecord(token?.tokenInfo) || {}
    const address = typeof info.address === 'string' ? info.address.toLowerCase() : ''
    if (!isEthereumAddress(address)) return []
    const parsedDecimals = Number(info.decimals ?? 18)
    const decimals = Number.isInteger(parsedDecimals) && parsedDecimals >= 0 && parsedDecimals <= 255 ? parsedDecimals : 18
    const balance = typeof token?.balance === 'number' ? token.balance : parseFloat(String(token?.balance || '0'))
    const amount = balance / Math.pow(10, decimals)
    const priceInfo = asRecord(info.price)
    const price = typeof priceInfo?.rate === 'number' ? priceInfo.rate : 0
    if (!Number.isFinite(amount) || amount <= 0) return []
    return [{
      id: address,
      address,
      symbol: typeof info.symbol === 'string' ? info.symbol : 'UNKNOWN',
      name: typeof info.name === 'string' ? info.name : (typeof info.symbol === 'string' ? info.symbol : 'Unknown Token'),
      decimals,
      amount,
      price: Number.isFinite(price) ? price : 0,
    }]
  })
}

async function fetchEthplorer(addr: string): Promise<TokenRow[] | null> {
  const url = `https://api.ethplorer.io/getAddressInfo/${addr}?apiKey=freekey`
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'EtherView/1.0' },
      signal: AbortSignal.timeout(8000)
    })
    if (res.status === 429 && attempt === 0) {
      await new Promise(resolve => setTimeout(resolve, 400))
      continue
    }
    if (!res.ok) return null
    return mapEthplorerTokens(await res.json())
  }
  return null
}

async function fetchBlockscoutTokens(addr: string): Promise<TokenRow[] | null> {
  const apiKey = process.env.BLOCKSCOUT_API_KEY || ''
  if (!apiKey) return null
  const url = new URL('https://api.blockscout.com/v2/api')
  url.searchParams.set('chain_id', '1')
  url.searchParams.set('module', 'account')
  url.searchParams.set('action', 'tokenlist')
  url.searchParams.set('address', addr)
  // This endpoint sometimes stalls from the Worker and succeeds on a second try.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'EtherView/1.0',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(12000),
        cache: 'no-store',
      })
      if (!res.ok) continue
      const json = await res.json()
      const body = asRecord(json)
      const items = Array.isArray(body?.result) ? body.result : []
      const tokens: TokenRow[] = []
      for (const item of items) {
        const row = asRecord(item)
        const address = typeof row?.contractAddress === 'string' ? row.contractAddress.toLowerCase() : ''
        if (!isEthereumAddress(address)) continue
        if (typeof row?.type === 'string' && row.type !== 'ERC-20') continue
        const parsedDecimals = Number(row?.decimals ?? 18)
        const decimals = Number.isInteger(parsedDecimals) && parsedDecimals >= 0 && parsedDecimals <= 255 ? parsedDecimals : 18
        const raw = typeof row?.balance === 'string' || typeof row?.balance === 'number' ? String(row.balance) : ''
        if (!/^\d+$/.test(raw)) continue
        const amount = Number(raw) / Math.pow(10, decimals)
        if (!Number.isFinite(amount) || amount <= 0) continue
        tokens.push({
          id: address,
          address,
          symbol: typeof row?.symbol === 'string' && row.symbol ? row.symbol : 'UNKNOWN',
          name: typeof row?.name === 'string' && row.name ? row.name : (typeof row?.symbol === 'string' ? row.symbol : 'Unknown Token'),
          decimals,
          amount,
          price: 0,
        })
      }
      if (tokens.length > 0) return tokens
    } catch {
      // Retry a stalled token-list read once before reporting the provider unavailable.
    }
  }
  return null
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url)
    const addr = (searchParams.get('addr') || '').toLowerCase()
    if (!isEthereumAddress(addr)) {
      return NextResponse.json({ error: 'Invalid Ethereum address' }, { status: 400 })
    }

    const ethplorer = await fetchEthplorer(addr)
    if (ethplorer && ethplorer.length > 0) return NextResponse.json({ tokens: ethplorer, source: 'ethplorer' })

    const blockscout = await fetchBlockscoutTokens(addr)
    if (blockscout && blockscout.length > 0) return NextResponse.json({ tokens: blockscout, source: 'blockscout' })

    return NextResponse.json({ error: 'Token provider is unavailable', code: 'PROVIDER_UNAVAILABLE' }, { status: 503 })
  } catch {
    return NextResponse.json({ error: 'Token provider is unavailable', code: 'PROVIDER_UNAVAILABLE' }, { status: 503 })
  }
}
