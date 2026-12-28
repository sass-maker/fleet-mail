import assert from 'node:assert/strict';
import { mock, test } from 'bun:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createTestDb, insertTestUser } from '../src/lib/server/test-db';
import { issueAuthorizationCode, registerClient } from '../src/lib/server/oauth';

const origin = 'https://mail.example.com';
const { db, sqlite } = createTestDb();
insertTestUser(sqlite, 'owner');
sqlite.query('UPDATE users SET is_admin = 1 WHERE id = ?').run('owner');
const env = {
	ACCESS_TEAM_DOMAIN: 'https://test-team.cloudflareaccess.com', ACCESS_AUD: 'owner-audience',
	ACCESS_OWNER_EMAIL: 'owner@example.com', APP_URL: origin, DB: db,
	ASSETS: { fetch: async () => new Response('Missing asset', { status: 404 }) }
};

mock.module('cloudflare:workers', () => ({
	env,
	WorkerEntrypoint: class {
		constructor(_context: unknown, readonly env: unknown) {}
	}
}));
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } } as unknown as CacheStorage;
// Load the exact generated entrypoint used by Wrangler, even when its source
// is absent during the pre-build type check.
const { default: worker, FleetMailUsageAggregate } = await import(
	new URL('../.svelte-kit/cloudflare/_worker.js', import.meta.url).href
) as typeof import('../src/worker');
const pending: Promise<unknown>[] = [];
const context = { waitUntil(promise: Promise<unknown>) { pending.push(promise); }, passThroughOnException() {} };
const send = (request: Request) => worker.fetch(request, env as unknown as Env, context as never);
const form = (path: string, params: Record<string, string>, headers: HeadersInit = {}) => {
	const requestHeaders = new Headers(headers);
	requestHeaders.set('content-type', 'application/x-www-form-urlencoded');
	return new Request(`${origin}${path}`, { method: 'POST', headers: requestHeaders,
		body: new URLSearchParams(params).toString() });
};

