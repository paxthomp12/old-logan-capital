import { DurableObject } from 'cloudflare:workers';
import bcrypt from 'bcryptjs';
import { HttpError, json, sha256 } from './http.js';
import { SCHEMA, DATA_TABLES } from './schema.js';
import * as discord from './discord.js';

const SESSION_MS = 64 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const API_LIMIT = 100;
const LOGIN_LIMIT = 5;
const REVIEWS_NEEDED = 3;
const MAX_FILES = 5;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_REQUEST_BYTES = 40 * 1024 * 1024; // the whole form is buffered in 128 MB of memory
const CHUNK_BYTES = 1024 * 1024; // SQLite rows here max out at 2 MB
const FILE_TYPES = ['.pdf', '.png', '.jpg', '.jpeg', '.xlsx', '.xls', '.doc', '.docx', '.csv'];
const COOKIE = 'olc_session';

const extension = name => (name.match(/\.[^./\\]+$/)?.[0] ?? '').toLowerCase();

export class WatchlistServer extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.sql = ctx.storage.sql;
        this.sql.exec(SCHEMA);
        this.hits = new Map();
        this.routes = [
            ['POST', /^\/api\/login$/, this.login, 'public'],
            ['POST', /^\/api\/logout$/, this.logout, 'public'],
            ['GET', /^\/api\/me$/, this.me],
            ['GET', /^\/api\/submissions$/, this.listSubmissions],
            ['POST', /^\/api\/submissions$/, this.createSubmission],
            ['GET', /^\/api\/submissions\/(\d+)$/, this.getSubmission],
            ['DELETE', /^\/api\/submissions\/(\d+)$/, this.deleteSubmission],
            ['POST', /^\/api\/submissions\/(\d+)\/deny$/, this.denySubmission],
            ['POST', /^\/api\/reviews$/, this.createReview],
            ['GET', /^\/api\/pending-reviews$/, this.pendingReviews],
            ['GET', /^\/api\/watchlist$/, this.getWatchlist],
            ['POST', /^\/api\/watchlist\/approve\/(\d+)$/, this.approve],
            ['POST', /^\/api\/watchlist\/remove\/(\d+)$/, this.removeFromWatchlist],
            ['POST', /^\/api\/watchlist\/mark-portfolio\/(\d+)$/, this.markPortfolio],
            ['POST', /^\/api\/watchlist\/reset-timer\/(\d+)$/, this.resetTimer],
            ['GET', /^\/api\/files\/([\w.-]+)$/, this.getFile],
            ['GET', /^\/api\/test-discord$/, this.testDiscord],
            ['DELETE', /^\/api\/admin\/delete-test-submissions$/, this.deleteTestSubmissions],
            ['POST', /^\/api\/admin\/import$/, this.importTables, 'admin'],
            ['POST', /^\/api\/admin\/import-file\/([\w.-]+)$/, this.importFile, 'admin'],
            ['POST', /^\/api\/admin\/set-password$/, this.setPassword, 'admin']
        ];
    }

    query(sql, ...params) {
        return this.sql.exec(sql, ...params.map(p => p ?? null)).toArray();
    }

    insert(table, row) {
        const columns = Object.keys(row);
        return this.query(
            `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`,
            ...Object.values(row)
        )[0].id;
    }

    async fetch(request) {
        const { pathname } = new URL(request.url);
        try {
            const match = this.routes.find(([method, path]) => method === request.method && path.test(pathname));
            if (!match) throw new HttpError(404, 'Not Found');
            const [, path, handler, access = 'user'] = match;

            if (access === 'admin') await this.requireAdmin(request);
            else this.limitRequests(request);
            const user = access === 'user' ? await this.requireUser(request) : null;
            return await handler.call(this, request, pathname.match(path)[1], user);
        } catch (error) {
            if (error instanceof HttpError) return json({ error: error.message }, error.status);
            console.error(`[Server] ${request.method} ${pathname}:`, error);
            return json({ error: 'Internal server error' }, 500);
        }
    }

    // ===== ACCESS CONTROL =====

    limitRequests(request) {
        const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
        const now = Date.now();
        if (this.hits.size > 5000) this.hits.clear();
        let entry = this.hits.get(ip);
        if (!entry || entry.resetAt <= now) this.hits.set(ip, entry = { count: 0, resetAt: now + WINDOW_MS });
        if (++entry.count > API_LIMIT) {
            throw new HttpError(429, 'Too many requests from this IP, please try again later.');
        }
    }

    limitLogins(ip) {
        const now = Date.now();
        this.query('DELETE FROM login_attempts WHERE reset_at <= ?', now);
        const [{ count }] = this.query(`
            INSERT INTO login_attempts (ip, count, reset_at) VALUES (?, 1, ?)
            ON CONFLICT(ip) DO UPDATE SET count = count + 1 RETURNING count`, ip, now + WINDOW_MS);
        if (count > LOGIN_LIMIT) throw new HttpError(429, 'Too many login attempts, please try again later.');
    }

    async requireAdmin(request) {
        const token = request.headers.get('Authorization')?.replace(/^Bearer /, '');
        if (!this.env.ADMIN_TOKEN || !token || await sha256(token) !== await sha256(this.env.ADMIN_TOKEN)) {
            throw new HttpError(404, 'Not Found');
        }
    }

    async sessionHash(request) {
        const token = request.headers.get('Cookie')?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`))?.[1];
        return token ? sha256(token) : null;
    }

    async requireUser(request) {
        const hash = await this.sessionHash(request);
        const [user] = hash ? this.query(`
            SELECT u.id, u.username, u.full_name FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.expires_at > ?`, hash, Date.now()) : [];
        if (!user) throw new HttpError(401, 'Not authenticated');
        return user;
    }

    cookie(value, maxAge) {
        const secure = this.env.ENVIRONMENT === 'production' ? '; Secure' : '';
        return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
    }

    // ===== AUTHENTICATION =====

    async login(request) {
        this.limitLogins(request.headers.get('CF-Connecting-IP') ?? 'local');
        const { username, password } = await request.json().catch(() => ({}));
        const [user] = typeof username === 'string'
            ? this.query('SELECT * FROM users WHERE username = ?', username) : [];
        if (!user || typeof password !== 'string' || !await bcrypt.compare(password, user.password)) {
            throw new HttpError(401, 'Invalid credentials');
        }

        const token = crypto.randomUUID() + crypto.randomUUID();
        const hash = await sha256(token);
        this.query('DELETE FROM sessions WHERE expires_at <= ?', Date.now());
        this.query('INSERT INTO sessions VALUES (?, ?, ?)', hash, user.id, Date.now() + SESSION_MS);
        return json({ id: user.id, username: user.username, fullName: user.full_name }, 200,
            { 'Set-Cookie': this.cookie(token, SESSION_MS / 1000) });
    }

    async logout(request) {
        const hash = await this.sessionHash(request);
        if (hash) this.query('DELETE FROM sessions WHERE token_hash = ?', hash);
        return json({ success: true }, 200, { 'Set-Cookie': this.cookie('', 0) });
    }

    me(_request, _id, user) {
        return json({ id: user.id, username: user.username, fullName: user.full_name });
    }

    // ===== FILES =====

    async readForm(request) {
        if (Number(request.headers.get('Content-Length')) > MAX_REQUEST_BYTES) {
            throw new HttpError(413, 'Attachments are too large (40MB total maximum)');
        }
        const form = await request.formData().catch(() => { throw new HttpError(400, 'Invalid form data'); });
        const files = form.getAll('attachments').filter(f => typeof f !== 'string' && f.name);
        if (files.length > MAX_FILES) throw new HttpError(400, 'Too many files');
        for (const file of files) {
            if (!FILE_TYPES.includes(extension(file.name))) throw new HttpError(400, 'Invalid file type');
            if (file.size > MAX_FILE_BYTES) throw new HttpError(413, 'File too large');
        }
        const uploads = await Promise.all(files.map(async file => ({
            name: file.name,
            type: file.type,
            path: `${Date.now()}-${crypto.randomUUID()}${extension(file.name)}`,
            bytes: await file.arrayBuffer()
        })));
        return { fields: Object.fromEntries([...form].filter(([, v]) => typeof v === 'string')), uploads };
    }

    storeFile(path, bytes) {
        this.query('DELETE FROM file_chunks WHERE filepath = ?', path);
        for (let i = 0; i * CHUNK_BYTES < bytes.byteLength; i++) {
            this.query('INSERT INTO file_chunks VALUES (?, ?, ?)', path, i,
                bytes.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES));
        }
    }

    attach(owner, uploads) {
        for (const file of uploads) {
            this.storeFile(file.path, file.bytes);
            this.insert('attachments', {
                ...owner, filename: file.name, filepath: file.path,
                file_type: file.type, file_size: file.bytes.byteLength
            });
        }
    }

    getFile(_request, path) {
        const [file] = this.query('SELECT filename, file_size FROM attachments WHERE filepath = ?', path);
        const [{ size }] = this.query('SELECT SUM(LENGTH(data)) AS size FROM file_chunks WHERE filepath = ?', path);
        if (!file || size !== file.file_size) throw new HttpError(404, 'File not found');

        let idx = 0;
        const body = new ReadableStream({
            pull: controller => {
                const [chunk] = this.query('SELECT data FROM file_chunks WHERE filepath = ? AND idx = ?', path, idx++);
                if (chunk) controller.enqueue(new Uint8Array(chunk.data));
                else controller.close();
            }
        });
        const encoded = encodeURIComponent(file.filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
        return new Response(body, {
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
                'Cache-Control': 'private, no-store'
            }
        });
    }

    // ===== SUBMISSIONS =====

    scoring(f) {
        return {
            confidence_level: f.confidenceLevel, technical_score: f.technicalScore,
            fundamentals_score: f.fundamentalsScore, theme_score: f.themeScore,
            sector_score: f.sectorScore, final_score: f.finalScore, reasoning: f.reasoning,
            entry_range: f.entryRange || null, sell_range: f.sellRange || null, time_horizon: f.timeHorizon
        };
    }

    requireFields(fields, names) {
        const missing = names.filter(name => fields[name] === undefined);
        if (missing.length) throw new HttpError(400, `Missing: ${missing.join(', ')}`);
    }

    userIdByName(name) {
        return this.query('SELECT id FROM users WHERE full_name = ?', name)[0]?.id ?? 1;
    }

    findSubmission(id) {
        const [submission] = this.query('SELECT * FROM submissions WHERE id = ?', id);
        if (!submission) throw new HttpError(404, 'Submission not found');
        return submission;
    }

    notify(promise) {
        this.ctx.waitUntil(promise.catch(error => console.error('[Discord]', error)));
    }

    async createSubmission(request) {
        const { fields, uploads } = await this.readForm(request);
        this.requireFields(fields, ['ticker', 'companyName', 'submitterName', 'confidenceLevel', 'reasoning', 'timeHorizon']);
        const ticker = fields.ticker.toUpperCase();
        const submissionId = this.ctx.storage.transactionSync(() => {
            const id = this.insert('submissions', {
                ticker, company_name: fields.companyName,
                submitter_id: this.userIdByName(fields.submitterName), submitter_name: fields.submitterName,
                ...this.scoring(fields), sector: fields.sector || null, status: 'submitted'
            });
            this.attach({ submission_id: id }, uploads);
            return id;
        });
        this.notify(discord.newSubmission(this.env.DISCORD_WEBHOOK_URL, ticker));
        return json({ success: true, submissionId });
    }

    listSubmissions() {
        return json(this.query(`
            SELECT s.*,
                (SELECT COUNT(*) FROM reviews WHERE submission_id = s.id) AS review_count,
                (SELECT AVG(confidence_level) FROM reviews WHERE submission_id = s.id) AS avg_confidence,
                (SELECT COUNT(*) FROM attachments WHERE submission_id = s.id) AS attachment_count,
                (SELECT (s.final_score + COALESCE((SELECT SUM(final_score) FROM reviews WHERE submission_id = s.id), 0)) /
                        (1 + (SELECT COUNT(*) FROM reviews WHERE submission_id = s.id))) AS avg_final_score
            FROM submissions s ORDER BY s.created_at DESC`));
    }

    getSubmission(_request, id) {
        const submission = this.findSubmission(id);
        const reviews = this.query('SELECT * FROM reviews WHERE submission_id = ?', id);
        const reviewsComplete = reviews.length >= REVIEWS_NEEDED;
        return json({
            ...submission,
            attachments: this.query('SELECT * FROM attachments WHERE submission_id = ?', id),
            reviews: reviewsComplete ? reviews.map(review => ({
                ...review,
                attachments: this.query('SELECT * FROM attachments WHERE review_id = ?', review.id)
            })) : [],
            reviewsComplete,
            review_count: reviews.length
        });
    }

    setStatus(id, status) {
        this.query('UPDATE submissions SET status = ? WHERE id = ?', status, id);
    }

    denySubmission(_request, id) {
        this.findSubmission(id);
        this.setStatus(id, 'denied');
        return json({ success: true, message: 'Submission denied successfully' });
    }

    removeSubmission(id) {
        this.ctx.storage.transactionSync(() => {
            const owned = 'submission_id = ?1 OR review_id IN (SELECT id FROM reviews WHERE submission_id = ?1)';
            this.query(`DELETE FROM file_chunks WHERE filepath IN (SELECT filepath FROM attachments WHERE ${owned})`, id);
            this.query(`DELETE FROM attachments WHERE ${owned}`, id);
            this.query('DELETE FROM reviews WHERE submission_id = ?', id);
            this.query('DELETE FROM watchlist WHERE submission_id = ?', id);
            this.query('DELETE FROM submissions WHERE id = ?', id);
        });
    }

    deleteSubmission(_request, id) {
        this.findSubmission(id);
        this.removeSubmission(id);
        return json({ success: true, message: 'Submission deleted successfully' });
    }

    deleteTestSubmissions() {
        const found = this.query(`
            SELECT id, ticker, company_name FROM submissions
            WHERE company_name LIKE '%calamair%' OR ticker = 'SHIT' OR ticker = 'TEST'`);
        found.forEach(s => this.removeSubmission(s.id));
        return json({
            success: true,
            message: found.length ? `Deleted ${found.length} test submission(s)` : 'No test submissions found',
            deleted: found.length,
            ...(found.length && { items: found.map(s => `${s.ticker} (${s.company_name})`) })
        });
    }

    // ===== REVIEWS =====

    async createReview(request) {
        const { fields, uploads } = await this.readForm(request);
        this.requireFields(fields, ['submissionId', 'reviewerName', 'confidenceLevel', 'reasoning', 'timeHorizon']);
        const { submissionId, reviewerName } = fields;
        const submission = this.findSubmission(submissionId);
        if (submission.submitter_name === reviewerName) {
            throw new HttpError(400, 'Cannot review your own submission');
        }
        if (this.query('SELECT 1 FROM reviews WHERE submission_id = ? AND reviewer_name = ?', submissionId, reviewerName).length) {
            throw new HttpError(400, 'You already reviewed this submission');
        }

        const { reviewId, scores } = this.ctx.storage.transactionSync(() => {
            const id = this.insert('reviews', {
                submission_id: submission.id, reviewer_id: this.userIdByName(reviewerName),
                reviewer_name: reviewerName, ...this.scoring(fields)
            });
            this.attach({ review_id: id }, uploads);
            const all = this.query('SELECT final_score FROM reviews WHERE submission_id = ?', submission.id);
            if (all.length >= REVIEWS_NEEDED) this.setStatus(submission.id, 'under_review');
            return { reviewId: id, scores: all.map(r => r.final_score) };
        });

        const url = this.env.DISCORD_WEBHOOK_URL;
        this.notify(discord.reviewComplete(url, submission.ticker, scores.length, REVIEWS_NEEDED));
        if (scores.length >= REVIEWS_NEEDED) {
            const all = [submission.final_score, ...scores];
            this.notify(discord.allReviewsComplete(url, submission.ticker, all.reduce((a, b) => a + b, 0) / all.length));
        }
        return json({ success: true, reviewId });
    }

    pendingReviews() {
        return json(this.query(`
            SELECT s.*,
                (SELECT COUNT(*) FROM reviews WHERE submission_id = s.id) AS review_count,
                (SELECT COUNT(*) FROM attachments WHERE submission_id = s.id) AS attachment_count
            FROM submissions s ORDER BY s.created_at DESC`));
    }

    // ===== WATCHLIST =====

    approve(_request, id) {
        const submission = this.findSubmission(id);
        if (this.query('SELECT 1 FROM watchlist WHERE submission_id = ?', id).length) {
            throw new HttpError(400, 'Already on the watchlist');
        }
        const levels = [submission, ...this.query('SELECT confidence_level FROM reviews WHERE submission_id = ?', id)]
            .map(r => r.confidence_level);
        this.ctx.storage.transactionSync(() => {
            this.query('INSERT INTO watchlist (submission_id, avg_confidence) VALUES (?, ?)',
                id, levels.reduce((a, b) => a + b, 0) / levels.length);
            this.query("UPDATE submissions SET status = 'approved', approved_at = CURRENT_TIMESTAMP WHERE id = ?", id);
        });
        return json({ success: true });
    }

    removeFromWatchlist(_request, id) {
        this.query('DELETE FROM watchlist WHERE submission_id = ?', id);
        this.setStatus(id, 'removed_from_watchlist');
        return json({ success: true, message: 'Removed from watchlist successfully' });
    }

    markPortfolio(_request, id) {
        this.query('UPDATE watchlist SET in_portfolio = 1 WHERE submission_id = ?', id);
        this.setStatus(id, 'in_portfolio');
        return json({ success: true, message: 'Marked as in portfolio successfully' });
    }

    resetTimer(_request, id) {
        this.query("UPDATE watchlist SET last_timer_reset = datetime('now') WHERE submission_id = ?", id);
        return json({ success: true, message: 'Timer reset successfully' });
    }

    getWatchlist() {
        const rows = this.query(`
            SELECT w.*, s.ticker, s.company_name, s.submitter_name, s.sector, s.time_horizon,
                s.created_at, s.final_score,
                CAST((julianday('now') - julianday(COALESCE(w.last_timer_reset, w.added_at))) AS INTEGER) AS days_old,
                (SELECT AVG(r.final_score) FROM reviews r WHERE r.submission_id = s.id) AS avg_review_score,
                (SELECT COUNT(*) FROM reviews r WHERE r.submission_id = s.id) AS review_count
            FROM watchlist w JOIN submissions s ON w.submission_id = s.id
            ORDER BY w.avg_confidence DESC, w.added_at DESC`);
        return json(rows.map(({ review_count, ...item }) => ({
            ...item,
            avg_final_score: (((item.final_score || 0) + (item.avg_review_score || 0) * review_count) / (review_count + 1)).toFixed(2)
        })));
    }

    async check30DayWatchlistItems() {
        const items = this.query(`
            SELECT s.ticker, s.company_name,
                CAST((julianday('now') - julianday(COALESCE(w.last_timer_reset, w.added_at))) AS INTEGER) AS days_old
            FROM watchlist w JOIN submissions s ON w.submission_id = s.id
            WHERE days_old >= 30 AND COALESCE(w.in_portfolio, 0) = 0`);
        console.log(`[30-Day Check] ${items.length} item(s) are 30+ days old`);
        if (items.length) await discord.watchlist30Day(this.env.DISCORD_WEBHOOK_URL, items);
    }

    // ===== ADMIN / MIGRATION =====

    async testDiscord() {
        if (!this.env.DISCORD_WEBHOOK_URL) return json({ success: false, error: 'DISCORD_WEBHOOK_URL not configured' });
        const success = await discord.newSubmission(this.env.DISCORD_WEBHOOK_URL, 'TEST');
        return json({ success, message: 'Check Discord for test notification', webhookConfigured: true });
    }

    async importTables(request) {
        const replace = new URL(request.url).searchParams.has('replace');
        const data = await request.json();
        if (!replace && this.query('SELECT 1 FROM users LIMIT 1').length) {
            throw new HttpError(409, 'Database already has data; use --replace to overwrite it');
        }
        this.ctx.storage.transactionSync(() => {
            for (const table of [...DATA_TABLES, 'file_chunks', 'sessions']) this.query(`DELETE FROM ${table}`);
            for (const table of DATA_TABLES) {
                const known = new Set(this.query(`SELECT name FROM pragma_table_info('${table}')`).map(c => c.name));
                for (const row of data[table]) {
                    const unknown = Object.keys(row).filter(c => !known.has(c));
                    if (unknown.length) throw new HttpError(400, `Unknown ${table} columns: ${unknown}`);
                    this.insert(table, row);
                }
            }
        });
        return json(Object.fromEntries(DATA_TABLES.map(t => [t, this.query(`SELECT COUNT(*) AS n FROM ${t}`)[0].n])));
    }

    async importFile(request, path) {
        const bytes = await request.arrayBuffer();
        this.ctx.storage.transactionSync(() => this.storeFile(path, bytes));
        return json({ path, size: bytes.byteLength });
    }

    async setPassword(request) {
        const { username, password } = await request.json();
        if (typeof password !== 'string' || password.length < 12) {
            throw new HttpError(400, 'Password must be at least 12 characters');
        }
        const [user] = this.query('SELECT id FROM users WHERE username = ?', username);
        if (!user) throw new HttpError(404, 'No such user');
        const hash = await bcrypt.hash(password, 10);
        this.query('UPDATE users SET password = ? WHERE id = ?', hash, user.id);
        this.query('DELETE FROM sessions WHERE user_id = ?', user.id);
        return json({ success: true });
    }
}
