// Only this adapter moves bytes into the plugin folder. Its journal outlives the planner's
// intent so a restart can distinguish an absent file from a destination we displaced.
import type { DataAdapter } from "obsidian";
import type { Store } from "./core/ports";
import { FileMutationError, type DiskPort } from "./core/table/disk";

type AttachmentFs = Pick<DataAdapter, "stat" | "list" | "readBinary" | "writeBinary" | "exists" | "mkdir" | "remove" | "copy" | "rename">;
type Mutation = { from: string; to?: string; expected: string | null; kind: "remove" | "install" | "move" };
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
		private suffix: (h: string, n: number) => Promise<string>, private journal = "table/fs", private problem?: (path: string, err: unknown) => void) { }
	private check(p: string) { if (!this.allowed(p)) throw new Error("Invalid attachment path"); }
	async stat(path: string) {
		this.check(path);
		if (this.occupied(path)) return { path, size: -1, mtime: 0 };
		const f = await this.fs.stat(path);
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
	private async finish(op: Mutation, slot: string) {
		const displaced = this.privateFile("displaced", slot);
		this.check(op.from);
		if (op.to) this.check(op.to);
		let applied = false;
		const held = await this.fs.exists(displaced);
		// A private rename is exclusive to this journal. Installing at any visible destination
		// uses copy's no-overwrite contract: a later user save always survives.
		const actual = held ? await this.digest(displaced) : null;
		if (actual !== op.expected) {
			if (held) await this.putBack(displaced, op.from, actual!);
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
	async discardTemp() {
		for (const [key, op] of await this.store.list<Mutation>(this.journal)) {
			const slot = key.slice(this.journal.length);
			try { await this.finish(op, slot); await this.remove(this.privateFile("incoming", slot)); }
			catch (err) { await this.failed(slot, op, err); this.problem?.(op.from, err); }
		}
		await this.remove(this.privateFile("displaced"));
		await this.remove(this.privateFile("incoming"));
	}
	private async mutate(op: Mutation) {
		const slot = this.slot, displaced = this.privateFile("displaced");
		this.check(op.from); if (op.to) this.check(op.to);
		if (this.occupied(op.from) || (op.to && this.occupied(op.to))) throw new FileMutationError("Waiting for disk recovery");
		try {
			await this.folder(displaced);
			await this.remove(displaced);
			await this.store.commit(new Map([[this.journalKey(), op]]), []);
			if (op.expected !== null && await this.fs.exists(op.from)) await this.fs.rename(op.from, displaced);
			return await this.finish(op, slot);
		} catch (e) {
			await this.failed(slot, op, e);
			throw new FileMutationError(String(e));
		}
	}
	installTemp(path: string, before: string | null) { return this.mutate({ kind: "install", from: path, expected: before }); }
	removeIf(path: string, expected: string) { return this.mutate({ kind: "remove", from: path, expected }); }
	moveIf(from: string, to: string, expected: string) { return this.mutate({ kind: "move", from, to, expected }); }
}
