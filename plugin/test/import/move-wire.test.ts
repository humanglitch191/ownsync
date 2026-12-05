import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import * as Y from "yjs";
import * as P from "../../../protocol/ownsync";
import { moveEndpoint, moveVault, type MoveHost } from "../../src/import/moveVault";
import { MoveCuts, moveSnapshot } from "../../src/import/moveSource";
import { noteText } from "../../src/import/yState";
import { MoveHttpError, unbase64 } from "../../src/import/move";
import type { LegacyBackupSource } from "../../src/import/backup";
import { ItemSeal, OpenBudget, type Opened, type Value } from "../../src/engine/client/seal";
import { ClientDatabase } from "../../src/engine/client/database";
import { desktopBackup, desktopBackupDirectory } from "../../src/import/desktopBackup";
import type { State } from "../../src/engine/item";
import { VaultKeys, newRecovery, type Stored } from "../../src/keys";
import { fetchRecords } from "../../src/engine/client/membership";
import { genesisWrites } from "../../../server/src/wire";
import { moveWireHarness } from "./moveWireHarness";

const moving = "01".repeat(16), frozen = "02".repeat(16), upgrading = "03".repeat(16);
const token = new Uint8Array(32), vmk = new Uint8Array(32).fill(7);
const allowance = 16_000_000;
const me = { id: P.unhex("33".repeat(16)) };
const keys = {
	vaultId: P.unhex(moving), epoch: 0, keyFor: () => vmk, me, token: async () => token,
	state: { head: { number: -1, epoch: 0, members: [me] } },
} as unknown as VaultKeys;
const frozenKeys = { ...keys, vaultId: P.unhex(frozen) } as unknown as VaultKeys;
const upgradingKeys = { ...keys, vaultId: P.unhex(upgrading) } as unknown as VaultKeys;
const post: MoveHost["post"] = async (url, body) => {
	const reply = await fetch(url, { method: "POST", body: Uint8Array.from(body) });
	return { status: reply.status, bytes: new Uint8Array(await reply.arrayBuffer()) };
};

async function legacyDatabase(seed: (store: IDBObjectStore) => void) {
	const factory = new IDBFactory();
	const request = factory.open("ownsync:test", 1);
	request.onupgradeneeded = () => {
		const store = request.result.createObjectStore("kv");
		store.put({ cursor: 0, synced: true, nextOut: 1 }, "meta");
		store.put({ noteAuthority: true }, "table/note-meta");
		store.put(true, "table/migrated");
		seed(store);
	};
	await new Promise<void>((resolve, reject) => {
		request.onsuccess = () => { request.result.close(); resolve() };
		request.onerror = () => reject(request.error);
	});
	return factory;
}
function noteState(text: string) {
	const doc = new Y.Doc();
	doc.getText("t").insert(0, text);
	const state = Y.encodeStateAsUpdate(doc);
	doc.destroy();
	return state;
}
const first = "11".repeat(16), second = "22".repeat(16);
const notes = [
	{ id: first, path: "First.md", text: "first note text" },
	{ id: second, path: "Second.md", text: "second note text" },
];
function source(factory: IDBFactory, vaultHex = moving): LegacyBackupSource {
	return {
		factory, vaultId: "test", historyId: undefined, phone: true, snapshotJsonLimit: allowance,
		naming: { first: vmk, vault: P.unhex(vaultHex) }, keyFor: () => vmk,
		files: { list: async () => [], stat: async () => undefined, readBinary: async () => { throw Error("unexpected vault read") } },
		editors: () => [], async *privateFiles() {}, async *backedHistory() {},
		snapshotParts: async () => { throw Error("unexpected snapshot part") },
		attachment: async () => { throw Error("unexpected Worker body fetch") },
	};
}

const rotatingSetting = "04".repeat(16);
const membership: Stored[] = [];
const fresh = (ring: Map<number, Uint8Array>, pin?: Parameters<typeof VaultKeys.fresh>[4]) =>
	VaultKeys.fresh(rotatingSetting, { load: async () => undefined, save: async () => {},
		loadRing: () => null, saveRing: () => {} }, {}, ring, pin);
