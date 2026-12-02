import test from "node:test";
import assert from "node:assert/strict";
import { publicationEntry, type HeadListRef, listEntry, openHeadList, sealHeadList } from "../src/engine/client/headList.ts";
import { heads, publishIfMissing } from "../src/engine/client/rotation.ts";
import { encodeItemServer, encodeRotationAnswer } from "../../server/src/itemsCodec.ts";
import { PART_SIZE } from "../../protocol/ownsync.ts";

const vault = new Uint8Array(16), vmk = new Uint8Array(32), cut = { epoch: 2, opening: "ab".repeat(32), seq: 18 };
const head = { item: "be".repeat(16), rev: 7, epoch: 0, head: Uint8Array.of(8) };
const copy = { ...head, rev: 5, head: Uint8Array.of(11) };
function cache() {
    const blobs = new Map<string, Uint8Array>();
    let first: HeadListRef | undefined;
    return { remember: async (ref: HeadListRef) => first ??= ref, put: async (id: string, b: Uint8Array) => { blobs.set(id, b); }, get: async (id: string) => blobs.get(id)! };
}

test("only the listed old ciphertext, accepting revision, item and slot can serve its role", async () => {
    const c = cache(), entries = [await listEntry(head, 0), await listEntry(copy, 1)];
    const ref = await sealHeadList(vault, vmk, cut, entries, c.put, c.get);
    const list = await openHeadList(vault, vmk, ref, c.get, cut, c.remember);
    assert.ok(await list.permits(2, head, 0, "live"));
    assert.ok(await list.permits(2, copy, 1, "unresolved"));
    for (const altered of [{ rev: 4 }, { head: head.head }, { item: "ff".repeat(16) }])
        assert.equal(await list.permits(2, { ...copy, ...altered }, 1, "unresolved"), false);
    assert.equal(await list.permits(2, copy, 2, "unresolved"), false);
    assert.equal(await list.permits(2, copy, 1, "live"), false);
    assert.equal(await list.permits(2, copy, 0, "live"), false);
    assert.equal(await list.permits(3, head, 0, "live"), false);
    assert.equal(await list.permits(2, { ...head, epoch: 3 }, 0, "live"), false);
    assert.equal(await list.permits(2, { ...copy, epoch: 2 }, 1, "live"), false);
    assert.equal(await list.permits(2, { ...head, epoch: 2 }, 0, "live"), true);
    await assert.rejects(openHeadList(vault, vmk, { ...ref, seq: 19 }, c.get, cut, c.remember));
    await assert.rejects(openHeadList(vault, vmk, { ...ref, epoch: 3 }, c.get, cut, c.remember));
    await assert.rejects(openHeadList(new Uint8Array(16).fill(1), vmk, ref, c.get, cut, c.remember));
    await assert.rejects(openHeadList(vault, new Uint8Array(32).fill(1), ref, c.get, cut, c.remember));
    const lone = await sealHeadList(vault, vmk, cut, [entries[1]!], c.put, c.get);
    const other = await openHeadList(vault, vmk, lone, c.get, cut, cache().remember);
    assert.ok(await other.permits(2, copy, 1, "unresolved"));
    await assert.rejects(openHeadList(vault, vmk, lone, c.get, cut, c.remember), /Competing/);
    await assert.rejects(sealHeadList(vault, vmk, cut, [entries[0]!, entries[0]!], c.put, c.get));
});
test("all pages belong to one complete list, including an authenticated empty vault", async () => {
    const c = cache(), e = await listEntry(head, 0);
    const entries = Array.from({ length: PART_SIZE / 64 + 1 }, (_, i) => ({ ...e, item: i.toString(16).padStart(32, "0") }));
    const first = await sealHeadList(vault, vmk, cut, entries.slice().reverse(), c.put, c.get), again = await sealHeadList(vault, vmk, cut, entries, c.put, c.get);
    assert.equal(first.chunks.length, 2);
    const valid = await openHeadList(vault, vmk, first, c.get, cut, c.remember);
    for (const i of [0,entries.length-2,entries.length-1]) {
        assert.ok(await valid.permits(2,{...head,item:entries[i]!.item},0,"live"));
    }
    for (const chunks of [[], first.chunks.slice(0, 1), first.chunks.slice().reverse(), [first.chunks[0]!, again.chunks[1]!]])
        await assert.rejects(openHeadList(vault, vmk, { ...first, chunks }, c.get, cut, c.remember));
    const empty = await sealHeadList(vault, vmk, cut, [], c.put, c.get);
    assert.equal(empty.chunks.length, 1);
    assert.equal(await (await openHeadList(vault, vmk, empty, c.get, cut, cache().remember)).permits(2, head, 0, "live"), false);
});

