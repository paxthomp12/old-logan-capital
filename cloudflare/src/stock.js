import { json } from './http.js';

const HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

export async function getStock(ticker) {
    if (!/^[A-Za-z0-9.^=-]{1,15}$/.test(ticker)) return json({ error: 'Invalid ticker' }, 400);

    for (const host of HOSTS) {
        try {
            const response = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}`, {
                headers: { 'User-Agent': USER_AGENT },
                signal: AbortSignal.timeout(8000),
                cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 60, '300-599': 0 } }
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const quote = (await response.json())?.chart?.result?.[0]?.meta;
            const previousClose = quote?.previousClose ?? quote?.chartPreviousClose;
            if (!quote?.regularMarketPrice || !previousClose) throw new Error('no quote in response');
            const change = quote.regularMarketPrice - previousClose;
            return json({
                ticker,
                price: quote.regularMarketPrice,
                change,
                changePercent: (change / previousClose) * 100,
                previousClose
            }, 200, { 'Cache-Control': 'public, max-age=60' });
        } catch (error) {
            console.error(`[Stock] ${ticker} via ${host}:`, error.message);
        }
    }
    return json({ error: 'Failed to fetch stock data' }, 500);
}
