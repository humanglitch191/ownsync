// Run the shipped Bash, Node and Python code. Stub every network, repository and deployment operation.
// The fixture starts with 1.0.0 installed and can serve 1.0.1 and 1.0.2 at synthetic commit IDs.
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/update-ownsync.yml", import.meta.url), "utf8");
const shell = workflow.split("        run: |\n")[1]!.replace(/^          /gm, "");
const now = 1_800_000_000;
const day = 86400;
const token = "0123456789abcdef".repeat(4);
const origin = "https://worker-name.example.workers.dev";
const link = origin + "#" + token;
const first = "1".repeat(40);
const second = "2".repeat(40);
const generation = 17;
const config = '[[durable_objects.bindings]]\nname = "OWNER"\n';

// Some development containers provide Python only through uv. Never download an interpreter.
const probe: SpawnSyncOptionsWithStringEncoding = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
const systemPython = spawnSync("python3", ["-I", "-B", "-c", "import sys, tomllib; print(sys.executable)"], probe);
const python = systemPython.status === 0 ? systemPython :
	spawnSync("uv", ["python", "find", "--offline", "--no-cache", ">=3.11"], probe);
assert.equal(python.status, 0, "Python 3.11+ is required to exercise the workflow's storage guard");

const git = `
if [[ $REPORT_ONLY = true ]]; then echo unexpected-git >> events; exit 9; fi
while [[ $1 = -c || $1 = -C ]]; do shift 2; done
case $1 in
  init|fetch|add|commit) ;;
  cat-file)
    if [[ $2 = -t ]]; then
      if [[ $FAULT = lightweight ]]; then echo commit; else echo tag; fi
    else
      version=$(basename "$3")
      sha=$FIRST
      if [[ $version = 1.0.2 ]]; then sha=$SECOND; fi
      if [[ $FAULT = wrong-tag ]]; then version=1x0x1; fi
      printf 'object %s\\ntype commit\\ntag %s\\n\\n' "$sha" "$version"
    fi ;;
  verify-tag)
    echo "verify $2" >> events
    [[ $FAULT != signature ]] ;;
  show)
    if [[ $2 = refs/notes/ownsync-update:state ]]; then cat state; exit; fi
    version=1.0.1
    if [[ $2 = "$SECOND:server/src/dashboard.ts" ]]; then version=1.0.2; fi
    if [[ $FAULT = wrong-version ]]; then version=1.0.0; fi
    printf 'export const VERSION = "%s";\\n' "$version" ;;
  ls-remote)
    [[ $FAULT != ref-read ]] || exit 1
    [[ -f state ]] || exit 2 ;;
  rev-parse) echo parent ;;
  hash-object) cat > pending; echo blob ;;
  mktree) cat >/dev/null; echo tree ;;
  commit-tree) echo observation ;;
  push)
    case $4 in
      observation:refs/notes/ownsync-update)
        [[ $FAULT != ref-write ]] || exit 1
        cp pending state ;;
      HEAD:refs/heads/main)
        [[ $FAULT != push ]] || exit 1
        echo pushed >> events ;;
      *) exit 2 ;;
    esac ;;
  checkout)
    echo "checkout $3" >> events
    mkdir -p "$RUNNER_TEMP/ownsync/server"
    if [[ -f candidate.toml ]]; then cp candidate.toml "$RUNNER_TEMP/ownsync/server/wrangler.toml"; fi ;;
  diff) exit 1 ;;
  *) exit 2 ;;
esac`;

