# Watchlist API on Cloudflare

Live at https://api.oldlogancapital.com since 2026-12-23. `server/` and `render.yaml` are the retired Render version.

| Render | Here |
|---|---|
| `node server.js` web service | Worker + `WatchlistServer` Durable Object |
| `watchlist.db` on the paid disk | SQLite inside the Durable Object |
| `uploads/` on the paid disk | 1 MB chunks in the same database (1 GB free-plan limit) |
| In-process Sunday 4pm EST timer | Cron trigger, Sundays 21:00 UTC |
| `DISCORD_WEBHOOK_URL` env var | Worker secret |

Intentional differences: data routes and downloads require login, the database and source are no
longer web-accessible, logins survive restarts, one submission's attachments may total 40 MB
(25 MB each), and accented filenames are stored correctly.

## Operating it

- **Deploy:** `npm run deploy` (needs `npx wrangler login`). Pushing to GitHub does not deploy this folder.
- **Local development:** `npm run dev -- --var ENVIRONMENT:development`, then serve the site on port 8081.
- **Logs:** `npx wrangler tail`, or the Worker's Logs tab in the Cloudflare dashboard.
- **Discord webhook:** `npx wrangler secret put DISCORD_WEBHOOK_URL`.
- **Reset a password:** admin routes return 404 unless `ADMIN_TOKEN` is set, so enable it temporarily:
  1. `openssl rand -hex 32 | tr -d '\n' > .admin-token` (git-ignored)
  2. `npx wrangler secret put ADMIN_TOKEN < .admin-token`
  3. `npm run set-password -- --user <name> --to https://api.oldlogancapital.com`
  4. `npx wrangler secret delete ADMIN_TOKEN`

`scripts/backup-render.mjs` and `scripts/migrate.mjs` were used for the one-time move from Render.
**Never run `migrate --replace` against the live API: it erases all current data first.**

## Tests

`test/parity.mjs` runs the same requests against the old Express server and this Worker and compares
status codes, response bodies, stored files and Discord messages.
