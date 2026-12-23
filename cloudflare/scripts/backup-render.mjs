// Download the live Render database and every attachment to a private folder.
// Usage: npm run backup -- --dir ~/Code/olc-render-backup-YYYY-MM-DD
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { option, readDatabase, TABLES } from './lib.mjs';

process.umask(0o077);
const RENDER = option('from', 'https://olc-watchlist-backend.onrender.com');
const token = process.env.ADMIN_TOKEN ?? readFileSync(new URL('../.admin-token', import.meta.url), 'utf8').trim();
const dir = option('dir');
if (!dir) throw new Error('Missing --dir');
mkdirSync(join(dir, 'uploads'), { recursive: true });

async function download(path) {
    const response = await fetch(RENDER + path, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

writeFileSync(join(dir, 'watchlist.db'), await download('/api/admin/export-db'));
const data = readDatabase(join(dir, 'watchlist.db'));
for (const { filepath, file_size } of data.attachments) {
    const bytes = await download(`/api/files/${filepath}`);
    if (bytes.length !== file_size) throw new Error(`${filepath}: expected ${file_size} bytes, got ${bytes.length}`);
    writeFileSync(join(dir, 'uploads', filepath), bytes);
}
console.log('Backup complete:', Object.fromEntries(TABLES.map(t => [t, data[t].length])));
