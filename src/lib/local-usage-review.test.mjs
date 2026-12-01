import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('Fleet Mail local usage privacy and export regressions', () => {
	const result = spawnSync('bun', ['test', 'src/lib/local-usage.test.ts'], {
		cwd: process.cwd(),
		encoding: 'utf8',
		timeout: 120_000
	});

	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.signal, null, `Bun exited via ${result.signal}`);
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
