import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {test} from 'node:test';
import {compiledSince, digestOf, entryHash, isCargoProject, keyInputs, parseUnits, profileDirs, profileTables, putBack, queryUnits, readInvocations, replayArgs, shimScript, sortOut, unitEntries} from './cargo';

const H_APP = 'aaaaaaaaaaaaaaaa';
const H_SERDE = '1111111111111111';
const H_SERDE_BUILD = '2222222222222222';
const H_OLD = '9999999999999999';

function tmp(name: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `cached-run-${name}-`));
}

function touch(file: string): void {
	fs.mkdirSync(path.dirname(file), {recursive: true});
	fs.writeFileSync(file, 'x');
}

function messages(profile: string): string {
	return [
		{reason: 'compiler-artifact', package_id: 'path+file:///w/app#0.1.0', fresh: true, filenames: [`${profile}/deps/app-${H_APP}`], executable: `${profile}/deps/app-${H_APP}`},
		{reason: 'compiler-artifact', package_id: 'registry+https://github.com/rust-lang/crates.io-index#serde@1.0.0', fresh: true, filenames: [`${profile}/deps/libserde-${H_SERDE}.rlib`]},
		{reason: 'build-script-executed', package_id: 'registry+https://github.com/rust-lang/crates.io-index#serde@1.0.0', out_dir: `${profile}/build/serde-${H_SERDE_BUILD}/out`},
		{reason: 'build-finished', success: true}
	]
		.map((m) => JSON.stringify(m))
		.join('\n');
}

test('an entry hash is the 16-hex stem suffix, with or without an extension', () => {
	assert.strictEqual(entryHash(`libserde-${H_SERDE}.rlib`), H_SERDE);
	assert.strictEqual(entryHash(`serde-${H_SERDE}`), H_SERDE);
	assert.strictEqual(entryHash('.cargo-lock'), null);
	assert.strictEqual(entryHash('serde-1111'), null);
});

test('an entry answers to the hash cargo printed, whatever length that hash has', () => {
	const longer = '0123456789abcdef0123456789abcdef';
	assert.strictEqual(entryHash(`libserde-${longer}.rlib`), longer);
	assert.strictEqual(entryHash(`serde-${longer}`), longer);
	assert.strictEqual(entryHash('serde-0123456'), null, 'a token shorter than any cargo hash is not one');
});

test('a unit whose hash is longer than the old 16-hex form is still read', () => {
	const line = JSON.stringify({reason: 'compiler-artifact', package_id: 'path+file:///w/app#0.1.0', fresh: true, filenames: [`/t/debug/deps/libapp-0123456789abcdef0123456789abcdef.rlib`]});
	assert.deepStrictEqual([...parseUnits(line).workspace], ['0123456789abcdef0123456789abcdef']);
});

test("an artifact in the per-package build dir answers to that dir's hash", () => {
	const hash = '61757a1a6672fb18';
	const line = JSON.stringify({
		reason: 'compiler-artifact',
		package_id: 'path+file:///w/lib#stash-lib@0.1.0',
		fresh: true,
		filenames: [`/t/debug/build/stash-lib/${hash}/out/libstash_lib-${hash}.rlib`, `/t/debug/build/stash-lib/${hash}/out/libstash_lib-${hash}.rmeta`]
	});
	assert.deepStrictEqual([...parseUnits(line).workspace], [hash]);
});

test('an out dir in the per-package build dir names its unit too', () => {
	const hash = '61757a1a6672fb18';
	const line = JSON.stringify({reason: 'build-script-executed', package_id: 'registry+https://x#buildy@1.0.0', out_dir: `/t/debug/build/buildy/${hash}/out`});
	assert.deepStrictEqual([...parseUnits(line).registry], [hash]);
});

test('profile dirs are the parents of cached deps, build and .fingerprint paths', () => {
	assert.deepStrictEqual(
		profileDirs(['~/.cargo/registry/cache', 'target/debug/deps', 'target/debug/build/', 'target/x/release/.fingerprint']),
		['target/debug', 'target/x/release']
	);
});