function acceptOffer(device: VaultKeys) {
	const offer = device.pendingOffer;
	assert.ok(offer);
	assert.equal(offer.number, membership.length);
	membership.push({ number: offer.number, blob: offer.blob });
	return device.receive(membership);
}
const claimant = await fresh(new Map([[0, vmk]]));
const rotating = P.hex(claimant.vaultId);
await claimant.genesis();
await acceptOffer(claimant);
async function pairDevice() {
	const pairing = P.unpackPairing(claimant.pairingPayload()!);
	const device = await fresh(new Map([[pairing.epoch, pairing.vmk]]),
		{ number: pairing.number, hash: pairing.hash, pairedBy: pairing.pairerId });
	await device.receive(membership);
	await acceptOffer(device);
	await claimant.receive(membership);
	return device;
}
const returning = await pairDevice(), removed = await pairDevice();
await returning.receive(membership);
const staleToken = await returning.token();
await claimant.removeFromEngine(removed.me.id);
await acceptOffer(claimant);
const currentHash = P.hex(await P.sha256(await claimant.token()));
const seedMembership = membership.map(({number, blob}) => `INSERT INTO records VALUES(${number},X'${P.hex(blob)}');`).join("\n");
const harness = await moveWireHarness([moving, frozen, upgrading, rotating], {
	preTable: [upgrading],
	restoreSuffix: new Map([[rotating, seedMembership + `\nUPDATE auth SET token_hash=X'${currentHash}' WHERE id=0;`]]),
});
const origin = await harness.origin();
after(() => harness.close());

test("move-wire: a legacy vault moves through the real worker wire", async t => {
	const factory = await legacyDatabase(store => {
		store.put({ cursor: 0 }, "table/meta");
		for (const note of notes) {
			store.put({ id: note.id, file: note.id, editor: "closed", row: { kind: "note", path: note.path, id: note.id, file: note.id, seq: 1, deleted: null } }, "table/note-state/" + note.id);
			store.put(noteState(note.text), "state:" + note.id);
		}
	});
	const db = new ClientDatabase(crypto.randomUUID(), factory);
	t.after(() => db.close());
	const root = await fs.mkdtemp(path.join(tmpdir(), "ownsync-move-wire-backup-"));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const vaultFolder = path.join(root, "vault");
	await fs.mkdir(vaultFolder);
	const ops: string[] = [];
	const wire: MoveHost["post"] = async (url, body) => {
		ops.push(JSON.parse(new TextDecoder().decode(body.subarray(32))).op);
		return post(url, body);
	};
	const legacy = source(factory);
	assert.equal(await moveVault({
		host: origin, keys, db, codec: new ItemSeal(keys, { read: async () => undefined, write: async () => { throw Error("unexpected local stage") } }, new OpenBudget(allowance)),
		factory, vaultId: "test", destination: await desktopBackup(fs, path, vaultFolder, root),
		directory: location => desktopBackupDirectory(fs, path, location), source: () => legacy, post: wire,
	}), "Vault moved.");
	assert.deepEqual(ops, ["status", "claim", "stage", "freeze", "status", "publish"]);
	const rows = await db.entries<State<Opened, Value>>("item/");
	assert.deepEqual(new Map(rows.map(row => [row.base.path, row.base.content])),
		new Map([["First.md", "first note text"], ["Second.md", "second note text"]]));
	for (const row of rows) {
		assert.equal(row.base.deleted, false);
		assert.equal(row.placement, undefined);
		assert.equal(row.attempts, undefined);
	}
	const api = moveEndpoint(origin, keys, post);
	const status = await api.send(JSON.stringify({ op: "status" }));
	assert.equal(status.phase, "waiting");
	assert.equal(status.generation, 1);
	assert.equal(status.mine, false);
	assert.deepEqual(status.waiting, []);
	const cuts = new MoveCuts(keys, 1, 0);
	const listed = await api.list(1, "");
	assert.deepEqual([...listed].sort(), [first, second]);
	const recovered = new Map<string, string>();
	for (const id of listed) {
		const record = await cuts.open(id, await api.read(1, "cut", id), part => api.read(1, "part", part));
		if (record.kind !== "note") throw Error("Expected a staged note cut.");
		recovered.set(record.row.path, noteText(unbase64(record.state)));
	}
	assert.deepEqual(recovered, new Map([["First.md", "first note text"], ["Second.md", "second note text"]]));
});

