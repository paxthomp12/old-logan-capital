const ALLOWED_ORIGINS = ['https://oldlogancapital.com', 'https://www.oldlogancapital.com'];

export class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export function json(data, status = 200, headers = {}) {
    return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export function isAllowedOrigin(origin, env) {
    if (ALLOWED_ORIGINS.includes(origin)) return true;
    return env.ENVIRONMENT !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin);
}

export function corsHeaders(origin) {
    return {
        Vary: 'Origin',
        ...(origin && { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' })
    };
}

export async function sha256(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
