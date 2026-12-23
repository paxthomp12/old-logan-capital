// Matches the live Render database. Foreign-key clauses are omitted because the old
// server never enforced them and legacy attachments point at submission/review id 0.
const SCORES = `
    technical_score INTEGER, fundamentals_score INTEGER, theme_score INTEGER, sector_score INTEGER,
    canslim_c INTEGER, canslim_a INTEGER, canslim_n INTEGER, canslim_s INTEGER,
    canslim_l INTEGER, canslim_i INTEGER, canslim_m INTEGER,
    final_score REAL, entry_range TEXT, sell_range TEXT`;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, full_name TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticker TEXT NOT NULL, company_name TEXT NOT NULL,
    submitter_id INTEGER NOT NULL, submitter_name TEXT NOT NULL,
    confidence_level INTEGER NOT NULL, reasoning TEXT NOT NULL, price_target TEXT,
    time_horizon TEXT NOT NULL, sector TEXT, status TEXT DEFAULT 'submitted',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, approved_at DATETIME, ${SCORES});
CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER NOT NULL, reviewer_id INTEGER NOT NULL, reviewer_name TEXT NOT NULL,
    confidence_level INTEGER NOT NULL, reasoning TEXT NOT NULL, price_target TEXT,
    time_horizon TEXT NOT NULL, sector TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, ${SCORES},
    UNIQUE(submission_id, reviewer_id));
CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER, review_id INTEGER,
    filename TEXT NOT NULL, filepath TEXT NOT NULL, file_type TEXT, file_size INTEGER,
    uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS watchlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER NOT NULL UNIQUE, avg_confidence REAL,
    added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    in_portfolio INTEGER DEFAULT 0, last_timer_reset DATETIME);
CREATE TABLE IF NOT EXISTS file_chunks (
    filepath TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY (filepath, idx));
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS login_attempts (
    ip TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);
`;

export const DATA_TABLES = ['users', 'submissions', 'reviews', 'attachments', 'watchlist'];
