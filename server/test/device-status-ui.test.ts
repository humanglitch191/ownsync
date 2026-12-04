import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

class Element {
	children: unknown[] = [];
	content = {firstChild: null};
	append(...values: unknown[]) { this.children.push(...values); }
	replaceChildren(...values: unknown[]) { this.children = values; }
	setAttribute() {}
	events = new Map<string, () => void>();
	addEventListener(name: string, fn: () => void) { this.events.set(name, fn); }
	remove() {}
	clickText(label: string): boolean {
		if (String(this) === label && this.events.has("click")) { this.events.get("click")!(); return true; }
		return this.children.some(el => el instanceof Element && el.clickText(label));
	}
	toString(): string { return this.children.join(" "); }
}
function dashboard(saved = new Map<string,string>()) {
	const document = {createElement: () => new Element(), getElementById: () => new Element(), addEventListener() {}};
	const context = createContext({document, window: {}, location: {hash: ""}, Node: Element, localStorage: {getItem: (key: string) => saved.get(key), setItem: (key: string, value: string) => saved.set(key, value)}});
	runInContext(readFileSync(new URL("../public/app.js", import.meta.url), "utf8"), context);
	return (expression: string) => String(runInContext(expression, context));
}

test("the dashboard identifies a stopped device and explains automatic Worker updates", () => {
	const render = dashboard();
	assert.match(render('deviceRow({id:"ABCD0001",name:"iPad",updateNeeded:true})'), /iPad has stopped syncing until it.s updated/);
	// A repository made by Cloudflare's Deploy button has no updater workflow: the update card says where to copy it.
	const auto = render('o={update:"0.2.7",autoUpdate:true};notice()');
	assert.match(auto, /checks daily and installs an unchanged signed release at least three days after it first saw it/);
	assert.match(auto, /Run workflow skips the wait and is required for releases that change how your Worker stores data/);
	assert.match(auto, /no Update Ownsync workflow .* add it to yours as \.github\/workflows\/update-ownsync\.yml/);
	assert.match(auto, /copy it from Ownsync’s repository/);
	// The fake elements above don't keep attributes, so the link's target is checked in the source itself.
	assert.ok(readFileSync(new URL("../public/app.js", import.meta.url), "utf8").includes("https://github.com/humanglitch191/ownsync/blob/release/server/.github/workflows/update-ownsync.yml"));
	assert.match(render('o={update:"0.2.7",autoUpdate:false};notice()'), /Open the Update Ownsync workflow on GitHub and choose Run workflow/);
});

test("the vault dashboard dismisses an unnamed refusal until a newer one arrives", () => {
	const saved = new Map<string,string>();
	const original = dashboard(saved);
	const at = Date.UTC(2026, 5, 20);
	const card = (id: string, time: number) => `deviceCard({id:${JSON.stringify(id)}, devices:[], unidentifiedUpdateAt:${time}})`;
	const expected = `An older Ownsync device tried to connect on ${new Date(at).toLocaleDateString()} and needs updating. Update Ownsync on all your devices.`;
	assert.ok(original(card("first", at)).includes(expected));
	assert.equal(original(card("first", at) + '.clickText("Dismiss")'), "true");
	const reopened = dashboard(saved);
	assert.doesNotMatch(reopened(card("first", at)), /older Ownsync device/);
	assert.match(reopened(card("other", at)), /older Ownsync device/);
	assert.match(reopened(card("first", at + 1)), /older Ownsync device/);
});
