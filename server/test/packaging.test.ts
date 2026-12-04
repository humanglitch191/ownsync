// The packaging tripwire: an installed Update Ownsync workflow deploys a release by copying ONLY this
// server/ directory into the user's repository (the rsync step in .github/workflows/update-ownsync.yml,
// by the comment "Workflow files are left alone"). A monorepo build can't notice a src import that reaches
// outside that copy, because the monorepo has the missing file as a sibling. So this test makes the same
// copy the updater makes and builds it the way a deployment would: it fails exactly when a freshly
// installed updater would fail to deploy the release.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The copy step this test mirrors, read from the workflow itself so the two can't drift apart silently:
//   rsync -a --checksum --delete --exclude .git --exclude .github --exclude .gitignore "$src/server/" "$dir/"
// Everything under server/ is the payload; rsync's --exclude names apply at EVERY depth.
const workflow = readFileSync(new URL("../.github/workflows/update-ownsync.yml", import.meta.url), "utf8");
const copy = workflow.split("\n").find((line) => line.includes("rsync") && line.includes("$src/server/"));
assert.ok(copy, "the Update Ownsync workflow's copy step moved; update this test to mirror it again");
const excluded = [...copy.matchAll(/--exclude\s+(\S+)/g)].map((match) => match[1]!);
assert.ok(excluded.length > 0, "the Update Ownsync workflow's copy step excludes nothing; update this test to mirror it again");

// This checkout's local dev artifacts, never payload: the updater copies a clean tag checkout, which has
// no node_modules and no .wrangler. They are dropped like the workflow's excludes, and node_modules is then
// linked back in only so the exported tree can run npx wrangler.
const localArtifacts = ["node_modules", ".wrangler"];

/** Copy `from` to `to` as the updater's rsync does: the parsed --exclude names (plus local artifacts) dropped at every depth. */
function exportTree(from: string, to: string) {
	cpSync(from, to, {
		recursive: true,
		filter: (source) => !excluded.includes(basename(source)) && !localArtifacts.includes(basename(source)),
	});
}

const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "ownsync-packaging-"));
after(() => rmSync(root, { recursive: true, force: true }));

// The export: exactly the updater's payload.
const payload = join(root, "payload");
exportTree(serverRoot, payload);
symlinkSync(join(serverRoot, "node_modules"), join(payload, "node_modules"), "dir");

test("the export drops the workflow's excludes at every depth, not just the root", () => {
	// The probe that caught this test's first version filtering only the root: a payload built that way
	// keeps nested .git, .github and .gitignore entries that the updater's rsync drops, so the test would
	// build more than an installed updater deploys. Scratch tree, same exportTree, every exclude at depth.
	const scratch = join(root, "scratch");
	for (const [dir, file] of [
		["", "keep.txt"], [".git", "HEAD"], ["src", "keep.ts"], ["src", ".gitignore"],
		["src/.git", "HEAD"], ["src/.github/workflows", "nested.yml"], ["src/deep", "keep.txt"],
		["src/deep", ".gitignore"], ["src/deep/nested/.git", "config"],
	] as const) mkdirSync(join(scratch, dir, file), { recursive: true });
	const exported = join(root, "exported");
	exportTree(scratch, exported);
	assert.ok(existsSync(join(exported, "keep.txt")), "the export dropped an ordinary file at the root");
	assert.ok(existsSync(join(exported, "src/keep.ts")), "the export dropped an ordinary file at depth");
	for (const [where, name] of [
		["", excluded[0]!], ["", excluded[1]!], ["", excluded[2]!],
		["src", excluded[0]!], ["src", excluded[1]!], ["src", excluded[2]!],
		["src/deep", excluded[2]!], ["src/deep/nested", excluded[0]!],
	] as const) assert.ok(!existsSync(join(exported, where, name)), `the export kept ${join(where, name)}, which the updater's rsync drops`);
});

test("the updater's server/-only payload builds on its own", { timeout: 180_000 }, async () => {
	// Its own process group: npx starts wrangler, which may start helpers, and this must not leak them.
	const out = join(root, "dry-run-build");
	const dry = spawn("npx", ["wrangler", "deploy", "--dry-run", "--outdir", out], {
		cwd: payload,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, CI: "true", WRANGLER_SEND_ANALYTICS: "false" },
	}) as ChildProcess;
	const tail: string[] = [];
	const keep = (stream: NodeJS.ReadableStream | null) => stream?.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n")) { const t = line.trim(); if (t) { tail.push(t); if (tail.length > 40) tail.shift(); } }
	});
	keep(dry.stdout);
	keep(dry.stderr);
	let settled!: (code: number | null) => void;
	const exit = new Promise<number | null>((resolve) => { settled = resolve; });
	dry.on("exit", settled);
	const timer = setTimeout(() => { try { process.kill(-dry.pid!, "SIGKILL"); } catch { /* already gone */ } }, 150_000);
	try {
		const code = await exit;
		assert.equal(code, 0, `an installed updater copies only server/ and that payload no longer builds; wrangler's last output:\n${tail.map((l) => "  " + l).join("\n")}`);
		assert.ok(readdirSync(out).length > 0, "wrangler's dry run exited 0 but emitted no build");
	} finally {
		clearTimeout(timer);
	}
});
