import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exists } from "../lib/fs.ts";
import {
	type ManagedSkillSource,
	syncManagedSkills,
	verifyManagedSkillDeployment,
} from "../lib/managed_skills.ts";

const TEST_SHA = "0123456789abcdef0123456789abcdef01234567";
const TEST_BRANCH_REF = "refs/heads/main";
const TEST_GITHUB_TOKEN = "test-github-token";

let savedGithubToken: string | undefined;
let savedGhToken: string | undefined;

// Keep the suite off the machine's `gh` login. Individual tests clear the
// stand-in token to exercise an unauthenticated request.
beforeAll(() => {
	savedGithubToken = process.env.GITHUB_TOKEN;
	savedGhToken = process.env.GH_TOKEN;
	process.env.GITHUB_TOKEN = TEST_GITHUB_TOKEN;
	delete process.env.GH_TOKEN;
});

afterAll(() => {
	restoreEnv("GITHUB_TOKEN", savedGithubToken);
	restoreEnv("GH_TOKEN", savedGhToken);
});

function restoreEnv(
	name: "GITHUB_TOKEN" | "GH_TOKEN",
	value: string | undefined,
) {
	if (value === undefined) {
		delete process.env[name];
	} else {
		process.env[name] = value;
	}
}

/** Set the token environment for one test and always put it back. */
async function withGithubTokens(
	tokens: { GITHUB_TOKEN?: string; GH_TOKEN?: string },
	run: () => Promise<void>,
): Promise<void> {
	const saved = {
		GITHUB_TOKEN: process.env.GITHUB_TOKEN,
		GH_TOKEN: process.env.GH_TOKEN,
	};

	restoreEnv("GITHUB_TOKEN", tokens.GITHUB_TOKEN);
	restoreEnv("GH_TOKEN", tokens.GH_TOKEN);

	try {
		await run();
	} finally {
		restoreEnv("GITHUB_TOKEN", saved.GITHUB_TOKEN);
		restoreEnv("GH_TOKEN", saved.GH_TOKEN);
	}
}

const DEMO_SOURCE: ManagedSkillSource = {
	displayName: "Demo",
	manifestFile: ".demo-source.json",
	repository: "example/demo",
	ref: "main",
	skills: [{ name: "greet", sourcePath: "skills/greet" }],
	tempPrefix: "demo-test-",
	transactionLabel: "demo",
	userAgent: "dotfiles-cli-test",
};

const TEST_TAG = "v1.2.3";

const RELEASE_SOURCE: ManagedSkillSource = {
	channel: "release",
	displayName: "Demo",
	manifestFile: ".demo-source.json",
	repository: "example/demo",
	ref: "main",
	skills: [{ name: "greet", sourcePath: "skills/greet" }],
	tempPrefix: "demo-test-",
	transactionLabel: "demo",
	userAgent: "dotfiles-cli-test",
};

