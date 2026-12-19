import "../sim.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { EngineConnection } from "../../src/engine/client/connection";
import type { VaultKeys } from "../../src/keys";
import { encodeServer } from "../../../server/src/wire";
import { encodeItemServer } from "../../../server/src/itemsCodec";

test("checkpoint writes require this open, caught-up socket's exact acknowledgement", async t => {
	const sockets: Socket[] = [];
	class Socket {
		static OPEN = 1;
		readyState = 1;
		onmessage?: (e: {data: string | ArrayBuffer}) => void;
		constructor(readonly url: string) { sockets.push(this); }
		send() {}
		close() { this.readyState = 3; }
		deliver(data: string | Uint8Array) {
			this.onmessage?.({data: typeof data === "string" ? data : Uint8Array.from(data).buffer});
		}
	}
	const original = globalThis.WebSocket;
	globalThis.WebSocket = Socket as unknown as typeof WebSocket;
	t.after(() => { globalThis.WebSocket = original; });
	const keys = {vaultId: new Uint8Array(16), epoch: 0, state: {}, receive() {}, token: () => new Uint8Array(32)} as unknown as VaultKeys;
	const sink = {cursor: () => 0, receive() {}, checkpoint() {}, defer() {}, status() {}, problem: assert.fail};
	const owner = new Uint8Array(32);
	const link = new EngineConnection("http://fixture.invalid", keys, sink, owner, undefined, true);
	const records = encodeServer({t:"records", recovery:new Uint8Array()});
	const done = encodeItemServer({t:"done",seq:0});
	const ack = "ownsync.checkpoint-notes.v1";
	t.after(() => link.disconnect());
	assert.equal(link.canSendCheckpointNotes(), false);
	link.connect();
	const first = sockets[sockets.length - 1]!;
	assert.match(first.url, /checkpointNotes=create$/);
	first.deliver(records);
	first.deliver(ack);
	await settle();
	assert.equal(link.canSendCheckpointNotes(), false);
	first.deliver(done);
	await settle();
	assert.equal(link.canSendCheckpointNotes(), true);
	first.readyState = 2;
	assert.equal(link.canSendCheckpointNotes(), false);
	link.disconnect();
	link.connect();
	const second = sockets[sockets.length - 1]!;
	second.deliver(records);
	first.deliver(ack); // delayed message from the first Worker
	second.deliver(done); // old Worker ignores the offer
	await settle();
	assert.equal(link.status, "synced");
	assert.equal(link.canSendCheckpointNotes(), false);
	for (const [code, optIn] of [[owner, undefined], [owner, false], [undefined, true]] as const) {
		const ordinary = new EngineConnection("http://fixture.invalid", keys, sink, code, undefined, optIn);
		ordinary.connect();
		assert.match(sockets[sockets.length - 1]!.url, /checkpointNotes=sync$/);
		ordinary.disconnect();
	}
});
