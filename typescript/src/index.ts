// index.ts holds the index code.

import * as core from '@actions/core';
import * as github from '@actions/github';
import * as exec from '@actions/exec';
import * as io from '@actions/io';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as child_process from 'child_process';
import * as util from 'util';
import { createRequire } from 'module';
import * as ts from 'typescript';
import * as yaml from 'yaml';
import { MAIN_FN, transformScript } from './transform';
import { highlightSource } from './highlight';
import { CommentBlock, findCommentBlocks } from './comments';
import { unnamedStepMessage, unnamedSteps, WorkflowDoc } from './step-name';
import { actionsRoot, containerPath } from './container-path';
import { tscName } from './tsc-name';
import { installTsLoader } from './ts-loader';

type ShellArg = string | number | boolean | null | undefined | string[];

/** A captured output stream: a `String` object that also carries a `.json()` helper. */
// eslint-disable-next-line local/no-callable-primitive-intersection
type OutputStream = string & { json<T = unknown>(): T };

// eslint-disable-next-line @typescript-eslint/no-wrapper-object-types
function streamJson<T = unknown>(this: String): T {
	return JSON.parse(this.toString()) as T;
}

/** Box a captured stream string and attach the `.json()` helper. */
function makeStream(value: string): OutputStream {
	// eslint-disable-next-line no-new-wrappers -- known: $ output is a boxed branded-primitive (the documented TS footgun).
	return Object.assign(new String(value), { json: streamJson }) as unknown as OutputStream;
}

/** Remove a single trailing newline (`\n` or `\r\n`) — shell `$(...)`-style. */
function trimTrailingNewline(s: string): string {
	return s.replace(/\r?\n$/, '');
}

/**
 * Result of awaiting a `$` command: the captured streams plus the exit code.
 * `toString()` returns stdout (trailing newline trimmed) so a command's output
 * can be string-coerced inline, while `stdout`/`stderr` are the raw streams,
 * each carrying a `.json()` helper.
 */
class ProcessOutput {
	readonly stdout: OutputStream;
	readonly stderr: OutputStream;
	readonly exitCode: number;

	constructor(out: exec.ExecOutput) {
		this.stdout = makeStream(out.stdout);
		this.stderr = makeStream(out.stderr);
		this.exitCode = out.exitCode;
	}

	/** stdout with a single trailing newline (`\n` or `\r\n`) removed. */
	toString(): string {
		return trimTrailingNewline(this.stdout);
	}
}

/**
 * Thrown when a `$` command exits non-zero (unless `.nothrow()` was chained).
 * Carries the captured `stdout`/`stderr`/`exitCode` so a `catch` can inspect
 * the failure without re-running the command.
 */
class ProcessError extends Error {
	readonly stdout: OutputStream;
	readonly stderr: OutputStream;
	readonly exitCode: number;

	constructor(command: string, output: ProcessOutput) {
		const detail = output.stderr.trim();
		super(`\`$\` command failed with exit code ${output.exitCode}: ${command}${detail ? `\n${detail}` : ''}`);
		this.name = 'ProcessError';
		this.stdout = output.stdout;
		this.stderr = output.stderr;
		this.exitCode = output.exitCode;
	}
}

/**
 * Lazy accessor for one stream of a `$` command that has not run yet — the
 * value of the builder's `.stdout` / `.stderr` getters. Awaiting it runs the
 * command and resolves to that stream (an `OutputStream`); `.json()` / `.text()`
 * are paren-free terminals. This is what makes `await $`cmd`.stdout.json()` work
 * without the `(await ...)` wrapper (`await` binds looser than `.`).
 */
class StreamPromise implements PromiseLike<OutputStream> {
	constructor(
		private readonly run: () => Promise<ProcessOutput>,
		private readonly pick: (o: ProcessOutput) => OutputStream,
	) {}

	private resolve(): Promise<OutputStream> {
		return this.run().then(this.pick);
	}

	then<T = OutputStream, R = never>(
		onfulfilled?: ((v: OutputStream) => T | PromiseLike<T>) | null,
		onrejected?: ((e: unknown) => R | PromiseLike<R>) | null,
	): Promise<T | R> {
		return this.resolve().then(onfulfilled, onrejected);
	}

