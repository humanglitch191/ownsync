# Ownsync wire protocol

The Worker and the device use binary WebSocket frames for data. The optional checkpoint handshake also uses one text acknowledgement. The authoritative frame layouts, byte codes, field order and bounds are in [the item codec](../server/src/itemsCodec.ts) and [the membership codec](../server/src/wire.ts). [The Worker dispatcher](../server/src/itemsWire.ts) describes how the item frames are handled.

## Open a vault

An upgraded device connects to `/vault/<id>?engine=2`. It sends `fetch`, verifies the membership log returned through `records`, and sends `hello` with the current token. Only a device creating a vault supplies the owner code. It then requests `since` from its durable cursor. The Worker checks the admitted token and epoch before serving item frames. After a membership change, the connection can fetch the log again.

An old plugin cannot open an engine vault. An upgraded client opening an unmoved vault must complete the move before using item sync. The old protocol remains available on the Worker for unmoved clients and for reads needed by the move.

### Optional checkpoint notes in 0.3

A 0.3 client adds `checkpointNotes=sync` to its engine URL. An auxiliary inventory or membership reader uses `checkpointNotes=read`. An experimental creator can offer `checkpointNotes=create` on its owner connection. Only the first successful owner creation can set this format. The Worker persists that choice with the vault. Reconnecting as the owner cannot change it. Existing vaults continue to use full saves even if every online device is new.

For a checkpoint vault, the Worker closes connections without a recognized offer with the update-needed code. After accepting the main connection's hello it sends the text message `ownsync.checkpoint-notes.v1`. Auxiliary readers receive no such message. A writer must have received that acknowledgement on its current connection and completed catch-up. It checks eligibility again before sending. A Worker that ignores the offer gets ordinary full saves. Disconnecting invalidates the acknowledgement.

## Save, read and relay

| Request | What it does |
| --- | --- |
| `put` | Supplies the operation ID, epoch, item, incarnation, expected revision, path tag, flags, content, copies to keep and copy keys to release. |
| `since` | Returns current heads newer than the cursor in sequence order. Continue from `more`. A `done` answer finishes catch-up. |
| `versions`, `version` | Lists an item's kept versions or opens an exact revision and slot. The cursor form of `versions` pages unresolved copies across a vault. |
| `chunkPut`, `chunkGet` | Uploads or reads a sealed chunk. Upload chunks before publishing their references. |
| `snapshotPut`, `snapshots`, `snapshotDelete` | Publishes a manifest, reads complete snapshots or a particular page, or deletes a snapshot. |
| `relay` | Forwards an opaque message tagged with an item ID to other admitted sockets in the same epoch. |
| `installList`, `rotationList` | Installs or reads the rotation-list reference for the verified key change. |

A version key identifies a revision and a slot. The original head uses the base slot. Positive slots identify copies kept by the put. A head carries the item ID, incarnation, operation ID, path tag, deletion flag, epoch, revision, sequence, time and content reference.

A successful put commits the new head, required copies and releases in one transaction. A refusal can include the current head. There is no receipt lookup. After losing a reply, the client can recognize its accepted attempt from the sealed writer map in the live head. A temporary refusal leaves the attempt pending. A daily write refusal pauses publication until reset.

Snapshot pages contain item and revision pointers. The first multipart page carries the sealed names or their chunk references. Later pages carry ordered pointers. An identical part can be retried while it remains stored. A multipart snapshot is visible only when complete. The device verifies the pointers against the sealed manifest before restoring.

## Sealed data

[ItemSeal](../plugin/src/engine/client/seal.ts) is the specification for the encrypted fields. It derives keys for a vault, epoch and purpose, uses a fresh nonce for each authenticated encryption, and binds the purpose and relevant coordinates as associated data. A head binds the item, incarnation, kind, revision, operation, path tag, deletion flag, slot and ordered chunk references. A chunk binds its ID. A snapshot binds its ID, pointer list and names chunks. A relay binds its item.

[The rotation-list codec](../plugin/src/engine/client/headList.ts) binds the vault, epoch, membership opening, cut and page coordinates. It commits to the exact old heads and unresolved copies the device may adopt. [The shared cryptographic primitives](../protocol/ownsync.ts) define key derivation and encryption. [Security](security.md) explains what those checks protect and what the Worker can still see.

### Checkpoint representation

Inside a sealed head, representation 0 contains inline JSON and representation 1 identifies a chunked full payload. Representation 2 holds the final header with empty content, the checkpoint byte length and one edit expressed as a prefix length, deletion length and inserted string. Lengths in the edit count UTF-16 code units. The ordered chunk references point to the entire original checkpoint. Each edit is relative to that checkpoint, so a new device can read any head without fetching intermediate revisions.

The writer considers notes of at least 262,144 UTF-16 code units. Insertions and deletions are each limited to 4,096 units. A missing cache entry or a wider edit can require another full save. A cold reader verifies the checkpoint chunks and ownership, applies the edit, and validates the resulting head. An unavailable or invalid checkpoint cannot stand in for an empty note. See the [splice implementation](../plugin/src/engine/client/noteSplice.ts) and [test vectors](../protocol/vectors.test.ts).

## Old vaults

[The move endpoint](../server/src/move.ts) keeps a generation and staged checkpoint. The claimant journals the bytes it is about to send, checks staged progress after a dropped reply and verifies the legacy cut before publishing. Publication switches the vault to the item protocol. Waiting devices can read recovery data and confirm when their replay is complete. Existing legacy attachment chunks use [their original reader](../plugin/src/engine/client/legacyChunk.ts).
