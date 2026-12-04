// The scanner installs from the repository root. Releases and Worker updates use
// the standalone lockfiles. Check the packages intentionally shared between them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function packages(path) {
	return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")).packages;
}

const review = packages("../package-lock.json");
const plugin = packages("../plugin/package-lock.json");
const worker = packages("../server/package-lock.json");
function check(owner, names) {
	for (const name of names) {
		const key = "node_modules/" + name;
		assert.equal(review[key]?.version, owner[key].version, `Root review dependency drift: ${name}`);
	}
}

check(plugin, Object.keys({ ...plugin[""].dependencies, ...plugin[""].devDependencies }));
check(worker, [...Object.keys(worker[""].dependencies), "@cloudflare/workers-types", "typescript"]);
