import "fake-indexeddb/auto";
import "../sim.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { CLOSE, decodeClient, encodeServer, type ClientFrame } from "../../../server/src/wire";
import { decodeItemClient, type ItemClientFrame } from "../../../server/src/itemsCodec";
import { EngineConnection, type ConnectionSink, type DeviceReport, type Status } from "../../src/engine/client/connection";
import { OpenBudget } from "../../src/engine/client/seal";
import { VaultClient, type VaultAdapter } from "../../src/engine/client/vault";
import { ClientDatabase } from "../../src/engine/client/database";
import type { VaultKeys } from "../../src/keys";

// The engine client sends the dashboard's status frame once per connection after hello
// and after the names reply confirms Worker support.
// An engine dispatch that predates the frame closes the whole socket on it.

const me = { id: randomBytes(16) };

function rig(worker: () => string | undefined, version = "0.2.13-test mobile") {
	const sent: (ClientFrame | ItemClientFrame)[] = [];
	const statuses: Status[] = [];
	class Socket {
		static readonly OPEN = 1;
		readyState = Socket.OPEN;
		binaryType = "";
		onopen: () => void = () => {};
		onmessage: (_e: { data: ArrayBuffer }) => void = () => {};
		onclose: (_e: { code: number }) => void = () => {};
		constructor() { queueMicrotask(() => this.onopen()); }
		send(raw: Uint8Array) {
			sent.push(raw[0]! >= 128 ? decodeItemClient(raw) : decodeClient(raw));
			const f = sent[sent.length - 1]!;
			if (f.t === "fetch") this.onmessage({ data: Uint8Array.from(encodeServer({ t: "records", recovery: new Uint8Array(0) })).buffer });
		}
		close() { this.onclose({ code: CLOSE.badMessage }); }
	}
	const Real = globalThis.WebSocket;
	globalThis.WebSocket = Socket as unknown as typeof WebSocket;
	const keys = {
		vaultId: randomBytes(16), epoch: 0, state: {}, missingOlder: false, me,
		token: async () => randomBytes(32), fetchFrom: () => 0, receive: async () => {}, pendingOffer: undefined,
	} as unknown as VaultKeys;
	const sink: ConnectionSink = {
		cursor: async () => 0, checkpoint: () => {}, receive: () => {}, defer: (_f, e) => { throw e; },
		status: s => statuses.push(s), problem: e => assert.fail(String(e)),
	};
	const report: DeviceReport = { version, worker };
	const link = new EngineConnection("http://fixture.invalid", keys, sink, undefined, report);
	link.connect();
	const settle = async (frames: number) => {
		for (let i = 0; i < 100 && sent.length < frames; i++) await new Promise(r => setTimeout(r, 1));
		return sent.map(f => f.t);
	};
	return { link, sent, settle, done: () => { link.disconnect(); globalThis.WebSocket = Real; } };
}

for (const worker of ["0.2.13", "0.2.20"]) test(`reports its device after hello to a Worker that takes the frame (${worker})`, async t => {
	const { sent, settle, done } = rig(() => worker);
	t.after(done);
	assert.deepEqual(await settle(4), ["fetch", "hello", "status", "since"]);
	const report = sent[2]!;
	assert.equal(report.t, "status");
	assert.deepEqual([...report.id], [...me.id.subarray(0, 4)]);
	assert.equal(report.conflicts, 0);
	assert.equal(report.version, "0.2.13-test mobile");
});

for (const worker of [() => "0.2.12", () => undefined]) test("an older or unknown Worker never sees the frame", async t => {
	const { link, settle, done } = rig(worker);
	t.after(done);
	assert.deepEqual(await settle(3), ["fetch", "hello", "since"]);
	link.reportStatus();
	assert.deepEqual(await settle(3), ["fetch", "hello", "since"]);
});

test("VaultClient reports when the names reply arrives after hello, once per connection", async t => {
	const sent: (ClientFrame | ItemClientFrame)[] = [];
	class Socket {
		static readonly OPEN = 1;
		readyState = Socket.OPEN;
		binaryType = "";
		onopen: () => void = () => {};
		onmessage: (_e: { data: ArrayBuffer }) => void = () => {};
		onclose: (_e: { code: number }) => void = () => {};
		constructor() { queueMicrotask(() => this.onopen()); }
		send(raw: Uint8Array) {
			sent.push(raw[0]! >= 128 ? decodeItemClient(raw) : decodeClient(raw));
			if (sent[sent.length - 1]!.t === "fetch") this.onmessage({ data: Uint8Array.from(encodeServer({ t: "records", recovery: new Uint8Array(0) })).buffer });
		}
		close() { this.onclose({ code: CLOSE.badMessage }); }
	}
	const Real = globalThis.WebSocket;
	globalThis.WebSocket = Socket as unknown as typeof WebSocket;
	const keys = {
		vaultId: randomBytes(16), epoch: 0, state: {}, missingOlder: false, me,
		token: async () => randomBytes(32), fetchFrom: () => 0, receive: async () => {}, pendingOffer: undefined,
	} as unknown as VaultKeys;
	const db = new ClientDatabase(randomBytes(16).toString("hex"));
	let worker: string | undefined;
	const adapter: VaultAdapter = {
		async attach() { throw Error("Unexpected adapter attachment"); },
		status() {}, problem(_i, e) { assert.fail(String(e)); },
		workerVersion: () => worker,
	};
	const client = new VaultClient("http://fixture.invalid", keys, db, adapter, "display", new OpenBudget(100000), undefined, "0.2.13-test mobile");
	t.after(async () => { client.disconnect(); globalThis.WebSocket = Real; await db.close(); });
	const settle = async (frames: number) => {
		for (let i = 0; i < 100 && sent.length < frames; i++) await new Promise(r => setTimeout(r, 1));
		return sent.map(f => f.t);
	};
	client.connect();
	assert.deepEqual(await settle(3), ["fetch", "hello", "since"]);
	worker = "0.2.12";
	client.connection.reportStatus();
	assert.equal(sent.length, 3);
	worker = "0.2.13";
	client.connection.reportStatus();
	client.connection.reportStatus();
	assert.deepEqual(await settle(4), ["fetch", "hello", "since", "status"]);
	const report = sent[3]!;
	assert.equal(report.t, "status");
	assert.deepEqual([...report.id], [...me.id.subarray(0, 4)]);
	assert.deepEqual([report.conflicts, report.version], [0, "0.2.13-test mobile"]);
	client.disconnect();
	client.connection.reportStatus();
	assert.equal(sent.length, 4);
	sent.length = 0;
	client.connect();
	assert.deepEqual(await settle(4), ["fetch", "hello", "status", "since"]);
});
