import { json, corsHeaders, isAllowedOrigin } from './http.js';
import { getStock } from './stock.js';

export { WatchlistServer } from './watchlist-server.js';

const SITE = 'https://oldlogancapital.com';
const PAGES = { '/': '/', '/index': '/', '/employee': '/employee', '/watchlist': '/watchlist' };

const server = env => env.WATCHLIST.get(env.WATCHLIST.idFromName('main'));

async function route(request, env, url) {
    const stock = url.pathname.match(/^\/api\/stock\/([^/]+)$/);
    if (stock && request.method === 'GET') return getStock(stock[1]);
    if (url.pathname.startsWith('/api/')) return server(env).fetch(request);
    if (request.method === 'GET' && Object.hasOwn(PAGES, url.pathname)) {
        return Response.redirect(SITE + PAGES[url.pathname], 302);
    }
    return json({ error: 'Not Found' }, 404);
}

export default {
    async fetch(request, env) {
        const origin = request.headers.get('Origin');
        if (origin && !isAllowedOrigin(origin, env)) {
            return json({ error: 'Not allowed by CORS' }, 403);
        }
        const cors = corsHeaders(origin);
        if (request.method === 'OPTIONS') {
            return new Response(null, {
                status: 204,
                headers: {
                    ...cors,
                    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type,Accept',
                    'Access-Control-Max-Age': '86400'
                }
            });
        }

        let response;
        try {
            response = await route(request, env, new URL(request.url));
        } catch (error) {
            console.error('[Worker]', error);
            response = json({ error: 'Internal server error' }, 500);
        }
        const headers = new Headers(response.headers);
        for (const [name, value] of Object.entries(cors)) headers.set(name, value);
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Strict-Transport-Security', 'max-age=31536000');
        return new Response(response.body, { status: response.status, headers });
    },

    async scheduled(_event, env) {
        await server(env).check30DayWatchlistItems();
    }
};
