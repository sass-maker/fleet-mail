const STORAGE_KEY = 'fleet-mail.local-usage.v1';
const DAY_MS = 24 * 60 * 60 * 1000;
const RETAIN_DAYS = 32;
const MAX_DAILY_ACTIONS = 50_000;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

const ACTIONS = Object.freeze([
	'mailbox-folder',
	'mail-filter',
	'message-open',
	'mail-organize',
	'reply-or-forward',
	'compose-open',
	'send-attempt'
]);
const ACTION_SET = new Set(ACTIONS);
const ignoredClicks = new WeakSet();
/** @type {WeakMap<Window, UsageStorage>} */
const activeWindows = new WeakMap();

const excludedWindows = new WeakSet();

/** @param {Window} window */
export function excludeLocalMeasurement(window) {
	if (!excludedWindows.has(window)) {
		const query = new URLSearchParams(window.location?.search);
		if (window.navigator?.webdriver || query.has('fleet_qa') || query.has('fleet_internal')) {
			excludedWindows.add(window);
		}
	}
	return excludedWindows.has(window);
}

/** @param {KeyboardEvent} event @param {string} action */
export function recordLocalUsageShortcut(event, action) {
	if (!event.isTrusted || !event.view || event.type !== 'keydown') return;
	const storage = activeWindows.get(event.view);
	if (storage && !excludeLocalMeasurement(event.view)) recordLocalUsageAction(storage, action);
}

/** @typedef {typeof ACTIONS[number]} UsageAction */
/** @typedef {Date | string | number} TimeValue */
/** @typedef {{ getItem(key: string): string | null; setItem(key: string, value: string): void }} UsageStorage */
/** @typedef {{ firstAt: string; lastAt: string; actions: Partial<Record<UsageAction, number>> }} DailyUsage */
/** @typedef {{ schemaVersion: 1; coverageStartedAt: string; days: Record<string, DailyUsage> }} UsageState */

/** @param {TimeValue} value */
function timestamp(value) {
	const result = value instanceof Date ? value.toISOString() : new Date(value).toISOString();
	return result;
}

/** @param {TimeValue} value */
function utcDay(value) {
	return timestamp(value).slice(0, 10);
}

/** @param {unknown} value */
function isCanonicalTimestamp(value) {
	if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
	try {
		return timestamp(value) === value;
	} catch {
		return false;
	}
}

/** @param {string} coverageStartedAt @returns {UsageState} */
function emptyState(coverageStartedAt) {
	return { schemaVersion: 1, coverageStartedAt, days: {} };
}

/** @param {UsageStorage} storage @returns {{state: UsageState | null; present: boolean}} */
function readStored(storage) {
	try {
		const serialized = storage.getItem(STORAGE_KEY);
		if (!serialized) return { state: null, present: false };
		/** @type {UsageState} */
		const value = JSON.parse(serialized);
		if (
			!value ||
			value.schemaVersion !== 1 ||
			Object.keys(value).some((key) => !['schemaVersion', 'coverageStartedAt', 'days'].includes(key)) ||
			!isCanonicalTimestamp(value.coverageStartedAt) ||
			!value.days ||
			typeof value.days !== 'object' ||
			Array.isArray(value.days)
		) {
			return { state: null, present: true };
		}

		const dayKeys = Object.keys(value.days);
		if (dayKeys.length > RETAIN_DAYS) return { state: null, present: true };
		for (const [day, row] of Object.entries(value.days)) {
			if (
				!DATE_KEY.test(day) ||
				utcDay(`${day}T00:00:00.000Z`) !== day ||
				!row ||
				typeof row !== 'object' ||
				Array.isArray(row) ||
				Object.keys(row).some((key) => !['firstAt', 'lastAt', 'actions'].includes(key)) ||
				typeof row.firstAt !== 'string' ||
				typeof row.lastAt !== 'string' ||
				!Number.isFinite(Date.parse(row.firstAt)) ||
				!Number.isFinite(Date.parse(row.lastAt)) ||
				Date.parse(row.firstAt) > Date.parse(row.lastAt) ||
				utcDay(row.firstAt) !== day ||
				utcDay(row.lastAt) !== day ||
				!row.actions ||
				typeof row.actions !== 'object' ||
				Array.isArray(row.actions)
			) {
				return { state: null, present: true };
			}
			let actionTotal = 0;
			for (const count of Object.values(row.actions)) {
				actionTotal += typeof count === 'number' ? count : 0;
			}
			if (
				Object.keys(row.actions).some((action) => {
					const count = row.actions[action];
					return (
						!ACTION_SET.has(action) ||
						!Number.isSafeInteger(count) ||
						(count ?? 0) < 1 ||
						(count ?? 0) > MAX_DAILY_ACTIONS
					);
				}) ||
				Object.values(row.actions).some((count) => !Number.isSafeInteger(count)) ||
				actionTotal > MAX_DAILY_ACTIONS
			) {
				return { state: null, present: true };
			}
		}
		return { state: value, present: true };
	} catch {
		return { state: null, present: true };
	}
}