test("move-wire: the worker refuses a wrong-generation claim and a stale stage against a frozen vault", async () => {
	const api = moveEndpoint(origin, keys, post);
	await assert.rejects(api.send(JSON.stringify({ op: "claim", generation: 9, holder: "7".repeat(64), docs: 0, files: 0, membership: 0, epoch: 0, clean: true, members: [] })), { message: "generation" });
	const holder = "6".repeat(64);
	const frozenApi = moveEndpoint(origin, frozenKeys, post);
	const claim = JSON.stringify({ op: "claim", generation: 0, holder, docs: 0, files: 0, membership: 0, epoch: 0, clean: true, members: [] });
	const staged = await frozenApi.send(claim);
	assert.equal(staged.phase, "stage");
	assert.equal(staged.generation, 1);
	assert.equal(staged.mine, true);
	const frozenNow = await frozenApi.send(JSON.stringify({ op: "freeze", generation: 1, holder, batch: 0, parent: "", docs: 0, files: 0, membership: 0 }));
	assert.equal(frozenNow.phase, "frozen");
	assert.deepEqual(frozenNow.cut, { docs: 0, files: 0, membership: 0 });
	await assert.rejects(frozenApi.send(JSON.stringify({ op: "stage", generation: 1, holder, batch: 0, parent: "0".repeat(64), notes: [] })), { message: "claim or batch" });
});

// The stranded-vault upgrade path (the blocker fix): a pre-table vault — the RAW 0.2.6 fixture, without
// the attachmentTable marker — first completes the table migration over the legacy wire with the three
// frames the 0.2.6 plugin speaks (migrationEstimate, genesis; stagePart is covered server-side), and
// only then runs the move. The local note text below stands in for the device's pending local
// edit: it is the vault's own content, carried through the migration and the move into the engine vault.
test("move-wire: a pre-table vault migrates an empty table and moves without local table metadata", async t => {
	const old = await harness.open(upgrading);
	assert.deepEqual(await old.send({ t: "table" }, "format"), { t: "format", table: false });
	assert.deepEqual(await old.send({ t: "migrationEstimate", writes: genesisWrites(0, 0, 0) }, "migrationBudget"), { t: "migrationBudget", allowed: true });
	assert.deepEqual(await old.send({ t: "genesis", base: 0, rows: 0 }, "format"), { t: "format", table: true });
	assert.deepEqual(await old.send({ t: "since", after: 0 }, "tableSynced"), { t: "tableSynced", seq: 0 });
	old.ws.close();
	// 0.2.6 persists the migrated and note-authority markers, but leaves table/meta absent
	// when the cursor and intent never change from their defaults.
	const factory = await legacyDatabase(store => {
		for (const note of notes) {
			store.put({ id: note.id, file: note.id, editor: "closed", row: { kind: "note", path: note.path, id: note.id, file: note.id, seq: 1, deleted: null } }, "table/note-state/" + note.id);
			store.put(noteState(note.text), "state:" + note.id);
		}
	});
	const db = new ClientDatabase(crypto.randomUUID(), factory);
	t.after(() => db.close());
	const root = await fs.mkdtemp(path.join(tmpdir(), "ownsync-move-wire-upgrade-"));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const vaultFolder = path.join(root, "vault");
	await fs.mkdir(vaultFolder);
	assert.equal(await moveVault({
		host: origin, keys: upgradingKeys, db, codec: new ItemSeal(upgradingKeys, { read: async () => undefined, write: async () => { throw Error("unexpected local stage") } }, new OpenBudget(allowance)),
		factory, vaultId: "test", destination: await desktopBackup(fs, path, vaultFolder, root),
		directory: location => desktopBackupDirectory(fs, path, location), source: () => source(factory, upgrading), post,
	}), "Vault moved.");
	const rows = await db.entries<State<Opened, Value>>("item/");
	assert.deepEqual(new Map(rows.map(row => [row.base.path, row.base.content])),
		new Map([["First.md", "first note text"], ["Second.md", "second note text"]]));
	// The receiving side reads the moved items back: a second client opens the staged cuts.
	const api = moveEndpoint(origin, upgradingKeys, post);
	const status = await api.send(JSON.stringify({ op: "status" }));
	assert.equal(status.phase, "waiting");
	const cuts = new MoveCuts(upgradingKeys, 1, 0);
	const listed = await api.list(1, "");
	assert.deepEqual([...listed].sort(), [first, second]);
	const received = new Map<string, string>();
	for (const id of listed) {
		const record = await cuts.open(id, await api.read(1, "cut", id), part => api.read(1, "part", part));
		if (record.kind !== "note") throw Error("Expected a staged note cut.");
		received.set(record.row.path, noteText(unbase64(record.state)));
	}
	assert.deepEqual(received, new Map([["First.md", "first note text"], ["Second.md", "second note text"]]));
});

