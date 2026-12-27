import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	buildLocalUsageBundle,
	downloadLocalUsageBundle,
	ignoreLocalUsageClick,
	initializeLocalUsage,
	localUsageStorageKey,
	recordLocalUsageAction,
	recordLocalUsageShortcut,
	startLocalUsageTracking
} from './local-usage.mjs';

class MemoryStorage {
	values = new Map();
	getItem(key) {
		return this.values.get(key) ?? null;
	}
	setItem(key, value) {
		this.values.set(key, value);
	}
}

class TestDocument {
	listeners = new Map();
	capture = new Map();
	addEventListener(type, listener, options) {
		const group = this.listeners.get(type) ?? new Set();
		group.add(listener);
		this.listeners.set(type, group);
		this.capture.set(type, options === true);
	}
	removeEventListener(type, listener, options) {
		this.listeners.get(type)?.delete(listener);
		this.capture.set(type, options === true);
	}
	dispatch(type, target, isTrusted = true, defaultPrevented = false) {
		const event = { type, target, isTrusted, defaultPrevented };
		for (const listener of this.listeners.get(type) ?? []) listener(event);
		return event;
	}
}

class TestElement {
	constructor(action, tagName = 'BUTTON', value = 'private input', parent = null) {
		this.action = action;
		this.tagName = tagName;
		this.value = value;
		this.parent = parent;
	}
	getAttribute(name) {
		return name === 'data-local-usage-action' ? this.action : null;
	}
	closest(selector) {
		let current = this;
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

function markedTarget(action, tagName = 'BUTTON', value = 'private input', parent = null) {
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

	const noncanonical = new MemoryStorage();
	const rawCoverageDate = '2026-12-01T05:30:00+05:30';
	noncanonical.setItem(localUsageStorageKey, JSON.stringify({
		schemaVersion: 1,
		coverageStartedAt: rawCoverageDate,
		days: {}
	}));
	assert.equal(recordLocalUsageAction(noncanonical, 'message-open', new Date('2026-12-01T00:00:00.000Z')), false);
	const noncanonicalRow = buildLocalUsageBundle(noncanonical).usage.records['domain-inbox'];
	assert.equal(noncanonicalRow.events, null);
	assert.doesNotMatch(noncanonicalRow.evidence[0].note, new RegExp(rawCoverageDate));
});

test('retention keeps at most 32 inclusive UTC days and remains readable after 33 active days', () => {
	const storage = new MemoryStorage();
	const firstDay = Date.parse('2026-10-30T12:00:00.000Z');
	for (let day = 0; day < 33; day += 1) {
		recordLocalUsageAction(storage, 'message-open', firstDay + day * 24 * 60 * 60 * 1000);
	}

	const state = JSON.parse(storage.getItem(localUsageStorageKey));
	assert.equal(Object.keys(state.days).length, 32);
	assert.equal(Object.keys(state.days).includes('2026-10-30'), false);
	const row = buildLocalUsageBundle(storage, new Date('2026-12-01T12:00:00.000Z')).usage.records['domain-inbox'];
	assert.ok(row.events);
	assert.equal(row.proxy.count, 1);
	assert.equal(row.events.find((event) => event.name === 'domain-inbox.message-open')?.count, 30);
});

test('shortcuts record only trusted fixed categories in the active window', () => {
	const storage = new MemoryStorage();
	const document = new TestDocument();
	const window = { localStorage: storage, Element: TestElement, setTimeout };
	const event = { type: 'keydown', isTrusted: true, view: window, get key() { throw Error('unexpected key read'); } };
	const stop = startLocalUsageTracking({ document, window });
	recordLocalUsageShortcut({ type: 'keydown', view: window, isTrusted: false }, 'message-open');
	recordLocalUsageShortcut(event, 'private input');
	recordLocalUsageShortcut(event, 'send-attempt');
	recordLocalUsageShortcut(event, 'mail-filter');
	stop();
	recordLocalUsageShortcut(event, 'compose-open');
	const state = JSON.parse(storage.getItem(localUsageStorageKey));
	assert.deepEqual(Object.values(state.days).map((row) => row.actions), [{ 'send-attempt': 1, 'mail-filter': 1 }]);
});

test('WebDriver and marked profiles never initialize usage or count trusted shortcuts', () => {
	for (const [search, webdriver] of [['', true], ['?fleet_qa=1', false], ['?fleet_internal', false]]) {
		const storage = new MemoryStorage();
		const document = new TestDocument();
		const window = { localStorage: storage, Element: TestElement, setTimeout, location: { search }, navigator: { webdriver } };
		const stop = startLocalUsageTracking({ document, window });
		window.location.search = '';
		document.dispatch('click', markedTarget('message-open'));
		recordLocalUsageShortcut({ type: 'keydown', isTrusted: true, view: window }, 'message-open');
		assert.equal(storage.values.size, 0);
		stop();
	}
});

test('a pending click cannot write after shutdown or after tracking restarts', async () => {
	const storage = new MemoryStorage();
	const document = new TestDocument();
	const window = { localStorage: storage, Element: TestElement, setTimeout };
	const stop = startLocalUsageTracking({ document, window });
	document.dispatch('click', markedTarget('message-open'));
	stop();
	const restart = startLocalUsageTracking({ document, window });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(JSON.parse(storage.getItem(localUsageStorageKey)).days, {});
	restart();
});

test('tracking accepts trusted action clicks after propagation and form submissions', async () => {
	const storage = new MemoryStorage();
	const document = new TestDocument();
	const window = { localStorage: storage, Element: TestElement, setTimeout };
	const stop = startLocalUsageTracking({ document, window });
	document.dispatch('click', markedTarget('message-open', 'BUTTON', 'secret search query'));
	document.dispatch('click', markedTarget('mailbox-folder', 'A'), true, true);
	const ignoredSelection = document.dispatch('click', markedTarget('message-open', 'A'), true, true);
	ignoreLocalUsageClick(ignoredSelection);
	document.dispatch('click', markedTarget('message-open'), false);
	document.dispatch('click', markedTarget('private input', 'BUTTON'));
	document.dispatch('click', markedTarget('mail-filter', 'DIV'));
	const filterContainer = markedTarget('mail-filter', 'DIV');
	const filterButton = new TestElement(null, 'BUTTON', '', filterContainer);
	document.dispatch('click', new TestElement(null, 'SPAN', '', filterButton));
	document.dispatch('click', markedTarget('send-attempt', 'FORM'));
	document.dispatch('submit', markedTarget('send-attempt', 'FORM', 'private message body'));
	await new Promise((resolve) => setTimeout(resolve, 0));

	const day = new Date().toISOString().slice(0, 10);
	const serialized = storage.getItem(localUsageStorageKey);
	const stored = JSON.parse(serialized);
	assert.deepEqual(stored.days[day].actions, {
		'message-open': 1,
		'mailbox-folder': 1,
		'mail-filter': 1,
		'send-attempt': 1
	});
	assert.doesNotMatch(serialized, /secret search query|private message body/);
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
	let downloadedBlob;
	let clicked = false;
	let revoked;
	let revokeDelay;
	const document = {
		createElement(tag) {
			assert.equal(tag, 'a');
			return { href: '', download: '', click() { clicked = true; } };
		}
	};
	const window = {
		localStorage: storage,
		Blob,
		URL: {
			createObjectURL(blob) {
				downloadedBlob = blob;
				return 'blob:local-usage';
			},
			revokeObjectURL(url) {
				revoked = url;
			}
		},
		setTimeout(callback, delay) {
			revokeDelay = delay;
			callback();
		}
	};

	downloadLocalUsageBundle(document, window, new Date('2026-12-01T12:00:00.000Z'));
	assert.equal(clicked, true);
	assert.equal(revoked, 'blob:local-usage');
	assert.equal(revokeDelay, 1000);
	assert.equal(downloadedBlob?.type.startsWith('application/json'), true);
	const content = await downloadedBlob?.text();
	assert.match(content ?? '', /domain-inbox\.local-workflows/);
	assert.doesNotMatch(content ?? '', /private input|private message body|secret search query/i);
});