test('units split into workspace and registry by package source', () => {
	const units = parseUnits(messages('/t/debug'));
	assert.deepStrictEqual([...units.workspace], [H_APP]);
	assert.deepStrictEqual([...units.registry].sort(), [H_SERDE, H_SERDE_BUILD]);
	assert.deepStrictEqual(units.compiled, []);
	const sparse = JSON.stringify({reason: 'compiler-artifact', package_id: 'sparse+https://r.example/index/#tool@1.0.0', fresh: true, filenames: [`/t/deps/libtool-${H_OLD}.rlib`]});
	assert.deepStrictEqual([...parseUnits(sparse).registry], [H_OLD], 'an alternative registry read as workspace, so its units never reach the cache');
});

test('a compiled unit in the messages is reported', () => {
	const line = JSON.stringify({reason: 'compiler-artifact', package_id: 'registry+x#jemalloc-sys@0.5.4', fresh: false, filenames: [`/t/deps/libjemalloc_sys-${H_OLD}.rlib`]});
	assert.deepStrictEqual(parseUnits(line).compiled, ['registry+x#jemalloc-sys@0.5.4']);
});

test('sorting keeps live registry entries, sets the workspace aside and drops the stale', () => {
	const root = tmp('sort');
	const profile = path.join(root, 'target/debug');
	const stash = path.join(root, 'stash');
	// The bin's messages name only its uplifted copy, so only its member name marks these as workspace.
	const workspace = [`deps/app-${H_APP}`, `deps/app-${H_APP}.d`, `.fingerprint/app-${H_APP}/bin-app`, `deps/my_tool-${H_OLD}`, `.fingerprint/my-tool-${H_OLD}/bin-my-tool`];
	const registry = [`deps/libserde-${H_SERDE}.rlib`, `.fingerprint/serde-${H_SERDE}/lib-serde`, `build/serde-${H_SERDE_BUILD}/out/x`];
	const stale = [`deps/libserde-${H_OLD}.rlib`, `.fingerprint/serde-${H_OLD}/lib-serde`, `deps/libapp_extra-${H_OLD}.rlib`];
	const unhashed = ['.fingerprint/.cargo-lock'];
	for (const rel of [...workspace, ...registry, ...stale, ...unhashed]) {
		touch(path.join(profile, rel));
	}
	const before = fs.statSync(path.join(profile, workspace[0])).mtimeMs;

	const units = parseUnits(messages(profile));
	units.members = ['app', 'my-tool'];
	const result = sortOut(profile, units, stash);
	assert.deepStrictEqual(result, {stashed: 5, removed: 3});
	for (const rel of workspace) {
		assert.ok(!fs.existsSync(path.join(profile, rel)), `${rel} stayed in the cached dir, so the entry carries a workspace artifact`);
	}
	for (const rel of [...registry, ...unhashed]) {
		assert.ok(fs.existsSync(path.join(profile, rel)), `${rel} was taken, so the entry loses a registry artifact it exists to hold`);
	}
	for (const rel of stale) {
		assert.ok(!fs.existsSync(path.join(profile, rel)), `${rel} survived, so a fallback restore grows the entry with every dependency change`);
	}

	assert.strictEqual(putBack(stash, profile), 5);
	for (const rel of workspace) {
		assert.ok(fs.existsSync(path.join(profile, rel)), `${rel} did not come back, so the next step compiles the workspace again`);
	}
	assert.strictEqual(fs.statSync(path.join(profile, workspace[0])).mtimeMs, before, 'a put-back entry has a new mtime, so cargo rebuilds it');
	assert.ok(!fs.existsSync(stash), 'the stash was left behind');
	assert.strictEqual(putBack(stash, profile), 0, 'a missing stash is nothing to put back');
});

