import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const TABLES = ['users', 'submissions', 'reviews', 'attachments', 'watchlist'];

export function option(name, fallback) {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? fallback : process.argv[i + 1];
}

export function readDatabase(path) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        return Object.fromEntries(TABLES.map(t => [t, db.prepare(`SELECT * FROM ${t}`).all()]));
    } finally {
        db.close();
    }
}

export async function admin(path, body, type = 'application/json') {
    const base = option('to');
    if (!base) throw new Error('Missing --to https://<your-worker-url>');
    const token = process.env.ADMIN_TOKEN ?? readFileSync(new URL('../.admin-token', import.meta.url), 'utf8').trim();
    const response = await fetch(new URL(`/api/admin/${path}`, base), {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': type }, body
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${text}`);
    return JSON.parse(text);
}