async function runTar(args: string[]): Promise<boolean> {
	const proc = Bun.spawn(["tar", ...args], {
		env: { ...process.env },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	return (await proc.exited) === 0;
}

async function writeDemoCheckout(checkoutDir: string): Promise<string> {
	const skillDir = join(checkoutDir, "skills", "greet");
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		"---\nname: greet\ndescription: test\n---\n",
		"utf8",
	);

	const archivePath = join(checkoutDir, "..", "source.tar.gz");
	expect(await runTar(["-czf", archivePath, "-C", checkoutDir, "."])).toBe(
		true,
	);

	return archivePath;
}

interface CapturedRequest {
	headers: Headers;
	url: string;
}

/**
 * Serve only the codeload tarball.
 *
 * A branch source must resolve its commit without the REST API, so any
 * `api.github.com` request rejects and fails the test.
 */
function withMockedFetch(
	archivePath: string,
	requests: string[] = [],
): () => void {
	const originalFetch = globalThis.fetch;

	globalThis.fetch = ((
		input: string | URL | Request,
		_init?: RequestInit,
	) => {
		const url = String(input instanceof Request ? input.url : input);

		requests.push(url);

		if (url.startsWith("https://codeload.github.com/")) {
			return Promise.resolve(
				new Response(readFileSync(archivePath), { status: 200 }),
			);
		}

		return Promise.reject(new Error(`unexpected fetch: ${url}`));
	}) as unknown as typeof fetch;

	return () => {
		globalThis.fetch = originalFetch;
	};
}

interface FakeProcess {
	exited: Promise<number>;
	stderr: ReadableStream<Uint8Array<ArrayBuffer>>;
	stdout: ReadableStream<Uint8Array<ArrayBuffer>>;
}

function fakeProcess(
	exitCode: number,
	stdout: string,
	stderr = "",
): FakeProcess {
	return {
		exited: Promise.resolve(exitCode),
		stderr: new Blob([stderr]).stream(),
		stdout: new Blob([stdout]).stream(),
	};
}

/**
 * Fake the spawns a test names and delegate the rest — tar extraction, for
 * instance — to the real implementation.
 */
function withMockedSpawn(
	plan: (argv: readonly string[]) => FakeProcess | undefined,
): {
	calls: string[][];
	environments: (Record<string, string | undefined> | undefined)[];
	restore: () => void;
} {
	const originalSpawn = Bun.spawn;
	const calls: string[][] = [];
	const environments: (Record<string, string | undefined> | undefined)[] = [];
	const spy = spyOn(Bun, "spawn");

	spy.mockImplementation(
		((
			command: string[],
			options?: Parameters<typeof Bun.spawn>[1],
		) => {
			calls.push(command);
			environments.push(
				options?.env as Record<string, string | undefined> | undefined,
			);

			const fake = plan(command);

			if (fake) {
				return fake as unknown as ReturnType<typeof Bun.spawn>;
			}

			return originalSpawn(command, options);
		}) as typeof Bun.spawn,
	);

	return {
		calls,
		environments,
		restore: () => spy.mockRestore(),
	};
}

/** Mock a successful `git ls-remote` and the codeload tarball. */
function withMockedBranchSync(
	archivePath: string,
	sha = TEST_SHA,
): {
	calls: string[][];
	environments: (Record<string, string | undefined> | undefined)[];
	requests: string[];
	restore: () => void;
} {
	const fetchRequests: string[] = [];
	const spawn = withMockedSpawn((argv) =>
		argv[0] === "git" && argv[1] === "ls-remote"
			? fakeProcess(0, `${sha}\t${TEST_BRANCH_REF}\n`)
			: undefined
	);
	const restoreFetch = withMockedFetch(archivePath, fetchRequests);

	return {
		calls: spawn.calls,
		environments: spawn.environments,
		requests: fetchRequests,
		restore: () => {
			restoreFetch();
			spawn.restore();
		},
	};
}

/** Mock GitHub so the latest release resolves to TEST_TAG, and the tag to sha. */
function withMockedReleaseFetch(
	archivePath: string,
	tag: string,
	sha: string,
	requests: CapturedRequest[] = [],
): () => void {
	const originalFetch = globalThis.fetch;

	globalThis.fetch = ((
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = String(input instanceof Request ? input.url : input);

		requests.push({
			headers: new Headers(
				init?.headers ??
					(input instanceof Request ? input.headers : undefined),
			),
			url,
		});

		if (url === "https://api.github.com/repos/example/demo/releases/latest") {
			return Promise.resolve(
				new Response(JSON.stringify({ tag_name: tag }), { status: 200 }),
			);
		}

		if (url.startsWith("https://api.github.com/repos/example/demo/commits/")) {
			return Promise.resolve(
				new Response(JSON.stringify({ sha }), { status: 200 }),
			);
		}

		if (url.startsWith("https://codeload.github.com/")) {
			return Promise.resolve(
				new Response(readFileSync(archivePath), { status: 200 }),
			);
		}

		return originalFetch(input);
	}) as unknown as typeof fetch;

	return () => {
		globalThis.fetch = originalFetch;
	};
}

test("managed skill sync downloads, extracts and installs from GitHub", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const checkoutDir = join(tempDir, "checkout");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		const archivePath = await writeDemoCheckout(checkoutDir);
		const branch = withMockedBranchSync(archivePath);

		try {
			const result = await syncManagedSkills(DEMO_SOURCE, dotfilesDir);

			expect(result).toEqual({
				resolvedRef: "main",
				resolvedSha: TEST_SHA,
				skillCount: 1,
				skills: ["greet"],
			});

			// The branch head comes from git's protocol, and the only fetch is
			// the tarball: no request touches the REST API or its quota.
			expect(
				branch.calls.filter((argv) =>
					argv[0] === "git" && argv[1] === "ls-remote"
				),
			).toEqual([
				[
					"git",
					"ls-remote",
					"https://github.com/example/demo",
					TEST_BRANCH_REF,
				],
			]);
			expect(branch.requests).toEqual([
				`https://codeload.github.com/example/demo/tar.gz/${TEST_SHA}`,
			]);

			// A private or renamed repository must fail instead of blocking the
			// rebuild on a credential prompt.
			expect(branch.environments[0]?.GIT_TERMINAL_PROMPT).toBe("0");

			expect(
				await exists(join(managedRoot, "greet", "SKILL.md"), {
					isFile: true,
				}),
			).toBe(true);

			const manifest = JSON.parse(
				await readFile(join(managedRoot, ".demo-source.json"), "utf8"),
			) as { ref: string; resolvedSha: string; skills: string[] };
			expect(manifest.ref).toBe("main");
			expect(manifest.resolvedSha).toBe(TEST_SHA);
			expect(manifest.skills).toEqual(["greet"]);
		} finally {
			branch.restore();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("managed skill sync rejects a non-commit resolved ref", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const spawn = withMockedSpawn((argv) =>
		argv[0] === "git" && argv[1] === "ls-remote"
			? fakeProcess(0, `refs/heads/main\t${TEST_BRANCH_REF}\n`)
			: undefined
	);

	try {
		await expect(
			syncManagedSkills(DEMO_SOURCE, join(tempDir, "dotfiles")),
		).rejects.toThrow("Invalid Demo commit SHA");
	} finally {
		spawn.restore();
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("release-channel sync pins skills to the latest GitHub release", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const checkoutDir = join(tempDir, "checkout");
	const dotfilesDir = join(tempDir, "dotfiles");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		const archivePath = await writeDemoCheckout(checkoutDir);
		const restoreFetch = withMockedReleaseFetch(
			archivePath,
			TEST_TAG,
			TEST_SHA,
		);

		try {
			const result = await syncManagedSkills(RELEASE_SOURCE, dotfilesDir);

			expect(result).toEqual({
				resolvedRef: TEST_TAG,
				resolvedSha: TEST_SHA,
				skillCount: 1,
				skills: ["greet"],
			});

			const manifest = JSON.parse(
				await readFile(join(managedRoot, ".demo-source.json"), "utf8"),
			) as { ref: string; resolvedSha: string };
			expect(manifest.ref).toBe(TEST_TAG);
			expect(manifest.resolvedSha).toBe(TEST_SHA);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("release-channel sync fails when the source has no releases", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const originalFetch = globalThis.fetch;

	globalThis.fetch = ((
		input: string | URL | Request,
		_init?: RequestInit,
	) => {
		const url = String(input instanceof Request ? input.url : input);

		if (url === "https://api.github.com/repos/example/demo/releases/latest") {
			return Promise.resolve(new Response("Not Found", { status: 404 }));
		}

		return Promise.reject(new Error(`unexpected fetch: ${url}`));
	}) as unknown as typeof fetch;

	try {
		await expect(
			syncManagedSkills(RELEASE_SOURCE, join(tempDir, "dotfiles")),
		).rejects.toThrow(
			"Failed to resolve Demo example/demo latest release: HTTP 404",
		);
	} finally {
		globalThis.fetch = originalFetch;
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("branch-channel sync says which branch git could not find", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const spawn = withMockedSpawn((argv) =>
		argv[0] === "git" && argv[1] === "ls-remote"
			// A different branch must not satisfy the requested ref.
			? fakeProcess(0, `${TEST_SHA}\trefs/heads/next\n`)
			: undefined
	);

	try {
		await expect(
			syncManagedSkills(DEMO_SOURCE, join(tempDir, "dotfiles")),
		).rejects.toThrow(
			"Failed to resolve Demo example/demo refs/heads/main: git ls-remote found no such branch",
		);
	} finally {
		spawn.restore();
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("branch-channel sync reports a git that cannot start", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const spawn = withMockedSpawn((argv) => {
		if (argv[0] === "git" && argv[1] === "ls-remote") {
			throw new Error("git not found");
		}

		return undefined;
	});

	try {
		await expect(
			syncManagedSkills(DEMO_SOURCE, join(tempDir, "dotfiles")),
		).rejects.toThrow(
			"Failed to resolve Demo example/demo refs/heads/main: git not found",
		);
	} finally {
		spawn.restore();
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("branch-channel sync surfaces git ls-remote failures", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const spawn = withMockedSpawn((argv) =>
		argv[0] === "git" && argv[1] === "ls-remote"
			? fakeProcess(128, "", "fatal: could not read from remote repository\n")
			: undefined
	);

	try {
		await expect(
			syncManagedSkills(DEMO_SOURCE, join(tempDir, "dotfiles")),
		).rejects.toThrow(
			"Failed to resolve Demo example/demo refs/heads/main: git ls-remote exited 128: fatal: could not read from remote repository",
		);
	} finally {
		spawn.restore();
		await rm(tempDir, { recursive: true, force: true });
	}
});

// 2026-12-06T13:06:40Z, the reset the live GitHub 403 reported.
const RATE_LIMIT_RESET = "1796562400";

function rateLimitResponse(): Response {
	return new Response("API rate limit exceeded", {
		status: 403,
		headers: {
			"x-ratelimit-remaining": "0",
			"x-ratelimit-reset": RATE_LIMIT_RESET,
		},
	});
}

/** Fetch that serves one response for the latest-release endpoint. */
function withMockedReleaseResponse(response: Response): () => void {
	const originalFetch = globalThis.fetch;

	globalThis.fetch = ((
		input: string | URL | Request,
		_init?: RequestInit,
	) => {
		const url = String(input instanceof Request ? input.url : input);

		if (url === "https://api.github.com/repos/example/demo/releases/latest") {
			return Promise.resolve(response);
		}

		return Promise.reject(new Error(`unexpected fetch: ${url}`));
	}) as unknown as typeof fetch;

	return () => {
		globalThis.fetch = originalFetch;
	};
}

test("a rate-limited GitHub response names the reset and the token", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const restoreFetch = withMockedReleaseResponse(rateLimitResponse());
	// With no token in the environment, the `gh` fallback must fail rather
	// than borrow this machine's login.
	const spawn = withMockedSpawn((argv) =>
		argv[0] === "gh" ? fakeProcess(1, "", "not logged in\n") : undefined
	);

	try {
		await withGithubTokens({}, async () => {
			const error = await syncManagedSkills(
				RELEASE_SOURCE,
				join(tempDir, "dotfiles"),
			).catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toBe(
				"Failed to resolve Demo example/demo latest release: HTTP 403; GitHub API rate limit exhausted, resets 13:06 UTC; set GITHUB_TOKEN to authenticate",
			);
		});

		expect(spawn.calls).toContainEqual(["gh", "auth", "token"]);
	} finally {
		spawn.restore();
		restoreFetch();
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("a rejected authenticated request does not suggest GITHUB_TOKEN", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const restoreFetch = withMockedReleaseResponse(rateLimitResponse());

	try {
		const error = await syncManagedSkills(
			RELEASE_SOURCE,
			join(tempDir, "dotfiles"),
		).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(Error);

		const message = (error as Error).message;

		expect(message).toContain(
			"the request was rejected with the configured GitHub token",
		);
		expect(message).not.toContain("set GITHUB_TOKEN");
	} finally {
		restoreFetch();
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("GITHUB_TOKEN authenticates REST and codeload requests", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const checkoutDir = join(tempDir, "checkout");
	const token = "header-test-token";
	const requests: CapturedRequest[] = [];

	try {
		const archivePath = await writeDemoCheckout(checkoutDir);
		const restoreFetch = withMockedReleaseFetch(
			archivePath,
			TEST_TAG,
			TEST_SHA,
			requests,
		);

		try {
			await withGithubTokens({ GITHUB_TOKEN: token }, async () => {
				const result = await syncManagedSkills(
					RELEASE_SOURCE,
					join(tempDir, "dotfiles"),
				);

				expect(result.resolvedSha).toBe(TEST_SHA);
			});

			const rest = requests.find((request) =>
				request.url.startsWith("https://api.github.com/")
			);
			const archive = requests.find((request) =>
				request.url.startsWith("https://codeload.github.com/")
			);

			expect(rest?.headers.get("authorization")).toBe(`Bearer ${token}`);
			expect(archive?.headers.get("authorization")).toBe(`Bearer ${token}`);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("deployment verification flags symlinks outside the managed root", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const homeDir = join(tempDir, "home");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		const managedSkill = join(managedRoot, "greet");
		await mkdir(managedSkill, { recursive: true });
		await writeFile(join(managedSkill, "SKILL.md"), "greet", "utf8");

		const foreignDir = join(tempDir, "elsewhere", "greet");
		await mkdir(foreignDir, { recursive: true });
		await writeFile(join(foreignDir, "SKILL.md"), "impostor", "utf8");

		const deployedRoot = join(homeDir, ".agents", "skills");
		await mkdir(deployedRoot, { recursive: true });
		await symlink(foreignDir, join(deployedRoot, "greet"), "dir");

		expect(
			await verifyManagedSkillDeployment(DEMO_SOURCE, dotfilesDir, homeDir),
		).toEqual(["greet/SKILL.md: not dotfiles-managed"]);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

/**
 * A discovery source ships a directory of one skill per child directory. The
 * static `skills` list is deliberately narrower than the checkout so the
 * tests prove discovery — not the list — decides what installs.
 */
function discoverySource(): ManagedSkillSource {
	return {
		displayName: "Discovery",
		manifestFile: ".discovery-source.json",
		repository: "example/discovery",
		ref: "main",
		skills: [{ name: "greet", sourcePath: "skills/greet" }],
		skillsDirectory: "skills",
		tempPrefix: "discovery-test-",
		transactionLabel: "discovery",
		userAgent: "dotfiles-cli-test",
	};
}

/**
 * Write a checkout with one skill per name (plus an assets directory without
 * a SKILL.md, which discovery must skip) and tar it where the fetch mock
 * serves it from.
 */
async function writeDiscoveryCheckout(
	checkoutDir: string,
	names: readonly string[],
): Promise<string> {
	const skillsDir = join(checkoutDir, "skills");

	await mkdir(join(skillsDir, "assets"), { recursive: true });
	await writeFile(
		join(skillsDir, "assets", "README.md"),
		"not a skill",
		"utf8",
	);

	for (const name of names) {
		const skillDir = join(skillsDir, name);
		await mkdir(skillDir, { recursive: true });
		await writeFile(
			join(skillDir, "SKILL.md"),
			`---\nname: ${name}\ndescription: test\n---\n`,
			"utf8",
		);
	}

	const archivePath = join(checkoutDir, "..", "source.tar.gz");
	expect(await runTar(["-czf", archivePath, "-C", checkoutDir, "."])).toBe(
		true,
	);

	return archivePath;
}

test("discovery sync mirrors every skill the checkout ships", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "discovery-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const checkoutDir = join(tempDir, "checkout");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		const archivePath = await writeDiscoveryCheckout(checkoutDir, [
			"greet",
			"fresh-skill",
		]);
		const { restore: restoreFetch } = withMockedBranchSync(archivePath);
		const source = discoverySource();

		try {
			const result = await syncManagedSkills(source, dotfilesDir);

			expect(result).toEqual({
				resolvedRef: "main",
				resolvedSha: TEST_SHA,
				skillCount: 2,
				skills: ["fresh-skill", "greet"],
			});

			// A skill the static list never named is installed, and the assets
			// directory without a SKILL.md is not treated as a skill.
			expect(
				await exists(join(managedRoot, "fresh-skill", "SKILL.md"), {
					isFile: true,
				}),
			).toBe(true);
			expect(await exists(join(managedRoot, "assets"))).toBe(false);

			const manifest = JSON.parse(
				await readFile(join(managedRoot, ".discovery-source.json"), "utf8"),
			) as { skills: string[] };
			expect(manifest.skills).toEqual(["fresh-skill", "greet"]);

			// The source's list now covers the discovered set, so verification
			// and conflict checks in the same process see the new skill.
			expect(source.skills.map((skill) => skill.name)).toEqual([
				"fresh-skill",
				"greet",
			]);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("discovery sync drops skills upstream no longer ships", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "discovery-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		// Both checkouts tar into tempDir/source.tar.gz, and the fetch mock
		// reads that file at call time, so the second sync serves checkout two.
		const checkoutDir = join(tempDir, "checkout");
		const archivePath = await writeDiscoveryCheckout(checkoutDir, [
			"greet",
			"temporary",
		]);
		const { restore: restoreFetch } = withMockedBranchSync(archivePath);

		try {
			await syncManagedSkills(discoverySource(), dotfilesDir);
			expect(await exists(join(managedRoot, "temporary", "SKILL.md"))).toBe(
				true,
			);

			// Rebuild the checkout with the skill gone; the helper only adds
			// files, so the stale skill directory has to go first.
			await rm(checkoutDir, { recursive: true, force: true });
			await writeDiscoveryCheckout(checkoutDir, ["greet"]);
			const second = await syncManagedSkills(discoverySource(), dotfilesDir);

			expect(second.skills).toEqual(["greet"]);
			expect(await exists(join(managedRoot, "temporary"))).toBe(false);

			const manifest = JSON.parse(
				await readFile(join(managedRoot, ".discovery-source.json"), "utf8"),
			) as { skills: string[] };
			expect(manifest.skills).toEqual(["greet"]);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("discovery sync refuses to replace a directory it does not own", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "discovery-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const checkoutDir = join(tempDir, "checkout");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		// A locally authored skill (or another collection's directory) already
		// occupies the managed root, and neither the static list nor a manifest
		// records it as this source's own.
		const localSkill = join(managedRoot, "local-skill");
		await mkdir(localSkill, { recursive: true });
		await writeFile(join(localSkill, "SKILL.md"), "local", "utf8");

		const archivePath = await writeDiscoveryCheckout(checkoutDir, [
			"greet",
			"local-skill",
		]);
		const { restore: restoreFetch } = withMockedBranchSync(archivePath);

		try {
			await expect(
				syncManagedSkills(discoverySource(), dotfilesDir),
			).rejects.toThrow("does not own");

			// The refusal happens during discovery, before anything installs.
			expect(await readFile(join(localSkill, "SKILL.md"), "utf8")).toBe(
				"local",
			);
			expect(await exists(join(managedRoot, "greet"))).toBe(false);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("discovery sync fails loudly when upstream ships no skills", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "discovery-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const checkoutDir = join(tempDir, "checkout");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		const archivePath = await writeDiscoveryCheckout(checkoutDir, ["greet"]);
		const { restore: restoreFetch } = withMockedBranchSync(archivePath);

		try {
			await syncManagedSkills(discoverySource(), dotfilesDir);

			// The checkout now ships only the assets directory, so discovery
			// would empty the collection; that must stop the update instead.
			// The helper only adds files, so clear the synced skill first.
			await rm(checkoutDir, { recursive: true, force: true });
			await writeDiscoveryCheckout(checkoutDir, []);

			await expect(
				syncManagedSkills(discoverySource(), dotfilesDir),
			).rejects.toThrow("found no skills");

			expect(
				await exists(join(managedRoot, "greet", "SKILL.md"), {
					isFile: true,
				}),
			).toBe(true);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

const NPM_SOURCE: ManagedSkillSource = {
	channel: "npm",
	displayName: "Demo",
	manifestFile: ".demo-source.json",
	repository: "@example/demo-skill",
	ref: "latest",
	skills: [{ name: "greet", sourcePath: "package" }],
	tempPrefix: "demo-test-",
	transactionLabel: "demo",
	userAgent: "dotfiles-cli-test",
};

const TEST_TARBALL =
	"https://registry.npmjs.org/@example/demo-skill/-/demo-skill-1.2.3.tgz";

/** Pack a skill the way npm does: every file under a `package/` root. */
async function writeNpmTarball(tempDir: string): Promise<string> {
	const packDir = join(tempDir, "pack");
	const skillDir = join(packDir, "package");
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		"---\nname: greet\ndescription: test\n---\n",
		"utf8",
	);

	const archivePath = join(tempDir, "package.tgz");
	expect(await runTar(["-czf", archivePath, "-C", packDir, "package"])).toBe(
		true,
	);

	return archivePath;
}

async function sha512Integrity(path: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-512", await readFile(path)),
	);

	return `sha512-${btoa(String.fromCharCode(...digest))}`;
}

/** Mock the npm registry so `latest` resolves to 1.2.3 and its tarball. */
function withMockedNpmFetch(
	archivePath: string,
	version: Record<string, unknown>,
): () => void {
	const originalFetch = globalThis.fetch;

	globalThis.fetch = ((
		input: string | URL | Request,
		_init?: RequestInit,
	) => {
		const url = String(input instanceof Request ? input.url : input);

		if (url === "https://registry.npmjs.org/@example/demo-skill/latest") {
			return Promise.resolve(
				new Response(JSON.stringify(version), { status: 200 }),
			);
		}

		if (url === TEST_TARBALL) {
			return Promise.resolve(
				new Response(readFileSync(archivePath), { status: 200 }),
			);
		}

		return Promise.reject(new Error(`unexpected fetch: ${url}`));
	}) as unknown as typeof fetch;

	return () => {
		globalThis.fetch = originalFetch;
	};
}

test("npm-channel sync installs the dist-tag's version pinned to its gitHead", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");
	const managedRoot = join(
		dotfilesDir,
		"Configs",
		"agents",
		".agents",
		"skills",
	);

	try {
		const archivePath = await writeNpmTarball(tempDir);
		const restoreFetch = withMockedNpmFetch(archivePath, {
			version: "1.2.3",
			gitHead: TEST_SHA,
			dist: {
				integrity: await sha512Integrity(archivePath),
				tarball: TEST_TARBALL,
			},
		});

		try {
			const result = await syncManagedSkills(NPM_SOURCE, dotfilesDir);

			expect(result).toEqual({
				resolvedRef: "1.2.3",
				resolvedSha: TEST_SHA,
				skillCount: 1,
				skills: ["greet"],
			});
			expect(
				await exists(join(managedRoot, "greet", "SKILL.md"), {
					isFile: true,
				}),
			).toBe(true);

			const manifest = JSON.parse(
				await readFile(join(managedRoot, ".demo-source.json"), "utf8"),
			) as { repository: string; ref: string; resolvedSha: string };
			expect(manifest.repository).toBe(
				"https://www.npmjs.com/package/@example/demo-skill",
			);
			expect(manifest.ref).toBe("1.2.3");
			expect(manifest.resolvedSha).toBe(TEST_SHA);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("npm-channel sync rejects a tarball that fails its integrity check", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));
	const dotfilesDir = join(tempDir, "dotfiles");

	try {
		const archivePath = await writeNpmTarball(tempDir);
		const restoreFetch = withMockedNpmFetch(archivePath, {
			version: "1.2.3",
			gitHead: TEST_SHA,
			dist: { integrity: `sha512-${"A".repeat(86)}==`, tarball: TEST_TARBALL },
		});

		try {
			await expect(
				syncManagedSkills(NPM_SOURCE, dotfilesDir),
			).rejects.toThrow("does not match its published integrity");
			expect(
				await exists(
					join(dotfilesDir, "Configs", "agents", ".agents", "skills", "greet"),
				),
			).toBe(false);
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});

test("npm-channel sync refuses a version published without a gitHead", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "managed-sync-test-"));

	try {
		const archivePath = await writeNpmTarball(tempDir);
		const restoreFetch = withMockedNpmFetch(archivePath, {
			version: "1.2.3",
			dist: {
				integrity: await sha512Integrity(archivePath),
				tarball: TEST_TARBALL,
			},
		});

		try {
			await expect(
				syncManagedSkills(NPM_SOURCE, join(tempDir, "dotfiles")),
			).rejects.toThrow("@example/demo-skill@1.2.3 records no gitHead commit");
		} finally {
			restoreFetch();
		}
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
});
