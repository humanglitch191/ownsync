import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const text = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const card = text.slice(text.indexOf("function moveCard("), text.indexOf("function migrationCard("));
const all = (node: any): any[] => node && typeof node === "object" ? [node, ...(node.children ?? []).flatMap(all)] : [];

test("the dashboard names the waiting phone, confirms its full ID and finishes cleanup once", async () => {
	const id = "aaaabbbb" + "0".repeat(24), calls: string[] = [];
	let viewed = 0;
	const ctx = {
		v: { id: "vault", devices: [{ id: "AAAABBBB", name: "Phone" }], move: { phase: "waiting", generation: 7, waiting: [id] } },
		h: (tag: string, props: object, ...children: unknown[]) => ({ tag, props, children }),
		api: async (path: string, body: { op: string; id: string; generation: number }) => {
			assert.equal(path, "/api/vaults/vault/move"); assert.equal(body.generation, 7);
			calls.push(body.op);
			if (body.op === "gone") { assert.equal(body.id, id); return { waiting: [] }; }
			return { more: false };
		},
		dashboard: async () => { viewed++; },
		confirmDialog: (title: string, message: string, _keep: string, _yes: string, go: () => Promise<void>) => {
			assert.match(title, /gone/); assert.ok(message.includes(id)); return go();
		}
	};
	const shown = runInNewContext(card + "\nmoveCard(v)", ctx);
	const row = all(shown).find((child: any) => child?.children?.[0] === "Phone (" + id + ")");
	await row.children[2].props.onclick();
	assert.deepEqual(calls, ["gone", "reclaim"]); assert.equal(viewed, 1);
	ctx.v.move.waiting = [];
	// Before the 30 days are up, the card names the date and offers no button that would do nothing.
	(ctx.v.move as { reclaimAt?: number }).reclaimAt = Date.now() + 86400000;
	const early = all(runInNewContext(card + "\nmoveCard(v)", ctx));
	assert.ok(!early.some((c: any) => c?.children?.[0] === "Finish cleanup"));
	assert.ok(early.some((c: any) => typeof c?.children?.[0] === "string" && c.children[0].includes("safety net until")));
	(ctx.v.move as { reclaimAt?: number }).reclaimAt = Date.now() - 1;
	const cleanup = all(runInNewContext(card + "\nmoveCard(v)", ctx)).find((c: any) => c?.children?.[0] === "Finish cleanup");
	await cleanup.props.onclick();
	assert.deepEqual(calls, ["gone", "reclaim", "reclaim"]);
});

for (const [label, clockAhead] of [["Mark gone", false], ["Mark gone", true], ["Finish cleanup", true]] as const) {
	test(`${label} refreshes after a deferred reclaim with the client clock ${clockAhead ? "ahead" : "before cleanup"}`, async () => {
		const reclaimAt = Date.UTC(2026, 11, 2);
		const id = "a".repeat(32), calls: string[] = [];
		const v = {
			id: "vault", devices: [{ id: "AAAAAAAA", name: "Phone" }],
			move: { phase: "waiting", generation: 7, waiting: label === "Mark gone" ? [id] : [], reclaimAt },
		};
		let refreshed: any[] | undefined;
		const ctx = {
			v, Date: class extends Date { static now() { return reclaimAt + (clockAhead ? 60000 : -60000); } },
			h: (tag: string, props: object, ...children: unknown[]) => ({ tag, props, children }),
			api: async (_path: string, body: { op: string }) => {
				calls.push(body.op);
				if (body.op === "gone") {
					v.move.waiting = [];
					return { waiting: [] };
				}
				return { phase: "waiting", reclaimAt };
			},
			dashboard: async (page: string, vault: string, deferredCleanup: number) => {
				assert.equal(page, "storage");
				assert.equal(vault, v.id);
				refreshed = all(runInNewContext(card + "\nmoveCard(v, deferredCleanup)", { ...ctx, deferredCleanup }));
			},
			confirmDialog: (_title: string, _message: string, _keep: string, _yes: string, go: () => Promise<void>) => go(),
		};
		const initial = all(runInNewContext(card + "\nmoveCard(v)", ctx));
		await initial.find(node => node.tag === "button" && node.children[0] === label).props.onclick();
		assert.deepEqual(calls, label === "Mark gone" ? ["gone", "reclaim"] : ["reclaim"]);
		assert.ok(refreshed);
		assert.equal(refreshed.some(node => node.children[0] === "Phone (" + id + ")"), false);
		assert.equal(refreshed.some(node => node.children[0] === "Mark gone"), false);
		assert.equal(refreshed.some(node => node.children[0] === "Finish cleanup"), clockAhead);
		assert.equal(refreshed.some(node => String(node.children[0]).includes("safety net until")), !clockAhead);
		const message = refreshed.find(node => node.props.class === "error");
		assert.equal(message.hidden ?? message.props.hidden, !clockAhead);
		if (clockAhead) assert.match(message.textContent, /^Cleanup is possible from /);
	});
}
