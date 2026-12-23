// Load environment variables from .env file (for local development)
require('dotenv').config();

const express = require('express');
const session = require('express-session');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const db = require('./database');
const discord = require('./discord');

const app = express();
const PORT = process.env.PORT || 3000;

// Trust first proxy (Render/Cloudflare) - required for session cookies and rate limiting
app.set('trust proxy', 1);

// Use persistent disk path on Render, local path otherwise
const dataDir = process.env.RENDER ? '/opt/render/project/src/data' : __dirname;
const uploadsDir = path.join(dataDir, 'uploads');

// Ensure uploads directory exists
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

// Security Headers - Helmet middleware
app.use(helmet({
    contentSecurityPolicy: false, // Disable CSP since we're using inline scripts in HTML
    crossOriginEmbedderPolicy: false // Allow loading external resources
}));

// Rate limiting for API routes - prevent brute force attacks
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // Limit each IP to 100 requests per windowMs
    message: 'Too many requests from this IP, please try again later.',
    standardHeaders: true,
    legacyHeaders: false
});

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // Limit each IP to 5 login attempts per windowMs
    message: 'Too many login attempts, please try again later.',
    standardHeaders: true,
    legacyHeaders: false
});

// Apply rate limiting to API routes
app.use('/api/', apiLimiter);

// Middleware - Allow both production and local origins
const allowedOrigins = [
    'https://oldlogancapital.com',
    'https://www.oldlogancapital.com',  // Allow www subdomain
    'http://localhost:8081',
    'http://127.0.0.1:8081'
];

