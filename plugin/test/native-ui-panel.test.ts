import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { SyncStatusState } from "../src/ui/status";

const stub = fileURLToPath(new URL("./leave-obsidian.cjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub, "ownsync:move-reader": stub }, tryNative: false });
const { default: Ownsync } = jiti("../src/app/main.ts") as typeof import("../src/app/main");

test("bursts during the initial status read only scan for the latest open panel", async () => {
	for (const count of [1, 10, 1000]) {
		for (const closed of [false, true]) {
			const plugin = new Ownsync({} as never, {} as never);
			const updates: SyncStatusState[] = [];
			let members = 0, scans = 0, offers = 0;
			const flow = {
				redraw: (() => {}) as (() => void) | undefined,
				update: (state: SyncStatusState) => updates.push(state),
			};
			Object.assign(plugin, {
				flow,
				session: {
					keys: { state: { get head() { members++; return { members: [] }; } } },
					typingOffers: async () => Array(++offers),
					localWaiting: () => { scans++; return []; },
					client: { itemIds: async () => [] },
				},
			});
			plugin["refreshStatus"]();
			plugin.status = "synced";
			for (let i = 0; i < count; i++) plugin["refreshStatus"]();
			if (closed) flow.redraw = undefined;
			await tick();
			assert.equal(members, 2);
			assert.equal(scans, closed ? 0 : 1);
			assert.equal(offers, closed ? 1 : 2);
			assert.equal(updates.length, 1);
			assert.equal(updates[0]!.connection, "synced");
			assert.equal(updates[0]!.unsavedOffers, closed ? 0 : 2);
			assert.equal(plugin["statusRead"], undefined);
		}
	}
});
