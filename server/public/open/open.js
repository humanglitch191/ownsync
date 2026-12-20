// Turns this page's #<vaultId>/<noteId> into the plugin's obsidian://ownsync-open link. The plugin checks it again.
const [, openVaultId, openNoteId] = window.location.hash.match(/^#([0-9a-f]{32})\/((?:[0-9a-f]{16}){1,2})$/) ?? [];
if (openVaultId && openNoteId) {
	const link = `obsidian://ownsync-open?${new window.URLSearchParams({ vaultId: openVaultId, note: openNoteId })}`;
	const anchor = window.document.getElementById("open");
	if (anchor instanceof window.HTMLAnchorElement) anchor.href = link;
	window.location.replace(link);
} else {
	const main = window.document.querySelector("main");
	if (main) main.textContent = "This link is incomplete.";
}
