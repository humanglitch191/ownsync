// Turns this page's #vaultId=…&code=… into the plugin's obsidian://ownsync-pair link, for this server.
// The plugin checks the link again and asks before it changes anything.
const p = new window.URLSearchParams(window.location.hash.slice(1));
window.history.replaceState(null, "", window.location.pathname); // the one-time code stays out of browser history
const host = window.location.origin, vaultId = p.get("vaultId") || "", code = p.get("code") || "";
if (/^[0-9a-f]{32}$/.test(vaultId) && /^[0-9a-f]{32}$/.test(code)) {
	const server = window.document.getElementById("server");
	const anchor = window.document.getElementById("open");
	const good = window.document.getElementById("good");
	if (server) server.textContent = host.replace(/^https?:\/\//, "");
	if (anchor instanceof window.HTMLAnchorElement) anchor.href = `obsidian://ownsync-pair?${new window.URLSearchParams({ host, vaultId, code })}`;
	if (good) good.hidden = false;
} else {
	const bad = window.document.getElementById("bad");
	if (bad) bad.hidden = false;
}
