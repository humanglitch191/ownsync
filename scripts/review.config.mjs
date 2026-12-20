// Source checks for the newest documented community scanner layer.
// The directory also checks submission metadata and release artifacts separately.
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	...obsidianmd.configs.recommended,
	{
		files: ["plugin/src/**/*.ts", "server/src/**/*.ts", "server/public/**/*.js", "server/dashboard.d.ts", "protocol/ownsync.ts"],
		languageOptions: {
			parserOptions: { projectService: true, tsconfigRootDir: process.cwd() },
		},
		rules: {
			// These are disabled in every documented scanner layer.
			"@typescript-eslint/restrict-template-expressions": "off",
			"@typescript-eslint/no-base-to-string": "off",
			"import/no-unresolved": "off",
			"no-undef": "off",
			"@typescript-eslint/no-unsafe-member-access": "warn",
			"@typescript-eslint/no-unsafe-assignment": "warn",
			"@typescript-eslint/no-unsafe-argument": "warn",
			"@typescript-eslint/no-unsafe-call": "warn",
			"@typescript-eslint/no-unsafe-return": "warn",
			"obsidianmd/commands/no-command-in-command-id": "warn",
			"obsidianmd/commands/no-plugin-id-in-command-id": "warn",
			"obsidianmd/prefer-create-el": "warn",
			"no-eval": "error",
			"@typescript-eslint/no-implied-eval": "error",
			"no-unsanitized/method": "error",
			"no-unsanitized/property": "error",
			"obsidianmd/regex-lookbehind": "error",
			"obsidianmd/no-forbidden-elements": "error",
		},
	},
]);
