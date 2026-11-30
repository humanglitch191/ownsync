// Only this adapter moves bytes into the plugin folder. Its journal outlives the planner's
// intent so a restart can distinguish an absent file from a destination we displaced.
import type { DataAdapter } from "obsidian";
import type { Ref, Store } from "./core/ports";
import { FileMutationError, type DiskPort } from "./core/table/disk";

import type { Intent, Row } from "./core/table/device";

type AttachmentFs = Pick<DataAdapter, "stat" | "list" | "readBinary" | "process" | "writeBinary" | "exists" | "mkdir" | "remove" | "copy" | "rename">;
type Mutation = { from: string; to?: string; expected: string | null; copied?: true; kind: "remove" | "install" | "move" };
export class TableDisk implements DiskPort {
	// Normally all operations reuse the original scratch slot. If a locked path
	// strands a private copy, reserve that slot (including its journal) until recovery.
	private slot = "";
	private held = new Map<string, Mutation>();
	private privateFile(name: string, slot = this.slot) { return this.scratch + "/" + name + slot; }
	private journalKey(slot = this.slot) { return this.journal + slot; }
	private occupied(p: string) {
		for (const op of this.held.values()) if (op.from === p || op.to === p) return true;
		return false;
	}
	constructor(private fs: AttachmentFs, private store: Store, private scratch: string,
		readonly allowed: (path: string) => boolean, private hash: (bytes: Uint8Array) => Promise<string>,
		private suffix: (h: string, n: number) => Promise<string>, private journal = "table/fs", private problem?: (path: string, err: unknown) => void,
		private renameVisible = (from: string, to: string) => fs.rename(from, to)) { }
	private check(p: string) { if (!this.allowed(p)) throw new Error("Invalid attachment path"); }
	async stat(path: string) {
		this.check(path);
		if (this.occupied(path)) return { path, size: -1, mtime: 0 };
		// Desktop's adapter throws ENOENT instead of returning null when the file vanished after the event.
		const f = await this.fs.stat(path).catch(e => { if ((e as { code?: string })?.code === "ENOENT") return null; throw e; });
		return f?.type === "file" ? { path, size: f.size, mtime: f.mtime } : undefined;
	}
	async list() {
		const files = [], folders = [""];
		while (folders.length) {
			const found = await this.fs.list(folders.pop()!);
			for (const folder of found.folders) if (this.allowed(folder + "/file") || this.allowed(folder + "/file.md")) folders.push(folder);
			for (const p of found.files) if (this.allowed(p)) {
				const f = await this.stat(p);
				if (f) files.push(f);
			}
		}
		for (const op of this.held.values()) for (const path of [op.from, op.to]) {
			if (path && this.allowed(path) && !files.some(f => f.path === path)) files.push({ path, size: -1, mtime: 0 });
		}
		return files;
	}
	async readBinary(p: string) { this.check(p); if (this.occupied(p)) throw new Error("Waiting for disk recovery"); return new Uint8Array(await this.fs.readBinary(p)); }
	private async folder(p: string) {
		const dir = p.split("/").slice(0, -1).join("/");
		if (dir && !await this.fs.exists(dir)) {
			await this.folder(dir);
			try { await this.fs.mkdir(dir); } catch (e) { if (!await this.fs.exists(dir)) throw e; }
		}
	}
	private async remove(p: string) { if (await this.fs.exists(p)) await this.fs.remove(p); }
	private async digest(p: string) { return this.hash(new Uint8Array(await this.fs.readBinary(p))); }
	async writeTemp(bytes: Uint8Array) {
		const temp = this.privateFile("incoming");
		try { await this.folder(temp); await this.fs.writeBinary(temp, bytes.slice().buffer); }
		catch (e) { throw new FileMutationError(String(e)); }
	}
	private async copy(from: string, to: string) {
		await this.folder(to);
		try { await this.fs.copy(from, to); return true; }
		catch (e) { if (!await this.fs.exists(to)) throw e; return false; }
	}
	// A change between checking and displacing is still the user's file. Return it to its path;
	// if a second save already occupies that path, preserve both for normal disk reconciliation.
	private async putBack(displaced: string, path: string, hash: string) {
		let dest = path;
		for (let n = 0; ; n++) {
			await this.copy(displaced, dest);
			if (await this.digest(dest) === hash) return;
			const suffix = await this.suffix(hash, n);
			dest = path.replace(/(\.[^./]*)?$/, (_, ext) => ` (conflict ${suffix})${ext ?? ""}`);
		}
	}
	private async restoreBackup(op: Mutation, backup: string, hash: string) {
		// An interrupted copy can leave a prefix in scratch. The visible source
		// survives copying. Recover the prefix only if it is all that remains.
		if (op.copied && hash !== op.expected && (await this.fs.stat(op.from))?.type === "file") return;
		await this.putBack(backup, op.from, hash);
	}
	// For replacements and renames the original stays visible while we snapshot it.
	// A replay can encounter either side of the visible operation.
	private async applyCopy(op: Mutation, slot: string, backup: string, actual: string | null) {
		if (op.kind === "move") {
			const dest = op.to!;
			if (!await this.fs.exists(op.from)) return await this.fs.exists(dest) && await this.digest(dest) === actual;
			await this.folder(dest);
			if (await this.fs.exists(dest) || await this.digest(op.from) !== actual) return false;
			await this.renameVisible(op.from, dest);
			return true;
		}
		const incoming = this.privateFile("incoming", slot);
		if (!await this.fs.exists(incoming)) throw new Error("Missing staged replacement for " + op.from);
		const bytes = new Uint8Array(await this.fs.readBinary(incoming));
		if (actual === null) {
			await this.copy(incoming, op.from);
			return await this.digest(op.from) === await this.hash(bytes);
		}
		if (!await this.fs.exists(op.from)) return false;
		const before = new Uint8Array(await this.fs.readBinary(backup));
		if (op.from.endsWith(".md")) {
			const decoder = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
			const oldText = decoder.decode(before), newText = decoder.decode(bytes);
			const changed = new Error("Note changed before replacement");
			try {
				await this.fs.process(op.from, current => {
					if (current !== oldText && current !== newText) throw changed;
					return newText;
				});
			} catch (err) { if (err === changed) return false; throw err; }
		} else {
			const current = new Uint8Array(await this.fs.readBinary(op.from));
			if (current.length !== before.length || !current.every((v, index) => v === before[index]))
				return current.length === bytes.length && current.every((v, index) => v === bytes[index]);
			await this.fs.writeBinary(op.from, bytes.buffer);
		}
		return true;
	}
	private async finish(op: Mutation, slot: string, replay = false) {
		const displaced = this.privateFile("displaced", slot);
		this.check(op.from);
		if (op.to) this.check(op.to);
		let applied = false;
		const held = await this.fs.exists(displaced);
		// Older journals moved the original into scratch. Finish those using copy without replacement.
		const actual = held ? await this.digest(displaced) : null;
		if (actual !== op.expected) {
			if (actual !== null) {
				if (replay) await this.restoreBackup(op, displaced, actual);
				else await this.putBack(displaced, op.from, actual);
			}
		} else if (op.copied) {
			applied = await this.applyCopy(op, slot, displaced, actual);
			// A crash can interrupt a binary write after truncation. An unfamiliar
			// visible file might also be a newer user save; keep it and the backup.
			if (replay && !applied && actual !== null)
				await this.putBack(displaced, op.from, actual);
		} else if (op.kind === "remove") applied = true;
		else {
			const source = op.kind === "move" ? displaced : this.privateFile("incoming", slot);
			const dest = op.to ?? op.from;
			if (await this.fs.exists(source)) {
				const want = await this.digest(source);
				await this.copy(source, dest);
				applied = await this.digest(dest) === want;
			}
			if (!applied && held) await this.putBack(displaced, op.from, actual!);
		}
		// Forget the journal first. A crash here leaves only disposable private bytes.
		await this.store.commit(new Map(), [this.journalKey(slot)]);
		this.held.delete(slot);
		await this.remove(displaced);
		return applied;
	}
	private async failed(slot: string, op: Mutation, error: unknown) {
		// If displacement failed before touching the user file, release the slot.
		// An uncertain or displaced source stays private and both endpoints are
		// observed as unreadable, including across startup, until replay succeeds.
		try {
			if (!await this.fs.exists(this.privateFile("displaced", slot))) {
				await this.store.commit(new Map(), [this.journalKey(slot)]);
				this.held.delete(slot);
				return;
			}
		} catch { /* An unreadable private file could still hold the only copy. */ }
		this.held.set(slot, op);
		if (slot === this.slot) this.slot = "-" + crypto.randomUUID();
		this.problem?.(op.from, error);
	}
	// Leave and setup must make each private draft visible before forgetting the replica.
	// Keep the source and journal through export so a locked destination can be retried.
	async restoreDisplaced() {
		for (const [key, op] of await this.store.list<Mutation>(this.journal)) {
			this.check(op.from);
			const slot = key.slice(this.journal.length);
			const source = this.privateFile("displaced", slot);
			if (await this.fs.exists(source)) await this.restoreBackup(op, source, await this.digest(source));
			await this.store.commit(new Map(), [key]);
			await this.remove(source);
			await this.remove(this.privateFile("incoming", slot));
		}
	}
	async restoreParked() {
		const restore = async (path: string | undefined, ref: Ref) => {
			if (!path) throw new Error("Missing path for a parked attachment");
			this.check(path);
			const bytes = await this.store.get<Uint8Array>("table/blob/" + ref.u);
			if (!bytes || bytes.length !== ref.n || await this.hash(bytes) !== ref.h)
				throw new Error("Cannot recover the parked bytes for " + path);
			const temp = this.privateFile("restore");
			await this.folder(temp);
			await this.fs.writeBinary(temp, bytes.slice().buffer);
			await this.putBack(temp, path, ref.h);
			await this.remove(temp);
		};
		const prefix = "table/parked/";
		for (const [key, ref] of await this.store.list<Ref & {path?: string}>(prefix)) {
			const path = ref.path ?? (await this.store.get<Row>("table/latest/" + key.slice(prefix.length)))?.path;
			await restore(path, ref);
		}
		const intent = (await this.store.get<{intent?: Intent}>("table/meta"))?.intent;
		if (intent?.kind === "park") await restore(intent.path, intent.saved);
	}
	async discardTemp() {
		for (const [key, op] of await this.store.list<Mutation>(this.journal)) {
			const slot = key.slice(this.journal.length);
			try { await this.finish(op, slot, true); await this.remove(this.privateFile("incoming", slot)); }
			catch (err) { await this.failed(slot, op, err); this.problem?.(op.from, err); }
		}
		if (!this.held.has(this.slot)) {
			await this.remove(this.privateFile("displaced"));
			await this.remove(this.privateFile("incoming"));
		}
	}
	private async mutate(op: Mutation) {
		const slot = this.slot, displaced = this.privateFile("displaced");
		this.check(op.from); if (op.to) this.check(op.to);
		if (this.occupied(op.from) || (op.to && this.occupied(op.to))) throw new FileMutationError("Waiting for disk recovery");
		try {
			await this.folder(displaced);
			await this.remove(displaced);
			await this.store.commit(new Map([[this.journalKey(), op]]), []);
			if (op.expected !== null && await this.fs.exists(op.from)) {
				if (op.copied) await this.fs.copy(op.from, displaced);
				else await this.fs.rename(op.from, displaced); // Capture the exact bytes removed by a deletion.
			}
			return await this.finish(op, slot);
		} catch (e) {
			await this.failed(slot, op, e);
			throw new FileMutationError(String(e));
		}
	}
	installTemp(path: string, before: string | null) { return this.mutate({ kind: "install", copied: true, from: path, expected: before }); }
	removeIf(path: string, expected: string) { return this.mutate({ kind: "remove", from: path, expected }); }
	moveIf(from: string, to: string, expected: string) { return this.mutate({ kind: "move", copied: true, from, to, expected }); }
}
