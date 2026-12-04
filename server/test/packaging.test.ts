// The packaging tripwire: an installed Update Ownsync workflow deploys a release by copying ONLY this
// server/ directory into the user's repository (the rsync step in .github/workflows/update-ownsync.yml,
// by the comment "Workflow files are left alone"). A monorepo build can't notice a src import that reaches
// outside that copy, because the monorepo has the missing file as a sibling. So this test makes the same
// copy the updater makes and builds it the way a deployment would: it fails exactly when a freshly
// installed updater would fail to deploy the release.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// The copy step this test mirrors, read from the workflow itself so the two can't drift apart silently:
//   rsync -a --checksum --delete --exclude .git --exclude .github --exclude .gitignore "$src/server/" "$dir/"
// Everything under server/ is the payload; the --exclude names apply at every depth.
const workflow = readFileSync(new URL("../.github/workflows/update-ownsync.yml", import.meta.url), "utf8");
const copy = workflow.split("\n").find((line) => line.includes("rsync") && line.includes("$src/server/"));
assert.ok(copy, "the Update Ownsync workflow's copy step moved; update this test to mirror it again");
const excluded = [...copy.matchAll(/--exclude\s+(\S+)/g)].map((match) => match[1]!);
assert.ok(excluded.length > 0, "the Update Ownsync workflow's copy step excludes nothing; update this test to mirror it again");

const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "ownsync-packaging-"));
after(() => rmSync(root, { recursive: true, force: true }));

// The export: exactly the updater's payload. node_modules and .wrangler are this checkout's local dev
// artifacts, not payload — the updater copies a clean tag checkout, which never has them — so they are
// skipped here, and node_modules is then linked back in only so the exported tree can run npx wrangler.
const payload = join(root, "payload");
mkdirSync(payload, { recursive: true });
for (const entry of readdirSync(serverRoot, { withFileTypes: true })) {
	if (excluded.includes(entry.name) || entry.name === "node_modules" || entry.name === ".wrangler") continue;
	cpSync(join(serverRoot, entry.name), join(payload, entry.name), { recursive: true });
}
symlinkSync(join(serverRoot, "node_modules"), join(payload, "node_modules"), "dir");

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
