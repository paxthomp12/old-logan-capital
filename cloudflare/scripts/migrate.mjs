// Load a backup folder into the Worker.
// Usage: npm run migrate -- --dir <backup> --to https://<worker> [--replace]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { admin, option, readDatabase, TABLES } from './lib.mjs';

const dir = option('dir');
if (!dir) throw new Error('Missing --dir');
const data = readDatabase(join(dir, 'watchlist.db'));
const files = data.attachments.map(a => ({ ...a, bytes: readFileSync(join(dir, 'uploads', a.filepath)) }));

const counts = await admin(process.argv.includes('--replace') ? 'import?replace' : 'import', JSON.stringify(data));
for (const table of TABLES) {
    if (counts[table] !== data[table].length) throw new Error(`${table}: sent ${data[table].length}, stored ${counts[table]}`);
}
for (const { filepath, file_size, bytes } of files) {
    const { size } = await admin(`import-file/${filepath}`, bytes, 'application/octet-stream');
    if (size !== file_size) throw new Error(`${filepath}: expected ${file_size} bytes, stored ${size}`);
}
console.log('Migrated:', counts, `and ${files.length} files`);
