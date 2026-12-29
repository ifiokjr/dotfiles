import {
	installManagedSkillsFromCheckout,
	type ManagedSkillOptions,
	type ManagedSkillSource,
	syncManagedSkills,
	verifyManagedSkillDeployment,
} from "./managed_skills.ts";

// Sculta ships its agent skill in the CLI repository. Tracking the latest
// release keeps the skill on the same version as the `sculta` binary that
// ifiokjr/nixpkgs packages from that release's archives.
const SCULTA_SOURCE: ManagedSkillSource = {
	compatibilityRoots: [".pi/agent/skills"],
	channel: "release",
	displayName: "Sculta skill",
	manifestFile: ".sculta-source.json",
	repository: "wrong-nebula/sculta",
	ref: "main",
	skills: [
		{
			name: "sculta",
			sourcePath: "skills/sculta",
		},
	],
	tempPrefix: "dot-sculta-",
	transactionLabel: "sculta",
	userAgent: "ifiokjr-dotfiles-sculta-skill-sync",
};

export const SCULTA_SKILLS = SCULTA_SOURCE.skills.map((skill) => skill.name);

/** Confirm every Sculta skill file resolves through each skill path. */
export async function verifyScultaSkillDeployment(
	dotfilesDir: string,
	homeDir: string,
	opts: ManagedSkillOptions = {},
): Promise<string[]> {
	return await verifyManagedSkillDeployment(
		SCULTA_SOURCE,
		dotfilesDir,
		homeDir,
		opts,
	);
}

/** Fetch the latest released Sculta skill and install it into the repository. */
export async function syncScultaSkills(dotfilesDir: string) {
	return await syncManagedSkills(SCULTA_SOURCE, dotfilesDir);
}

/** Replace the Sculta skill directory from an extracted checkout. */
export async function installScultaSkillsFromCheckout(
	checkoutDir: string,
	dotfilesDir: string,
	resolvedSha: string,
): Promise<void> {
	await installManagedSkillsFromCheckout(
		SCULTA_SOURCE,
		checkoutDir,
		dotfilesDir,
		resolvedSha,
	);
}

export { SCULTA_SOURCE };
