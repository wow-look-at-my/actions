import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { tscName } from '../src/tsc-name';

describe('tscName', () => {
	it('gives an NT path the forward slashes tsc asks the host with', () => {
		assert.equal(tscName('D:\\a\\_actions\\dist\\types\\__globals.d.ts', '\\'), 'D:/a/_actions/dist/types/__globals.d.ts');
	});
	it('keeps the forward slashes an NT path already has', () => {
		assert.equal(tscName('D:\\a\\dats\\.//.github/scripts/run.ts', '\\'), 'D:/a/dats/.//.github/scripts/run.ts');
	});
	it('keeps a posix path as it is, a backslash in a name included', () => {
		assert.equal(tscName('/home/runner/odd\\name/run.ts', '/'), '/home/runner/odd\\name/run.ts');
	});
});
