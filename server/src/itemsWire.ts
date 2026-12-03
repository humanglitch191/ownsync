import { MAX_ENVELOPE, validClientSize } from "./wire";
import { ItemStore, storageRefusal, type RecoveryPolicy } from "./items";
import { decodeClashPage, decodeItemClient, decodeVersionsPage, encodeItemServer, ItemSizeError, writeRefusal, type ItemServerFrame } from "./itemsCodec";
export * from "./itemsCodec";

// One catch-up page (rows and bytes), shared by the Vault's records and the item engine's lists.
export const PAGE_ROWS = 400;
export const PAGE_BYTES = 4 * 1024 * 1024;
const ITEM_HEADER_BYTES = 1 + 3 * 16 + 32 + 1 + 4 * 8 + 2 * 4;
export const itemEngineOffered = (r: Request) => new URL(r.url).searchParams.get("engine") === "2";

type IO = { epoch(): number; recovery: RecoveryPolicy; send(f: ItemServerFrame): void; others(f: ItemServerFrame): void };
function oversizeReply(store: ItemStore, bytes: Uint8Array, epoch: number) {
	let reply;
	try { reply = writeRefusal(bytes, "size", epoch, item => store.current(item)); }
	catch (error) { reply = writeRefusal(bytes, storageRefusal(error)); }
	if (!reply) throw new RangeError("item frame too large");
	return reply;
}
// No await between the authenticated epoch check, CAS, and replies.
export function dispatchItemFrame(store: ItemStore, bytes: Uint8Array, io: IO) {
	const epoch = io.epoch();
	if (!validClientSize(bytes)) return io.send(oversizeReply(store, bytes, epoch));
	const after = decodeClashPage(bytes);
	if (after) {
		let rows = 0, size = 0;
		for (const { value, n } of store.clashes(after)) {
			const length = ITEM_HEADER_BYTES + 32 + value.head.length + 32 * value.chunks.length;
			if (rows && (rows >= PAGE_ROWS || size + length > MAX_ENVELOPE)) return io.send({ t: "more", seq: store.cursor() });
			io.send({ t: "version", item: value.item, rev: value.rev, n, value });
			rows++;
			size += length;
		}
		return io.send({ t: "versionsDone", item: after.item });
	}
	const resume = decodeVersionsPage(bytes);
	if (resume) {
		// The same page allowance as the clash listing; the cursor is the last row sent.
		let rows = 0, size = 0, cursor = { item: resume.item, rev: resume.rev, n: resume.n };
		for (const v of store.versions(resume.item, io.recovery, cursor)) {
			const length = 53 + v.reason.length; // a versionInfo frame: fixed fields plus the reason text
			if (rows && (rows >= PAGE_ROWS || size + length > MAX_ENVELOPE)) return io.send({ t: "versionsMore", ...cursor });
			io.send({ t: "versionInfo", ...v });
			rows++;
			size += length;
			cursor = { item: resume.item, rev: v.rev, n: v.n };
		}
		return io.send({ t: "versionsDone", item: resume.item });
	}
	let f;
	try { f = decodeItemClient(bytes); }
	catch (error) {
		if (error instanceof ItemSizeError) return io.send(oversizeReply(store, bytes, epoch));
		throw error;
	}
	switch (f.t) {
		case "put": {
			const { answer, changed, capacity } = store.put(f, epoch, io.recovery);
			io.send(answer);
			if (changed) io.others({ t: "item", ...changed });
			if (changed || capacity) store.afterSave(io.recovery);
			return;
		}
		case "since": {
			let rows = 0, size = 0, seq = f.seq;
			for (const h of store.since(seq)) {
				const message = { t: "item" as const, ...h };
				const messageBytes = ITEM_HEADER_BYTES + h.head.length + 32 * h.chunks.length;
				if (rows && (rows >= PAGE_ROWS || size + messageBytes > MAX_ENVELOPE)) return io.send({ t: "more", seq });
				io.send(message);
				size += messageBytes;
				rows++;
				seq = h.seq;
			}
			return io.send({ t: "done", seq: store.cursor() });
		}
		case "versions": for (const v of store.versions(f.item, io.recovery)) io.send({ t: "versionInfo", ...v });
			return io.send({ t: "versionsDone", item: f.item });
		case "version": {
			const value = store.version(f.item, f.rev, f.n, io.recovery);
			return io.send(value ? { t: "version", item: f.item, rev: f.rev, n: f.n, value } : { ...f, t: "missingVersion" });
		}
		case "chunkPut": return io.send({ t: "chunkAnswer", id: f.id, reason: f.epoch !== epoch ? "epoch" : store.chunkPut(f.id, f.sealed) });
		case "chunkGet": {
			const sealed = store.chunkGet(f.id);
			return io.send(sealed ? { t: "chunk", id: f.id, sealed } : { t: "chunkMissing", id: f.id });
		}
		case "snapshotPut": return io.send({ t: "snapshotAnswer", id: f.id, reason: store.snapshotPut(f, epoch) });
		case "snapshots": for (const s of store.snapshots(f.id, f.part)) io.send({ t: "snapshot", ...s });
			return io.send({ t: "snapshotsDone" });
		case "snapshotDelete": {
			let reason = "ok";
			try { store.snapshotDelete(f.id); } catch (error) { reason = storageRefusal(error); }
			return io.send({ t: "snapshotAnswer", id: f.id, reason });
		}
		case "relay": if (!f.sealed.length) throw new RangeError("empty relay");
			return io.others(f);
	}
}
export function sendToOtherDevices(from: WebSocket, peers: Iterable<WebSocket>, fence: (ws: WebSocket) => number | null, frame: ItemServerFrame) {
	const epoch = fence(from);
	if (epoch === null) return;
	const packet = encodeItemServer(frame);
	for (const peer of peers) if (peer !== from && peer.readyState === WebSocket.OPEN && fence(peer) === epoch) peer.send(packet);
}