test('production wrapper exposes only a fixed content-free aggregate on the named RPC class', async () => {
	const aggregate = new FleetMailUsageAggregate(context as never, env as unknown as Env);
	const empty = await aggregate.read();
	assert.equal(empty.count, null);
	assert.equal(empty.actionEvents, 0);

	sqlite.query(`INSERT INTO domains (id, name) VALUES ('fixture-domain', 'example.com')`).run();
	sqlite.query(`INSERT INTO addresses (id, user_id, domain_id, address, is_default)
		VALUES ('fixture-address', 'owner', 'fixture-domain', 'owner@example.com', 1)`).run();
	sqlite.query(`INSERT INTO emails (id, user_id, direction, from_addr, to_addr, subject, thread_id, created_at)
		VALUES ('fixture-message', 'owner', 'inbound', 'sender@example.org', 'owner@example.com', 'Fixture', 'fixture-message', '2026-01-01 00:00:00')`).run();

	const redirectUri = 'https://chatgpt.com/connector_platform/oauth/callback';
	const client = await registerClient(db, { client_name: 'Usage fixture', redirect_uris: [redirectUri] });
	const code = await issueAuthorizationCode(db, {
		client_id: client.client_id, user_id: 'owner', scope: ['mail:read'], resource: `${origin}/mcp`, redirect_uri: redirectUri,
		code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
	});
	const exchange = await send(form('/oauth/token', { grant_type: 'authorization_code', client_id: client.client_id,
		code, redirect_uri: redirectUri, resource: `${origin}/mcp`, code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }));
	assert.equal(exchange.status, 200);
	const tokens = await exchange.json() as { access_token: string };
	const toolCall = async (name: string, args: Record<string, unknown>, traffic?: string) => {
		const response = await send(new Request(`${origin}/mcp`, {
			method: 'POST',
			headers: { ...(traffic ? { 'x-fleet-traffic': traffic } : {}), authorization: `Bearer ${tokens.access_token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
		}));
		assert.equal(response.status, 200);
		return await response.json() as { result?: { isError?: boolean } };
	};
	const list = await toolCall('list_threads', {});
	assert.ok(list.result && !list.result.isError);
	assert.equal((await toolCall('get_thread', { id: 'missing' })).result?.isError, true);
	for (const traffic of ['qa', 'internal', 'automation']) {
		const marked = await toolCall('search_mail', { q: 'Fixture' }, traffic);
		assert.ok(marked.result && !marked.result.isError);
	}
	await Promise.all(pending.splice(0));
	assert.equal((await aggregate.read()).mcpActionEvents, 0);
	const search = await toolCall('search_mail', { q: 'Fixture' });
	assert.ok(search.result && !search.result.isError);
	await Promise.all(pending.splice(0));
	assert.equal((await aggregate.read()).mcpActionEvents, 1);

	// Authenticate the real browser route with an ephemeral fixture JWK. Never
	// use a live Access credential or send an external network request in CI.
	const keys = await generateKeyPair('RS256');
	const jwk = { ...await exportJWK(keys.publicKey), kid: 'fixture-key', alg: 'RS256', use: 'sig' };
	const assertion = await new SignJWT({ email: env.ACCESS_OWNER_EMAIL })
		.setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
		.setIssuer(env.ACCESS_TEAM_DOMAIN).setAudience(env.ACCESS_AUD).setSubject('fixture-owner')
		.setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === `${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
		throw new Error('Unexpected fixture fetch');
	}) as typeof fetch;
	try {
		const open = (initial: boolean, query = '') => send(new Request(`${origin}/api/mail/fixture-message${query}`, {
			headers: { 'cf-access-jwt-assertion': assertion, ...(initial ? { 'x-fleet-mail-workflow': 'thread-open' } : {}) }
		}));
		assert.equal((await open(true, '?fleet_qa=1')).status, 200);
		assert.equal((await open(true, '?fleet_internal=1')).status, 200);
		await Promise.all(pending.splice(0));
		assert.equal((await aggregate.read()).webActionEvents, 0);
		assert.equal((await open(true)).status, 200);
		await Promise.all(pending.splice(0));
		assert.equal((await aggregate.read()).webActionEvents, 1);
		assert.equal((await open(false)).status, 200);
		await Promise.all(pending.splice(0));
		assert.equal((await aggregate.read()).webActionEvents, 1);
		assert.equal((await send(new Request(`${origin}/api/fleet-mail-usage`))).status, 403);
		assert.equal((await send(new Request(`${origin}/api/fleet-mail-usage`, {
			headers: { 'cf-access-jwt-assertion': assertion }
		}))).status, 404);
		await Promise.all(pending.splice(0));
		const result = await aggregate.read();
		assert.equal(result.count, 1);
		assert.equal(result.actionEvents, 2);
		assert.equal(result.webActionEvents, 1);
		assert.equal(result.mcpActionEvents, 1);
		const yesterday = Math.floor(Date.now() / 86_400_000) - 1;
		assert.equal(await aggregate.daily(), null);
		sqlite.query('INSERT INTO fleet_mail_usage_daily (day, web_actions, mcp_actions) VALUES (?, 3, 2)').run(yesterday);
		assert.deepEqual(await aggregate.daily(), { date: new Date(yesterday * 86_400_000).toISOString().slice(0, 10), count: 2 });
		assert.equal(await aggregate.daily('caller input'), null);
		assert.equal('daily' in worker, false);
		assert.equal((await aggregate.read('SELECT * FROM emails')).count, null);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test('production worker accepts no-Origin form token exchange, refresh and revocation', async () => {
	const redirectUri = 'https://chatgpt.com/connector_platform/oauth/callback';
	const client = await registerClient(db, { client_name: 'ChatGPT', redirect_uris: [redirectUri] });
	const code = await issueAuthorizationCode(db, {
		client_id: client.client_id, user_id: 'owner', scope: ['mail:read'], resource: `${origin}/mcp`, redirect_uri: redirectUri,
		code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
	});
	const exchange = await send(form('/oauth/token', { grant_type: 'authorization_code', client_id: client.client_id,
		code, redirect_uri: redirectUri, resource: `${origin}/mcp`, code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }));
	assert.equal(exchange.status, 200);
	const tokens = await exchange.json() as { access_token: string; refresh_token: string };
	assert(tokens.access_token && tokens.refresh_token);
	const refresh = await send(form('/oauth/token', { grant_type: 'refresh_token', client_id: client.client_id,
		refresh_token: tokens.refresh_token, resource: `${origin}/mcp` }));
	assert.equal(refresh.status, 200);
	const rotated = await refresh.json() as { access_token: string };
	assert(rotated.access_token && rotated.access_token !== tokens.access_token);
	const revoke = await send(form('/oauth/revoke', { token: rotated.access_token, client_id: client.client_id }));
	assert.equal(revoke.status, 200);
	assert.equal((await send(new Request(`${origin}/mcp`, { headers: { authorization: `Bearer ${rotated.access_token}` } }))).status, 401);
});

test('production framework still rejects cross-origin browser and consent forms', async () => {
	for (const path of ['/oauth/authorize', '/api/drafts']) {
		const response = await send(form(path, { decision: 'allow' }, { origin: 'https://foreign.example' }));
		assert.equal(response.status, 403);
		assert.match(await response.text(), /Cross-site POST form submissions are forbidden/);
	}
	const ownerConsent = await send(form('/oauth/authorize', { decision: 'allow' }, { origin }));
	assert.equal(ownerConsent.status, 403);
	assert.match(await ownerConsent.text(), /Cloudflare Access sign-in required/);
});

test('only exact OAuth machine forms are normalized and oversized input is rejected', async () => {
	for (const path of ['/oauth/token/extra', '/oauth/revoke/', '/mcp']) {
		const response = await send(form(path, { client_id: 'client' }));
		assert.equal(response.status, 403);
		assert.match(await response.text(), /Cross-site POST form submissions are forbidden/);
	}
	const oversized = await send(form('/oauth/token', { client_id: 'x'.repeat(17_000) }));
	assert.equal(oversized.status, 413);
});
