# What your Worker can see

Ownsync encrypts file content and paths on the device. The Worker stores sealed notes, attachment pieces, kept versions and snapshot names. Live typing messages are sealed too. Authorized devices hold the keys.

| The Worker sees | What it can learn |
| --- | --- |
| Vault identifiers, connections and network addresses | Which connections use the same vault and when they are active. |
| Item IDs, revisions, times and deletion flags | Which edits belong to the same item, when it changed and when it was deleted. |
| A keyed tag for a path | When two live claims want the same path, or a path is used again. |
| Sealed lengths, chunk IDs and their order | How large saves and pieces are, and when a chunk ID repeats. |
| Version requests, reasons and snapshot pointers | Which versions are kept, disputed or read, and which items a snapshot refers to. |
| An item's relay traffic | Which item has live activity, when, and the size of the messages. |

New engine saves are unpadded. The sealed lengths expose size and timing. Older attachment pieces reused by a move keep their original format. The vault name, device names sent by Obsidian, and dashboard labels are stored in readable form.

The path tag still uses the first epoch's key. A removed device with that key can still compute a tag for a guessed path. With access to the Worker's data it can test the guess.

## What authentication protects

An authenticated head binds its content to the vault and the coordinates of that save. The Worker can delay, hide or replay genuine data and can show different views to different devices. A newly paired or restored device does not have an independent record of the latest saved revision.

A member with the relevant key can make valid encrypted content. Shared-key authentication does not prove who wrote a file or sent a typing message.

Removing a device changes the key and token used for new sync. The removed device still has what it previously saved. After a key change the current devices can publish a sealed list of exact old heads and unresolved copies that they will still accept. The list protects entries against substitution once a device has verified it. Before publication, someone with both removed keys and control of the Worker can influence which old data a remaining device sees and endorses. A hostile Worker can also conceal a list from a device with no trusted checkpoint. Removal assumes the device being removed does not also control the Cloudflare account.

## Pairing, local data and Leave

The phone pairing page comes from your Worker. A Worker operator who changes that page could capture a pairing code as you use it. **Copy link** can open the pairing flow directly in Obsidian. Keep pairing links and recovery codes private.

Ownsync reads its Worker address from its settings file in the vault's plugin folder. Don't apply settings from anyone else to Ownsync (some plugins can import settings for other plugins), and check the Worker address in Settings → Ownsync.

Your local vault files are readable. The local database can hold opened versions, pending edits, typing copies and staged bytes. Verified move backups can contain readable files and other private recovery data. Keep them somewhere you trust.

On Leave, Ownsync forgets the installed keys and can retain a limited authentication proof in secret storage until it reconnects. Remove the device from another device if you need to revoke access. See [Updating](updating.md#leave-before-or-after-the-move) for the old data that Leave can erase.

[Design and known limits](DESIGN.md) · [Protocol](PROTOCOL.md)
