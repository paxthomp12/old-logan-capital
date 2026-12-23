const FOOTER = { text: 'Old Logan Capital Watchlist System' };

const clean = input => (typeof input === 'string' ? input.replace(/[<>]/g, '').substring(0, 100) : '');

async function send(webhookUrl, title, description, color, maxRetries = 3) {
    if (!webhookUrl) {
        console.error('[Discord] DISCORD_WEBHOOK_URL not configured');
        return false;
    }
    const body = JSON.stringify({
        embeds: [{ title, description, color, timestamp: new Date().toISOString(), footer: FOOTER }]
    });
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        let wait = 2 ** attempt * 1000;
        try {
            const response = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
                signal: AbortSignal.timeout(10000)
            });
            if (response.ok) return true;
            console.error(`[Discord] attempt ${attempt}: HTTP ${response.status}`);
            if (response.status !== 429 && response.status < 500) return false;
            const retryAfter = Number(response.headers.get('Retry-After'));
            if (retryAfter > 0) wait = Math.min(retryAfter * 1000, 15000);
        } catch (error) {
            console.error(`[Discord] attempt ${attempt}:`, error.message);
        }
        if (attempt < maxRetries) await new Promise(resolve => setTimeout(resolve, wait));
    }
    return false;
}

export const newSubmission = (url, ticker) =>
    send(url, '📊 New Watchlist Submission',
        `**Team Member** has submitted **${clean(ticker)}** for review`, 0x1A3A2E);

export const reviewComplete = (url, ticker, completed, total) =>
    send(url, '✅ Review Completed',
        `**Team Member** has completed their review of **${clean(ticker)}**\n\nProgress: ${completed}/${total} reviews complete`, 0x2D5A4A);

export const allReviewsComplete = (url, ticker, average) => {
    const score = Math.max(0, Math.min(10, parseFloat(average) || 0));
    return send(url, '🎯 Ready for Review',
        `All reviews for **${clean(ticker)}** are complete!\n\n**Team Avg Final Score:** ${score.toFixed(2)}/10\n\nResults are now visible to the team.`, 0xC9A962);
};

export const watchlist30Day = (url, items) => {
    const list = items.slice(0, 20)
        .map(i => `• **${clean(i.ticker)}** (${clean(i.company_name)}) - Added ${Math.max(0, i.days_old || 0)} days ago`)
        .join('\n');
    return send(url, '⏰ 30-Day Watchlist Review',
        `The following items have been on the watchlist for 30+ days and may need review:\n\n${list}\n\nConsider reassessing these positions or removing them from the active watchlist.`, 0xE67E22);
};
