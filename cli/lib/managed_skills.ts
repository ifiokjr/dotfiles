import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { copyDir, exists, walkFiles } from "./fs.ts";
import { runProcess } from "./process.ts";

/**
 * Network ceilings for managed skill syncs. Metadata requests can hang on a
 * dead connection and an archive can stall mid-download; without a deadline
 * either one wedges the rebuild's update phase forever.
 */
export const MANAGED_SKILL_METADATA_TIMEOUT_MS = 30_000;
export const MANAGED_SKILL_ARCHIVE_TIMEOUT_MS = 120_000;
export const MANAGED_SKILL_CREDENTIAL_TIMEOUT_MS = 10_000;

export interface ManagedSkillSpec {
	name: string;
	sourcePath: string;
}

export interface ManagedSkillSource {
	/**
	 * Where to track the source. "branch" (the default) follows the head of
	 * `ref`; "release" follows the repository's latest full GitHub release,
	 * so skill content always matches a released package version; "npm"
	 * follows the npm dist-tag `ref` of the package named by `repository`,
	 * which reaches skills whose GitHub repository is private.
	 */
	channel?: "branch" | "release" | "npm";
	compatibilityRoots?: readonly string[];
	displayName: string;
	manifestFile: string;
	repository: string;
	ref: string;
	skills: readonly ManagedSkillSpec[];
	/**
	 * Directory inside the checkout that holds one skill per child directory.
	 *
	 * When set, a sync discovers the skills that directory actually contains
	 * instead of trusting the static `skills` list, so the collection mirrors
	 * upstream: skills added there are picked up by the next `dot rebuild
	 * --update` and skills removed there are dropped. The static list remains
	 * the seed for a checkout that has never synced; after a successful sync
	 * the manifest is authoritative, and this source's `skills` is updated in
	 * place so conflict checks and deployment verification in the same process
	 * cover the discovered set.
	 */
	skillsDirectory?: string;
	tempPrefix: string;
	transactionLabel: string;
	userAgent: string;
}

interface ManagedSkillManifest {
	repository: string;
	ref: string;
	resolvedSha: string;
	skills: readonly string[];
	version: 1;
}

interface ResolvedSource {
	archive: SourceArchive;
	ref: string;
	sha: string;
}

/** The gzipped tarball holding a resolved source. */
interface SourceArchive {
	/** Subresource Integrity string the download must match, when known. */
	integrity?: string;
	/**
	 * Leading directories to drop on extraction. GitHub wraps a checkout in a
	 * `<repo>-<sha>/` directory with no meaning; an npm tarball's `package/`
	 * root is kept, so npm skill paths read as they do in the tarball.
	 */
	stripComponents: 0 | 1;
	url: string;
}

interface StagedSkill {
	backup: string;
	hadOriginal: boolean;
	replacementPlaced: boolean;
	stage: string;
	target: string;
}

export interface ManagedSkillSyncResult {
	resolvedRef: string;
	resolvedSha: string;
	skillCount: number;
	/** Skill names the sync installed, sorted. */
	skills: readonly string[];
}

/**
 * Skills to leave alone because their collection is toggled off.
 *
 * A disabled skill stays in the repository but is stripped from the deployed
 * harness links, so verification must not expect it at the deployed path.
 */
export interface ManagedSkillOptions {
	skipSkills?: ReadonlySet<string>;
}

/** Find duplicate target names before two external sources can overwrite each other. */
export function findManagedSkillConflicts(
	sources: readonly ManagedSkillSource[],
): string[] {
	const owners = new Map<string, string>();
	const conflicts = new Set<string>();

	for (const source of sources) {
		for (const skill of source.skills) {
			const owner = owners.get(skill.name);

			if (owner && owner !== source.displayName) {
				conflicts.add(`${skill.name}: ${owner}, ${source.displayName}`);
				continue;
			}

			owners.set(skill.name, source.displayName);
		}
	}

	return [...conflicts].toSorted();
}

/**
 * Remove deployed links that point into the dotfiles checkout but no longer
 * resolve, and return their paths.
 *
 * Tuckr's linker is deliberately conservative: a destination that exists is
 * skipped and a dangling symlink only produces a failed symlink call, so
 * deployed state stops converging whenever the repository moves a managed
 * skill — the old per-file links dangle, and deployment verification reports
 * them "missing" on every run. Pruning the broken ones before
 * `tuckr set --only-files` runs lets that pass recreate them at the current
 * location; the same pass also cleans up links left dangling by a file a
 * source retired.
 *
 * A link is removed only when it is a symlink into this checkout's agents
 * group whose target is gone, so user-installed skills, real files, and
 * intact deployments are never touched.
 */