test('a per-unit profile dir names its units, sorts them and puts them back', () => {
	const root = tmp('units');
	const profile = path.join(root, 'target/debug');
	const stash = path.join(root, 'stash');
	const lib = 'a84dbf83ede74f43';
	const app = '8ef146b12386a646';
	const serde = H_SERDE;
	const stale = H_OLD;
	const at = (rel: string) => path.join(profile, rel);
	for (const rel of [
		`build/stash-lib/${lib}/out/libstash_lib-${lib}.rlib`,
		`build/stash-lib/${lib}/fingerprint/lib-stash_lib`,
		`build/stash-app/${app}/out/stash_app`,
		`build/stash-app/${app}/fingerprint/bin-stash-app`,
		`build/serde/${serde}/out/libserde-${serde}.rlib`,
		`build/serde/${serde}/fingerprint/lib-serde`,
		`build/old-crate/${stale}/out/old`,
		'build/serde/notes',
		'stash-app'
	]) {
		touch(at(rel));
	}
	const before = fs.statSync(at(`build/stash-lib/${lib}/out/libstash_lib-${lib}.rlib`)).mtimeMs;

	const messages = [
		{reason: 'compiler-artifact', package_id: 'path+file:///w/lib#stash-lib@0.1.0', fresh: true, filenames: [at(`build/stash-lib/${lib}/out/libstash_lib-${lib}.rlib`)]},
		{reason: 'compiler-artifact', package_id: 'path+file:///w/app#stash-app@0.1.0', fresh: true, filenames: [at('stash-app')], executable: at('stash-app')},
		{reason: 'build-script-executed', package_id: 'registry+https://github.com/rust-lang/crates.io-index#serde@1.0.0', out_dir: at(`build/serde/${serde}/out`)}
	]
		.map((m) => JSON.stringify(m))
		.join('\n');

	const units = parseUnits(messages);
	assert.deepStrictEqual([...units.workspace], [lib], 'the per-unit layout left the workspace unit unnamed');
	assert.deepStrictEqual([...units.registry], [serde], 'the per-unit layout left the registry unit unnamed');
	assert.deepStrictEqual(
		unitEntries(profile).map((e) => e.rel),
		[`build/stash-lib/${lib}`, `build/stash-app/${app}`, `build/serde/${serde}`, `build/old-crate/${stale}`].sort(),
		'the per-unit entries did not read as units'
	);

	units.members = ['stash-app', 'stash-lib', 'stash_lib'];
	assert.deepStrictEqual(sortOut(profile, units, stash), {stashed: 2, removed: 1});
	assert.ok(fs.existsSync(at(`build/serde/${serde}/out/libserde-${serde}.rlib`)), 'a registry unit was taken');
	assert.ok(!fs.existsSync(at(`build/stash-lib/${lib}`)), 'a workspace unit stayed in the cached dir');
	assert.ok(!fs.existsSync(at(`build/old-crate/${stale}`)), 'a stale unit survived');
	assert.ok(fs.existsSync(at('build/serde/notes')), 'a file that is no unit was taken');
	for (const pkg of ['build/old-crate', 'build/stash-app', 'build/stash-lib']) {
		assert.ok(!fs.existsSync(at(pkg)), `${pkg} stayed in the entry as an empty dir`);
	}

	assert.strictEqual(putBack(stash, profile), 2);
	assert.ok(fs.existsSync(at(`build/stash-lib/${lib}/out/libstash_lib-${lib}.rlib`)), 'a workspace unit did not come back');
	assert.ok(fs.existsSync(at(`build/stash-app/${app}/fingerprint/bin-stash-app`)), 'the bin unit did not come back');
	assert.strictEqual(fs.statSync(at(`build/stash-lib/${lib}/out/libstash_lib-${lib}.rlib`)).mtimeMs, before, 'a put-back unit has a new mtime, so cargo rebuilds it');
	assert.ok(!fs.existsSync(stash), 'the stash was left behind');

	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(at(`build/serde/${serde}/fingerprint/lib-serde`), old, old);
	assert.deepStrictEqual(compiledSince([profile], units, Date.now() - 30_000), []);
	touch(at(`build/serde/${serde}/fingerprint/lib-serde`));
	assert.deepStrictEqual(compiledSince([profile], units, Date.now() - 30_000), ['registry+https://github.com/rust-lang/crates.io-index#serde@1.0.0']);
});

test('profile entries answer to the hash cargo put in them, in either layout', () => {
	const root = tmp('entries');
	const profile = path.join(root, 'target/debug');
	const hash = '61757a1a6672fb18';
	touch(path.join(profile, `deps/libserde-${H_SERDE}.rlib`));
	touch(path.join(profile, `build/stash-lib/${hash}/out/libstash_lib-${hash}.rlib`));
	touch(path.join(profile, '.fingerprint/.cargo-lock'));
	assert.deepStrictEqual(
		unitEntries(profile).map((entry) => [entry.rel, entry.hash]),
		[
			[`deps/libserde-${H_SERDE}.rlib`, H_SERDE],
			[`build/stash-lib/${hash}`, hash]
		]
	);
});