/** @param {UsageStorage} storage @param {UsageState} state */
function writeState(storage, state) {
	try {
		storage.setItem(STORAGE_KEY, JSON.stringify(state));
		return true;
	} catch {
		return false;
	}
}

/** @param {UsageStorage} storage @param {TimeValue} now */
function ensureState(storage, now) {
	const current = timestamp(now);
	const result = readStored(storage);
	if (result.state) return result.state;
	if (result.present) return null;
	const state = emptyState(current);
	return writeState(storage, state) ? state : null;
}

/** @param {UsageStorage} storage @param {TimeValue} [now] */
export function initializeLocalUsage(storage, now = new Date()) {
	return Boolean(ensureState(storage, now));
}

/** @param {UsageStorage} storage @param {string} action @param {TimeValue} [now] */
export function recordLocalUsageAction(storage, action, now = new Date()) {
	if (!ACTION_SET.has(action)) return false;
	const current = timestamp(now);
	const state = ensureState(storage, current);
	if (!state) return false;
	const day = utcDay(current);
	const row = state.days[day] ?? { firstAt: current, lastAt: current, actions: {} };
	let total = 0;
	for (const count of Object.values(row.actions)) total += count ?? 0;
	if (total >= MAX_DAILY_ACTIONS) return false;
	row.firstAt = Date.parse(row.firstAt) <= Date.parse(current) ? row.firstAt : current;
	row.lastAt = Date.parse(row.lastAt) >= Date.parse(current) ? row.lastAt : current;
	row.actions[action] = Math.min(MAX_DAILY_ACTIONS, (row.actions[action] ?? 0) + 1);
	state.days[day] = row;

	const oldestDay = utcDay(Date.parse(`${day}T00:00:00.000Z`) - (RETAIN_DAYS - 1) * DAY_MS);
	for (const storedDay of Object.keys(state.days)) {
		if (storedDay < oldestDay || storedDay > day) delete state.days[storedDay];
	}
	const remainingDays = Object.keys(state.days).sort();
	for (const storedDay of remainingDays.slice(0, Math.max(0, remainingDays.length - RETAIN_DAYS))) {
		delete state.days[storedDay];
	}
	return writeState(storage, state);
}