export async function repairAgentSkillDeployment(
	homeDir: string,
): Promise<string[]> {
	const pruned: string[] = [];

	for (const root of deployedSkillRoots(homeDir)) {
		if (!(await exists(root))) continue;
		await pruneDanglingLinksIn(root, pruned);
	}

	return pruned;
}

/** The harness skill roots tuckr populates for the agents group. */
function deployedSkillRoots(homeDir: string): string[] {
	return [
		resolve(homeDir, ".agents", "skills"),
		resolve(homeDir, ".pi", "agent", "skills"),
	];
}

/** True when a link target points into this checkout's agents group. */
function isCheckoutLinkTarget(target: string): boolean {
	return target.includes(`${sep}Configs${sep}agents${sep}`);
}

/** Recursively remove dangling links that point into this checkout. */
async function pruneDanglingLinksIn(dir: string, pruned: string[]) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = resolve(dir, entry.name);

		// Symlinks are checked before directories so symlinked directories are
		// never traversed.
		if (entry.isSymbolicLink()) {
			const target = await readlink(path);

			if (!isCheckoutLinkTarget(target)) continue;
			if (await linkResolves(path)) continue;

			await unlink(path);
			pruned.push(path);
			continue;
		}

		if (entry.isDirectory()) {
			await pruneDanglingLinksIn(path, pruned);
		}
	}
}

async function linkResolves(path: string): Promise<boolean> {
	try {
		await realpath(path);
		return true;
	} catch {
		return false;
	}
}

/** Confirm every managed source file resolves through the shared skill path. */
export async function verifyManagedSkillDeployment(
	source: ManagedSkillSource,
	dotfilesDir: string,
	homeDir: string,
	opts: ManagedSkillOptions = {},
): Promise<string[]> {
	const managedRoot = managedSkillRoot(dotfilesDir);
	const issues: string[] = [];
	const deploymentRoots = [
		{ label: "", path: resolve(homeDir, ".agents", "skills") },
		...(source.compatibilityRoots ?? []).map((root) => ({
			label: `${root}: `,
			path: resolve(homeDir, root),
		})),
	];

	for (const deploymentRoot of deploymentRoots) {
		for (const skill of source.skills) {
			// A disabled collection is deliberately not deployed, so its absence
			// from the harness roots is expected rather than a failure.
			if (opts.skipSkills?.has(skill.name)) continue;

			const sourceRoot = resolve(managedRoot, skill.name);
			const deployedSkillRoot = resolve(deploymentRoot.path, skill.name);

			for await (const entryPath of walkFiles(sourceRoot)) {
				const pathWithinSkill = relative(sourceRoot, entryPath);
				const deployedPath = resolve(deployedSkillRoot, pathWithinSkill);
				const issuePath =
					`${deploymentRoot.label}${skill.name}/${pathWithinSkill}`;

				if (!(await exists(deployedPath))) {
					issues.push(`${issuePath}: missing`);
					continue;
				}

				const [sourceRealPath, deployedRealPath] = await Promise.all([
					realpath(entryPath),
					realpath(deployedPath),
				]);

				if (sourceRealPath !== deployedRealPath) {
					issues.push(`${issuePath}: not dotfiles-managed`);
				}
			}
		}
	}

	return issues;
}

