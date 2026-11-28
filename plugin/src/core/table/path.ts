// Shared by disk events and sealed table records. A vault can also have a
// device-specific config folder, checked by its filesystem adapter.
export function visiblePath(path: unknown): path is string {
	return typeof path === "string" && !/^[a-z]:|[\\\0]/i.test(path)
		&& path.split("/").every(part => !!part && !part.startsWith("."));
}

export function renameEvent(from: string, to: string, included: (path: string) => boolean) {
	if (included(from)) return included(to) ? {kind: "renamed" as const, from, to} : {kind: "deleted" as const, path: from};
	if (included(to)) return {kind: "changed" as const, path: to};
}