// Preload in the workflow's Node process. Throw with sensitive details to catch accidental logging.
const http = `
const fs = require("node:fs");
global.fetch = async (url, init) => {
  const { method, redirect, headers, body, signal } = init;
  const payload = JSON.parse(body);
  fs.appendFileSync("requests", JSON.stringify({url, method, redirect, headers, payload,
    timeout: signal instanceof AbortSignal, args: process.argv}) + "\\n");
  fs.appendFileSync("events", payload.phase + "\\n");
  const e = process.env;
  const fault = payload.phase === "check" ? e.REPLY : e.REPORT_FAIL;
  const sensitive = url + headers.Authorization + "::error::injected";
  if (fault === "offline") throw Error(sensitive);
  if (fault === "timeout") throw new DOMException(sensitive, "TimeoutError");
  if (fault.startsWith("cause:")) throw Error(sensitive, { cause: Object.assign(Error(sensitive), { code: fault.slice(6) }) });
  if (fault === "html-403") return new Response(sensitive, { status: 403, headers: {
    "Content-Type": 'Text/HTML ; boundary="' + sensitive + '"', "cf-mitigated": "challenge, " + sensitive,
  } });
  if (fault === "lookalike-403") return new Response(sensitive, { status: 403, headers: {
    "Content-Type": "text/html-injected; detail=" + sensitive, "cf-mitigated": "Challenge",
  } });
  if (fault.startsWith("challenge:")) return Response.json({ channel: "stable", generation: 17, ok: true }, {
    status: Number(fault.slice(10)), headers: { "cf-mitigated": "challenge", "x-private": sensitive },
  });
  if (fault.startsWith("http:")) return new Response(sensitive, { status: Number(fault.slice(5)), statusText: "injected" });
  if (fault === "redirect") return Response.redirect(sensitive);
  if (fault === "unavailable") return new Response(sensitive, {status: 503});
  if (fault === "malformed") return new Response(sensitive);
  if (fault === "huge") return new Response(sensitive.repeat(500));
  if (fault === "utf8") return new Response(Uint8Array.of(255));
  if (fault === "empty") return new Response(null, {status: 204});
  if (fault === "null") return Response.json(null);
  if (fault === "bad-ack") return Response.json({ok: sensitive});
  if (payload.phase !== "check" && e.STALE) return new Response("stale", {status: 409});
  if (payload.phase !== "check") return Response.json({ok: true});
  return Response.json({channel: e.REPLY, ...JSON.parse(e.SETTINGS)});
};`;

interface Options {
	link?: string;
	variable?: string;
	reply?: string;
	settings?: { generation?: unknown };
	stale?: boolean;
	installedConfig?: string | null;
	candidateConfig?: string | null;
	manual?: boolean;
	reportOnly?: boolean;
	reportFail?: boolean | string;
	fault?: string;
	releases?: string;
	state?: string;
	time?: number;
}

