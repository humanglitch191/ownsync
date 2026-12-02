// Small device for the real-Worker rotation tests. Kept separate from the app's connection.
import { encodeClient, decodeServer } from "../src/wire";
export { heads, clashes, stage, lookup, install, openWinner } from "../../plugin/src/engine/client/rotation";
import { unpackStored, recordHash, hex } from "../../protocol/ownsync";

export function inbox(ws: WebSocket) {
    const queue: Uint8Array[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    ws.addEventListener("message", e => { queue.push(new Uint8Array(e.data)); wake?.(); });
    ws.addEventListener("close", () => { closed = true; wake?.(); });
    return {
        send: (b: Uint8Array) => ws.send(b), async read() {
            while (!queue.length && !closed) await new Promise<void>(resolve => wake = resolve);
            wake = undefined;
            if (!queue.length) throw Error("rotation socket closed");
            return queue.shift()!;
        }
    };
}
export async function removeOnWorker(host: string, keys: import("../../plugin/src/keys").VaultKeys) {
    const ws = new WebSocket(host.replace("http", "ws") + "/vault/" + hex(keys.vaultId) + "?engine=2");
    ws.binaryType = "arraybuffer";
    const w = inbox(ws);
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject; });
    try {
        w.send(encodeClient({ t: "hello", token: await keys.token() }));
        const pending = keys.state.pending!;
        w.send(encodeClient({ t: "rotate", ...pending, tokenHash: pending.tokenHash! }));
        let accepted = false;
        for (;;) {
            const f = decodeServer(await w.read());
            if (f.t === "records") break;
            if (f.t !== "record") throw Error("expected membership record");
            if (f.number === pending.number && hex(await recordHash(unpackStored(f.blob).record)) === hex(pending.hash)) accepted = true;
        }
        if (!accepted) throw Error("pending membership record was not committed");
    } finally { ws.close(); }
}
