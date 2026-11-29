// cargo.ts holds the cargo code.

import * as childProcess from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// The token is cargo's to choose, so its length and alphabet are not pinned here.
const HASH = /-([0-9A-Za-z]{8,64})(?:\.[^/]*)?$/;
// A hash on its own names a path segment in the newer layout: build/<name>/<hash>/out.
const BARE_HASH = /^([0-9A-Za-z]{8,64})$/;
const SUBDIRS = ['deps', 'build', '.fingerprint'];

export function entryHash(name: string): string | null {
	const match = HASH.exec(name) ?? BARE_HASH.exec(name);
	return match === null ? null : match[1];
}

/**
 * A `cargo` that records each call and then execs the real one, so the build's output is the build's.
 * It keeps the arguments, the directory and the whole environment, which is what a replay needs to match.
 */
export function shimScript(): string {
	return [
		'#!/usr/bin/env bash',
		'd="$CACHED_RUN_CARGO_LOG/$(date +%s%N)-$$"',
		'mkdir -p "$d"',
		'pwd > "$d/cwd"',
		'printf \'%s\\0\' "$@" > "$d/args"',
		'env -0 > "$d/env"',
		'exec "$CACHED_RUN_REAL_CARGO" "$@"',
		''
	].join('\n');
}

export interface Invocation {
	cwd: string;
	args: string[];
	env: NodeJS.ProcessEnv;
}

function nulList(file: string): string[] {
	return fs.readFileSync(file, 'utf8').split('\0').filter((s) => s !== '');
}

/** The calls the shim recorded, oldest first. */
export function readInvocations(logDir: string): Invocation[] {
	if (!fs.existsSync(logDir)) {
		return [];
	}
	return fs
		.readdirSync(logDir)
		.sort()
		.map((name) => {
			const dir = path.join(logDir, name);
			const env: NodeJS.ProcessEnv = {};
			for (const pair of nulList(path.join(dir, 'env'))) {
				const eq = pair.indexOf('=');
				if (eq > 0) {
					env[pair.slice(0, eq)] = pair.slice(eq + 1);
				}
			}
			return {cwd: fs.readFileSync(path.join(dir, 'cwd'), 'utf8').trim(), args: nulList(path.join(dir, 'args')), env};
		});
}

const BUILDS: Record<string, string> = {build: 'build', b: 'build', run: 'build', r: 'build', test: 'test', t: 'test', bench: 'bench', check: 'check', c: 'check', clippy: 'clippy', rustc: 'rustc'};

/**
 * The same call as a no-op query: JSON messages, and nothing run. Null for a call that builds nothing.
 */
export function replayArgs(args: string[]): string[] | null {
	const cut = args.indexOf('--');
	const own = (cut === -1 ? args : args.slice(0, cut)).filter((a) => !a.startsWith('--message-format'));
	const at = own.findIndex((a) => !a.startsWith('-') && !a.startsWith('+'));
	if (at === -1 || !(own[at] in BUILDS)) {
		return null;
	}
	const sub = BUILDS[own[at]];
	const out = [...own.slice(0, at), sub, ...own.slice(at + 1)];
	if ((sub === 'test' || sub === 'bench') && !out.includes('--no-run')) {
		out.push('--no-run');
	}
	out.push('--message-format=json');
	return out;
}

/** Whether `dir` is inside a cargo workspace. */
export function isCargoProject(dir: string): boolean {
	return childProcess.spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {cwd: dir, stdio: 'ignore'}).status === 0;
}

export function profileDirs(paths: string[]): string[] {
	const dirs = new Set<string>();
	for (const p of paths) {
		const trimmed = p.replace(/\/+$/, '');
		if (SUBDIRS.includes(path.basename(trimmed))) {
			dirs.add(path.dirname(trimmed));
		}
	}
	return [...dirs].sort();
}