app.use(cors({
    origin: function(origin, callback) {
        // Allow requests with no origin (like mobile apps or curl requests)
        if (!origin) return callback(null, true);

        // Allow any localhost/127.0.0.1 origin for development
        if (origin && (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'))) {
            return callback(null, true);
        }

        if (allowedOrigins.indexOf(origin) !== -1) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true
}));
app.use(express.json());

app.use(session({
    secret: 'OLC-watchlist-secret-key-2025',
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production', // Use secure cookies in production (HTTPS), allow HTTP in development
        sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax', // 'none' required for cross-origin subdomain requests in production
        domain: process.env.NODE_ENV === 'production' ? '.oldlogancapital.com' : undefined, // Share cookie across subdomains in production
        maxAge: 64 * 60 * 60 * 1000 // 64 hours
    }
}));

// File upload configuration
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, uploadsDir);
    },
    filename: (req, file, cb) => {
        const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1E9)}${path.extname(file.originalname)}`;
        cb(null, uniqueName);
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 25 * 1024 * 1024 }, // 25MB
    fileFilter: (req, file, cb) => {
        const allowedTypes = ['.pdf', '.png', '.jpg', '.jpeg', '.xlsx', '.xls', '.doc', '.docx', '.csv'];
        const ext = path.extname(file.originalname).toLowerCase();
        if (allowedTypes.includes(ext)) {
            cb(null, true);
        } else {
            cb(new Error('Invalid file type'));
        }
    }
});

// Authentication middleware
function requireAuth(req, res, next) {
    if (req.session.userId) {
        next();
    } else {
        res.status(401).json({ error: 'Not authenticated' });
    }
}

// SHA-256 of the random migration token; the token itself is never committed
const EXPORT_TOKEN_SHA256 = 'f041234fc98778f4a6b24b494657ae3d5886a49978c07e839e4e465c17c24d5c';

function hasExportToken(req) {
    const token = (req.get('Authorization') || '').replace(/^Bearer /, '');
    const hash = crypto.createHash('sha256').update(token).digest();
    return crypto.timingSafeEqual(hash, Buffer.from(EXPORT_TOKEN_SHA256, 'hex'));
}

// Everything under /api requires a login except these routes
const PUBLIC_API = /^\/(login|logout|me|stock\/[^/]+)\/?$/i;
app.use('/api', (req, res, next) => {
    if (PUBLIC_API.test(req.path) || hasExportToken(req)) return next();
    requireAuth(req, res, next);
});

app.get('/api/admin/export-db', (req, res) => {
    if (!hasExportToken(req)) return res.status(404).json({ error: 'Not Found' });
    res.type('application/octet-stream').send(Buffer.from(db.getDatabase().export()));
});

// ===== AUTHENTICATION ROUTES =====

app.post('/api/login', loginLimiter, async (req, res) => {
    try {
        const { username, password } = req.body;

        const users = db.query('SELECT * FROM users WHERE username = ?', [username]);

        if (users.length === 0) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        const user = users[0];
        const isValid = await bcrypt.compare(password, user.password);

        if (!isValid) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        req.session.userId = user.id;
        req.session.username = user.username;
        req.session.fullName = user.full_name;

        req.session.save((err) => {
            if (err) {
                console.error('[Login] Session save failed:', err);
                return res.status(500).json({ error: 'Session creation failed' });
            }

            res.json({
                id: user.id,
                username: user.username,
                fullName: user.full_name
            });
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/logout', (req, res) => {
    req.session.destroy();
    res.json({ success: true });
});

app.get('/api/me', (req, res) => {
    // Debug logging

    // Check if user is authenticated
    if (req.session && req.session.userId) {
        // User is authenticated, return user data
        res.json({
            id: req.session.userId,
            username: req.session.username,
            fullName: req.session.fullName
        });
    } else {
        // User is not authenticated, return 401 Unauthorized
        res.status(401).json({
            error: 'Not authenticated',
            authenticated: false
        });
    }
});

// ===== SUBMISSION ROUTES =====

app.post('/api/submissions', upload.array('attachments', 5), async (req, res) => {
    try {
        const {
            ticker,
            companyName,
            confidenceLevel,
            technicalScore,
            fundamentalsScore,
            themeScore,
            sectorScore,
            finalScore,
            reasoning,
            entryRange,
            sellRange,
            timeHorizon,
            sector,
            submitterName
        } = req.body;

        // Get submitter user ID from the database
        const submitter = db.query('SELECT id FROM users WHERE full_name = ?', [submitterName]);
        const submitterId = submitter.length > 0 ? submitter[0].id : 1;

        // Insert submission with all scoring fields
        db.run(`
            INSERT INTO submissions (
                ticker, company_name, submitter_id, submitter_name,
                confidence_level, technical_score, fundamentals_score, theme_score, sector_score,
                final_score, reasoning, entry_range, sell_range, time_horizon, sector, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted')
        `, [
            ticker.toUpperCase(),
            companyName,
            submitterId,
            submitterName,
            confidenceLevel,
            technicalScore,
            fundamentalsScore,
            themeScore,
            sectorScore,
            finalScore,
            reasoning,
            entryRange || null,
            sellRange || null,
            timeHorizon,
            sector || null
        ]);

        const submissionId = db.getLastInsertId();

        // Handle file attachments
        if (req.files && req.files.length > 0) {
            req.files.forEach(file => {
                db.run(`
                    INSERT INTO attachments (submission_id, filename, filepath, file_type, file_size)
                    VALUES (?, ?, ?, ?, ?)
                `, [
                    submissionId,
                    file.originalname,
                    file.filename,
                    file.mimetype,
                    file.size
                ]);
            });

            // VERIFY: Check if attachments were actually saved
            const savedAttachments = db.query('SELECT * FROM attachments WHERE submission_id = ?', [submissionId]);
        } else {
            console.log('DEBUG: No files in request');
        }

        // Send Discord notification (don't let it block the response)
        discord.sendNewSubmissionNotification(ticker.toUpperCase(), submitterName)
            .then(() => {
                console.log(`[Server] Discord notification sent for ${ticker.toUpperCase()}`);
            })
            .catch(error => {
                console.error(`[Server] Failed to send Discord notification:`, error);
            });

        res.json({ success: true, submissionId });
    } catch (error) {
        console.error('[Server] Error in submission endpoint:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/submissions', (req, res) => {
    try {
        const submissions = db.query(`
            SELECT
                s.*,
                (SELECT COUNT(*) FROM reviews WHERE submission_id = s.id) as review_count,
                (SELECT AVG(confidence_level) FROM reviews WHERE submission_id = s.id) as avg_confidence,
                (SELECT COUNT(*) FROM attachments WHERE submission_id = s.id) as attachment_count,
                (
                    SELECT (s.final_score + COALESCE((SELECT SUM(final_score) FROM reviews WHERE submission_id = s.id), 0)) /
                           (1 + (SELECT COUNT(*) FROM reviews WHERE submission_id = s.id))
                ) as avg_final_score
            FROM submissions s
            ORDER BY s.created_at DESC
        `);

        res.json(submissions);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/submissions/:id', (req, res) => {
    try {
        const submissionId = req.params.id;

        const submission = db.query('SELECT * FROM submissions WHERE id = ?', [submissionId]);

        if (submission.length === 0) {
            return res.status(404).json({ error: 'Submission not found' });
        }

        const attachments = db.query('SELECT * FROM attachments WHERE submission_id = ?', [submissionId]);
        const reviews = db.query('SELECT * FROM reviews WHERE submission_id = ?', [submissionId]);

        // DEBUG: Log what we're fetching
        if (attachments.length > 0) {
            attachments.forEach(att => console.log('  -', att.filename, '(id:', att.id + ')'));
        }

        // Check if all reviews are complete (3 reviews needed)
        const reviewsComplete = reviews.length >= 3;

        // Fetch attachments for each review
        const reviewsWithAttachments = reviews.map(review => {
            const reviewAttachments = db.query('SELECT * FROM attachments WHERE review_id = ?', [review.id]);
            return {
                ...review,
                attachments: reviewAttachments
            };
        });

        res.json({
            ...submission[0],
            attachments,
            reviews: reviewsComplete ? reviewsWithAttachments : [],
            reviewsComplete,
            review_count: reviews.length  // Always include the actual count
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/submissions/:id/deny', (req, res) => {
    try {
        const submissionId = req.params.id;

        // Check if submission exists
        const submission = db.query('SELECT * FROM submissions WHERE id = ?', [submissionId]);
        if (submission.length === 0) {
            return res.status(404).json({ error: 'Submission not found' });
        }

        // Update submission status to denied
        db.run(`
            UPDATE submissions SET status = 'denied'
            WHERE id = ?
        `, [submissionId]);

        res.json({ success: true, message: 'Submission denied successfully' });
    } catch (error) {
        console.error('Deny error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/submissions/:id', (req, res) => {
    try {
        const submissionId = req.params.id;

        // Check if submission exists
        const submission = db.query('SELECT * FROM submissions WHERE id = ?', [submissionId]);
        if (submission.length === 0) {
            return res.status(404).json({ error: 'Submission not found' });
        }

        // Get all attachments for this submission to delete files
        const submissionAttachments = db.query('SELECT * FROM attachments WHERE submission_id = ?', [submissionId]);

        // Get all reviews and their attachments
        const reviews = db.query('SELECT id FROM reviews WHERE submission_id = ?', [submissionId]);
        const reviewIds = reviews.map(r => r.id);

        let reviewAttachments = [];
        if (reviewIds.length > 0) {
            const placeholders = reviewIds.map(() => '?').join(',');
            reviewAttachments = db.query(`SELECT * FROM attachments WHERE review_id IN (${placeholders})`, reviewIds);
        }

        // Delete physical files
        const allAttachments = [...submissionAttachments, ...reviewAttachments];
        allAttachments.forEach(att => {
            const filepath = path.join(uploadsDir, att.filepath);
            if (fs.existsSync(filepath)) {
                try {
                    fs.unlinkSync(filepath);
                } catch (err) {
                    console.error(`Failed to delete file ${att.filepath}:`, err);
                }
            }
        });

        // Delete from database (in order due to foreign keys)
        db.run('DELETE FROM attachments WHERE submission_id = ?', [submissionId]);

        if (reviewIds.length > 0) {
            const placeholders = reviewIds.map(() => '?').join(',');
            db.run(`DELETE FROM attachments WHERE review_id IN (${placeholders})`, reviewIds);
        }

        db.run('DELETE FROM reviews WHERE submission_id = ?', [submissionId]);
        db.run('DELETE FROM watchlist WHERE submission_id = ?', [submissionId]);
        db.run('DELETE FROM submissions WHERE id = ?', [submissionId]);

        res.json({ success: true, message: 'Submission deleted successfully' });
    } catch (error) {
        console.error('Delete error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ===== REVIEW ROUTES =====

app.post('/api/reviews', upload.array('attachments', 5), async (req, res) => {
    try {
        const {
            submissionId,
            reviewerName,
            confidenceLevel,
            technicalScore,
            fundamentalsScore,
            themeScore,
            sectorScore,
            finalScore,
            reasoning,
            entryRange,
            sellRange,
            timeHorizon
        } = req.body;

        console.log('\n=== REVIEW SUBMISSION DEBUG ===');
        console.log('Received reviewerName:', JSON.stringify(reviewerName));
        console.log('Received submissionId:', submissionId);

        // Get submission to check reviewer constraints
        const submission = db.query('SELECT * FROM submissions WHERE id = ?', [submissionId]);

        if (submission.length === 0) {
            return res.status(404).json({ error: 'Submission not found' });
        }

        // Check if user is the submitter
        if (submission[0].submitter_name === reviewerName) {
            return res.status(400).json({ error: 'Cannot review your own submission' });
        }

        // Check if user already reviewed this
        const existing = db.query(
            'SELECT * FROM reviews WHERE submission_id = ? AND reviewer_name = ?',
            [submissionId, reviewerName]
        );

        if (existing.length > 0) {
            return res.status(400).json({ error: 'You already reviewed this submission' });
        }

        // Get reviewer user ID from the database
        console.log('Looking up user with full_name:', JSON.stringify(reviewerName));
        const reviewer = db.query('SELECT id, full_name FROM users WHERE full_name = ?', [reviewerName]);
        console.log('Query result:', reviewer);

        const reviewerId = reviewer.length > 0 ? reviewer[0].id : 1;
        console.log('Assigned reviewerId:', reviewerId);

        // DEBUG: Show all users in database
        const allUsers = db.query('SELECT id, full_name FROM users');
        console.log('All users in database:', allUsers);

        console.log('About to INSERT review with:');
        console.log('  - submission_id:', submissionId);
        console.log('  - reviewer_id:', reviewerId);
        console.log('  - reviewer_name:', reviewerName);
        console.log('================================\n');

        // Insert review with all scoring fields
        db.run(`
            INSERT INTO reviews (
                submission_id, reviewer_id, reviewer_name,
                confidence_level, technical_score, fundamentals_score, theme_score, sector_score,
                final_score, reasoning, entry_range, sell_range, time_horizon
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            submissionId,
            reviewerId,
            reviewerName,
            confidenceLevel,
            technicalScore,
            fundamentalsScore,
            themeScore,
            sectorScore,
            finalScore,
            reasoning,
            entryRange || null,
            sellRange || null,
            timeHorizon
        ]);

        const reviewId = db.getLastInsertId();

        // Handle file attachments
        if (req.files && req.files.length > 0) {
            req.files.forEach(file => {
                db.run(`
                    INSERT INTO attachments (review_id, filename, filepath, file_type, file_size)
                    VALUES (?, ?, ?, ?, ?)
                `, [
                    reviewId,
                    file.originalname,
                    file.filename,
                    file.mimetype,
                    file.size
                ]);
            });
        }

        // Check review progress
        const reviews = db.query('SELECT * FROM reviews WHERE submission_id = ?', [submissionId]);
        const reviewsNeeded = 3; // All 3 other team members

        // Send Discord notification (don't let it block the response)
        discord.sendReviewCompleteNotification(submission[0].ticker, reviewerName,
            reviews.length,
            reviewsNeeded
        ).catch(error => {
            console.error('[Server] Failed to send review complete notification:', error);
        });

        // If all reviews complete, send final notification
        if (reviews.length >= reviewsNeeded) {
            // Calculate team average final score (including submitter + all reviewers)
            const submitterFinalScore = submission[0].final_score;
            const reviewerFinalScores = reviews.map(r => r.final_score);
            const allFinalScores = [submitterFinalScore, ...reviewerFinalScores];
            const avgFinalScore = allFinalScores.reduce((sum, score) => sum + score, 0) / allFinalScores.length;

            // Update submission status
            db.run('UPDATE submissions SET status = ? WHERE id = ?', ['under_review', submissionId]);

            discord.sendAllReviewsCompleteNotification(
                submission[0].ticker,
                avgFinalScore
            ).catch(error => {
                console.error('[Server] Failed to send all reviews complete notification:', error);
            });
        }

        res.json({ success: true, reviewId });
    } catch (error) {
        console.error('[Server] Error in review submission endpoint:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/pending-reviews', (req, res) => {
    try {
        // Get all submissions with review count and attachment count
        const pending = db.query(`
            SELECT s.*,
                   (SELECT COUNT(*) FROM reviews WHERE submission_id = s.id) as review_count,
                   (SELECT COUNT(*) FROM attachments WHERE submission_id = s.id) as attachment_count
            FROM submissions s
            ORDER BY s.created_at DESC
        `);

        res.json(pending);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ===== WATCHLIST ROUTES =====

app.post('/api/watchlist/approve/:id', (req, res) => {
    try {
        const submissionId = req.params.id;

        // Calculate average confidence
        const reviews = db.query('SELECT * FROM reviews WHERE submission_id = ?', [submissionId]);
        const submission = db.query('SELECT * FROM submissions WHERE id = ?', [submissionId]);

        if (submission.length === 0) {
            return res.status(404).json({ error: 'Submission not found' });
        }

        // Include submitter's confidence in average
        const allConfidenceLevels = [submission[0].confidence_level, ...reviews.map(r => r.confidence_level)];
        const avgConfidence = allConfidenceLevels.reduce((sum, c) => sum + c, 0) / allConfidenceLevels.length;

        // Add to watchlist
        db.run(`
            INSERT INTO watchlist (submission_id, avg_confidence)
            VALUES (?, ?)
        `, [submissionId, avgConfidence]);

        // Update submission status
        db.run(`
            UPDATE submissions SET status = 'approved', approved_at = CURRENT_TIMESTAMP
            WHERE id = ?
        `, [submissionId]);

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/watchlist/remove/:id', (req, res) => {
    try {
        const submissionId = req.params.id;

        // Remove from watchlist
        db.run('DELETE FROM watchlist WHERE submission_id = ?', [submissionId]);

        // Update submission status to removed_from_watchlist
        db.run(`
            UPDATE submissions SET status = 'removed_from_watchlist'
            WHERE id = ?
        `, [submissionId]);

        res.json({ success: true, message: 'Removed from watchlist successfully' });
    } catch (error) {
        console.error('Remove from watchlist error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/watchlist/mark-portfolio/:id', (req, res) => {
    try {
        const submissionId = req.params.id;

        // Mark as in portfolio in watchlist table
        db.run('UPDATE watchlist SET in_portfolio = 1 WHERE submission_id = ?', [submissionId]);

        // Update submission status to in_portfolio
        db.run(`
            UPDATE submissions SET status = 'in_portfolio'
            WHERE id = ?
        `, [submissionId]);

        res.json({ success: true, message: 'Marked as in portfolio successfully' });
    } catch (error) {
        console.error('Mark as portfolio error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/watchlist/reset-timer/:id', (req, res) => {
    try {
        const submissionId = req.params.id;

        // Reset the timer by updating last_timer_reset to current time
        db.run(`
            UPDATE watchlist
            SET last_timer_reset = datetime('now')
            WHERE submission_id = ?
        `, [submissionId]);

        res.json({ success: true, message: 'Timer reset successfully' });
    } catch (error) {
        console.error('Reset timer error:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/watchlist', (req, res) => {
    try {
        const watchlist = db.query(`
            SELECT
                w.*,
                w.in_portfolio,
                s.ticker,
                s.company_name,
                s.submitter_name,
                s.sector,
                s.time_horizon,
                s.created_at,
                s.final_score,
                CAST((julianday('now') - julianday(COALESCE(w.last_timer_reset, w.added_at))) AS INTEGER) as days_old,
                (
                    SELECT AVG(r.final_score)
                    FROM reviews r
                    WHERE r.submission_id = s.id
                ) as avg_review_score
            FROM watchlist w
            JOIN submissions s ON w.submission_id = s.id
            ORDER BY w.avg_confidence DESC, w.added_at DESC
        `);

        // Calculate combined average (submission + reviews)
        const watchlistWithScores = watchlist.map(item => {
            const submissionScore = parseFloat(item.final_score) || 0;
            const avgReviewScore = parseFloat(item.avg_review_score) || 0;
            const reviewCount = db.query('SELECT COUNT(*) as count FROM reviews WHERE submission_id = ?', [item.submission_id])[0].count;

            // Average of submission score and all review scores
            const avg_final_score = reviewCount > 0
                ? (submissionScore + (avgReviewScore * reviewCount)) / (reviewCount + 1)
                : submissionScore;

            return {
                ...item,
                avg_final_score: avg_final_score.toFixed(2)
            };
        });

        res.json(watchlistWithScores);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ===== FILE DOWNLOAD ROUTE =====

app.get('/api/files/:filename', (req, res) => {
    const filename = req.params.filename;
    const filepath = path.join(uploadsDir, filename);

    if (fs.existsSync(filepath)) {
        res.download(filepath);
    } else {
        res.status(404).json({ error: 'File not found' });
    }
});

// ===== 30-DAY WATCHLIST CHECKER =====

async function check30DayWatchlistItems() {
    try {
        console.log('[30-Day Check] Running watchlist age check...');

        const watchlist = db.query(`
            SELECT
                w.*,
                s.ticker,
                s.company_name,
                CAST((julianday('now') - julianday(COALESCE(w.last_timer_reset, w.added_at))) AS INTEGER) as days_old
            FROM watchlist w
            JOIN submissions s ON w.submission_id = s.id
            WHERE days_old >= 30 AND (w.in_portfolio IS NULL OR w.in_portfolio = 0)
        `);

        if (watchlist.length > 0) {
            console.log(`[30-Day Check] Found ${watchlist.length} item(s) that are 30+ days old`);
            discord.send30DayWatchlistNotification(watchlist)
                .catch(error => {
                    console.error('[30-Day Check] Failed to send Discord notification:', error);
                });
        } else {
            console.log('[30-Day Check] No items are 30+ days old');
        }
    } catch (error) {
        console.error('[30-Day Check] Error checking watchlist:', error);
    }
}

// ===== ADMIN ENDPOINTS =====

app.delete('/api/admin/delete-test-submissions', (req, res) => {
    try {
        console.log('[Admin] Deleting test submissions...');

        // Find all test submissions
        const testSubmissions = db.query(`
            SELECT id, ticker, company_name, submitter_name
            FROM submissions
            WHERE company_name LIKE '%calamair%' OR ticker = 'SHIT' OR ticker = 'TEST'
        `);

        if (testSubmissions.length === 0) {
            return res.json({
                success: true,
                message: 'No test submissions found',
                deleted: 0
            });
        }

        console.log(`[Admin] Found ${testSubmissions.length} test submission(s) to delete`);

        let deletedCount = 0;
        const deletedItems = [];

        testSubmissions.forEach(sub => {
            const submissionId = sub.id;

            // Delete related reviews
            db.run('DELETE FROM reviews WHERE submission_id = ?', [submissionId]);

            // Delete related attachments
            db.run('DELETE FROM attachments WHERE submission_id = ?', [submissionId]);

            // Delete from watchlist
            db.run('DELETE FROM watchlist WHERE submission_id = ?', [submissionId]);

            // Delete the submission
            db.run('DELETE FROM submissions WHERE id = ?', [submissionId]);

            deletedItems.push(`${sub.ticker} (${sub.company_name})`);
            deletedCount++;
            console.log(`[Admin] ✓ Deleted: ${sub.ticker} (${sub.company_name})`);
        });

        console.log(`[Admin] Successfully deleted ${deletedCount} test submission(s)`);

        res.json({
            success: true,
            message: `Deleted ${deletedCount} test submission(s)`,
            deleted: deletedCount,
            items: deletedItems
        });
    } catch (error) {
        console.error('[Admin] Error deleting test submissions:', error);
        res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

// ===== DISCORD TEST ENDPOINT =====

app.get('/api/test-discord', async (req, res) => {
    try {
        console.log('[Test] Testing Discord webhook...');
        console.log('[Test] Webhook URL configured:', !!process.env.DISCORD_WEBHOOK_URL);

        if (!process.env.DISCORD_WEBHOOK_URL) {
            return res.json({
                success: false,
                error: 'DISCORD_WEBHOOK_URL not configured',
                envVars: Object.keys(process.env).filter(k => k.includes('DISCORD'))
            });
        }

        const result = await discord.sendNewSubmissionNotification('TEST', 'Test User');

        res.json({
            success: result !== false,
            message: 'Check Discord for test notification',
            webhookConfigured: true
        });
    } catch (error) {
        console.error('[Test] Discord test failed:', error);
        res.json({
            success: false,
            error: error.message,
            stack: error.stack
        });
    }
});

// ===== STOCK PRICE API =====

const axios = require('axios');

app.get('/api/stock/:ticker', async (req, res) => {
    try {
        const ticker = req.params.ticker;
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}`;

        const response = await axios.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });

        if (response.data && response.data.chart && response.data.chart.result && response.data.chart.result[0]) {
            const result = response.data.chart.result[0];
            const quote = result.meta;

            const stockData = {
                ticker: ticker,
                price: quote.regularMarketPrice,
                change: quote.regularMarketPrice - quote.previousClose,
                changePercent: ((quote.regularMarketPrice - quote.previousClose) / quote.previousClose) * 100,
                previousClose: quote.previousClose
            };

            res.json(stockData);
        } else {
            res.status(404).json({ error: 'Stock data not found' });
        }
    } catch (error) {
        console.error(`Error fetching stock data for ${req.params.ticker}:`, error.message);
        res.status(500).json({ error: 'Failed to fetch stock data' });
    }
});

// ===== HTML PAGE ROUTES =====
// Serve HTML pages for clean URLs (without .html extension)

app.get('/employee', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'employee.html'));
});

app.get('/watchlist', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'watchlist.html'));
});

app.get('/index', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'index.html'));
});

// ===== SUNDAY 4PM EST SCHEDULER =====

function getNextSunday4pmEST() {
    const now = new Date();

    // Convert current time to EST (UTC-5, or UTC-4 during DST)
    const estOffset = -5 * 60; // EST is UTC-5 in minutes
    const localOffset = now.getTimezoneOffset(); // Local offset from UTC in minutes
    const estTime = new Date(now.getTime() + (estOffset - localOffset) * 60 * 1000);

    // Get current day of week (0 = Sunday, 6 = Saturday)
    const currentDay = estTime.getDay();
    const currentHour = estTime.getHours();
    const currentMinute = estTime.getMinutes();

    // Calculate days until next Sunday
    let daysUntilSunday;
    if (currentDay === 0) {
        // It's Sunday - check if it's before or after 4pm
        if (currentHour < 16) {
            // Before 4pm today, run today
            daysUntilSunday = 0;
        } else {
            // After 4pm today, run next Sunday
            daysUntilSunday = 7;
        }
    } else {
        // Not Sunday - calculate days until next Sunday
        daysUntilSunday = 7 - currentDay;
    }

    // Create next Sunday at 4pm EST
    const nextSunday = new Date(estTime);
    nextSunday.setDate(estTime.getDate() + daysUntilSunday);
    nextSunday.setHours(16, 0, 0, 0); // 4pm, 0 minutes, 0 seconds, 0 ms

    // Convert back to local time
    const nextSundayLocal = new Date(nextSunday.getTime() - (estOffset - localOffset) * 60 * 1000);

    return nextSundayLocal;
}

function scheduleSunday4pmCheck() {
    const nextRun = getNextSunday4pmEST();
    const now = new Date();
    const msUntilNextRun = nextRun.getTime() - now.getTime();

    console.log(`\n⏰ Next 30-day watchlist check scheduled for: ${nextRun.toLocaleString('en-US', {
        timeZone: 'America/New_York',
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short'
    })}`);

    // Schedule the next run
    setTimeout(() => {
        console.log(`\n[${new Date().toLocaleString()}] Running scheduled 30-day watchlist check (Sunday 4pm EST)`);
        check30DayWatchlistItems();

        // Schedule the next Sunday check (7 days from now)
        scheduleSunday4pmCheck();
    }, msUntilNextRun);
}

// ===== START SERVER =====

async function startServer() {
    try {
        await db.initDatabase();
        console.log('Database initialized');

        app.listen(PORT, () => {
            console.log(`\n✅ Watchlist Management Server running on http://localhost:${PORT}`);

            // Log Discord webhook status
            if (process.env.DISCORD_WEBHOOK_URL) {
                console.log('✅ Discord webhook configured');
            } else {
                console.log('⚠️  Discord webhook NOT configured - notifications will not be sent');
            }
        });

        // Schedule 30-day check for Sundays at 4pm EST only
        scheduleSunday4pmCheck();
        console.log('✅ 30-day watchlist checker scheduled (Sundays at 4pm EST only)');
    } catch (error) {
        console.error('Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
