import type { D1Database, ExecutionContext } from '@cloudflare/workers-types';

const DAY_MS = 86_400_000;
const DAYS = 30;
const DAILY_CAP = 1000; // Matches the migration's CHECK.
const GAP = 'One owner-account proxy, initial Zero-theme thread loads, selected web/API mutations and selected MCP commands. Known automation and marked QA/internal requests are now excluded. Earlier counts, unmarked automation, retries and QA cannot be attributed to people. Passive refresh, ingress, authentication and health are excluded. Window covers 30 UTC dates including the current partial day; daily totals are capped and activity before installation is unmeasured.';
type WorkflowChannel = 'web' | 'mcp';

/** One bounded counter update. Only UTC day and two counts are stored. */
export async function recordFleetMailUsage(db: D1Database, channel: WorkflowChannel, now = Date.now()) {
	const day = Math.floor(now / DAY_MS);
	await db.prepare(`
		INSERT INTO fleet_mail_usage_daily (day, web_actions, mcp_actions) VALUES (?, ?, ?)
		ON CONFLICT(day) DO UPDATE SET
			web_actions = web_actions + excluded.web_actions,
			mcp_actions = mcp_actions + excluded.mcp_actions
		WHERE web_actions + mcp_actions < ${DAILY_CAP}
	`).bind(day, channel === 'web' ? 1 : 0, channel === 'mcp' ? 1 : 0).run();
}

/** Usage must never change the result of an authorized mailbox command. */
export function scheduleFleetMailUsage(platform: { env: { DB: D1Database }; ctx: ExecutionContext } | undefined, channel: WorkflowChannel, request: Request): void {
	if (!platform?.ctx || !platform.env.DB) return;
	try {
		// Only suppress accounting. Never alter authorization or command execution.
		const params = new URL(request.url).searchParams;
		const traffic = request.headers.get('x-fleet-traffic') ?? '';
		if (params.has('fleet_qa') || params.has('fleet_internal') ||
			/(?:^|,)\s*(?:qa|internal|automation)\s*(?:,|$)/i.test(traffic) ||
			/headless|lighthouse|webpagetest|googlebot|bingbot/i.test(request.headers.get('user-agent') ?? '')) return;
		platform.ctx.waitUntil(recordFleetMailUsage(platform.env.DB, channel).catch(() => {}));
	} catch {
		// Metrics must never disrupt an accepted mailbox command.
	}
}

/** Whitelist static route templates, never raw paths or request contents. */
export function isFleetMailWebWorkflow(route: string | null, method: string, initialOpen: boolean): boolean {
	switch (route) {
		case '/api/mail/[id]':
			return method === 'GET' ? initialOpen : ['PATCH', 'POST', 'DELETE'].includes(method);
		case '/api/mail/[id]/labels':
			return method === 'PUT';
		case '/api/mail':
		case '/api/mail/actions':
		case '/api/mail/[id]/draft-reply':
		case '/api/mail/[id]/forward':
		case '/api/mail/thread/[threadId]/forward':
			return method === 'POST';
		default:
			return false;
	}
}

/** Previous complete UTC day only. A saturated shared counter may have dropped commands. */
export async function readDailyMcpUsage(db: D1Database | undefined, args: readonly unknown[], now = Date.now()) {
	if (!db || args.length) return null;
	const day = Math.floor(now / DAY_MS) - 1;
	try {
		const count = await db.prepare(`
			SELECT mcp_actions FROM fleet_mail_usage_daily
			WHERE day = ? AND web_actions + mcp_actions < ?
		`).bind(day, DAILY_CAP).first<number>('mcp_actions');
		if (count === null || !Number.isSafeInteger(count) || count < 0 || count >= DAILY_CAP) return null;
		return { date: new Date(day * DAY_MS).toISOString().slice(0, 10), count };
	} catch {
		return null;
	}
}

type DailyTotals = { web: number | null; mcp: number | null };

/** No caller arguments, no queries of mail tables, one indexed aggregate of at most 30 days. */
export async function readFleetMailUsage(db: D1Database | undefined, args: readonly unknown[] = [], clock = Date.now) {
	const start = clock();
	const day = Math.floor(start / DAY_MS);
	const window = (end: number) => {
		const windowStart = new Date((Math.floor(end / DAY_MS) - DAYS + 1) * DAY_MS).toISOString();
		const windowEnd = new Date(end).toISOString();
		return {
			format: 'app-health.fleet-mail.aggregate.v1',
			source: 'domain-inbox.owner-workflows',
			unit: 'users',
			observedAt: windowEnd, windowStart, windowEnd,
			window: `${windowStart} to ${windowEnd}`,
			sampled: false,
			gap: GAP
		} as const;
	};
	const unavailable = (end: number, reason: 'source-unavailable' | 'no-retained-evidence') => ({
		...window(end), status: 'unavailable' as const, reason, count: null,
		actionEvents: reason === 'no-retained-evidence' ? 0 : null,
		webActionEvents: reason === 'no-retained-evidence' ? 0 : null,
		mcpActionEvents: reason === 'no-retained-evidence' ? 0 : null
	});
	if (!db || args.length) return unavailable(start, 'source-unavailable');
	try {
		const totals = await db.prepare(`
			SELECT COALESCE(SUM(web_actions), 0) AS web, COALESCE(SUM(mcp_actions), 0) AS mcp
			FROM fleet_mail_usage_daily WHERE day BETWEEN ? AND ?
		`).bind(day - DAYS + 1, day).first<DailyTotals>();
		const end = clock();
		// A UTC rollover while reading would shift the earliest included bucket.
		// Return an unknown reading instead of ever attributing a day outside this window.
		if (Math.floor(end / DAY_MS) !== day || !totals || totals.web === null || totals.mcp === null) {
			return unavailable(end, 'source-unavailable');
		}
		const { web, mcp } = totals;
		const total = web + mcp;
		if (!Number.isSafeInteger(web) || web < 0 || !Number.isSafeInteger(mcp) || mcp < 0 || total > DAYS * DAILY_CAP) {
			return unavailable(end, 'source-unavailable');
		}
		if (total === 0) return unavailable(end, 'no-retained-evidence');
		return {
			...window(end), status: 'available' as const, reason: 'measured' as const, count: 1,
			actionEvents: total, webActionEvents: web, mcpActionEvents: mcp
		};
	} catch {
		return unavailable(clock(), 'source-unavailable');
	}
}
