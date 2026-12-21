// cargo.ts holds the cargo code.

import * as childProcess from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

<<<<<<< HEAD
const HASH = /-([0-9a-f]{16})(?:\.[^/]*)?$/;
const UNIT_DIR = /^[0-9a-f]{16}$/;
=======
const HASH = /(?:^|-)([0-9a-f]{16})(?:\.[^/]*)?$/;
>>>>>>> c63e38fae234f995b67531a642810859bb6f1fbc
const SUBDIRS = ['deps', 'build', '.fingerprint'];
// The flat layout names a file `<stem>-<hash>` in deps or build. The unit layout puts each unit in `build/<package>/<hash>`.
const UNIT_FILE = /\/(?:deps|build)\/[^/]*-([0-9a-f]{16})|\/build\/[^/]+\/([0-9a-f]{16})(?:\/|$)/;

export function entryHash(name: string): string | null {
	const match = HASH.exec(name);
	return match === null ? null : match[1];
}

/** The unit hash in a path cargo's messages print, in either layout. */
export function fileHash(file: string): string | null {
	const match = UNIT_FILE.exec(file);
	return match === null ? null : (match[1] ?? match[2]);
}

/** One unit's entry in a profile dir. */
export interface Entry {
	/** The path below the profile dir. */
	rel: string;
	hash: string;
	/** The package dir of the unit layout, or null for a flat entry. */
	pkg: string | null;
}

/**
 * The unit entries of a profile dir, read off the disk. A flat entry carries its hash in its name.
 * A `build/<package>` dir with no hash holds one dir per unit, named by the hash.
 */
export function unitEntries(dir: string): Entry[] {
	const out: Entry[] = [];
	for (const sub of SUBDIRS) {
		const from = path.join(dir, sub);
		if (!fs.existsSync(from)) {
			continue;
		}
		for (const name of fs.readdirSync(from).sort()) {
			const hash = entryHash(name);
			if (hash !== null) {
				out.push({rel: path.join(sub, name), hash, pkg: null});
				continue;
			}
			const pkgDir = path.join(from, name);
			if (sub !== 'build' || !fs.statSync(pkgDir).isDirectory()) {
				continue;
			}
			for (const unit of fs.readdirSync(pkgDir).sort()) {
				if (UNIT_DIR.test(unit)) {
					out.push({rel: path.join(sub, name, unit), hash: unit, pkg: name});
				}
			}
		}
	}
	return out;
}

/** The fingerprint dir of an entry, or null for a flat entry that is not one. */
function fingerprintOf(entry: Entry): string | null {
	if (entry.pkg !== null) {
		return path.join(entry.rel, 'fingerprint');
	}
	return entry.rel.startsWith(`.fingerprint${path.sep}`) ? entry.rel : null;
}

/**
 * The unit hash an artifact path carries. The flat layout names it in the file: `deps/<name>-<hash>`,
 * `build/<package>-<hash>`. The per-unit layout puts each unit in `build/<package>/<hash>/`.
 */
export function artifactHash(file: string): string | null {
	for (const pattern of [/\/(?:deps|build)\/[^/]*-([0-9a-f]{16})(?:\.|\/|$)/, /\/(?:deps|build)\/[^/]+\/([0-9a-f]{16})(?:\/|$)/]) {
		const match = pattern.exec(file);
		if (match !== null) {
			return match[1];
		}
	}
	return null;
}

/** One entry under a profile dir that carries a unit's hash: where it sits, the hash, and the package it belongs to. */
export interface UnitEntry {
	/** Path relative to the profile dir. */
	rel: string;
	hash: string;
	/** The entry's own name in the flat layout, the package dir's name in the per-unit one. */
	owner: string;
}

