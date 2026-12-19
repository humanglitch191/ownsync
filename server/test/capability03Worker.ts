// Exercise a wake with an already authenticated socket and an older attachment shape.
import { Vault } from "../src/index";
export { Owner, default } from "./itemsVaultBenchWorker";

export class Bench extends Vault {
	override async webSocketMessage(ws: WebSocket, data: ArrayBuffer | string) {
		if (data === "restore-old-attachment") {
			const attachment = ws.deserializeAttachment();
			delete attachment.checkpointOffer;
			ws.serializeAttachment(attachment);
			return ws.send("restored");
		}
		const awake = new Vault(this.ctx, this.env);
		await awake.webSocketMessage(ws, data);
	}
}
