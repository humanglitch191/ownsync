import type { App, TFile } from "obsidian";
import { editNote, hasOpenNote, sourceEditor } from "../../src/adapter/editor";
import { Files, ProjectionPort, type Install } from "../../src/adapter/files";
import type { Adapter, Header } from "../../src/engine/item";

type Host<B extends Header, C> = Pick<Adapter<B, C>, 'sample' | 'alternatePath'>;
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const blocked = (reason: string): Install => ({ kind: 'blocked', reason });

export function notePort<B extends Header>(app: App, file: TFile, host: Host<B, string>) {
	const files = new Files(app);
	return new ProjectionPort<B, string>(host.sample, host.alternatePath, q => {
		const path = file.path;
		if (q.base.path !== path || q.base.deleted) return Promise.resolve(blocked('Placement requires the core'));
		return hasOpenNote(app, path) ? Promise.resolve(editNote(() => sourceEditor(app, path), q.sample.value, q.target)) :
			files.note(file, q.sample.value, q.target);
	});
}
export function attachmentPort<B extends Header>(app: App, file: TFile, host: Host<B, Uint8Array>) {
	const files = new Files(app);
	return new ProjectionPort<B, Uint8Array>(host.sample, host.alternatePath, q =>
		q.base.path !== file.path || q.base.deleted ? Promise.resolve(blocked('Placement requires the core')) :
		files.attachment(file, q.sample.value, q.target), equal);
}