/** Fetch the latest selected skills and install them into the repository. */
export async function syncManagedSkills(
	source: ManagedSkillSource,
	dotfilesDir: string,
): Promise<ManagedSkillSyncResult> {
	const resolved = await resolveSource(source);
	const tempDir = await mkdtemp(join(tmpdir(), source.tempPrefix));
	const archivePath = join(tempDir, "source.tar.gz");
	const checkoutDir = join(tempDir, "checkout");

	try {
		await mkdir(checkoutDir, { recursive: true });
		await downloadArchive(source, resolved.archive, archivePath);
		await extractArchive(source, resolved.archive, archivePath, checkoutDir);

		const skills = source.skillsDirectory
			? await discoverSkills(source, checkoutDir, dotfilesDir)
			: source.skills;

		// Read before the install rewrites the manifest: the names it recorded
		// before this sync are what tells a discovery source which skills
		// upstream retired.
		const retired = source.skillsDirectory
			? await retiredSkillNames(source, dotfilesDir, skills)
			: [];

		await installManagedSkillsFromCheckout(
			{ ...source, skills },
			checkoutDir,
			dotfilesDir,
			resolved.sha,
			resolved.ref,
		);

		if (source.skillsDirectory) {
			const managedRoot = managedSkillRoot(dotfilesDir);

			for (const name of retired) {
				await removeManagedPath(managedRoot, resolve(managedRoot, name));
			}

			// Conflict checks and deployment verification read the source's skill
			// list, so point it at what upstream actually ships and they cover
			// skills upstream added since the static list was written.
			source.skills = skills;
		}

		return {
			resolvedRef: resolved.ref,
			resolvedSha: resolved.sha,
			skillCount: skills.length,
			skills: skills.map((skill) => skill.name),
		};
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

/**
 * Enumerate the skills a discovery source ships in its checkout.
 *
 * A child directory of `skillsDirectory` counts as a skill when it holds a
 * SKILL.md — the same rule the Claude deploy hook uses to skip non-skills —
 * so a stray assets directory upstream cannot fail every future update. The
 * names are sorted so the manifest stays stable across runs.
 *
 * The managed skills root is shared with locally authored skills and the
 * other collections, so a discovered name that collides with an existing
 * directory this source does not own fails loudly instead of replacing it.
 * Ownership is the union of the source's manifest and its static list: the
 * manifest covers skills upstream added since the static snapshot was
 * written, and the static list covers a checkout whose manifest is missing.
 */
async function discoverSkills(
	source: ManagedSkillSource,
	checkoutDir: string,
	dotfilesDir: string,
): Promise<readonly ManagedSkillSpec[]> {
	const root = resolve(checkoutDir, source.skillsDirectory!);

	if (!(await exists(root, { isDirectory: true }))) {
		throw new Error(
			`${source.displayName} checkout is missing its skills directory: ${source.skillsDirectory}`,
		);
	}

	const owned = new Set([
		...(await manifestSkillNames(source, dotfilesDir)),
		...source.skills.map((skill) => skill.name),
	]);
	const managedRoot = managedSkillRoot(dotfilesDir);
	const specs: ManagedSkillSpec[] = [];

	for (const entry of await readdir(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;

		const skillDir = resolve(root, entry.name);

		if (!(await exists(join(skillDir, "SKILL.md"), { isFile: true }))) {
			continue;
		}

		if (
			!owned.has(entry.name) && await exists(resolve(managedRoot, entry.name))
		) {
			throw new Error(
				`${source.displayName} ships a skill named ${entry.name}, but the managed skills root already holds a directory of that name this source does not own; resolve the collision before updating`,
			);
		}

		specs.push({
			name: entry.name,
			sourcePath: `${source.skillsDirectory}/${entry.name}`,
		});
	}

	if (specs.length === 0 && owned.size > 0) {
		throw new Error(
			`${source.displayName} sync found no skills under ${source.skillsDirectory}; refusing to empty the managed collection in case upstream moved its skills directory`,
		);
	}

	return specs.toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * Skills the source previously installed that this checkout no longer ships.
 *
 * This is what makes a discovery source a mirror rather than an accumulator:
 * its managed set equals upstream's skill list. Only names recorded in the
 * source's own manifest are eligible, so locally authored skills and the
 * other collections are never touched.
 */
async function retiredSkillNames(
	source: ManagedSkillSource,
	dotfilesDir: string,
	discovered: readonly ManagedSkillSpec[],
): Promise<readonly string[]> {
	const keep = new Set(discovered.map((skill) => skill.name));

	return (await manifestSkillNames(source, dotfilesDir)).filter((name) =>
		!keep.has(name)
	);
}

/**
 * Skill names recorded in the source's manifest, or an empty list.
 *
 * A missing or unreadable manifest is not an error: callers use the result to
 * widen ownership or prune retired skills, and a checkout that has never
 * synced simply has nothing recorded yet.
 */
export async function manifestSkillNames(
	source: ManagedSkillSource,
	dotfilesDir: string,
): Promise<readonly string[]> {
	try {
		const manifest = JSON.parse(
			await readFile(
				join(managedSkillRoot(dotfilesDir), source.manifestFile),
				"utf8",
			),
		) as { skills?: unknown };

		return Array.isArray(manifest.skills)
			? manifest.skills.filter((name): name is string =>
				typeof name === "string"
			)
			: [];
	} catch {
		return [];
	}
}

/**
 * Replace one source's managed skill directories from an extracted checkout.
 *
 * Every replacement is staged before the first target changes. Existing
 * directories move to transaction-specific backups and are restored if any
 * later replacement fails.
 */
export async function installManagedSkillsFromCheckout(
	source: ManagedSkillSource,
	checkoutDir: string,
	dotfilesDir: string,
	resolvedSha: string,
	resolvedRef: string = source.ref,
): Promise<void> {
	assertCommitSha(source, resolvedSha);

	const managedRoot = managedSkillRoot(dotfilesDir);
	const transactionId = crypto.randomUUID();
	const staged: StagedSkill[] = [];

	await mkdir(managedRoot, { recursive: true });

	try {
		for (const skill of source.skills) {
			const skillSource = resolve(checkoutDir, skill.sourcePath);
			const skillFile = join(skillSource, "SKILL.md");
			const target = resolve(managedRoot, skill.name);
			const stage = resolve(
				managedRoot,
				`.${skill.name}.${source.transactionLabel}-next-${transactionId}`,
			);
			const backup = resolve(
				managedRoot,
				`.${skill.name}.${source.transactionLabel}-backup-${transactionId}`,
			);

			assertPathWithin(checkoutDir, skillSource);
			assertPathWithin(managedRoot, target);
			assertPathWithin(managedRoot, stage);
			assertPathWithin(managedRoot, backup);

			if (!(await exists(skillFile, { isFile: true }))) {
				throw new Error(
					`${source.displayName} skill is missing SKILL.md: ${skill.name}`,
				);
			}

			await copyDir(skillSource, stage, { overwrite: false });
			staged.push({
				backup,
				hadOriginal: false,
				replacementPlaced: false,
				stage,
				target,
			});
		}

		for (const item of staged) {
			item.hadOriginal = await exists(item.target);

			if (item.hadOriginal) {
				await rename(item.target, item.backup);
			}

			await rename(item.stage, item.target);
			item.replacementPlaced = true;
		}

		await writeManifest(source, managedRoot, transactionId, {
			ref: resolvedRef,
			sha: resolvedSha,
		});

		for (const item of staged) {
			if (item.hadOriginal) {
				await removeManagedPath(managedRoot, item.backup);
			}
		}
	} catch (error) {
		await restoreStagedSkills(managedRoot, staged);

		throw error;
	}
}

/** The managed skills root, within a dotfiles checkout. */
export function managedSkillRoot(dotfilesDir: string): string {
	return resolve(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);
}

async function restoreStagedSkills(
	managedRoot: string,
	staged: readonly StagedSkill[],
) {
	for (const item of staged.toReversed()) {
		if (item.replacementPlaced) {
			await removeManagedPath(managedRoot, item.target).catch(() => undefined);
		}

		if (item.hadOriginal && await exists(item.backup)) {
			await rename(item.backup, item.target).catch(() => undefined);
		}

		await removeManagedPath(managedRoot, item.stage).catch(() => undefined);
	}
}

/** Resolve the ref a source tracks, then pin it to an exact commit. */
async function resolveSource(
	source: ManagedSkillSource,
): Promise<ResolvedSource> {
	if (source.channel === "npm") return await resolveNpmPackage(source);

	if (source.channel !== "release") {
		const sha = await resolveBranchSha(source);

		return {
			archive: {
				stripComponents: 1,
				url: `https://codeload.github.com/${source.repository}/tar.gz/${sha}`,
			},
			ref: source.ref,
			sha,
		};
	}

	const ref = await resolveLatestRelease(source);
	const sha = await resolveSourceSha(source, ref);

	return {
		archive: {
			stripComponents: 1,
			url: `https://codeload.github.com/${source.repository}/tar.gz/${sha}`,
		},
		ref,
		sha,
	};
}

/**
 * Resolve an npm dist-tag to the version it points at, its tarball, and the
 * commit it was published from.
 *
 * npm records that commit as `gitHead` when the package is published from a
 * git checkout, so the manifest stays pinned to a commit like every other
 * source. A version without one is refused rather than recorded unpinned.
 */
async function resolveNpmPackage(
	source: ManagedSkillSource,
): Promise<ResolvedSource> {
	const response = await fetch(
		`https://registry.npmjs.org/${source.repository}/${source.ref}`,
		{
			headers: {
				Accept: "application/json",
				"User-Agent": source.userAgent,
			},
			signal: AbortSignal.timeout(MANAGED_SKILL_METADATA_TIMEOUT_MS),
		},
	);

	if (!response.ok) {
		throw new Error(
			`Failed to resolve ${source.displayName} ${source.repository}@${source.ref}: HTTP ${response.status}`,
		);
	}

	const payload: unknown = await response.json();
	const dist = isObject(payload) ? payload.dist : undefined;

	if (
		!isObject(payload) || typeof payload.version !== "string" ||
		!isObject(dist) || typeof dist.tarball !== "string" ||
		typeof dist.integrity !== "string"
	) {
		throw new Error(
			`npm returned an invalid ${source.displayName} package response`,
		);
	}

	if (typeof payload.gitHead !== "string") {
		throw new Error(
			`${source.displayName} ${source.repository}@${payload.version} records no gitHead commit`,
		);
	}

	assertCommitSha(source, payload.gitHead);

	return {
		archive: {
			integrity: dist.integrity,
			stripComponents: 0,
			url: dist.tarball,
		},
		ref: payload.version,
		sha: payload.gitHead,
	};
}

/**
 * Resolve a branch head with `git ls-remote`.
 *
 * Git's Smart HTTP protocol is not the REST API, so a branch source spends
 * none of the 60 requests an hour GitHub gives an unauthenticated IP. That
 * quota is shared by every process on the machine, so resolving four branch
 * sources through it made `dot rebuild --update` fail at random.
 */
async function resolveBranchSha(
	source: ManagedSkillSource,
): Promise<string> {
	const ref = `refs/heads/${source.ref}`;
	const repositoryUrl = `https://github.com/${source.repository}`;
	const label = `${source.displayName} ${source.repository} ${ref}`;
	let result;

	try {
		result = await runProcess(["git", "ls-remote", repositoryUrl, ref], {
			// Git prompts on /dev/tty for credentials, which stdin "ignore" does
			// not cover, so a private or renamed repository would hang an
			// unattended rebuild instead of failing. Make it fail fast.
			env: { GIT_TERMINAL_PROMPT: "0" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeoutMs: MANAGED_SKILL_METADATA_TIMEOUT_MS,
		});
	} catch (error) {
		throw new Error(
			`Failed to resolve ${label}: ${
				error instanceof Error ? error.message : String(error)
			}`,
			{ cause: error },
		);
	}

	if (result.timedOut) {
		throw new Error(
			`Failed to resolve ${label}: git ls-remote timed out after ${
				MANAGED_SKILL_METADATA_TIMEOUT_MS / 1000
			}s`,
		);
	}

	if (result.code !== 0) {
		const detail = result.stderr.trim();

		throw new Error(
			`Failed to resolve ${label}: git ls-remote exited ${result.code}${
				detail === "" ? "" : `: ${detail}`
			}`,
		);
	}

	// `git ls-remote` prints `<sha>\t<ref>` one line per match. Other refs are
	// ignored, so a caller cannot accidentally pin the wrong head.
	const matches = result.stdout.split("\n").flatMap((line) => {
		const [sha, name] = line.trimEnd().split("\t");

		return name === ref && sha ? [sha] : [];
	});

	if (matches.length === 0) {
		throw new Error(
			`Failed to resolve ${label}: git ls-remote found no such branch`,
		);
	}

	if (matches.length > 1) {
		throw new Error(
			`Failed to resolve ${label}: git ls-remote returned ${matches.length} matching lines`,
		);
	}

	assertCommitSha(source, matches[0]);

	return matches[0];
}

/** Resolve the repository's latest full GitHub release to its tag name. */
async function resolveLatestRelease(
	source: ManagedSkillSource,
): Promise<string> {
	const token = await githubToken();
	const response = await fetch(
		`https://api.github.com/repos/${source.repository}/releases/latest`,
		{
			headers: githubRequestHeaders(source, token),
			signal: AbortSignal.timeout(MANAGED_SKILL_METADATA_TIMEOUT_MS),
		},
	);

	if (!response.ok) {
		throw githubRequestError(
			source,
			"latest release",
			response,
			token !== undefined,
		);
	}

	const payload: unknown = await response.json();

	if (
		!isObject(payload) || typeof payload.tag_name !== "string" ||
		payload.tag_name === ""
	) {
		throw new Error(
			`GitHub returned an invalid ${source.displayName} release response`,
		);
	}

	return payload.tag_name;
}

async function resolveSourceSha(
	source: ManagedSkillSource,
	ref: string,
): Promise<string> {
	const token = await githubToken();
	const response = await fetch(
		`https://api.github.com/repos/${source.repository}/commits/${ref}`,
		{
			headers: githubRequestHeaders(source, token),
			signal: AbortSignal.timeout(MANAGED_SKILL_METADATA_TIMEOUT_MS),
		},
	);

	if (!response.ok) {
		throw githubRequestError(source, ref, response, token !== undefined);
	}

	const payload: unknown = await response.json();

	if (!isObject(payload) || typeof payload.sha !== "string") {
		throw new Error(
			`GitHub returned an invalid ${source.displayName} commit response`,
		);
	}

	assertCommitSha(source, payload.sha);

	return payload.sha;
}

/**
 * The GitHub token used for REST and codeload requests, or undefined.
 *
 * The lookup is cached for the process, except that changing `GITHUB_TOKEN`
 * or `GH_TOKEN` invalidates it, so a long-lived harness picks up a new value
 * while repeated syncs spawn `gh` at most once.
 */
let githubTokenCache:
	| { key: string; value: Promise<string | undefined> }
	| undefined;

async function githubToken(): Promise<string | undefined> {
	const key = `${process.env.GITHUB_TOKEN ?? ""}\0${
		process.env.GH_TOKEN ?? ""
	}`;

	if (githubTokenCache?.key !== key) {
		// Cache the promise, not the result, so overlapping requests share one
		// `gh` spawn instead of racing to start several.
		githubTokenCache = { key, value: resolveGithubToken() };
	}

	return await githubTokenCache.value;
}

/** Resolve the token without ever throwing, logging, or spending a quota. */
async function resolveGithubToken(): Promise<string | undefined> {
	const configured = process.env.GITHUB_TOKEN?.trim() ||
		process.env.GH_TOKEN?.trim();

	if (configured) return configured;

	try {
		const result = await runProcess(["gh", "auth", "token"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeoutMs: MANAGED_SKILL_CREDENTIAL_TIMEOUT_MS,
		});

		return result.success ? result.stdout.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

/** Headers for a GitHub REST request, authenticated when a token exists. */
function githubRequestHeaders(
	source: ManagedSkillSource,
	token: string | undefined,
): Record<string, string> {
	return {
		Accept: "application/vnd.github+json",
		"User-Agent": source.userAgent,
		...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
	};
}

/**
 * Explain a failed GitHub REST response.
 *
 * The unauthenticated quota (60 requests an hour per IP) is shared by every
 * process on the machine, so `HTTP 403` at rebuild time is usually that
 * quota rather than a missing repository. Naming the source, the status, the
 * reset time, and the token that lifts the limit makes the next failure
 * self-diagnosing.
 */
function githubRequestError(
	source: ManagedSkillSource,
	ref: string,
	response: Response,
	authenticated: boolean,
): Error {
	const label = `${source.displayName} ${source.repository} ${ref}`;
	let detail = "";

	if (response.headers.get("x-ratelimit-remaining") === "0") {
		const reset = formatRateLimitReset(
			response.headers.get("x-ratelimit-reset"),
		);

		detail = `; GitHub API rate limit exhausted${
			reset === undefined ? "" : `, resets ${reset}`
		}; ${
			authenticated
				? "the request was rejected with the configured GitHub token"
				: "set GITHUB_TOKEN to authenticate"
		}`;
	}

	return new Error(
		`Failed to resolve ${label}: HTTP ${response.status}${detail}`,
	);
}

/** Render an epoch-seconds rate-limit reset as `HH:MM UTC`. */
function formatRateLimitReset(value: string | null): string | undefined {
	if (value === null) return undefined;

	const epochSeconds = Number(value);

	if (!Number.isFinite(epochSeconds)) return undefined;

	const reset = new Date(epochSeconds * 1000);

	if (Number.isNaN(reset.getTime())) return undefined;

	const hours = String(reset.getUTCHours()).padStart(2, "0");
	const minutes = String(reset.getUTCMinutes()).padStart(2, "0");

	return `${hours}:${minutes} UTC`;
}

async function downloadArchive(
	source: ManagedSkillSource,
	archive: SourceArchive,
	archivePath: string,
) {
	// codeload shares the REST token but is not rate limited; the npm registry
	// is a different service with its own credentials, so it gets no token.
	const token = new URL(archive.url).hostname === "codeload.github.com"
		? await githubToken()
		: undefined;
	const response = await fetch(archive.url, {
		headers: {
			"User-Agent": source.userAgent,
			...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
		},
		signal: AbortSignal.timeout(MANAGED_SKILL_ARCHIVE_TIMEOUT_MS),
	});

	if (!response.ok) {
		throw new Error(
			`Failed to download ${source.displayName}: HTTP ${response.status}`,
		);
	}

	const bytes = new Uint8Array(await response.arrayBuffer());

	if (archive.integrity) {
		await assertIntegrity(source, bytes, archive.integrity);
	}

	await writeFile(archivePath, bytes);
}

/** Check downloaded bytes against a `sha512-<base64>` integrity string. */
async function assertIntegrity(
	source: ManagedSkillSource,
	bytes: Uint8Array<ArrayBuffer>,
	integrity: string,
) {
	const expected = integrity.match(/^sha512-([A-Za-z0-9+/]+={0,2})$/)?.[1];

	if (!expected) {
		throw new Error(
			`Unsupported ${source.displayName} integrity: ${integrity}`,
		);
	}

	const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
	const actual = btoa(String.fromCharCode(...digest));

	if (actual !== expected) {
		throw new Error(
			`${source.displayName} download does not match its published integrity`,
		);
	}
}

async function extractArchive(
	source: ManagedSkillSource,
	archive: SourceArchive,
	archivePath: string,
	checkoutDir: string,
) {
	const result = await runProcess(
		[
			"tar",
			"-xzf",
			archivePath,
			`--strip-components=${archive.stripComponents}`,
			"-C",
			checkoutDir,
		],
		{
			stdin: "ignore",
			stderr: "pipe",
			stdout: "ignore",
			timeoutMs: MANAGED_SKILL_ARCHIVE_TIMEOUT_MS,
		},
	);

	if (result.timedOut) {
		throw new Error(
			`Failed to extract ${source.displayName} archive: tar timed out after ${
				MANAGED_SKILL_ARCHIVE_TIMEOUT_MS / 1000
			}s`,
		);
	}

	if (result.code !== 0) {
		throw new Error(
			`Failed to extract ${source.displayName} archive: ${result.stderr.trim()}`,
		);
	}
}

async function writeManifest(
	source: ManagedSkillSource,
	managedRoot: string,
	transactionId: string,
	resolved: Pick<ResolvedSource, "ref" | "sha">,
) {
	const manifest: ManagedSkillManifest = {
		repository: source.channel === "npm"
			? `https://www.npmjs.com/package/${source.repository}`
			: `https://github.com/${source.repository}`,
		ref: resolved.ref,
		resolvedSha: resolved.sha,
		skills: source.skills.map((skill) => skill.name),
		version: 1,
	};
	const target = resolve(managedRoot, source.manifestFile);
	const stage = resolve(
		managedRoot,
		`${source.manifestFile}.next-${transactionId}`,
	);

	assertPathWithin(managedRoot, target);
	assertPathWithin(managedRoot, stage);

	await writeFile(stage, `${JSON.stringify(manifest, null, "\t")}\n`, "utf8");
	await rename(stage, target);
}

async function removeManagedPath(managedRoot: string, target: string) {
	assertPathWithin(managedRoot, target);

	if (await exists(target)) {
		await rm(target, { recursive: true, force: true });
	}
}

function assertPathWithin(root: string, target: string) {
	const pathFromRoot = relative(root, target);

	if (
		!pathFromRoot || pathFromRoot === "." || isAbsolute(pathFromRoot) ||
		pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`)
	) {
		throw new Error(`Refusing path outside the managed root: ${target}`);
	}
}

function assertCommitSha(source: ManagedSkillSource, value: string) {
	if (!/^[0-9a-f]{40}$/.test(value)) {
		throw new Error(`Invalid ${source.displayName} commit SHA: ${value}`);
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
