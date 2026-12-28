import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { D1Database, ExecutionContext } from '@cloudflare/workers-types';
import { isFleetMailWebWorkflow, readDailyMcpUsage, readFleetMailUsage, recordFleetMailUsage, scheduleFleetMailUsage } from './fleet-mail-usage';
import { createTestDb } from './test-db';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const DAY_MS = 86_400_000;

describe('Fleet Mail content-free owner usage', () => {
	test('daily MCP totals use one day-key lookup and never treat missing or capped days as zero', async () => {
		const { db, sqlite } = createTestDb();
		const midnight = Date.parse('2027-01-01T00:00:00Z');
		const queries: string[] = [];
		const counted = { prepare(sql: string) { queries.push(sql); return db.prepare(sql); } } as D1Database;
		assert.equal(await readDailyMcpUsage(counted, ['2026-12-30'], midnight), null);
		assert.equal(queries.length, 0);
		await recordFleetMailUsage(db, 'mcp', midnight);
		await recordFleetMailUsage(db, 'mcp', midnight - DAY_MS - 1);
		assert.equal(await readDailyMcpUsage(counted, [], midnight), null);
		assert.equal(queries.length, 1);
		const plan = sqlite.query('EXPLAIN QUERY PLAN ' + queries[0]).all(1, 1000);
		assert.match(JSON.stringify(plan), /SEARCH fleet_mail_usage_daily USING INTEGER PRIMARY KEY/);
		await recordFleetMailUsage(db, 'web', midnight - 1);
		assert.deepEqual(await readDailyMcpUsage(counted, [], midnight), { date: '2026-12-31', count: 0 });
		await recordFleetMailUsage(db, 'mcp', midnight - DAY_MS);
		await recordFleetMailUsage(db, 'mcp', midnight - 1);
		assert.deepEqual(await readDailyMcpUsage(counted, [], midnight), { date: '2026-12-31', count: 2 });
		assert.equal(queries.length, 3);
		sqlite.query('UPDATE fleet_mail_usage_daily SET web_actions = 998 WHERE mcp_actions = 2').run();
		assert.equal(await readDailyMcpUsage(counted, [], midnight), null);
		assert.equal(queries.length, 4);
		const broken = { prepare() { throw Error('private fixture'); } } as unknown as D1Database;
		assert.equal(await readDailyMcpUsage(broken, [], midnight), null);
		assert.equal(await readDailyMcpUsage(undefined, [], midnight), null);
	});

	test('measures one account only from bounded completed commands, never infers zero use', async () => {
		const { db, sqlite } = createTestDb();
		const clock = () => NOW;
		const empty = await readFleetMailUsage(db, [], clock);
		assert.equal(empty.status, 'unavailable');
		assert.equal(empty.count, null);
		assert.equal(empty.actionEvents, 0);
		// Leading partial day is omitted, and old/future data is never included.
		await recordFleetMailUsage(db, 'web', NOW - 30 * DAY_MS + 1000);
		await recordFleetMailUsage(db, 'mcp', NOW - 29 * DAY_MS);
		await recordFleetMailUsage(db, 'web', NOW);
		await recordFleetMailUsage(db, 'web', NOW);
		await recordFleetMailUsage(db, 'web', NOW + DAY_MS);
		const measured = await readFleetMailUsage(db, [], clock);
		assert.equal(measured.status, 'available');
		assert.equal(measured.count, 1);
		assert.equal(measured.actionEvents, 3);
		assert.equal(measured.webActionEvents, 2);
		assert.equal(measured.mcpActionEvents, 1);
		assert.equal(measured.windowStart, '2026-11-21T00:00:00.000Z');
		assert.deepEqual(sqlite.query(`SELECT name FROM pragma_table_info('fleet_mail_usage_daily')`).all().map(({ name }) => name), ['day', 'web_actions', 'mcp_actions']);
	});

	test('daily cap and retained rows hold across concurrent commands and late arrival', async () => {
		const { db, sqlite } = createTestDb();
		await Promise.all(Array.from({ length: 1100 }, (_, n) => recordFleetMailUsage(db, n % 2 ? 'mcp' : 'web', NOW)));
		const measured = await readFleetMailUsage(db, [], () => NOW);
		assert.equal(measured.actionEvents, 1000);
		for (let i = 1; i <= 40; i++) await recordFleetMailUsage(db, 'web', NOW + i * DAY_MS);
		await recordFleetMailUsage(db, 'mcp', NOW);
		assert.equal(sqlite.query('SELECT COUNT(*) AS n FROM fleet_mail_usage_daily').all()[0].n, 32);
	});

	test('one query per selected accepted command and read, no user content or fallback on source failure', async () => {
		const { db } = createTestDb();
		let prepares = 0;
		const counted = { prepare(sql: string) { prepares++; return db.prepare(sql); } } as D1Database;
		let pending: Promise<unknown> | undefined;
		const ctx = { waitUntil(promise: Promise<unknown>) { pending = promise; } } as ExecutionContext;
		for (const channel of ['mcp', 'web'] as const) {
			for (const request of [
				new Request('https://example.org/?fleet_qa=0&fleet_qa=1'),
				new Request('https://example.org/?fleet_internal'),
				new Request('https://example.org/', { headers: { 'X-Fleet-Traffic': 'QA' } }),
				new Request('https://example.org/', { headers: { 'X-Fleet-Traffic': 'internal' } }),
				new Request('https://example.org/', { headers: { 'X-Fleet-Traffic': 'automation' } }),
				new Request('https://example.org/', { headers: { 'user-agent': 'HeadlessChrome/120' } })
			]) scheduleFleetMailUsage({ env: { DB: counted }, ctx }, channel, request);
		}
		assert.equal(prepares, 0);
		assert.equal(pending, undefined);
		scheduleFleetMailUsage({ env: { DB: counted }, ctx }, 'mcp', new Request('https://example.org/mcp'));
		await pending;
		assert.equal(prepares, 1);
		await readFleetMailUsage(counted, [], () => NOW);
		assert.equal(prepares, 2);
		const blocked = await readFleetMailUsage(counted, ['caller input'], () => NOW);
		assert.equal(blocked.actionEvents, null);
		assert.equal(prepares, 2);
		const broken = { prepare() { throw Error('private fixture'); } } as unknown as D1Database;
		scheduleFleetMailUsage({ env: { DB: broken }, ctx }, 'web', new Request('https://example.org/api/mail'));
		await pending;
		const failure = await readFleetMailUsage(broken, [], () => NOW);
		assert.equal(failure.reason, 'source-unavailable');
		assert.equal(failure.count, null);
		assert.equal(failure.actionEvents, null);
		assert.ok(!JSON.stringify(failure).includes('private fixture'));
	});

	test('polling, background refreshes and unrelated GETs never qualify', () => {
		assert.equal(isFleetMailWebWorkflow('/api/mail/[id]', 'GET', true), true);
		assert.equal(isFleetMailWebWorkflow('/api/mail/[id]', 'GET', false), false);
		assert.equal(isFleetMailWebWorkflow('/api/mail/[id]', 'PATCH', false), true);
		assert.equal(isFleetMailWebWorkflow('/api/mail', 'POST', false), true);
		for (const route of ['/api/mail', '/api/mail/sync', '/api/auth/me', '/api/webhooks/resend', '/mcp', '/mail/[id]']) {
			assert.equal(isFleetMailWebWorkflow(route, 'GET', true), false);
		}
	});
});
