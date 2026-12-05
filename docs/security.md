# What your Worker can and can't see

Every edit is encrypted on your device before it leaves. The Worker stores sealed notes, attachment pieces, kept versions and snapshot names. Live typing and presence messages are sealed too: device names and cursor positions stay sealed inside the live relay, and the Worker stores nothing from it. Only your devices hold the vault key, so your Worker, and anyone who controls your Cloudflare account, can't read your notes.

## It can't see

Note text, attachment content, file names, folders, or the vault key. Your vault's address on your Worker is a hash of its ID.

## It can see

| The Worker sees | What it can learn |
| --- | --- |
| Vault identifiers, connections and network addresses | Which connections use the same vault and when they are active. |
| Item IDs, revisions, times and deletion flags | Which edits belong to the same item, when it changed and when it was deleted. |
| A keyed tag for a path | When two live claims want the same path, or a path is used again. |
| Sealed lengths, chunk IDs and their order | How large saves and pieces are, and when a chunk ID repeats. |
| Version requests, reasons and snapshot pointers | Which versions are kept, disputed or read, and which items a snapshot refers to. |
| An item's relay traffic | Which item has live activity, when, and the size of the messages. |

New engine saves are unpadded. The sealed lengths expose size and timing. Older attachment pieces reused by a move keep their original format.

Names are stored on your Worker in readable form: the vault's name, your device names sent by Obsidian, and any dashboard labels. Everything else about your notes stays encrypted. The Worker also sees whether an identified device was refused because its plugin needs an update (if refused before identifying itself, it stores only the time of the first such refusal on the latest UTC date), each device's Ownsync version, whether it's a phone or a computer, whether it syncs notes only, and how many conflict copies a vault reports.

The path tag still uses the first epoch's key. A removed device with that key can still compute a tag for a guessed path. With access to the Worker's data it can test the guess.

## What authentication protects

An authenticated head binds its content to the vault and the coordinates of that save. The Worker can delay, hide or replay genuine data and can show different views to different devices. A newly paired or restored device does not have an independent record of the latest saved revision.

A member with the relevant key can make valid encrypted content. Shared-key authentication does not prove who wrote a file or sent a typing or presence message. Device names in the live relay are self-chosen by each device, so a vault member could pick any name. Names arriving from other devices are cleaned (control and format characters stripped, at most 40 characters, "Another device" if empty) and shown only as text, and each device's colour is chosen on the receiving device from a fixed palette.

Removing a device changes the key and token used for new sync. The removed device still has what it previously saved. After a key change the current devices can publish a sealed list of exact old heads and unresolved copies that they will still accept. The list protects entries against substitution once a device has verified it. Before publication, someone with both removed keys and control of the Worker can influence which old data a remaining device sees and endorses. A hostile Worker can also conceal a list from a device with no trusted checkpoint. Removal assumes the device being removed does not also control the Cloudflare account.

## The setup key and the dashboard

- The setup key adds your first passkey, once, in the first 10 minutes after you deploy. Then it does nothing.
- The browser sends a hash of it tied to your Worker's address, never the key itself.
- Wrong keys are counted per internet connection: after 10 in an hour, that connection has to wait.
- The page looks the same whether or not your Worker is set up.

## Pairing, local data and Leave

The phone pairing page comes from your Worker. A code sits after the `#` in the address, which browsers never send to a server. Still, a Worker operator who changes that page could capture a pairing code as you use it. You can copy the direct pairing link yourself and open it in Obsidian to skip the page. Keep pairing links and recovery codes private.

The vault key lives in Obsidian's secret storage (Obsidian 1.11.4 or later), never in the vault folder, so it doesn't end up in iCloud, Dropbox or git with your notes. A device that already syncs ignores pairing and setup links, so a link from a web page can't move it elsewhere.

Ownsync reads its Worker address from its settings file in the vault's plugin folder. Don't apply settings from anyone else to Ownsync (some plugins can import settings for other plugins), and check the Worker address in Settings → Ownsync.

Your local vault files are readable. The local database can hold opened versions, pending edits, typing copies and staged bytes. On desktop, Ownsync checks the components of a vault file’s path for links and special files. Before replacing a closed note it compares the disk text with Obsidian’s copy. On drives that supply a usable file identity, it compares and updates existing attachments through the same open file handle.

When moving a 0.2.6 vault on desktop, you choose a backup folder outside the vault. Ownsync checks the destination and its free space, creates a backup there, then reads back the inventory and verifies file hashes. When you resume, it can reopen the original backup and replace its own incomplete or superseded copies. The backup can include readable notes, attachments, unsaved edits, deleted text and available history. Vault files above the device’s opening allowance stay in the vault and are listed in the inventory. On mobile the move uses a hidden folder inside the vault. Verified backups survive Leave. Keep them somewhere private.

On a removed desktop device, **Save unsent notes** also uses an outside folder you select. Ownsync writes plain Markdown recovery files there and checks their contents before reporting success.

On Leave, Ownsync forgets the installed keys and can retain a limited authentication proof in secret storage until it reconnects (so it can mark that installation as having left). Leave does not rotate the vault key. Remove the device from another device if you need to revoke access. See [Updating](updating.md#leave-before-or-after-the-move) for the old data that Leave can erase.

## Network use and accounts

- **Account:** a Cloudflare account (the free plan is enough) runs your Worker. I can't see it or sign in to it.
- **Updates:** your Worker runs code I publish. Its updater installs only releases signed with my own release key, which never leaves my laptop, and only 3 days after it first sees one. You can turn it off ([updating](updating.md)).
- **Plugin updates** come from Obsidian, which downloads them from this project's GitHub releases without checking a signature. So the plugin is only as safe as my GitHub account. Each release carries a build attestation, so you can check its files were built by GitHub from the signed release tag: `gh attestation verify main.js -R humanglitch191/ownsync`.
- **Network:** the plugin connects only to your Worker.
- **Your vault.** The plugin lists files to find existing notes and attachments, including ones added while Ownsync was off. Migration and recovery exports also check files for data to preserve. Sync excludes hidden paths and Obsidian’s settings folder.
- **Clipboard.** Ownsync displays selectable text. Copy and paste use your device’s normal controls.
- **No telemetry, no ads, no payments.** Open source, MIT.

[Design and known limits](DESIGN.md) · [Protocol](PROTOCOL.md)