function run(options: Options = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ownsync-update-"));
	try {
		const put = (name: string, text: string) => writeFileSync(join(dir, name), text, { mode: 0o700 });
		const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim() : "";
		const stub = (name: string, script: string) => put(name, `#!/bin/bash
set -eo pipefail
if [[ -n $OWNSYNC_UPDATE_LINK$UPDATE_TOKEN$UPDATE_ORIGIN ]]; then echo leaked >> events; exit 9; fi
${script}`);
		stub("git", git);
		stub("gh", 'if [[ $FAULT = releases ]]; then echo injected >&2; exit 1; fi; printf "%s\\n" "$RELEASES"');
		stub("date", 'if [[ $1 = +%s ]]; then echo "$NOW"; else /bin/date "$@"; fi');
		stub("rsync", 'echo copy >> events; [[ $FAULT != copy ]]');
		put("http.cjs", http);
		mkdirSync(join(dir, "src"));
		put("src/dashboard.ts", 'export const VERSION = "1.0.0";\n');
		if (options.installedConfig !== null) put("wrangler.toml", options.installedConfig ?? config);
		if (options.candidateConfig !== null) put("candidate.toml", options.candidateConfig ?? config);
		if (options.state) put("state", options.state);
		const result = spawnSync("/bin/bash", ["-e", "-c", "exec 2>stderr\n" + shell], {
			cwd: dir, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: [dir, dirname(python.stdout.trim()), dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
				LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
				NODE_OPTIONS: "--require=./http.cjs",
				RUNNER_TEMP: dir, GITHUB_REF: "refs/heads/main", GH_TOKEN: "synthetic",
				GITHUB_EVENT_NAME: options.manual ? "workflow_dispatch" : "schedule",
				REPORT_ONLY: options.reportOnly ? "true" : "false",
				OWNSYNC_UPDATE_LINK: options.link ?? link, OWNSYNC_UPDATE_CHANNEL: options.variable ?? "",
				FIRST: first, SECOND: second, RELEASES: options.releases ?? "1.0.1", NOW: String(options.time ?? now),
				FAULT: options.fault ?? "", REPLY: options.reply ?? "stable",
				REPORT_FAIL: options.reportFail === true ? "offline" : options.reportFail || "",
				SETTINGS: JSON.stringify(options.settings ?? { generation }), STALE: options.stale ? "1" : "",
			},
		});
		assert.ifError(result.error);
		const stderr = result.stderr + readFileSync(join(dir, "stderr"), "utf8");
		const log = result.stdout + stderr;
		for (const secret of [token, origin, "synthetic", "Bearer ", "injected"]) assert.ok(!log.includes(secret), log);
		const events = read("events").split("\n").filter(Boolean);
		assert.ok(!events.includes("leaked"));
		const posts = read("requests").split("\n").filter(Boolean).map(line => {
			const { args, payload, ...request } = JSON.parse(line);
			assert.deepEqual(request, {
				url: origin + "/api/update-run", method: "POST", redirect: "manual", timeout: true,
				headers: { Authorization: "Bearer " + token, "Content-Type": "application/json",
					Accept: "application/json", "User-Agent": "Ownsync updater" },
			});
			assert.ok(!JSON.stringify(args).includes(token) && !JSON.stringify(args).includes(origin));
			return payload;
		});
		assert.ok(!existsSync(join(dir, "injected")));
		return { code: result.status, log, stdout: result.stdout, stderr,
			events, posts, state: read("state"), pushed: events.includes("pushed") };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const check = { phase: "check" };
const failed = { phase: "failed", generation };
const deploy = { phase: "deploying", target: "1.0.1", generation };
const manualRequired = { phase: "manual", target: "1.0.1", generation };

test("hourly and manual triggers, secrets only via env, published stable filter and pinned verification", () => {
	assert.match(workflow, /cron: "41 \* \* \* \*"/);
	assert.match(workflow, /workflow_dispatch:/);
	assert.match(workflow, /report_only:\n +description: Check reporting only\n +type: boolean\n +default: false/);
	assert.ok(workflow.includes("REPORT_ONLY: ${{ inputs.report_only }}"));
	assert.ok(workflow.includes("OWNSYNC_UPDATE_LINK: ${{ secrets.OWNSYNC_UPDATE_LINK }}"));
	assert.ok(workflow.includes("OWNSYNC_UPDATE_CHANNEL: ${{ vars.OWNSYNC_UPDATE_CHANNEL }}"));
	assert.ok(!shell.includes("${{"));
	assert.ok(shell.includes("select((.draft or .prerelease) | not)"));
	assert.ok(shell.includes('namespaces="git" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKmGr6jezQ/ds6snzV6svfiMo5oSsip77TgPhJq5Gdaq'));
	assert.ok(shell.includes('gpg.ssh.allowedSignersFile="$signers" verify-tag'));
});

test("unlinked uses the repository variable or stable by default, without posting", () => {
	for (const [variable, delay] of [["", day], ["stable", day], ["conservative", 3 * day], ["immediate", 0]] as const) {
		const options = { link: "", variable };
		const start = run(options);
		assert.equal(start.code, 0, start.log);
		assert.deepEqual(start.posts, []);
		assert.equal(start.state, `1.0.1 ${first} ${now}`);
		assert.equal(start.pushed, delay === 0);
		if (delay) {
			assert.equal(run({ ...options, state: start.state, time: now + delay - 1 }).pushed, false);
			assert.equal(run({ ...options, state: start.state, time: now + delay }).pushed, true);
		}
	}
	const bad = run({ link: "", variable: "$(touch injected)" });
	assert.equal(bad.code, 1);
	assert.equal(bad.pushed, false);
});

test("linked channel overrides repository settings and uses first observation down to the second", () => {
	for (const [channel, delay] of [["stable", day], ["conservative", 3 * day], ["immediate", 0]] as const) {
		const options = { variable: delay ? "immediate" : "conservative", reply: channel };
		const start = run(options);
		assert.equal(start.code, 0, start.log);
		if (delay) {
			const waiting = { phase: "waiting", generation, target: "1.0.1", eligibleAt: (now + delay) * 1000 };
			assert.deepEqual(start.posts, [check, waiting]);
			const later = run({ ...options, state: start.state, time: now + delay - 1 });
			assert.deepEqual(later.posts, [check, waiting]);
			assert.equal(later.pushed, false);
		}
		const ready = delay ? run({ ...options, state: start.state, time: now + delay }) : start;
		assert.equal(ready.code, 0, ready.log);
		assert.deepEqual(ready.posts, [check, deploy]);
		assert.deepEqual(ready.events, ["check", "verify refs/tags/1.0.1", "checkout " + first, "copy", "pushed", "deploying"]);
	}
});

test("current identifies the installed repository version and never downgrades", () => {
	const result = run({ releases: "0.9.9\n1.0.0\n2.0.0-rc\n2.01.0\n2.0." + "9".repeat(30) + "\n$(touch injected)" });
	assert.equal(result.code, 0, result.log);
	assert.deepEqual(result.events, ["check", "current"]);
	assert.deepEqual(result.posts, [check, { phase: "current", target: "1.0.0", generation }]);
});

const diagnostic = { manual: true, reportOnly: true };

test("report-only submits current with the checked generation and leaves Git and notes alone", () => {
	const state = `1.0.1 ${first} ${now}`;
	const result = run({ ...diagnostic, releases: "1.0.0\n0.9.9\n2.0.0-rc", reply: "conservative", state });
	assert.equal(result.code, 0, result.log);
	assert.equal(result.stdout, "Dashboard update channel: conservative.\nReported Ownsync 1.0.0 as current.\n");
	assert.equal(result.stderr, "");
	assert.deepEqual(result.posts, [check, { phase: "current", target: "1.0.0", generation }]);
	assert.deepEqual(result.events, ["check", "current"]);
	assert.equal(result.state, state);
});

test("report-only stops for a newer listing, broken link, or failed listing without repairing or reporting", () => {
	const newer = run(diagnostic);
	assert.equal(newer.code, 0, newer.log);
	assert.match(newer.stdout, /A newer Ownsync release is listed/);
	assert.deepEqual(newer.events, ["check"]);
	assert.deepEqual(newer.posts, [check]);
	for (const options of [{ link: "" }, { link: link + "!" }, { fault: "releases" }]) {
		const result = run({ ...diagnostic, ...options });
		assert.equal(result.code, 1, result.log);
		assert.deepEqual(result.events, options.fault ? ["check"] : []);
		assert.deepEqual(result.posts, options.fault ? [check] : []);
	}
});

test("dashboard diagnostics expose only fixed reasons on stderr for check and report", () => {
	for (const [reply, reason] of [
		["http:401", "HTTP 401 (authorization rejected)"],
		["http:403", "HTTP 403 (request forbidden)"],
		["html-403", "HTTP 403 (request forbidden, HTML reply)"],
		["lookalike-403", "HTTP 403 (request forbidden)"],
		["challenge:403", "Cloudflare challenge"],
		["challenge:200", "Cloudflare challenge"],
		["http:404", "HTTP 404 (update endpoint unavailable)"],
		["http:409", "HTTP 409 (update settings conflict)"],
		["http:422", "HTTP 4xx (request rejected)"],
		["http:429", "HTTP 429 (rate limited)"],
		["http:503", "HTTP 503 (server error)"],
		["http:522", "HTTP 5xx (server error)"],
		["redirect", "HTTP 3xx (redirect rejected)"],
		["malformed", "non-JSON reply"],
		["huge", "oversized reply"],
		["utf8", "invalid UTF-8 reply"],
		["empty", "invalid reply"],
		["null", "invalid reply"],
		["offline", "network request failed"],
		["cause:ENOTFOUND", "DNS lookup failed"],
		["cause:CERT_HAS_EXPIRED", "TLS connection failed"],
		["cause:UND_ERR_CONNECT_TIMEOUT", "request timed out"],
		["timeout", "request timed out"],
	]) {
		for (const phase of ["check", "report"]) {
			const result = run({ ...diagnostic, releases: "1.0.0", ...(phase === "check" ? { reply } : { reportFail: reply }) });
			assert.equal(result.code, 1, result.log);
			assert.equal(result.stderr, `Ownsync dashboard ${phase} failed: ${reason}.\n`);
			assert.deepEqual(result.events, phase === "check" ? ["check"] : ["check", "current"]);
			assert.doesNotMatch(result.stdout, /Reported Ownsync/);
		}
	}
	for (const [options, reason] of [
		[{ reply: "$(touch injected)" }, "check failed: invalid channel"],
		[{ settings: { generation: link } }, "check failed: invalid generation"],
		[{ reportFail: "bad-ack" }, "report failed: invalid report acknowledgement"],
	] as const) {
		const result = run({ ...diagnostic, ...options, releases: "1.0.0" });
		assert.equal(result.code, 1, result.log);
		assert.equal(result.stderr, `Ownsync dashboard ${reason}.\n`);
	}
});

test("wait for the next eligible release and select the newest eligible signed commit", () => {
	const options = { releases: "1.0.1\n1.0.2", state: `1.0.1 ${first} ${now - 60}` };
	const start = run(options);
	assert.deepEqual(start.posts, [check, { phase: "waiting", generation, target: "1.0.1", eligibleAt: (now + day - 60) * 1000 }]);
	const ready = run({ ...options, state: start.state, time: now + day - 60 });
	assert.ok(ready.events.includes("checkout " + first));
	const both = run({ ...options, state: start.state, time: now + day });
	assert.ok(both.events.includes("checkout " + second));
});

test("changed tag refuses even manual dispatch and keeps the warning through the restarted wait", () => {
	const moved = run({ manual: true, state: `1.0.1 ${second} ${now - 4 * day}` });
	assert.equal(moved.code, 1);
	assert.deepEqual(moved.posts, [check, failed]);
	assert.equal(moved.state, `1.0.1 ${first} ${now} moved`);
	assert.equal(moved.pushed, false);
	const later = run({ state: moved.state, time: now + 3600 });
	assert.equal(later.code, 1);
	assert.deepEqual(later.posts, [check, failed]);
	assert.equal(later.pushed, false);
	assert.equal(run({ state: moved.state, time: now + day }).pushed, true);
});

test("a damaged observation fails closed without evaluating its contents", () => {
	const state = `1.0.1 ${first} $(touch injected)`;
	const result = run({ state, reply: "immediate" });
	assert.equal(result.code, 1);
	assert.deepEqual(result.posts, [check, failed]);
	assert.equal(result.state, state);
	assert.equal(result.pushed, false);
});

test("storage changes fail distinctly as manual, dispatch skips timing and storage only", () => {
	const candidateConfig = config + '[[migrations]]\ntag = "v1"\n';
	const blocked = run({ candidateConfig, reply: "immediate" });
	assert.equal(blocked.code, 1);
	assert.deepEqual(blocked.posts, [check, manualRequired]);
	assert.equal(blocked.pushed, false);
	const repaired = run({ candidateConfig, manual: true, releases: "1.0.1\n1.0.2" });
	assert.equal(repaired.code, 0, repaired.log);
	assert.deepEqual(repaired.posts, [check, { phase: "deploying", target: "1.0.2", generation }]);
	assert.ok(repaired.pushed);
});

test("storage comparison accepts equivalent TOML and ignores unrelated environment settings", () => {
	const installedConfig = config + `
[[migrations]]
tag = "v1"
new_sqlite_classes = ["Owner"]
[[env."stage.us".durable_objects.bindings]]
name = "STAGE"
[env.dev.vars]
LOG = "yes"`;
	const candidateConfig = `
name = "different"
env."stage.us".durable_objects.bindings = [{name = 'STAGE'}]
durable_objects = { bindings = [{ name = 'OWNER' }] }
migrations = [{ new_sqlite_classes = ['Owner'], tag = 'v1' }] # rearranged
[env.prod.vars]
LOG = "no"`;
	const result = run({ installedConfig, candidateConfig, reply: "immediate" });
	assert.equal(result.code, 0, result.log);
	assert.deepEqual(result.posts, [check, deploy]);
	assert.ok(result.pushed);
});

test("dotted and inline storage changes at the root or in environments require manual review", () => {
	for (const [before, after] of [
		['durable_objects.bindings = [{name="A"}]', 'durable_objects.bindings = [{name="B"}]'],
		['durable_objects = { bindings = [{ name="A" }] }', 'durable_objects = { bindings = [] }'],
		['migrations = [{tag="1"},{tag="2"}]', 'migrations = [{tag="2"},{tag="1"}]'],
		['env.prod.migrations = [{tag="1"}]', 'env.prod.migrations = [{tag="2"}]'],
		['env = {prod = {durable_objects = {bindings = []}}}', 'env.dev.durable_objects.bindings = []'],
		['env.prod.durable_objects.bindings = []', 'env.prod.vars.KEY = "value"'],
	]) {
		const result = run({ installedConfig: before, candidateConfig: after, reply: "immediate" });
		assert.equal(result.code, 1, before);
		assert.deepEqual(result.posts, [check, manualRequired]);
		assert.ok(!result.events.includes("copy"));
	}
});

test("missing or invalid TOML fails closed on either side, manual repair skips this guard", () => {
	for (const invalid of [null, "", "[broken", "env = false", "durable_objects.bindings = 1", 'migrations = "bad"']) {
		for (const options of [{ installedConfig: invalid }, { candidateConfig: invalid }]) {
			const result = run({ ...options, reply: "immediate" });
			assert.equal(result.code, 1);
			assert.deepEqual(result.posts, [check, manualRequired]);
			assert.ok(!result.events.includes("copy"));
		}
	}
	for (const options of [{ installedConfig: null }, { candidateConfig: "[broken" }]) {
		const repair = run({ ...options, manual: true });
		assert.ok(repair.pushed, repair.log);
		assert.deepEqual(repair.posts, [check, deploy]);
	}
});

test("invalid links never post or silently fall back on schedule, manual repair remains available", () => {
	for (const bad of [link.replace("https:", "http:"), link.slice(0, -1), origin + "#" + token.toUpperCase(),
		origin + "/other#" + token, origin + "@other.example#" + token, origin + "?x#" + token, link + "\n$(touch injected)"]) {
		const result = run({ link: bad, variable: "immediate" });
		assert.equal(result.code, 1);
		assert.deepEqual(result.events, []);
		assert.deepEqual(result.posts, []);
	}
	const repair = run({ manual: true, link: link + "!" });
	assert.ok(repair.pushed);
	assert.deepEqual(repair.posts, []);
});

test("failed or invalid checks fail closed, even with an immediate repository variable", () => {
	for (const reply of ["offline", "redirect", "unavailable", "malformed", "huge", "$(touch injected)"]) {
		const result = run({ reply, variable: "immediate" });
		assert.equal(result.code, 1, result.log);
		assert.deepEqual(result.posts, [check]);
		assert.deepEqual(result.events, ["check"]);
	}
});

test("scheduled checks require a nonnegative safe integer generation before making any report", () => {
	for (const value of [undefined, null, -1, 1.5, "1", false, Number.MAX_SAFE_INTEGER + 1]) {
		const result = run({ reply: "immediate", settings: { generation: value } });
		assert.equal(result.code, 1);
		assert.deepEqual(result.posts, [check]);
		assert.deepEqual(result.events, ["check"]);
	}
	for (const value of [0, Number.MAX_SAFE_INTEGER]) {
		const result = run({ reply: "immediate", settings: { generation: value } });
		assert.ok(result.pushed, result.log);
		assert.deepEqual(result.posts, [check, { ...deploy, generation: value }]);
	}
});

test("manual checks are best effort and no report follows an invalid check, even on failure", () => {
	for (const options of [{ reply: "offline" }, { reply: "unknown" }, { settings: {} }]) {
		const repair = run({ ...options, manual: true });
		assert.ok(repair.pushed, repair.log);
		assert.deepEqual(repair.posts, [check]);
	}
	const refused = run({ manual: true, reply: "offline", fault: "signature" });
	assert.equal(refused.code, 1);
	assert.equal(refused.pushed, false);
	assert.deepEqual(refused.posts, [check]);
});

test("a stale report rejected after a channel round trip is never retried under a newer generation", () => {
	const result = run({ reply: "immediate", stale: true });
	assert.equal(result.code, 0, result.log);
	assert.ok(result.pushed);
	assert.deepEqual(result.posts, [check, deploy]);
	assert.match(result.log, /::warning::/);
});

test("a failed report never changes a successful push or blocks manual repair", () => {
	for (const manual of [true, false]) {
		const result = run({ manual, reply: "immediate", reportFail: true });
		assert.equal(result.code, 0, result.log);
		assert.ok(result.pushed);
		assert.deepEqual(result.posts, [check, deploy]);
		assert.match(result.log, /::warning::/);
	}
});

test("verification and operational failures report failed, including implicit shell exits", () => {
	for (const fault of ["releases", "signature", "lightweight", "wrong-tag", "wrong-version", "ref-read", "ref-write", "copy", "push"]) {
		const manual = ["signature", "lightweight", "wrong-tag", "wrong-version"].includes(fault);
		const result = run({ manual, reply: "immediate", fault });
		assert.equal(result.code, 1, fault + result.log);
		assert.equal(result.pushed, false);
		assert.deepEqual(result.posts, [check, failed]);
	}
});