function run(cmd: string, args: string[], cwd: string): string {
	return childProcess.execFileSync(cmd, args, {cwd, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit']});
}

/**
 * Everything that changes a registry artifact, as text. A lint table, a comment or a path
 * dependency in a manifest changes none of it, so none of it is here.
 */
export function keyInputs(cwd: string, env: NodeJS.ProcessEnv): string {
	const metadata = JSON.parse(run('cargo', ['metadata', '--locked', '--format-version', '1'], cwd));
	const members = new Set<string>(metadata.workspace_members);
	const external = (metadata.resolve.nodes as Array<{id: string; features: string[]; deps: Array<{pkg: string}>}>)
		.filter((node) => !members.has(node.id))
		.map((node) => JSON.stringify({id: node.id, features: [...node.features].sort(), deps: node.deps.map((d) => d.pkg).sort()}))
		.sort();
	const parts = ['== external packages', ...external, '== rustc', run('rustc', ['-vV'], cwd).trimEnd()];
	for (const file of ['rust-toolchain.toml', 'rust-toolchain', '.cargo/config.toml']) {
		const full = path.join(cwd, file);
		if (fs.existsSync(full)) {
			parts.push(`== ${file}`, fs.readFileSync(full, 'utf8').trimEnd());
		}
	}
	parts.push('== profile tables', ...profileTables(fs.readFileSync(path.join(cwd, 'Cargo.toml'), 'utf8')));
	parts.push('== environment');
	for (const name of Object.keys(env).sort()) {
		if (/^(CARGO_PROFILE_\w+|CARGO_INCREMENTAL|RUSTFLAGS|CARGO_ENCODED_RUSTFLAGS|CARGO_TARGET_\w+_RUSTFLAGS)$/.test(name)) {
			parts.push(`${name}=${env[name]}`);
		}
	}
	return parts.join('\n') + '\n';
}

/** The `[profile.*]` tables of a manifest, without blank or comment-only lines. */
export function profileTables(manifest: string): string[] {
	const out: string[] = [];
	let on = false;
	for (const line of manifest.split('\n')) {
		if (/^\s*\[/.test(line)) {
			on = /^\s*\[profile/.test(line);
		}
		if (on && !/^\s*(#.*)?$/.test(line)) {
			out.push(line.trimEnd());
		}
	}
	return out;
}

export function digestOf(text: string): string {
	return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 40);
}

export interface Units {
	/** Hashes of units built from a path package: the workspace, which cannot be restored. */
	workspace: Set<string>;
	/** Hashes of units built from a registry or git package. */
	registry: Set<string>;
	/** Registry package ids by hash, for reporting. */
	names: Map<string, string>;
	/** Package ids of units the messages report as compiled rather than fresh. */
	compiled: string[];
	/** Workspace package and target names. A bin's messages name only its uplifted copy, so its entries carry no hash the messages print. */
	members: string[];
}

/** Whether an entry belongs to a workspace member. */
export function isMemberEntry(entry: string, members: string[]): boolean {
	for (const name of members) {
		const under = name.replace(/-/g, '_');
		for (const stem of [`${name}-`, `${under}-`, `lib${under}-`]) {
			if (entry.startsWith(stem) && /^[0-9A-Za-z]{8,64}(\.[^/]*)?$/.test(entry.slice(stem.length))) {
				return true;
			}
		}
	}
	return false;
}

// The unit hash an artifact path carries.
const ARTIFACT_HASH = [
	/\/(?:deps|build)\/(?:.*\/)?[^/]*-([0-9A-Za-z]{8,64})/,
	/\/(?:deps|build)\/(?:.*\/)?([0-9A-Za-z]{8,64})(?:\/|$)/
];

export function artifactHash(file: string): string | null {
	for (const pattern of ARTIFACT_HASH) {
		const match = pattern.exec(file);
		if (match !== null) {
			return match[1];
		}
	}
	return null;
}

/** Reads cargo's JSON messages. Every unit the build used appears, fresh or compiled. */
export function parseUnits(messages: string): Units {
	const units: Units = {workspace: new Set(), registry: new Set(), names: new Map(), compiled: [], members: []};
	for (const line of messages.split('\n')) {
		if (!line.startsWith('{')) {
			continue;
		}
		const msg = JSON.parse(line);
		if (msg.reason !== 'compiler-artifact' && msg.reason !== 'build-script-executed') {
			continue;
		}
		const files: string[] = [...(msg.filenames ?? []), ...(msg.out_dir ? [msg.out_dir] : []), ...(msg.executable ? [msg.executable] : [])];
		const isWorkspace = String(msg.package_id).startsWith('path+');
		if (msg.reason === 'compiler-artifact' && msg.fresh === false) {
			units.compiled.push(String(msg.package_id));
		}
		for (const file of files) {
			const hash = artifactHash(file);
			if (hash === null) {
				continue;
			}
			(isWorkspace ? units.workspace : units.registry).add(hash);
			if (!isWorkspace) {
				units.names.set(hash, String(msg.package_id));
			}
		}
	}
	return units;
}

/** Replays each recorded build as a no-op query, in its own directory and environment, so every unit reports itself. */
export function queryUnits(invocations: Invocation[], cargo: string): Units {
	let messages = '';
	const seen = new Set<string>();
	let workspaceDir = '';
	for (const call of invocations) {
		const args = replayArgs(call.args);
		if (args === null) {
			continue;
		}
		const id = JSON.stringify([call.cwd, args, call.env]);
		if (seen.has(id)) {
			continue;
		}
		seen.add(id);
		workspaceDir ||= call.cwd;
		messages += childProcess.execFileSync(cargo, args, {cwd: call.cwd, env: call.env, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'inherit']});
	}
	const units = parseUnits(messages);
	if (workspaceDir === '') {
		return units;
	}
	const metadata = JSON.parse(run(cargo, ['metadata', '--no-deps', '--format-version', '1'], workspaceDir));
	units.members = [
		...new Set<string>((metadata.packages as Array<{name: string; targets: Array<{name: string}>}>).flatMap((p) => [p.name, ...p.targets.map((t) => t.name)]))
	].sort();
	return units;
}

export interface SortResult {
	stashed: number;
	removed: number;
}

export interface UnitEntry {
	/** Path below the profile dir, e.g. `deps/libserde-<hash>.rlib`. */
	rel: string;
	/** The unit hash this entry answers to. */
	hash: string;
	/** The name the member check reads: the entry itself, or `<name>-<hash>` for a nested one. */
	stem: string;
}

/**
 * The entries a profile dir holds that answer to a unit hash. Cargo names an entry after the
 * hash, or, in the newer layout, keeps the unit's artifacts in `build/<name>/<hash>/out`. This
 * happens where the hash is a directory of its own below the package name.
 */
export function unitEntries(dir: string): UnitEntry[] {
	const found: UnitEntry[] = [];
	for (const sub of SUBDIRS) {
		const from = path.join(dir, sub);
		if (!fs.existsSync(from)) {
			continue;
		}
		for (const name of fs.readdirSync(from)) {
			const hash = entryHash(name);
			if (hash !== null) {
				found.push({rel: `${sub}/${name}`, hash, stem: name});
				continue;
			}
			const nested = path.join(from, name);
			if (!fs.statSync(nested).isDirectory()) {
				continue;
			}
			for (const child of fs.readdirSync(nested)) {
				const childHash = entryHash(child);
				if (childHash !== null) {
					found.push({rel: `${sub}/${name}/${child}`, hash: childHash, stem: `${name}-${childHash}`});
				}
			}
		}
	}
	return found;
}

/**
 * Leaves only this build's registry units in a profile dir. Workspace units move to `stash`,
 * because the next step needs them. An entry no unit claims is left from an older dependency set.
 */
export function sortOut(dir: string, units: Units, stash: string): SortResult {
	const result: SortResult = {stashed: 0, removed: 0};
	if (units.workspace.size + units.registry.size === 0) {
		throw new Error('cargo reported no unit, so every entry would read as stale');
	}
	for (const entry of unitEntries(dir)) {
		if (units.registry.has(entry.hash)) {
			continue;
		}
		const from = path.join(dir, entry.rel);
		if (units.workspace.has(entry.hash) || isMemberEntry(entry.stem, units.members)) {
			const to = path.join(stash, entry.rel);
			fs.mkdirSync(path.dirname(to), {recursive: true});
			fs.renameSync(from, to);
			result.stashed++;
		} else {
			fs.rmSync(from, {recursive: true, force: true});
			result.removed++;
		}
	}
	return result;
}

/** Moves stashed entries back. A rename keeps the mtimes, which is what cargo reads as fresh. */
export function putBack(stash: string, dir: string): number {
	if (!fs.existsSync(stash)) {
		return 0;
	}
	let moved = 0;
	// A directory cargo filled again is merged into, because the stash of one entry can sit
	// beside an entry cargo kept. Build/<name>/ still holds another unit's directory.
	const move = (from: string, to: string): void => {
		if (!fs.existsSync(to)) {
			fs.mkdirSync(path.dirname(to), {recursive: true});
			fs.renameSync(from, to);
			moved++;
			return;
		}
		if (!fs.statSync(from).isDirectory() || !fs.statSync(to).isDirectory()) {
			throw new Error(`${to} already exists, so the stash cannot go back`);
		}
		for (const name of fs.readdirSync(from)) {
			move(path.join(from, name), path.join(to, name));
		}
		fs.rmSync(from, {recursive: true, force: true});
	};
	for (const sub of fs.readdirSync(stash)) {
		move(path.join(stash, sub), path.join(dir, sub));
	}
	fs.rmSync(stash, {recursive: true, force: true});
	return moved;
}

/** Registry units whose fingerprint changed after `sinceMs`, which on an exact hit means the key missed an input. */
export function compiledSince(dirs: string[], units: Units, sinceMs: number): string[] {
	const compiled = new Set<string>();
	for (const dir of dirs) {
		const fingerprints = path.join(dir, '.fingerprint');
		if (!fs.existsSync(fingerprints)) {
			continue;
		}
		for (const name of fs.readdirSync(fingerprints)) {
			const hash = entryHash(name);
			if (hash === null || !units.registry.has(hash)) {
				continue;
			}
			const unitDir = path.join(fingerprints, name);
			const newer = fs.readdirSync(unitDir).some((file) => fs.statSync(path.join(unitDir, file)).mtimeMs > sinceMs);
			if (newer) {
				compiled.add(units.names.get(hash) ?? name);
			}
		}
	}
	return [...compiled].sort();
}
