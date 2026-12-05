/*
 * The `npm version` lifecycle (CONTRIBUTING.md, "Release process").
 *
 * - `preversion` (`--check`): stops before anything is changed, committed or
 *   tagged when CHANGELOG.md has no section for the new version. The release
 *   workflow takes the release notes from it, and a tag pushed without them
 *   would have to be deleted and pushed again.
 * - `version`: writes the version into the manifests.
 *
 * Obsidian's community updater reads manifest.json on the default branch and
 * installs the release with that tag, whether or not it is a pre-release. So a
 * pre-release (a version with a hyphen, such as 0.2.0-beta.1) leaves
 * manifest.json and versions.json at the last stable version and only writes
 * manifest-beta.json, which BRAT reads for beta testers. A stable version
 * writes all three, so the beta channel never lags behind the stable one.
 */
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const check = process.argv.includes("--check");
// npm passes the new version to every version script. package.json has it only from
// `version` on: during `preversion` npm_package_version is still the old one.
const targetVersion = process.env.npm_new_version ?? (check ? undefined : process.env.npm_package_version);
if (!targetVersion) throw new Error("Run through `npm version` (npm 7 or newer)");

if (check) {
	const changelog = readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/);
	if (!changelog.some((line) => line.startsWith(`## [${targetVersion}]`))) {
		console.error(
			`CHANGELOG.md has no "## [${targetVersion}]" section. Move the [Unreleased] entries into it, ` +
				"update the links at the bottom, commit, and run npm version again.",
		);
		process.exit(1);
	}
	process.exit(0);
}

const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, "\t") + "\n");

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
writeJson("manifest-beta.json", { ...manifest, version: targetVersion });

if (!targetVersion.includes("-")) {
	writeJson("manifest.json", { ...manifest, version: targetVersion });
	const versions = JSON.parse(readFileSync("versions.json", "utf8"));
	versions[targetVersion] = manifest.minAppVersion;
	writeJson("versions.json", versions);
}