test('a workspace unit kept in the per-package build dir is stashed and put back', () => {
	const root = tmp('nested');
	const profile = path.join(root, 'target/debug');
	const stash = path.join(root, 'stash');
	const hash = '61757a1a6672fb18';
	const unit = path.join(profile, `build/stash-lib/${hash}/out/libstash_lib-${hash}.rlib`);
	touch(unit);
	touch(path.join(profile, `deps/libserde-${H_SERDE}.rlib`));
	const units = parseUnits(messages(profile));
	units.workspace.add(hash);
	assert.deepStrictEqual(sortOut(profile, units, stash), {stashed: 1, removed: 0});
	assert.ok(!fs.existsSync(path.join(profile, `build/stash-lib/${hash}`)), 'the workspace unit stayed in the cached dir');
	assert.ok(fs.existsSync(path.join(profile, `deps/libserde-${H_SERDE}.rlib`)), 'a registry entry the build used was taken');
	assert.strictEqual(putBack(stash, profile), 1);
	assert.ok(fs.existsSync(unit), 'the workspace unit did not come back, so the next step compiles it again');
});

test('sorting refuses a query that named no unit, which would delete every entry', () => {
	const profile = path.join(tmp('empty'), 'target/debug');
	touch(path.join(profile, `deps/libserde-${H_SERDE}.rlib`));
	assert.throws(() => sortOut(profile, parseUnits(''), path.join(profile, '..', 'stash')), /no unit/);
	assert.ok(fs.existsSync(path.join(profile, `deps/libserde-${H_SERDE}.rlib`)));
});

test('a registry fingerprint written after the plan reads as compiled', () => {
	const profile = path.join(tmp('since'), 'target/debug');
	touch(path.join(profile, `.fingerprint/serde-${H_SERDE}/lib-serde`));
	const units = parseUnits(messages(profile));
	const old = new Date(Date.now() - 60_000);
	fs.utimesSync(path.join(profile, `.fingerprint/serde-${H_SERDE}/lib-serde`), old, old);
	assert.deepStrictEqual(compiledSince([profile], units, Date.now() - 30_000), []);
	touch(path.join(profile, `.fingerprint/serde-${H_SERDE}/lib-serde`));
	assert.deepStrictEqual(compiledSince([profile], units, Date.now() - 30_000), ['registry+https://github.com/rust-lang/crates.io-index#serde@1.0.0']);
});

test('profile tables drop blank and comment-only lines and stop at the next table', () => {
	const manifest = '[workspace]\nmembers = []\n\n[profile.release]\n# why\nlto = true\n\n[workspace.lints.clippy]\nunwrap_used = "deny"\n';
	assert.deepStrictEqual(profileTables(manifest), ['[profile.release]', 'lto = true']);
});

function workspace(root: string): void {
	const write = (rel: string, body: string) => {
		fs.mkdirSync(path.dirname(path.join(root, rel)), {recursive: true});
		fs.writeFileSync(path.join(root, rel), body);
	};
	write('Cargo.toml', '[workspace]\nmembers = ["app", "lib"]\nresolver = "2"\n\n[profile.dev]\nopt-level = 0\n');
	write('lib/Cargo.toml', '[package]\nname = "stash-lib"\nversion = "0.1.0"\nedition = "2021"\n');
	write('lib/src/lib.rs', 'pub fn n() -> u32 { 7 }\n');
	write('app/Cargo.toml', '[package]\nname = "stash-app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nstash-lib = { path = "../lib" }\n');
	write('app/src/main.rs', 'fn main() { println!("{}", stash_lib::n()); }\n');
}