/** The hashed entries of a profile dir, in either layout cargo has written: flat `deps`/`build`/`.fingerprint`, or `build/<package>/<hash>/`. */
export function unitEntries(dir: string): UnitEntry[] {
	const entries: UnitEntry[] = [];
	for (const sub of SUBDIRS) {
		const from = path.join(dir, sub);
		if (!fs.existsSync(from)) {
			continue;
		}
		for (const name of fs.readdirSync(from)) {
			const rel = path.join(sub, name);
			const hash = entryHash(name);
			if (hash !== null) {
				entries.push({rel, hash, owner: name});
				continue;
			}
			const nested = path.join(from, name);
			if (!fs.existsSync(nested) || !fs.statSync(nested).isDirectory()) {
				continue;
			}
			for (const inner of fs.readdirSync(nested)) {
				const innerHash = entryHash(inner);
				if (innerHash !== null) {
					entries.push({rel: path.join(rel, inner), hash: innerHash, owner: name});
				}
			}
		}
	}
	return entries;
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
		if (entry === name) {
			return true;
		}
		for (const stem of [`${name}-`, `${under}-`, `lib${under}-`]) {
			if (entry.startsWith(stem) && /^[0-9a-f]{16}(\.[^/]*)?$/.test(entry.slice(stem.length))) {
				return true;
			}
		}
	}
	return false;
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
		// A path package is built from this checkout. Every other source, an alternative registry's `sparse+` included, is restorable.
		const isWorkspace = String(msg.package_id).startsWith('path+');
		if (msg.reason === 'compiler-artifact' && msg.fresh === false) {
			units.compiled.push(String(msg.package_id));
		}
		for (const file of files) {
<<<<<<< HEAD
			const hash = fileHash(file);
=======
			const hash = artifactHash(file);
>>>>>>> c63e38fae234f995b67531a642810859bb6f1fbc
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

/**
 * Leaves only this build's registry units in a profile dir. Workspace units move to `stash`,
 * because the next step needs them. An entry no unit claims is left from an older dependency set.
 */
export function sortOut(dir: string, units: Units, stash: string): SortResult {
	const result: SortResult = {stashed: 0, removed: 0};
	if (units.workspace.size + units.registry.size === 0) {
		throw new Error('cargo reported no unit, so every entry would read as stale');
	}
<<<<<<< HEAD
	const pkgs = new Set<string>();
=======
>>>>>>> c63e38fae234f995b67531a642810859bb6f1fbc
	for (const entry of unitEntries(dir)) {
		if (units.registry.has(entry.hash)) {
			continue;
		}
		const from = path.join(dir, entry.rel);
<<<<<<< HEAD
		const member = entry.pkg === null ? isMemberEntry(path.basename(entry.rel), units.members) : units.members.includes(entry.pkg);
		if (units.workspace.has(entry.hash) || member) {
=======
		if (units.workspace.has(entry.hash) || isMemberEntry(entry.owner, units.members)) {
>>>>>>> c63e38fae234f995b67531a642810859bb6f1fbc
			const to = path.join(stash, entry.rel);
			fs.mkdirSync(path.dirname(to), {recursive: true});
			fs.renameSync(from, to);
			result.stashed++;
		} else {
			fs.rmSync(from, {recursive: true, force: true});
			result.removed++;
<<<<<<< HEAD
		}
		if (entry.pkg !== null) {
			pkgs.add(path.join(dir, 'build', entry.pkg));
		}
	}
	// A package dir with no unit left would ride the entry as an empty dir.
	for (const pkg of pkgs) {
		if (fs.readdirSync(pkg).length === 0) {
			fs.rmdirSync(pkg);
=======
>>>>>>> c63e38fae234f995b67531a642810859bb6f1fbc
		}
	}
	return result;
}

/** Moves stashed entries back, keeping each one's place and mtimes, which is what cargo reads as fresh. */
export function putBack(stash: string, dir: string): number {
	let moved = 0;
	if (!fs.existsSync(stash)) {
		return moved;
	}
	for (const entry of unitEntries(stash)) {
		const dest = path.join(dir, entry.rel);
		if (fs.existsSync(dest)) {
			throw new Error(`${dest} already exists, so the stash cannot go back`);
		}
		fs.mkdirSync(path.dirname(dest), {recursive: true});
		fs.renameSync(path.join(stash, entry.rel), dest);
		moved++;
	}
	fs.rmSync(stash, {recursive: true, force: true});
	return moved;
}

/** Registry units whose fingerprint changed after `sinceMs`, which on an exact hit means the key missed an input. */
export function compiledSince(dirs: string[], units: Units, sinceMs: number): string[] {
	const compiled = new Set<string>();
	for (const dir of dirs) {
		for (const entry of unitEntries(dir)) {
<<<<<<< HEAD
			const fingerprint = fingerprintOf(entry);
			if (fingerprint === null || !units.registry.has(entry.hash)) {
				continue;
			}
			const unitDir = path.join(dir, fingerprint);
			if (!fs.existsSync(unitDir)) {
				continue;
			}
			const newer = fs.readdirSync(unitDir).some((file) => fs.statSync(path.join(unitDir, file)).mtimeMs > sinceMs);
=======
			if (!units.registry.has(entry.hash)) {
				continue;
			}
			const unitDir = path.join(dir, entry.rel);
			const fingerprints = entry.rel.startsWith(`.fingerprint${path.sep}`) ? unitDir : path.join(unitDir, 'fingerprint');
			if (!fs.existsSync(fingerprints) || !fs.statSync(fingerprints).isDirectory()) {
				continue;
			}
			const newer = fs.readdirSync(fingerprints).some((file) => fs.statSync(path.join(fingerprints, file)).mtimeMs > sinceMs);
>>>>>>> c63e38fae234f995b67531a642810859bb6f1fbc
			if (newer) {
				compiled.add(units.names.get(entry.hash) ?? entry.rel);
			}
		}
	}
	return [...compiled].sort();
}
