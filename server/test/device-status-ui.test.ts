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
	const auto = render('o={version:"0.3.0",update:"0.3.1",updateChannel:"stable"};notice()');
	assert.match(auto, /Ownsync 0.3.1 is available/);
	assert.match(auto, /No schedule confirmed/);
	assert.match(auto, /View updates/);
	const page = render('updatesPage()');
	assert.match(page, /add or replace .*update-ownsync.yml/);
	assert.match(page, /Create link/);
	assert.match(page, /Stable.*Wait 24 hours.*Immediate.*Next check.*Conservative.*Wait 72 hours/);
	assert.match(page, /Run workflow skips the wait and still checks the signature/);
	assert.match(page, /Use it to approve storage changes/);
	assert.match(render('workflowFile'), /^https:\/\/github\.com\/humanglitch191\/ownsync\/blob\/release\/server\/\.github\/workflows\/update-ownsync\.yml$/);
});

test("update status distinguishes repository reports from the live Worker and never infers failure from silence", () => {
	const render = dashboard();
	render('o={version:"0.3.0",updateChannel:"stable",updateLinked:true}');
	assert.match(render('updateSummary()'), /Waiting for a report/);
	const summary = (phase: string, age = 0) => render('o.updateStatus={phase:'+JSON.stringify(phase)+',target:"0.3.1",channel:"stable",reportedAt:Date.now()-'+age+',eligibleAt:Date.now()+60000};updateSummary()');
	assert.match(summary("current"), /Waiting for Cloudflare/);
	assert.match(summary("deploying"), /Waiting for Cloudflare/);
	assert.match(summary("waiting"), /eligible from/);
	assert.match(summary("manual"), /requires a Worker storage review/);
	assert.match(summary("failed"), /reported a failure/);
	assert.match(summary("failed",10800001), /over three hours old/);
	assert.match(render('updatesPage()'), /Replace link.*Revoke link/);
	summary("waiting");
	assert.match(render('o.updateChannel="immediate";updateSummary()'), /Waiting for a report with the new schedule/);
	assert.match(render('o.updateChannel="stable";o.version="0.3.1";updateSummary()'), /0.3.1 is running/);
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
