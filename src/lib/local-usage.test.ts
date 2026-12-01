import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	buildLocalUsageBundle,
	downloadLocalUsageBundle,
	initializeLocalUsage,
	localUsageStorageKey,
	recordLocalUsageAction,
	startLocalUsageTracking
} from './local-usage.mjs';

class MemoryStorage {
	values = new Map<string, string>();
	getItem(key: string) {
		return this.values.get(key) ?? null;
	}
	setItem(key: string, value: string) {
		this.values.set(key, value);
	}
}

class TestDocument {
	listeners = new Map<string, Set<(event: any) => void>>();
	capture = new Map<string, boolean>();
	addEventListener(type: string, listener: (event: any) => void, options?: boolean) {
		const group = this.listeners.get(type) ?? new Set();
		group.add(listener);
		this.listeners.set(type, group);
		this.capture.set(type, options === true);
	}
	removeEventListener(type: string, listener: (event: any) => void, options?: boolean) {
		this.listeners.get(type)?.delete(listener);
		this.capture.set(type, options === true);
	}
	dispatch(type: string, target: any, isTrusted = true, defaultPrevented = false) {
		const event = { type, target, isTrusted, defaultPrevented };
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
}

class TestElement {
	constructor(
		readonly action: string | null,
		readonly tagName = 'BUTTON',
		readonly value = 'private input',
		readonly parent: TestElement | null = null
	) {}
	getAttribute(name: string) {
		return name === 'data-local-usage-action' ? this.action : null;
	}
	closest(selector: string) {
		let current: TestElement | null = this;
		while (current) {
			if (selector === '[data-local-usage-action]' && current.action) return current;
			if (
				selector === 'button, a, input, select, textarea, [role="button"], [role="tab"]' &&
				['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(current.tagName)
			) return current;
			current = current.parent;
		}
		return null;
	}
}

function markedTarget(action: string, tagName = 'BUTTON', value = 'private input', parent: TestElement | null = null) {
	return new TestElement(action, tagName, value, parent);
}

test('local usage bundle has an exact 30-day window and excludes the leading partial UTC day', () => {
	const storage = new MemoryStorage();
	initializeLocalUsage(storage, new Date('2026-10-01T00:00:00.000Z'));
	recordLocalUsageAction(storage, 'mailbox-folder', new Date('2026-11-01T10:00:00.000Z'));
	recordLocalUsageAction(storage, 'message-open', new Date('2026-11-02T14:00:00.000Z'));
	recordLocalUsageAction(storage, 'message-open', new Date('2026-11-02T15:00:00.000Z'));

	const bundle = buildLocalUsageBundle(storage, new Date('2026-12-01T12:00:00.000Z'));
	const row = bundle.usage.records['domain-inbox'];
	assert.ok(row.events);
	assert.equal(row.windowStart, '2026-11-01T12:00:00.000Z');
	assert.equal(row.windowEnd, '2026-12-01T12:00:00.000Z');
	assert.equal(row.tracking, 'complete');
	assert.deepEqual(row.proxy, { count: 1, unit: 'browsers', precision: 'lower_bound' });
	assert.equal(row.events.find((event) => event.name === 'domain-inbox.mailbox-folder')?.count, 0);
	assert.equal(row.events.find((event) => event.name === 'domain-inbox.message-open')?.count, 2);
	assert.equal(row.core.qualified, false);
	assert.equal(row.evidence[0].source, 'domain-inbox.local-workflows');
	assert.deepEqual(Object.keys(row.events[0]).sort(), ['count', 'name']);
	assert.doesNotMatch(JSON.stringify(bundle), /private input|secret search query|private message body/i);
});

test('new coverage is partial and malformed prior storage is never overwritten', () => {
	const fresh = new MemoryStorage();
	initializeLocalUsage(fresh, new Date('2026-12-01T00:00:00.000Z'));
	const freshRow = buildLocalUsageBundle(fresh, new Date('2026-12-01T12:00:00.000Z')).usage.records['domain-inbox'];
	assert.equal(freshRow.tracking, 'partial');
	assert.equal(freshRow.proxy.count, null);
	assert.equal(freshRow.events, null);

	const malformed = new MemoryStorage();
	malformed.setItem(localUsageStorageKey, JSON.stringify({ unexpected: 'private data' }));
	assert.equal(recordLocalUsageAction(malformed, 'message-open', new Date('2026-12-01T00:00:00.000Z')), false);
	assert.equal(malformed.getItem(localUsageStorageKey), JSON.stringify({ unexpected: 'private data' }));
	const malformedRow = buildLocalUsageBundle(malformed).usage.records['domain-inbox'];
	assert.equal(malformedRow.proxy.count, null);
	assert.equal(malformedRow.events, null);
});

test('retention keeps at most 32 inclusive UTC days and remains readable after 33 active days', () => {
	const storage = new MemoryStorage();
	const firstDay = Date.parse('2026-10-30T12:00:00.000Z');
	for (let day = 0; day < 33; day += 1) {
		recordLocalUsageAction(storage, 'message-open', firstDay + day * 24 * 60 * 60 * 1000);
	}

	const state = JSON.parse(storage.getItem(localUsageStorageKey)!);
	assert.equal(Object.keys(state.days).length, 32);
	assert.equal(Object.keys(state.days).includes('2026-10-30'), false);
	const row = buildLocalUsageBundle(storage, new Date('2026-12-01T12:00:00.000Z')).usage.records['domain-inbox'];
	assert.ok(row.events);
	assert.equal(row.proxy.count, 1);
	assert.equal(row.events.find((event) => event.name === 'domain-inbox.message-open')?.count, 30);
});

test('tracking accepts trusted action clicks after propagation and form submissions', async () => {
	const storage = new MemoryStorage();
	const document = new TestDocument();
	const window = { localStorage: storage, Element: TestElement } as unknown as Window & typeof globalThis;
	const stop = startLocalUsageTracking({ document: document as unknown as Document, window });
	document.dispatch('click', markedTarget('message-open', 'BUTTON', 'secret search query'));
	document.dispatch('click', markedTarget('message-open'), true, true);
	document.dispatch('click', markedTarget('message-open'), false);
	document.dispatch('click', markedTarget('private input', 'BUTTON'));
	document.dispatch('click', markedTarget('mail-filter', 'DIV'));
	const filterContainer = markedTarget('mail-filter', 'DIV');
	const filterButton = new TestElement(null, 'BUTTON', '', filterContainer);
	document.dispatch('click', new TestElement(null, 'SPAN', '', filterButton));
	document.dispatch('click', markedTarget('send-attempt', 'FORM'));
	document.dispatch('submit', markedTarget('send-attempt', 'FORM', 'private message body'));
	await Promise.resolve();

	const day = new Date().toISOString().slice(0, 10);
	const stored = JSON.parse(storage.getItem(localUsageStorageKey)!);
	assert.deepEqual(stored.days[day].actions, { 'message-open': 1, 'mail-filter': 1, 'send-attempt': 1 });
	assert.doesNotMatch(storage.getItem(localUsageStorageKey)!, /secret search query|private message body/);
	assert.equal(document.capture.get('click'), true);
	assert.equal(document.capture.get('submit'), false);
	stop();
	assert.equal(document.listeners.get('click')?.size, 0);
	assert.equal(document.listeners.get('submit')?.size, 0);
});

test('export creates only an explicit local download with the content-free bundle', async () => {
	const storage = new MemoryStorage();
	initializeLocalUsage(storage, new Date('2026-12-01T00:00:00.000Z'));
	recordLocalUsageAction(storage, 'mailbox-folder', new Date('2026-12-01T01:00:00.000Z'));
	let downloadedBlob: Blob | undefined;
	let clicked = false;
	let revoked: string | undefined;
	let revokeDelay: number | undefined;
	const document = {
		createElement(tag: string) {
			assert.equal(tag, 'a');
			return { href: '', download: '', click() { clicked = true; } };
		}
	} as unknown as Document;
	const window = {
		localStorage: storage,
		Blob,
		URL: {
			createObjectURL(blob: Blob) {
				downloadedBlob = blob;
				return 'blob:local-usage';
			},
			revokeObjectURL(url: string) {
				revoked = url;
			}
		},
		setTimeout(callback: () => void, delay: number) {
			revokeDelay = delay;
			callback();
		}
	} as unknown as Window & typeof globalThis;

	downloadLocalUsageBundle(document, window, new Date('2026-12-01T12:00:00.000Z'));
	assert.equal(clicked, true);
	assert.equal(revoked, 'blob:local-usage');
	assert.equal(revokeDelay, 1000);
	assert.equal(downloadedBlob?.type.startsWith('application/json'), true);
	const content = await downloadedBlob?.text();
	assert.match(content ?? '', /domain-inbox\.local-workflows/);
	assert.doesNotMatch(content ?? '', /private input|private message body|secret search query/i);
});