test('a recorded build replays as a query that runs nothing', () => {
	assert.deepStrictEqual(replayArgs(['test', '--locked', '--workspace', '--no-run']), ['test', '--locked', '--workspace', '--no-run', '--message-format=json']);
	assert.deepStrictEqual(replayArgs(['+1.94.1', 'test', '-p', 'x']), ['+1.94.1', 'test', '-p', 'x', '--no-run', '--message-format=json']);
	assert.deepStrictEqual(replayArgs(['run', '--release', '--', '--flag']), ['build', '--release', '--message-format=json']);
	assert.deepStrictEqual(replayArgs(['build', '--message-format=short']), ['build', '--message-format=json']);
	assert.strictEqual(replayArgs(['metadata', '--no-deps']), null);
	assert.strictEqual(replayArgs(['fmt', '--check']), null);
	assert.strictEqual(replayArgs(['--version']), null);
});

test('the key follows profile tables and ignores lint tables and comments', () => {
	const root = tmp('key');
	workspace(root);
	childProcess.execFileSync('cargo', ['generate-lockfile', '--offline'], {cwd: root, stdio: 'ignore'});
	const base = digestOf(keyInputs(root, {}));
	fs.appendFileSync(path.join(root, 'Cargo.toml'), '\n# a comment\n[workspace.lints.clippy]\nunwrap_used = "deny"\n');
	assert.strictEqual(digestOf(keyInputs(root, {})), base, 'a lint table moved the key');
	fs.appendFileSync(path.join(root, 'Cargo.toml'), '\n[profile.release]\noverflow-checks = true\n');
	assert.notStrictEqual(digestOf(keyInputs(root, {})), base, 'a profile table left the key alone');
	assert.ok(keyInputs(root, {CARGO_PROFILE_DEV_DEBUG: '0'}).includes('CARGO_PROFILE_DEV_DEBUG=0'), 'the key inputs omit the profile environment');
});

test('a build through the shim replays to its units, and after the put-back cargo builds nothing', () => {
	const root = tmp('cargo');
	workspace(root);
	assert.ok(isCargoProject(root), 'a workspace did not read as a cargo project');
	assert.ok(!isCargoProject(tmp('plain')), 'a plain dir read as a cargo project');
	const target = path.join(root, 'target');
	const shimDir = path.join(root, 'shim');
	const log = path.join(root, 'calls');
	fs.mkdirSync(shimDir);
	fs.writeFileSync(path.join(shimDir, 'cargo'), shimScript(), {mode: 0o755});
	const realCargo = childProcess.execFileSync('bash', ['-c', 'command -v cargo'], {encoding: 'utf8'}).trim();
	const env = {...process.env, PATH: `${shimDir}:${process.env.PATH}`, CACHED_RUN_REAL_CARGO: realCargo, CACHED_RUN_CARGO_LOG: log};
	// The target dir rides the environment the shim records, so the replay needs it from there.
	const build = () =>
		childProcess.spawnSync('cargo', ['build', '--offline', '-p', 'stash-app'], {cwd: root, encoding: 'utf8', env: {...env, CARGO_TARGET_DIR: target}});
	const first = build();
	assert.strictEqual(first.status, 0, first.stderr);
	assert.ok(first.stderr.includes('Compiling stash-app'), 'the build output did not reach the caller through the shim');

	const calls = readInvocations(log);
	assert.strictEqual(calls.length, 1);
	assert.deepStrictEqual(calls[0].args, ['build', '--offline', '-p', 'stash-app']);
	assert.strictEqual(calls[0].env.CARGO_TARGET_DIR, target);

	const units = queryUnits(calls, realCargo);
	assert.deepStrictEqual(units.compiled, [], 'the query after a build compiled something');
	const cargoVersion = childProcess.execFileSync(realCargo, ['--version'], {encoding: 'utf8'}).trim();
	const found = unitEntries(path.join(target, 'debug')).map((e) => e.rel);
	assert.ok(units.workspace.size > 0, `the query named no workspace unit (${cargoVersion}); the profile dir holds [${found.join(' ')}]`);

	const profile = path.join(target, 'debug');
	const stash = path.join(root, 'stash');
	assert.ok(sortOut(profile, units, stash).stashed > 0);
	putBack(stash, profile);

	const second = build();
	assert.strictEqual(second.status, 0);
	assert.ok(!second.stderr.includes('Compiling'), `cargo recompiled after the put-back, so CI compiles the workspace twice:\n${second.stderr}`);
});
