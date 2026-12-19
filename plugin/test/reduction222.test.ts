import assert from "node:assert/strict";
import test from "node:test";
import { Flow, LOAD_FAILED, OFFLINE, type List, type Page } from "../src/ui/flow";

const listWith = (load: List<number>["load"]): List<number> => ({
	title: "Generated", empty: "Empty", load, key: String, name: String, detail: String, each: [],
});

test("generated page transitions preserve rows, cursors, errors and redraw counts", async () => {
	for (let seed = 1; seed <= 32; seed++) {
		let random = seed;
		const next = () => (random = (Math.imul(random, 1664525) + 1013904223) >>> 0);
		let page: Page<number> | undefined;
		let failure: unknown;
		const list = listWith(async () => { if (failure) throw failure; return page; });
		const flow = new Flow(list, () => assert.fail("No notice expected"));
		let draws = 0;
		flow.redraw = () => { draws++; };
		let items: readonly number[] = [], cursor: string | undefined, hasPage = false;
		let loadFailed = false, message = "";
		for (let step = 0; step < 48; step++) {
			const operation = next() % 7;
			const previousDraws = draws;
			failure = undefined;
			if (operation === 0) {
				flow.clearPage();
				items = []; cursor = undefined; hasPage = loadFailed = false; message = "";
				assert.equal(draws - previousDraws, 1);
			} else {
				const append = operation === 2 || operation === 4;
				const unavailable = operation === 5;
				const fails = operation === 3 || operation === 4;
				const rows = Array.from({ length: next() % 5 }, () => next() % 100);
				const nextCursor = next() % 2 ? `page-${step}` : undefined;
				page = unavailable ? undefined : { items: rows, next: nextCursor };
				const offline = !!(next() % 2);
				failure = fails ? (offline ? { offline: true } : Error("Read failed")) : undefined;
				if (operation === 6) await flow.setList(list);
				else await flow.refresh(append ? "cursor" : undefined);
				if (fails) {
					if (!append) { items = []; cursor = undefined; hasPage = false; }
					loadFailed = true;
					message = offline ? OFFLINE : LOAD_FAILED;
				} else if (unavailable) {
					items = []; cursor = undefined; hasPage = loadFailed = false; message = "";
				} else {
					items = append ? [...items, ...rows] : rows;
					cursor = nextCursor; hasPage = true; loadFailed = false; message = "";
				}
				assert.equal(draws - previousDraws, 2);
			}
			assert.deepEqual({ items: flow.items, cursor: flow.next, hasPage: flow.hasPage,
				loadFailed: flow.loadFailed, loading: flow.loading, message: flow.message },
			{ items, cursor, hasPage, loadFailed, loading: false, message }, `seed ${seed}, step ${step}`);
		}
	}
});

test("page resets invalidate pending reads without extra redraws", async () => {
	for (const reset of ["clear", "switch", "close"] as const) {
		let resolve!: (page: Page<number>) => void;
		const old = new Promise<Page<number>>(done => { resolve = done; });
		const flow = new Flow(listWith(() => old), () => {});
		let draws = 0;
		flow.redraw = () => { draws++; };
		const pending = flow.refresh();
		await Promise.resolve();
		if (reset === "switch") await flow.setList(listWith(async () => ({ items: [99], next: "new" })));
		else if (reset === "clear") flow.clearPage();
		else flow.close();
		const settledDraws = draws;
		resolve({ items: [1, 2], next: "stale" });
		await pending;
		assert.deepEqual(flow.items, reset === "switch" ? [99] : []);
		assert.equal(flow.next, reset === "switch" ? "new" : undefined);
		assert.equal(draws, settledDraws);
	}
});