test("move snapshot refuses missing file metadata at a nonzero cut and an explicit cursor mismatch", async () => {
	const codec = new ItemSeal(keys, { read: async () => undefined, write: async () => { throw Error("unexpected local stage") } }, new OpenBudget(allowance));
	const cuts = new MoveCuts(keys, 1, 0);
	for (const [cursor, files] of [[undefined, 1], [1, 0]] as const) {
		const factory = await legacyDatabase(store => {
			if (cursor !== undefined) store.put({ cursor }, "table/meta");
		});
		await assert.rejects(moveSnapshot(source(factory), keys, codec, cuts, { docs: 0, files, membership: 0 }, async () => undefined),
			{ message: "Start from a device that has caught up." });
	}
});

test("move-wire: a stale listed device authenticates during freeze and later returns using its older grant", { timeout: 15_000 }, async t => {
	const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", { configurable: true, value: {
		setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
	} });
	t.after(() => {
		if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
		else Reflect.deleteProperty(globalThis, "window");
	});
	const signal = AbortSignal.timeout(10_000);
	const identity = returning.me;
	const poll = JSON.stringify({ op: "status" });
	const live = moveEndpoint(origin, returning, post);
	const stale = moveEndpoint(origin, { vaultId: returning.vaultId, token: async () => staleToken } as VaultKeys, post);
	const unauthorized = (error: unknown) => error instanceof MoveHttpError && error.status === 401;
	await assert.rejects(live.send(poll), unauthorized);
	assert.equal(returning.epoch, 0);
	assert.equal(claimant.epoch, 1);

	const note = notes[0]!, base = noteState(note.text);
	const withNote = (heldText?: string) => legacyDatabase(store => {
		store.put({ id: note.id, file: note.id, editor: "closed", heldText,
			row: { kind: "note", path: note.path, id: note.id, file: note.id, seq: 1, deleted: null } },
			"table/note-state/" + note.id);
		store.put(base, "state:" + note.id);
	});
	const factory = await withNote();
	const root = await fs.mkdtemp(path.join(tmpdir(), "ownsync-move-wire-rotation-"));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const vaultFolder = path.join(root, "vault");
	await fs.mkdir(vaultFolder);
	const destination = await desktopBackup(fs, path, vaultFolder, root);
	const directory = (location: string) => desktopBackupDirectory(fs, path, location);
	const codec = (device: VaultKeys) => new ItemSeal(device, {
		read: async () => undefined, write: async () => { throw Error("unexpected local stage"); },
	}, new OpenBudget(allowance));
	const db = new ClientDatabase(crypto.randomUUID(), factory);
	t.after(() => db.close());
	const legacySource = (index: IDBFactory, device: VaultKeys): LegacyBackupSource => ({
		...source(index, rotating), naming: { vault: device.vaultId, first: device.keyFor(0)! }, keyFor: device.keyFor,
	});
	let verifiedWhileFrozen = false;
	const duringFreeze: MoveHost["post"] = async (url, body) => {
		const reply = await post(url, body);
		if (JSON.parse(new TextDecoder().decode(body.subarray(32))).op === "freeze") {
			assert.equal(reply.status, 200);
			await assert.rejects(fetchRecords(origin, returning.vaultId), /could not reach the Worker|closed the connection/);
			const { records } = await fetchRecords(origin, returning.vaultId, signal);
			assert.deepEqual(records.map(({ number, blob }) => ({ number, blob })), membership);
			await returning.verifyMembershipForMove(records);
			assert.equal(returning.me, identity);
			assert.deepEqual(await returning.token(), await claimant.token());
			assert.notDeepEqual(await returning.token(), staleToken);
			await assert.rejects(removed.verifyMembershipForMove(records), /This device was removed/);
			assert.equal(removed.epoch, 0);
			assert.equal((await live.send(poll)).phase, "frozen");
			await assert.rejects(stale.send(poll), unauthorized);
			verifiedWhileFrozen = true;
		}
		return reply;
	};
	assert.equal(await moveVault({
		host: origin, keys: claimant, db, codec: codec(claimant), factory, vaultId: "test",
		destination, directory, source: () => legacySource(factory, claimant), post: duringFreeze,
	}), "Vault moved.");
	assert.equal(verifiedWhileFrozen, true);
	const waiting = await live.send(poll);
	assert.equal(waiting.phase, "waiting");
	assert.deepEqual(waiting.waiting.map(member => member.id), [P.hex(identity.id)]);
	assert.equal(waiting.cut?.membership, membership.length);
	assert.deepEqual(await live.list(waiting.generation, ""), [note.id]);

	// Rotate through the authenticated engine wire after publication. The stored
	// grant and cut still belong to the previous epoch and membership head.
	const cutEpoch = returning.epoch;
	const cutToken = await claimant.token();
	await claimant.replaceRecovery(await newRecovery(claimant.vaultId));
	const offer = claimant.pendingOffer;
	assert.ok(offer?.tokenHash);
	const socket = await harness.open(rotating, cutToken, true);
	try {
		await socket.send({ t: "rotate", number: offer.number, blob: offer.blob,
			recovery: offer.recovery, tokenHash: offer.tokenHash }, "records");
	} finally { socket.ws.close(); }
	await assert.rejects(live.send(poll), unauthorized);
	const { records, recovery } = await fetchRecords(origin, returning.vaultId, signal);
	assert.deepEqual(recovery, offer.recovery);
	await returning.verifyMembershipForMove(records);
	assert.equal(returning.epoch, cutEpoch + 1);
	assert.equal(returning.me, identity);
	assert.deepEqual((await live.send(poll)).waiting, waiting.waiting);

	const localEdit = "A private edit from the stale device.";
	const returningFactory = await withNote(localEdit);
	const returningDb = new ClientDatabase(crypto.randomUUID(), returningFactory);
	t.after(() => returningDb.close());
	assert.equal(await moveVault({
		host: origin, keys: returning, db: returningDb, codec: codec(returning), factory: returningFactory,
		vaultId: "test", destination, directory, source: () => legacySource(returningFactory, returning), post,
		membershipRecord: number => returning.recordForMove(number, records).then(blob => {
			assert.ok(blob);
			return blob;
		}),
	}), "Vault moved.");
	const [seed] = await returningDb.entries<State<Opened, Value>>("item/");
	assert.equal(seed?.base.content, note.text);
	assert.ok(seed?.pins.some(pin => pin.content === localEdit));
	assert.deepEqual((await live.send(poll)).waiting, []);
	await assert.rejects(stale.send(poll), unauthorized);
});
