// Usage: npm run set-password -- --user paxton --to https://<worker>
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { admin, option } from './lib.mjs';

const username = option('user');
if (!username) throw new Error('Missing --user');
process.stdout.write(`New password for ${username} (12+ characters, hidden): `);
const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
const prompt = createInterface({ input: process.stdin, output: muted, terminal: process.stdin.isTTY });
const password = await prompt.question('');
prompt.close();
await admin('set-password', JSON.stringify({ username, password }));
console.log('\nPassword changed; existing sessions for that user are signed out.');
