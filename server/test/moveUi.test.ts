import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("the dashboard names the waiting phone, confirms its full ID and finishes cleanup once", async () => {
	const text = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
	const card = text.slice(text.indexOf("function moveCard("), text.indexOf("function migrationCard("));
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
	const all = (node: any): any[] => node && typeof node === "object" ? [node, ...(node.children ?? []).flatMap(all)] : [];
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
