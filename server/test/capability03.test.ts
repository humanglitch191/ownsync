import assert from "node:assert/strict";
import { test } from "node:test";
import { benchHarness } from "./itemsHarness.ts";
import { CLOSE, decodeServer, encodeClient } from "../src/wire.ts";

const url = "http://test.invalid/vault/" + "1".repeat(32) + "?engine=2";
const token = new Uint8Array(32);
const hello = (create = false) => encodeClient({t: "hello", token, owner: create ? token : undefined});
const harness = () => benchHarness({entry: "./itemsVaultBenchWorker.ts"});
async function open(bench: Awaited<ReturnType<typeof harness>>, offer = "") {
	const res = await bench.mf.dispatchFetch(url + (offer && "&checkpointNotes=" + offer), {headers:{Upgrade:"websocket"}});
	assert.equal(res.status, 101);
	const ws = res.webSocket!;
	// Queue events before accept, including a close during upgrade.
	const stream = new ReadableStream<string | ArrayBuffer | number>({
		start(ctrl) {
			ws.addEventListener("message", e => ctrl.enqueue(e.data));
			ws.addEventListener("close", e => { ctrl.enqueue(e.code); ctrl.close(); if (ws.readyState !== 3) ws.close(1000); });
		}
	}).getReader();
	ws.accept();
	const next = async () => (await stream.read()).value;
	return {ws, next};
}

test("only first owner creation opts in, and the fence survives object restart and reconnect", {timeout:30000}, async t => {
	const bench = await harness();
	t.after(() => bench.mf.dispose());
	const old = await open(bench);
	const rejected = await open(bench, "create");
	rejected.ws.send(hello());
	assert.equal(await rejected.next(), CLOSE.notOwner);
	const creator = await open(bench, "create");
	creator.ws.send(hello(true));
	assert.equal(await creator.next(), "ownsync.checkpoint-notes.v1");
	assert.equal(await old.next(), CLOSE.updateNeeded);
	creator.ws.close(1000);

	for (const restart of [false, true]) {
		if (restart) await bench.restart(bench.source + "\n// cold start");
		for (const offer of ["", "unknown"]) {
			const obsolete = await open(bench, offer);
			obsolete.ws.send(encodeClient({t:"fetch",from:0}));
			assert.equal(await obsolete.next(), CLOSE.updateNeeded);
		}
		const member = await open(bench, "sync");
		member.ws.send(hello());
		assert.equal(await member.next(), "ownsync.checkpoint-notes.v1");
		member.ws.send(bench.codec.encodeItemClient({t:"since", seq:0}));
		assert.equal(bench.codec.decodeItemServer(new Uint8Array(await member.next() as ArrayBuffer)).t, "done");
		member.ws.close(1000);

		const reader = await open(bench, "read");
		reader.ws.send(encodeClient({t:"fetch", from:0}));
		assert.equal(decodeServer(new Uint8Array(await reader.next() as ArrayBuffer)).t, "records");
		reader.ws.send(hello());
		reader.ws.send(bench.codec.encodeRotation({t:"rotationList"}));
		assert.equal(bench.codec.decodeRotationAnswer(new Uint8Array(await reader.next() as ArrayBuffer)).t, "noList");
		reader.ws.close(1000);
	}
});

test("an owner reconnecting with an explicit opt-in cannot convert an existing vault", {timeout:30000}, async t => {
	const bench = await harness();
	t.after(() => bench.mf.dispose());
	for (const offer of ["", "create", ""]) {
		const peer = await open(bench, offer);
		peer.ws.send(hello(true));
		peer.ws.send(bench.codec.encodeItemClient({t:"since", seq:0}));
		assert.equal(bench.codec.decodeItemServer(new Uint8Array(await peer.next() as ArrayBuffer)).t, "done");
		peer.ws.close(1000);
	}
});

test("a wake rejects a previously authenticated attachment missing the offer before the first read or write", {timeout:30000}, async t => {
	const bench = await benchHarness({entry:"./capability03Worker.ts"});
	t.after(() => bench.mf.dispose());
	const create = await open(bench, "create");
	create.ws.send(hello(true));
	assert.equal(await create.next(), "ownsync.checkpoint-notes.v1");
	for (const frame of [
		encodeClient({t:"fetch",from:0}),
		bench.codec.encodeItemClient({t:"since",seq:0}),
		bench.codec.encodeItemClient({t:"chunkPut",id:"1".repeat(64),epoch:0,sealed:Uint8Array.of(1)}),
	]) {
		const peer = await open(bench, "sync");
		peer.ws.send(hello());
		assert.equal(await peer.next(), "ownsync.checkpoint-notes.v1");
		peer.ws.send("restore-old-attachment");
		assert.equal(await peer.next(), "restored");
		peer.ws.send(frame);
		assert.equal(await peer.next(), CLOSE.updateNeeded);
	}
	const idle = await open(bench, "sync");
	idle.ws.send(hello());
	assert.equal(await idle.next(), "ownsync.checkpoint-notes.v1");
	idle.ws.send("restore-old-attachment");
	assert.equal(await idle.next(), "restored");
	create.ws.send(encodeClient({t:"append",number:0,blob:Uint8Array.of(1),recovery:new Uint8Array()}));
	assert.equal(await idle.next(), CLOSE.updateNeeded);
	assert.equal(decodeServer(new Uint8Array(await create.next() as ArrayBuffer)).t, "record");
	create.ws.close(1000);
});