test("opening rejects authenticated rows out of order", async () => {
	const c=cache(), first=await listEntry(head,0), second={...first,item:"ff".repeat(16)};
	const ref=await sealHeadList(vault,vmk,cut,[first,second],c.put, c.get);
	const sealed=await c.get(ref.chunks[0]!);
	const text=new TextEncoder();
	const raw=await crypto.subtle.importKey("raw",vmk,"HKDF",false,["deriveKey"]);
	const key=await crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:vault,info:text.encode("ownsync/v1/engine/head-list")},raw,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
	const aad=text.encode(JSON.stringify(["ownsync/engine",1,"head-list","00".repeat(16),cut.epoch,cut.opening,cut.seq,0,1]));
	const data=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:sealed.slice(0,12),additionalData:aad},key,sealed.slice(12)));
	const tmp=data.slice(16,80);data.copyWithin(16,80);data.set(tmp,80);
	const iv=crypto.getRandomValues(new Uint8Array(12));
	const bytes=new Uint8Array(sealed.length);bytes.set(iv);
	bytes.set(new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad},key,data)),12);
	const id=Buffer.from(await crypto.subtle.digest("SHA-256",bytes)).toString("hex");
	await assert.rejects(openHeadList(vault,vmk,{...ref,chunks:[id]},async()=>bytes, cut, c.remember));
});

test("publication checks predecessor, verified opening and uploaded bytes",async () => {
    const c = cache(), ref = await sealHeadList(vault,vmk,cut,[await listEntry(head,0)],c.put,c.get);
    const previous = await openHeadList(vault,vmk,ref,c.get,cut,c.remember);
    assert.deepEqual(await publicationEntry(4,head,0,previous),await listEntry(head,0));
    assert.equal(await publicationEntry(4,{...head,head:copy.head},0,previous), undefined);
    assert.equal(await publicationEntry(4,{...head,epoch:4},0,previous),undefined);
    assert.ok(await publicationEntry(4,{...copy,epoch:3},1,previous));
    const fork = {...cut,opening:"ef".repeat(32)};
    await assert.rejects(openHeadList(vault,vmk,ref,c.get,fork,c.remember), /opening/);
    await assert.rejects(openHeadList(vault,vmk,{...ref,...fork},c.get,fork,c.remember));
    await assert.rejects(sealHeadList(vault,vmk,cut,[],c.put,async () => new Uint8Array()));
});

test("the successor omits an unlisted old head and publishes the next listed one", async () => {
    const c = cache(), predecessor = await sealHeadList(vault, vmk, cut, [await listEntry(head, 0)], c.put, c.get);
    const previous = await openHeadList(vault, vmk, predecessor, c.get, cut, c.remember);
    const unlisted = { ...head, item: "ba".repeat(16) };
    const frames = [unlisted, head].map((h, i) => encodeItemServer({ t: "item", ...h, seq: i + 1,
        path: "aa".repeat(32), op: h.item, inc: h.item, at: 0, deleted: false, chunks: [] }));
    frames.push(encodeItemServer({ t: "done", seq: 2 }));
    const scan = await heads({ send() {}, read: async () => frames.shift()! }, 3, previous);
    const next = { epoch: 3, opening: "cd".repeat(32), seq: scan.seq };
    const ref = await sealHeadList(vault, vmk, next, scan.entries, c.put, c.get);
    const list = await openHeadList(vault, vmk, ref, c.get, next, cache().remember);
    assert.equal(await list.permits(3, unlisted, 0, "live"), false);
    assert.ok(await list.permits(3, head, 0, "live"));

    const replies = [encodeRotationAnswer({ t: "rotationList", activeEpoch: 3, ...predecessor }),
        encodeItemServer({ t: "chunkMissing", id: predecessor.chunks[0]! })];
    await assert.rejects(publishIfMissing({ send() {}, read: async () => replies.shift()! }, vault, 3,
        () => ({ vmk, opening: cut.opening }), predecessor, c.remember), /Missing rotation page/);
});