	/** Run the command and resolve to this stream parsed as JSON. */
	json<T = unknown>(): Promise<T> {
		return this.resolve().then((s) => s.json<T>());
	}

	/** Run the command and resolve to this stream with a trailing newline trimmed. */
	text(): Promise<string> {
		return this.resolve().then(trimTrailingNewline);
	}
}

class ExecBuilder implements PromiseLike<ProcessOutput> {
	private cmd: string;
	private args: string[];
	private opts: exec.ExecOptions;
	private throwOnNonZero: boolean;

	constructor(cmd: string, args: string[], opts: exec.ExecOptions = {}, throwOnNonZero = true) {
		this.cmd = cmd;
		this.args = args;
		this.opts = opts;
		this.throwOnNonZero = throwOnNonZero;
	}

	private with(patch: Partial<exec.ExecOptions>, throwOnNonZero = this.throwOnNonZero): ExecBuilder {
		return new ExecBuilder(this.cmd, this.args, { ...this.opts, ...patch }, throwOnNonZero);
	}

	/** Pipe data to the command's stdin. */
	input(data: Buffer | string): ExecBuilder {
		return this.with({ input: Buffer.isBuffer(data) ? data : Buffer.from(data) });
	}

	/** Set the working directory. */
	cwd(dir: string): ExecBuilder {
		return this.with({ cwd: dir });
	}

	/** Suppress streaming stdout/stderr to the live log (still captured). */
	silent(): ExecBuilder {
		return this.with({ silent: true });
	}

	/** Merge/override environment variables for this command. @actions/exec
	 * *replaces* the environment when `env` is set. */
	env(vars: Record<string, string>): ExecBuilder {
		const base = this.opts.env ?? (process.env as Record<string, string>);
		return this.with({ env: { ...base, ...vars } });
	}

	/** Resolve even on a non-zero exit; read `exitCode` instead of catching. */
	nothrow(): ExecBuilder {
		return this.with({}, false);
	}

	/** Lazy stdout accessor. Awaitable on its own (`await $`cmd`.stdout`) and the
	 * reason `await $`cmd`.stdout.json()` works paren-free. */
	get stdout(): StreamPromise {
		return new StreamPromise(() => this.run(), (o) => o.stdout);
	}

	/** Lazy stderr accessor — `await $`cmd`.stderr` / `.stderr.json()`. */
	get stderr(): StreamPromise {
		return new StreamPromise(() => this.run(), (o) => o.stderr);
	}

	/** Run the command and resolve to its stdout parsed as JSON. */
	json<T = unknown>(): Promise<T> {
		return this.stdout.json<T>();
	}

	/** Run the command and resolve to its stdout as a string with a single
	 * trailing newline trimmed (like `toString()`). */
	text(): Promise<string> {
		return this.stdout.text();
	}

	private async run(): Promise<ProcessOutput> {
		// Always capture and never let getExecOutput throw on a non-zero exit (ignoreReturnCode), so stdout/stderr survive a failure.
		const raw = await exec.getExecOutput(this.cmd, this.args, { ...this.opts, ignoreReturnCode: true });
		const output = new ProcessOutput(raw);
		if (this.throwOnNonZero && raw.exitCode !== 0) {
			throw new ProcessError([this.cmd, ...this.args].join(' '), output);
		}
		return output;
	}

	then<T = ProcessOutput, R = never>(
		onfulfilled?: ((v: ProcessOutput) => T | PromiseLike<T>) | null,
		onrejected?: ((e: unknown) => R | PromiseLike<R>) | null,
	): Promise<T | R> {
		return this.run().then(onfulfilled, onrejected);
	}
}

function $(strings: TemplateStringsArray, ...values: ShellArg[]): ExecBuilder {
	const args: string[] = [];
	for (let i = 0; i < strings.length; i++) {
		for (const token of strings[i].split(/\s+/)) {
			if (token) args.push(token);
		}
		if (i < values.length) {
			const val = values[i];
			if (val === null || val === undefined || val === false || val === '') continue;
			if (val === true) continue;
			if (Array.isArray(val)) {
				for (const v of val) { if (v) args.push(v); }
			} else {
				args.push(String(val));
			}
		}
	}
	if (args.length === 0) throw new Error('$`...` template produced no arguments');
	const [cmd, ...cmdArgs] = args;
	return new ExecBuilder(cmd, cmdArgs);
}

