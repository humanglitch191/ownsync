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

// The dashboard's device report: the engine client sends the legacy `status` frame once per
// connection, right after hello — but only to a Worker the names reply has shown takes it.
// An engine dispatch that predates the frame closes the whole socket on it.

const me = { id: randomBytes(16) };

function rig(worker: () => string | undefined, version = "0.2.13-test mobile") {
	const sent: (ClientFrame | ItemClientFrame)[] = [];
	const statuses: Status[] = [];
	class Socket {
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

for (const worker of ["0.2.14", "0.2.20"]) test(`reports its device after hello to a Worker that takes the frame (${worker})`, async t => {
	const { link, sent, settle, done } = rig(() => worker);
	t.after(done);
	assert.deepEqual(await settle(4), ["fetch", "hello", "status", "since"]);
	const report = sent[2]!;
	assert.equal(report.t, "status");
	assert.deepEqual([...report.id], [...me.id.subarray(0, 4)]);
	assert.equal(report.conflicts, 0);
	assert.equal(report.version, "0.2.13-test mobile");
});

for (const worker of [() => "0.2.13", () => undefined]) test("an older or unknown Worker never sees the frame", async t => {
	const { link, sent, settle, done } = rig(worker);
	t.after(done);
	assert.deepEqual(await settle(3), ["fetch", "hello", "since"]);
});

// The session wires the report in: VaultClient takes the version string and reads the Worker's own
// release from its adapter (the names reply's worker field), so the frame carries both to the Worker.
test("VaultClient arms the report with its version and the adapter's Worker release", async t => {
	const sent: (ClientFrame | ItemClientFrame)[] = [];
	class Socket {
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
	t.after(() => { globalThis.WebSocket = Real; });
	const keys = {
		vaultId: randomBytes(16), epoch: 0, state: {}, missingOlder: false, me,
		token: async () => randomBytes(32), fetchFrom: () => 0, receive: async () => {}, pendingOffer: undefined,
	} as unknown as VaultKeys;
	const db = new ClientDatabase(randomBytes(16).toString("hex"));
	t.after(async () => { globalThis.WebSocket = Real; await db.close(); });
	const adapter: VaultAdapter = {
		async attach() { throw Error("Unexpected adapter attachment"); },
		status() {}, problem(_i, e) { assert.fail(String(e)); },
		workerVersion: () => "0.2.14",
	};
	const client = new VaultClient("http://fixture.invalid", keys, db, adapter, "display", new OpenBudget(100000), undefined, "0.2.14-test mobile");
	client.connect();
	for (let i = 0; i < 100 && sent.length < 4; i++) await new Promise(r => setTimeout(r, 1));
	client.disconnect();
	assert.deepEqual(sent.map(f => f.t), ["fetch", "hello", "status", "since"]);
	const report = sent[2]!;
	assert.equal(report.t, "status");
	assert.deepEqual([...report.id], [...me.id.subarray(0, 4)]);
	assert.deepEqual([report.conflicts, report.version], [0, "0.2.14-test mobile"]);
});