/** @param {UsageStorage} storage @param {TimeValue} [now] */
export function buildLocalUsageBundle(storage, now = new Date()) {
	const checkedAt = timestamp(now);
	const checkedAtMs = Date.parse(checkedAt);
	const windowStartMs = checkedAtMs - 30 * DAY_MS;
	const windowStart = timestamp(windowStartMs);
	const { state, present } = readStored(storage);
	const usableState = state;
	const coverageComplete = Boolean(
		usableState && Date.parse(usableState.coverageStartedAt) <= windowStartMs
	);
	const active = Boolean(
		usableState &&
		Object.values(usableState.days).some((row) => {
			const lastAt = Date.parse(row.lastAt);
			return lastAt >= windowStartMs && lastAt < checkedAtMs;
		})
	);
	const counts = Object.fromEntries(ACTIONS.map((action) => [action, 0]));
	let countedDays = 0;
	if (usableState) {
		for (const [day, row] of Object.entries(usableState.days)) {
			if (Date.parse(row.firstAt) < windowStartMs || Date.parse(row.lastAt) >= checkedAtMs) continue;
			countedDays += 1;
			for (const action of ACTIONS) counts[action] += row.actions[action] ?? 0;
		}
	}
	const events = usableState && (coverageComplete || countedDays > 0)
		? ACTIONS.map((name) => ({ name: `domain-inbox.${name}`, count: counts[name] }))
		: null;

	return {
		kind: 'portfolio-usage',
		schemaVersion: 1,
		usage: {
			schemaVersion: 1,
			updatedAt: checkedAt,
			records: {
				'domain-inbox': {
					windowStart,
					windowEnd: checkedAt,
					checkedAt,
					proxy: {
						count: active ? 1 : null,
						unit: 'browsers',
						precision: active ? 'lower_bound' : 'unknown'
					},
					core: {
						count: null,
						definition: 'Owner-reviewed Fleet Mail core workflows are not yet mapped; explicit interaction counts do not prove a completed mail task.',
						lastUsedAt: null,
						qualified: false,
						precision: 'unknown',
						coverage: 'unknown'
					},
					events,
					tracking: usableState ? (coverageComplete ? 'complete' : 'partial') : present ? 'partial' : 'missing',
					evidence: [
						{
							source: 'domain-inbox.local-workflows',
							date: checkedAt,
					note: usableState
							? `Content-free fixed-category counts stored in this browser only; tracking coverage began ${timestamp(usableState.coverageStartedAt)}. The leading partial UTC day is omitted from event totals, so reported action counts are lower bounds.`
								: present
									? 'The local aggregate could not be read; usage is unknown, not zero.'
									: 'No local aggregate is available in this browser; usage is unknown, not zero.'
						}
					],
					limitations: 'One browser storage profile only; not people, accounts, sessions, or all devices. Counts fixed workflow categories only. No message body, subject, sender, recipient, address, search text, route, mail ID, attachment, identity, or credential is read or stored. No telemetry is sent. Manual QA can contribute. Action counts are interactions, not successful or completed core tasks.'
				}
			}
		}
	};
}

/** @param {{ document: Document; window: Window & typeof globalThis }} options */
export function startLocalUsageTracking({ document, window }) {
	if (!document || !window || excludeLocalMeasurement(window)) return () => {};
	let storage;
	try {
		storage = window.localStorage;
	} catch {
		return () => {};
	}
	initializeLocalUsage(storage);
	let active = true;

	/** @param {Event} event */
	const record = (event) => {
		if (!event.isTrusted || excludeLocalMeasurement(window) || !(event.target instanceof window.Element)) return;
		if (
			event.type === 'click' &&
			!event.target.closest('button, a, input, select, textarea, [role="button"], [role="tab"]')
		) return;
		const control = event.target.closest('[data-local-usage-action]');
		if (!control) return;
		if (event.type === 'click' && control.tagName === 'FORM') return;
		if (event.type === 'submit' && control.tagName !== 'FORM') return;
		const action = control.getAttribute('data-local-usage-action');
		if (typeof action !== 'string' || !ACTION_SET.has(action)) return;
		if (event.type === 'click') {
			if (control.tagName === 'FORM') return;
			window.setTimeout(() => {
				if (active && !excludeLocalMeasurement(window) && !ignoredClicks.has(event)) recordLocalUsageAction(storage, action);
			}, 0);
			return;
		}
		recordLocalUsageAction(storage, action);
	};

	activeWindows.set(window, storage);
	document.addEventListener('click', record, true);
	document.addEventListener('submit', record);
	return () => {
		active = false;
		activeWindows.delete(window);
		document.removeEventListener('click', record, true);
		document.removeEventListener('submit', record);
	};
}

/** @param {Document} document @param {Window & typeof globalThis} window @param {TimeValue} [now] */
export function downloadLocalUsageBundle(document, window, now = new Date()) {
	let storage;
	try {
		storage = window.localStorage;
	} catch {
		storage = {
			getItem() { throw new Error('Local storage is unavailable.'); },
			setItem() { throw new Error('Local storage is unavailable.'); }
		};
	}
	const bundle = buildLocalUsageBundle(storage, now);
	const blob = new window.Blob([JSON.stringify(bundle, null, 2)], {
		type: 'application/json'
	});
	const href = window.URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = href;
	link.download = `fleet-mail-usage-${utcDay(now)}.json`;
	link.click();
	window.setTimeout(() => window.URL.revokeObjectURL(href), 1000);
}

export const localUsageStorageKey = STORAGE_KEY;

/** @param {Event} event */
export function ignoreLocalUsageClick(event) {
	ignoredClicks.add(event);
}