// dist/ layout produced by ` build`: dist/index.js (bundled action) dist/lib.es*.d.ts (TypeScript standard libs).
const DIST_DIR = __dirname;
const TYPES_DIR = path.join(DIST_DIR, 'types');
// A host path from ${{ github.action_path }} resolves to the `_actions` tree this action runs from.
const ACTIONS_ROOT = actionsRoot(DIST_DIR);
const toContainer = (p: string): string => containerPath(p, ACTIONS_ROOT, fs.existsSync);
// The ambient declarations for the injected helpers are served to tsc as their own in-memory global script file.
const GLOBALS_VIRTUAL_FILE = path.join(TYPES_DIR, '__globals.d.ts');

const GLOBALS_DTS = fs.readFileSync(path.join(DIST_DIR, 'globals.d.ts'), 'utf-8');

interface WorkflowContexts {
	github: unknown;
	env: unknown;
	runner: unknown;
	job: unknown;
	steps: unknown;
	needs: unknown;
	vars: unknown;
	secrets: unknown;
	inputs: unknown;
	strategy: unknown;
	matrix: unknown;
}

// Returns parsed JSON, or undefined if the input was unset / blank.
function maybeParseJson(name: string): unknown {
	const raw = core.getInput(name);
	if (!raw || !raw.trim()) return undefined;
	try {
		return JSON.parse(raw);
	} catch (e) {
		throw new Error(`Input '${name}' is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
	}
}

// Like maybeParseJson, but defaults to {} when unset.
function parseOptionalContext(name: string): unknown {
	return maybeParseJson(name) ?? {};
}

function deriveGithubContext(): Record<string, unknown> {
	const eventPath = process.env.GITHUB_EVENT_PATH;
	let event: unknown = {};
	if (eventPath) {
		try {
			event = JSON.parse(fs.readFileSync(eventPath, 'utf-8'));
		} catch {
		}
	}
	// Mirror the shape of the workflow `github` context. Numeric fields are
	// left as the strings the runner provides — converting silently could
	// surprise a script comparing against ${{ github.run_id }} substitutions.
	return {
		event,
		event_name: process.env.GITHUB_EVENT_NAME,
		event_path: eventPath,
		actor: process.env.GITHUB_ACTOR,
		actor_id: process.env.GITHUB_ACTOR_ID,
		triggering_actor: process.env.GITHUB_TRIGGERING_ACTOR,
		repository: process.env.GITHUB_REPOSITORY,
		repository_id: process.env.GITHUB_REPOSITORY_ID,
		repository_owner: process.env.GITHUB_REPOSITORY_OWNER,
		repository_owner_id: process.env.GITHUB_REPOSITORY_OWNER_ID,
		run_id: process.env.GITHUB_RUN_ID,
		run_number: process.env.GITHUB_RUN_NUMBER,
		run_attempt: process.env.GITHUB_RUN_ATTEMPT,
		retention_days: process.env.GITHUB_RETENTION_DAYS,
		workflow: process.env.GITHUB_WORKFLOW,
		workflow_ref: process.env.GITHUB_WORKFLOW_REF,
		workflow_sha: process.env.GITHUB_WORKFLOW_SHA,
		job: process.env.GITHUB_JOB,
		job_workflow_sha: process.env.GITHUB_JOB_WORKFLOW_SHA,
		sha: process.env.GITHUB_SHA,
		ref: process.env.GITHUB_REF,
		ref_name: process.env.GITHUB_REF_NAME,
		ref_type: process.env.GITHUB_REF_TYPE,
		ref_protected: process.env.GITHUB_REF_PROTECTED,
		head_ref: process.env.GITHUB_HEAD_REF,
		base_ref: process.env.GITHUB_BASE_REF,
		workspace: process.env.GITHUB_WORKSPACE,
		api_url: process.env.GITHUB_API_URL,
		server_url: process.env.GITHUB_SERVER_URL,
		graphql_url: process.env.GITHUB_GRAPHQL_URL,
		action: process.env.GITHUB_ACTION,
		action_path: process.env.GITHUB_ACTION_PATH,
		action_ref: process.env.GITHUB_ACTION_REF,
		action_repository: process.env.GITHUB_ACTION_REPOSITORY,
		action_status: process.env.GITHUB_ACTION_STATUS,
		secret_source: process.env.GITHUB_SECRET_SOURCE,
		token: process.env.GITHUB_TOKEN,
		path: process.env.GITHUB_PATH,
		env: process.env.GITHUB_ENV,
		output: process.env.GITHUB_OUTPUT,
		state: process.env.GITHUB_STATE,
		step_summary: process.env.GITHUB_STEP_SUMMARY,
	};
}

function deriveRunnerContext(): Record<string, unknown> {
	return {
		os: process.env.RUNNER_OS,
		arch: process.env.RUNNER_ARCH,
		name: process.env.RUNNER_NAME,
		environment: process.env.RUNNER_ENVIRONMENT,
		temp: process.env.RUNNER_TEMP,
		tool_cache: process.env.RUNNER_TOOL_CACHE,
		debug: process.env.RUNNER_DEBUG,
	};
}

function deriveJobContext(): Record<string, unknown> {
	// `job.container` and `job.services` are only available via the runner's
	// expression substitution, never to the action process.
	return {
		status: process.env.GITHUB_ACTION_STATUS ?? 'success',
	};
}

function readContexts(): WorkflowContexts {
	return {
		// Auto-derived from env vars and the event-payload file.
		github: maybeParseJson('github') ?? deriveGithubContext(),
		runner: maybeParseJson('runner') ?? deriveRunnerContext(),
		job: maybeParseJson('job') ?? deriveJobContext(),
		// Workflow `env:` context: GitHub doesn't distinguish those vars from system env in the action's process.
		env: maybeParseJson('env') ?? { ...process.env },
		// The runner never exposes these contexts to action processes — they only exist as workflow-expression substitutions. Default to {}.
		steps: parseOptionalContext('steps'),
		needs: parseOptionalContext('needs'),
		vars: parseOptionalContext('vars'),
		secrets: parseOptionalContext('secrets'),
		inputs: parseOptionalContext('inputs'),
		strategy: parseOptionalContext('strategy'),
		matrix: parseOptionalContext('matrix'),
	};
}

// lib.dom is opt-in per step. It declares hundreds of browser globals whose
// names collide with ordinary identifiers. A script that does not touch the
// DOM type-checks more strictly without it.
function domEnabled(): boolean {
	const raw = core.getInput('dom').trim().toLowerCase();
	if (raw === '' || raw === 'false') return false;
	if (raw === 'true') return true;
	throw new Error(`Input 'dom' must be 'true' or 'false', got '${core.getInput('dom')}'.`);
}

function libFiles(): string[] {
	const libs = ['lib.es2022.d.ts'];
	if (domEnabled()) libs.push('lib.dom.d.ts', 'lib.dom.iterable.d.ts');
	return libs;
}

function baseCompilerOptions(): ts.CompilerOptions {
	return {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ES2022,
		moduleResolution: ts.ModuleResolutionKind.Node10,
		strict: true,
		esModuleInterop: true,
		skipLibCheck: true,
		forceConsistentCasingInFileNames: true,
		resolveJsonModule: true,
		allowSyntheticDefaultImports: true,
		lib: libFiles(),
		types: ['node'],
		typeRoots: [path.join(TYPES_DIR, 'node_modules', '@types')],
		baseUrl: TYPES_DIR,
		// A `file:` script sits outside TYPES_DIR, so a bare import does not reach the staged types by walking up from it.
		paths: { '*': ['node_modules/*'] },
	};
}

// GitHub evaluates every ${{ ... }} expression into the script text before
// this action runs.
const SUBSTITUTION_UNSOUND_CODES = new Set([
	2367, // This comparison appears to be unintentional because the types X and Y have no overlap.
]);

// A source file the script owns: the entry and every local module it imports, never a declaration or a package.
function isScriptSource(sf: ts.SourceFile): boolean {
	return !sf.isDeclarationFile && !sf.fileName.split(/[\\/]/).includes('node_modules');
}

function typeCheck(source: string, entryFile: string): readonly ts.Diagnostic[] {
	// Node runs a .ts module only by its full name, so a script and the modules it imports name each other with the extension.
	const opts: ts.CompilerOptions = { ...baseCompilerOptions(), noEmit: true, allowImportingTsExtensions: true };

	const sources = new Map<string, string>([
		[tscName(entryFile), source],
		[tscName(GLOBALS_VIRTUAL_FILE), GLOBALS_DTS],
	]);
	const host = ts.createCompilerHost(opts);
	const originalReadFile = host.readFile.bind(host);
	const originalFileExists = host.fileExists.bind(host);
	const originalGetSourceFile = host.getSourceFile.bind(host);
	const originalDirectoryExists = host.directoryExists?.bind(host);

	host.readFile = (fileName) => sources.get(tscName(fileName)) ?? originalReadFile(toContainer(fileName));
	host.fileExists = (fileName) => sources.has(tscName(fileName)) || originalFileExists(toContainer(fileName));
	if (originalDirectoryExists) host.directoryExists = (dir) => originalDirectoryExists(toContainer(dir));
	host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
		const synthetic = sources.get(tscName(fileName));
		if (synthetic !== undefined) {
			return ts.createSourceFile(fileName, synthetic, languageVersion, true);
		}
		const mapped = toContainer(fileName);
		if (mapped !== fileName) {
			const text = originalReadFile(mapped);
			return text === undefined ? undefined : ts.createSourceFile(fileName, text, languageVersion);
		}
		return originalGetSourceFile(fileName, languageVersion, onError, shouldCreate);
	};

	const program = ts.createProgram({
		rootNames: [entryFile, GLOBALS_VIRTUAL_FILE],
		options: opts,
		host,
	});

	// Syntactic/semantic diagnostics are scoped to the script's own files.
	const scriptFiles = program.getSourceFiles().filter(isScriptSource);
	return [
		...scriptFiles.flatMap((sf) => program.getSyntacticDiagnostics(sf)),
		...scriptFiles.flatMap((sf) => program.getSemanticDiagnostics(sf)),
		...program.getGlobalDiagnostics(),
	].filter((d) => !SUBSTITUTION_UNSOUND_CODES.has(d.code));
}

// Maps an emitted (transformed) 0-based line back to a 1-based user-script
// line.
function toUserLine(lineMap: number[], outLine: number): number {
	for (let i = Math.min(outLine, lineMap.length - 1); i >= 0; i--) {
		if (lineMap[i] >= 0) return lineMap[i] + 1;
	}
	return 1;
}

function formatDiagnostic(d: ts.Diagnostic, label: string, lineMap: number[], entryFile: string): string {
	const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
	if (d.file && d.start !== undefined) {
		const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
		if (tscName(d.file.fileName) !== tscName(entryFile)) {
			// A module the entry imports is checked as written, so its lines need no mapping.
			return `${path.relative(path.dirname(entryFile), d.file.fileName)}:${line + 1}:${character + 1}: error TS${d.code}: ${message}`;
		}
		return `${label}:${toUserLine(lineMap, line)}:${character + 1}: error TS${d.code}: ${message}`;
	}
	return `error TS${d.code}: ${message}`;
}

// Keep the sentence naming the real limit.
function formatCommentBlock(b: CommentBlock, label: string): string {
	const count = b.endLine - b.startLine + 1;
	return `${label}:${b.startLine}:1: error: ${count} consecutive \`//\` comment lines (${b.startLine}-${b.endLine}). The limit is ONE: any two adjacent \`//\` lines fail, so shortening the block does not help. Stacked line comments are prose, not code — say it in a single line, or delete it.`;
}

function transpile(source: string, fileName: string): string {
	const result = ts.transpileModule(source, {
		compilerOptions: {
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.CommonJS,
			esModuleInterop: true,
			allowSyntheticDefaultImports: true,
		},
		fileName,
		reportDiagnostics: false,
	});
	return result.outputText;
}

async function execute(transpiledJs: string, ctx: WorkflowContexts, scriptFilename: string, githubToken: string): Promise<unknown> {
	// The pre-authenticated `octokit` instance is built lazily from the `github-token` action input (default ${{ github.token }}).
	let _preAuth: ReturnType<typeof github.getOctokit> | null = null;
	const octokitProxy = new Proxy(
		function deprecatedOctokit(token: string, options?: Parameters<typeof github.getOctokit>[1]) {
			core.warning('octokit(token) is deprecated; use the pre-authenticated octokit instance directly, or getOctokit(token) for a custom token');
			return github.getOctokit(token, options);
		},
		{
			get(_target, prop) {
				if (!_preAuth) _preAuth = github.getOctokit(githubToken);
				return Reflect.get(_preAuth, prop);
			},
		}
	);
	Object.assign(globalThis, {
		$, core, exec, io,
		octokit: octokitProxy,
		getOctokit: github.getOctokit,
		context: github.context,
		github: ctx.github, env: ctx.env, runner: ctx.runner,
		job: ctx.job, steps: ctx.steps, needs: ctx.needs,
		vars: ctx.vars, secrets: ctx.secrets, inputs: ctx.inputs,
		strategy: ctx.strategy, matrix: ctx.matrix,
		fs, path, os, child_process, util,
	});

	// yaml is bundled here, so a script gets it on every runner. Shelling out to
	// yq instead fails on Windows, which has no yq on PATH.
	const actionModules: Record<string, unknown> = {
		'@actions/core': core,
		'@actions/github': github,
		'@actions/exec': exec,
		'@actions/io': io,
		yaml,
	};

	const NodeModule = require('module');
	const origResolve = NodeModule._resolveFilename;
	const workspaceDir = process.env.GITHUB_WORKSPACE;

	// require.resolve() goes through this same hook, so a request nothing can
	// resolve used to re-enter the fallback until the stack overflowed. the
	// resolver is restored across the call, which turns that into the ordinary
	// "Cannot find module" the caller needs to read.
	const patched = function (this: unknown, request: string, parent: unknown, isMain: boolean, options: unknown) {
		if (request in actionModules) return request;
		if (path.isAbsolute(request)) request = toContainer(request);
		try {
			return origResolve.call(this, request, parent, isMain, options);
		} catch (e) {
			if (!workspaceDir) throw e;
			NodeModule._resolveFilename = origResolve;
			try {
				return createRequire(path.join(workspaceDir, 'noop.js')).resolve(request);
			} finally {
				NodeModule._resolveFilename = patched;
			}
		}
	};
	NodeModule._resolveFilename = patched;

	for (const [name, mod] of Object.entries(actionModules)) {
		// A cache entry the loader only ever reads `exports` off.
		require.cache[name] = {
			id: name, filename: name, loaded: true, exports: mod,
			parent: null, children: [], paths: [],
		} as unknown as NodeJS.Module;
	}

	const scriptRequire = createRequire(scriptFilename);
	const uninstallTsLoader = installTsLoader(transpile);

	try {
		const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
		const fn = new AsyncFunction('require', 'exports', 'module', '__filename', '__dirname', transpiledJs);
		const mod = { exports: {} as Record<string, unknown> };
		// Running the transpiled module executes the hoisted module-scope statements (imports become require() calls, export initializers run).
		await fn(scriptRequire, mod.exports, mod, scriptFilename, path.dirname(scriptFilename));
		const main = mod.exports[MAIN_FN];
		if (typeof main !== 'function') {
			return undefined;
		}
		return await (main as () => Promise<unknown>)();
	} finally {
		uninstallTsLoader();
		NodeModule._resolveFilename = origResolve;
		for (const name of Object.keys(actionModules)) delete require.cache[name];
	}
}

// `entry` is the path the script is checked and run as. Its relative imports resolve from that path's directory: a `file:` script's own path, an inline script beside the calling action's files.
function readUserScript(): { script: string; label: string; entry: string; inline: boolean } {
	const inline = core.getInput('script');
	const file = core.getInput('file');

	if (inline && file) {
		throw new Error("Inputs 'script' and 'file' are mutually exclusive — provide one or the other.");
	}
	if (!inline && !file) {
		throw new Error("Either 'script' or 'file' must be provided.");
	}

	if (file) {
		const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
		const resolved = toContainer(path.resolve(workspace, file));
		if (!fs.existsSync(resolved)) {
			throw new Error(`File not found: ${resolved}`);
		}
		return { script: fs.readFileSync(resolved, 'utf-8'), label: file, entry: resolved, inline: false };
	}

	// An inline script is checked and run at a synthetic path in the calling
	// action's directory, which the runner names in GITHUB_ACTION_PATH.
	const base = process.env.GITHUB_ACTION_PATH
		? toContainer(process.env.GITHUB_ACTION_PATH)
		: process.env.GITHUB_WORKSPACE ?? process.cwd();
	return { script: inline, label: 'script', entry: path.join(base, `.user-script-${process.pid}-${Date.now()}.ts`), inline: true };
}

// Reads the running workflow to find this step and check it carries a `name:`.
// A step reached through a composite action is not in that file. Neither is
// anything outside a workflow run, so both cases return no findings.
async function unnamedStepPositions(): Promise<{workflow: string; job: string; positions: number[]}> {
	const ref = process.env.GITHUB_WORKFLOW_REF;
	const job = process.env.GITHUB_JOB;
	const workspace = process.env.GITHUB_WORKSPACE;
	const none = {workflow: '', job: job ?? '', positions: []};
	if (!ref || !job || !workspace) return none;

	const workflow = ref.split('@')[0].split('/').slice(2).join('/');
	const file = path.join(workspace, workflow);
	if (!workflow || !fs.existsSync(file)) return none;

	const doc = yaml.parse(fs.readFileSync(file, 'utf-8')) as WorkflowDoc;
	return {workflow, job, positions: unnamedSteps(doc, job)};
}

async function run(): Promise<void> {
	const { script: userScript, label, entry, inline } = readUserScript();
	const checkedFile = entry;

	// Everything up to execution shares one group: the source echo plus a line each from the type-check and the transpile.
	core.startGroup('Compiling script');
	core.info(highlightSource(trimTrailingNewline(userScript)));

	const commentBlocks = inline ? findCommentBlocks(userScript) : [];
	for (const b of commentBlocks) {
		core.error(formatCommentBlock(b, label));
	}

	// Deferred with the comment gate, for the same reason: the script still runs.
	const unnamed = await unnamedStepPositions();
	if (unnamed.positions.length > 0) {
		core.error(unnamedStepMessage(unnamed.workflow, unnamed.job, unnamed.positions));
	}

	const { text: source, lineMap } = transformScript(userScript);
	const diagnostics = typeCheck(source, checkedFile);
	if (diagnostics.length > 0) {
		for (const d of diagnostics) {
			core.error(formatDiagnostic(d, label, lineMap, checkedFile));
		}
		core.endGroup();
		core.setFailed(`TypeScript validation failed with ${diagnostics.length} error(s).`);
		return;
	}
	core.info('Type-check passed.');

	const js = transpile(source, checkedFile);
	core.info(`Transpiled output: ${js.length} bytes`);
	core.endGroup();

	const ctx = readContexts();
	// Token for the injected `octokit` (and the default getOctokit() token).
	const githubToken = core.getInput('github-token');

	core.startGroup('Executing script');
	const result = await execute(js, ctx, entry, githubToken);
	core.endGroup();

	if (result !== undefined) {
		core.setOutput('result', JSON.stringify(result));
	}

	// The step ran to completion; a comment-block violation only fails it now,
	// after the type-check and execution results are already visible.
	if (commentBlocks.length > 0) {
		core.setFailed(`Comment check failed: ${commentBlocks.length} block(s) of consecutive \`//\` comment lines.`);
	}
	if (unnamed.positions.length > 0) {
		core.setFailed(`Step name check failed: ${unnamed.positions.length} typescript step(s) in job '${unnamed.job}' carry no \`name:\`.`);
	}
}

run().catch((err) => {
	core.setFailed(err instanceof Error ? (err.stack ?? err.message) : String(err));
});
