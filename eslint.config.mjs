import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "version-bump.mjs", "docs"]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.mjs"],
				},
			},
		},
		rules: {
			// The declarative settings API needs Obsidian 1.13; the plugin supports 1.5.7+
			// and its settings change with the account state, which a static schema cannot express.
			"obsidianmd/settings-tab/prefer-setting-definitions": "off",
		},
	},
]);
