import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

class Element {
	children: unknown[] = [];
	attributes: Record<string, string> = {};
	readonly ownerDocument: object;
	readonly tagName: string;
	readonly namespaceURI: string | null;
	constructor(ownerDocument: object, tagName: string, namespaceURI: string | null = null) {
		this.ownerDocument = ownerDocument;
		this.tagName = tagName;
		this.namespaceURI = namespaceURI;
	}
	append(...values: unknown[]) { this.children.push(...values); }
	replaceChildren(...values: unknown[]) { this.children = values; }
	setAttribute(name: string, value: string) { this.attributes[name] = value; }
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
	const document = {
		createElement(tag: string) { return new Element(this, tag); },
		createElementNS(namespace: string, tag: string) { return new Element(this, tag, namespace); },
		getElementById() { return this.createElement("div"); },
		addEventListener() {},
	};
	const localStorage = {getItem: (key: string) => saved.get(key), setItem: (key: string, value: string) => saved.set(key, value)};
	const context = createContext({window: {document, location: {hash: ""}, Node: Element, localStorage}});
	runInContext(readFileSync(new URL("../public/app.js", import.meta.url), "utf8"), context);
	return (expression: string) => String(runInContext(expression, context));
}

test("the dashboard accepts passkey response shapes without assuming a shared browser prototype", () => {
	const render = dashboard();
	render(`const bytes = new ArrayBuffer(8);
		const registration = { clientDataJSON: bytes, attestationObject: bytes };
		const assertion = { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes };
		const check = (response, getClientExtensionResults = () => ({})) =>
			isPasskey({id: "test", type: "public-key", rawId: bytes, response, getClientExtensionResults});`);
	assert.equal(render("check(registration)"), "true");
	assert.equal(render("check({...registration, getTransports: () => []})"), "true");
	assert.equal(render("check(assertion)"), "true");
	assert.equal(render("isPasskey(null)"), "false");
	assert.equal(render("check(assertion, false)"), "false");
	assert.equal(render("check({...registration, getTransports: true})"), "false");
	assert.equal(render("check({clientDataJSON: bytes, signature: bytes})"), "false");
});

test("dashboard icons preserve their SVG namespace, attributes, and shapes", () => {
	const render = dashboard();
	const icon = JSON.parse(render(`JSON.stringify(svg(PHONE, 16, 1.75),
		["tagName", "namespaceURI", "attributes", "children", "width", "height", "viewBox", "fill",
			"stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "aria-hidden", "x", "y", "rx", "d"])`));
	const namespaceURI = "http://www.w3.org/2000/svg";
	assert.deepEqual(icon, {
		tagName: "svg", namespaceURI,
		attributes: {
			width: "16", height: "16", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
			"stroke-width": "1.75", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true",
		},
		children: [
			{tagName: "rect", namespaceURI, attributes: {x: "7", y: "2", width: "10", height: "20", rx: "2"}, children: []},
			{tagName: "path", namespaceURI, attributes: {d: "M11 18h2"}, children: []},
		],
	});
});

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
	assert.match(page, /A manual install skips the wait and still checks the signature/);
	assert.match(page, /Use it to approve storage changes/);
	assert.match(render('workflowFile'), /^https:\/\/github\.com\/humanglitch191\/ownsync\/blob\/release\/server\/\.github\/workflows\/update-ownsync\.yml$/);
});

test("a created update link guides the owner through getting the first report", () => {
	const render = dashboard();
	const page = render('o={version:"0.3.1",repo:"example/worker",updateChannel:"stable",updateLinked:true};updatesPage()');
	assert.match(page, /Link created\. No workflow report received yet/);
	assert.match(page, /Confirm that .*OWNSYNC_UPDATE_LINK.*GitHub repository’s .*Actions secrets/);
	assert.match(page, /Open workflow → Run workflow.*Check reporting only.*select Refresh/);
	assert.match(page, /If the checkbox is missing, replace .*\.github\/workflows\/update-ownsync\.yml.*once with .*workflow from a signed release.*0\.3\.1 or later/);
	assert.match(page, /Scheduled installs stop if the workflow can’t confirm the linked channel/);
	assert.match(page, /A manual run can succeed with warnings even if no report is received/);
	assert.match(page, /Replace link.*Revoke link/);
	assert.doesNotMatch(page, /Report received just now/);
	assert.equal(render('actionsSecrets().attributes.href'), "https://github.com/example/worker/settings/secrets/actions");
	assert.match(render('delete o.repo;updatesPage()'), /Settings → Secrets and variables → Actions.*In GitHub Actions, open Update Ownsync → Run workflow/);
});

test("update status distinguishes repository reports from the live Worker and never infers failure from silence", () => {
	const render = dashboard();
	render('o={version:"0.3.0",updateChannel:"stable",updateLinked:true}');
	const summary = (phase: string, age = 0) => render('o.updateStatus={phase:'+JSON.stringify(phase)+',target:"0.3.1",channel:"stable",reportedAt:Date.now()-'+age+',eligibleAt:Date.now()+60000};updateSummary()');
	assert.match(summary("current"), /Waiting for Cloudflare/);
	assert.match(summary("deploying"), /Waiting for Cloudflare/);
	assert.match(summary("waiting"), /eligible from/);
	assert.match(summary("manual"), /requires a Worker storage review/);
	assert.match(summary("failed"), /reported a failure/);
	assert.match(summary("failed",10800001), /over three hours old/);
	summary("waiting");
	assert.match(render('o.updateChannel="immediate";updatesPage()'), /Channel saved\. Waiting for a report for the new channel.*OWNSYNC_UPDATE_LINK/);
	assert.match(render('delete o.updateStatus;updateStatusContent(true)'), /Channel saved\. Waiting for a report for the new channel.*OWNSYNC_UPDATE_LINK/);
	summary("current");
	const healthy = render('o.updateChannel="stable";o.version="0.3.1";updatesPage()');
	assert.match(healthy, /Worker 0.3.1 is running\. No newer version was reported/);
	assert.match(healthy, /Report received just now/);
	assert.match(healthy, /Replace link.*Revoke link/);
	assert.doesNotMatch(healthy, /No workflow report received|OWNSYNC_UPDATE_LINK|over three hours old|Waiting for a report for the new channel/);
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
