# How the engine works

A file save, a live typing or presence message, a kept version and a snapshot are separate things. The Worker stores sealed file versions and relays live messages. The Obsidian session keeps local files and editors in step with accepted saves.

## File saves

Each note or attachment has a stable item ID through a rename. Its current saved version is the head. A put supplies the revision it was based on. The Worker checks that revision, the item's incarnation, the current vault epoch, the path tag and the referenced chunks before accepting it. Two live files cannot claim the same path tag.

A device records its pending attempt before sending it. If the answer is lost, it checks the current head. A sealed writer map lets it recognize which of its attempts was accepted. An unexplained writer record can cause the device to keep its text as a clash copy and use a fresh writer ID for that item.

Text is merged against a common base. Independent edits can merge. Ambiguous changes can keep both texts for review. The Resolve screen rechecks the text being reviewed before it saves an answer. Binary differences can also keep both versions. Large saves upload pieces before publishing the version that references them.

Obsidian's own saves drive file publication. The plugin can keep a separate local typing copy for review after a crash. At startup it checks files before treating a missing file as a deletion. If a rename was interrupted and the destination already holds exactly the pending bytes, that destination keeps the original item ID. A file still at the old name is treated as a separate file.

Incoming edits sync automatically through Obsidian. Open notes use editor changes. Before updating an existing file on disk, Ownsync checks the path, the vault’s file object, metadata and exact bytes. For closed notes, it also rechecks the text and editor state inside `Vault.process`. Attachments use the vault adapter’s binary write. Ownsync skips identical content and reads back new writes before marking them installed.

## Live letters

An open editor can send sealed typing and presence over the relay. The Worker forwards the message to other admitted sockets, keeps no replay queue and stores nothing. Nothing is sent when no other device is on the note. While another device has the same note open, a device re-announces itself every 15 s. A device that sends nothing for 30 s is dropped. Closing the note removes it at once.

The receiving editor can show live letters, a **Typing…** marker and a paragraph marker. It also shows another device's caret or selection in its colour, with its device name. The name label shows while that device is typing or moving its cursor, hides about 5 s after it stops, and reappears on mouse hover. Up to 3 initials avatars, plus `+N`, sit in the note header for other devices that have the note open. The tooltip shows the device's full name, and clicking an avatar scrolls to that device's cursor. On a phone, a floating copy shows while Obsidian hides the header.

Each device sends the name given while pairing, the same as in Settings and on the dashboard. Names arriving from other devices are cleaned (control and format characters stripped, at most 40 characters, "Another device" if empty) and shown only as text. Each device's colour is chosen on the receiving device from a fixed palette, never by the sender. A shared vault key does not establish which person sent the message. A 0.2.11 device still shows live letters from a 0.2.12 device, but not the paragraph marker carried inside its edits. Reconnecting devices get file changes through saved heads.

## History and snapshots

History samples ordinary saved versions by time window. A restore can keep the version it displaces. Unresolved clash copies and versions named by snapshots are protected from ordinary history thinning. Recently deleted has its own retention. Automatic cleanup can prune history and unused chunks. The history backup setting affects retention and chunk cleanup.

A snapshot keeps sealed names and pointers to item revisions. The Worker makes it visible only after all its pages arrive. A revision that a later page could reference is protected while the upload is incomplete. Restore reads the named revision and makes a new, guarded save. Snapshots are optional and are due on the vault's daily schedule.

## Known limits

- A loaded Markdown reading view can block a remote write to that note. Close the reading view or switch to editing and let sync continue.
- If another plugin or program writes an old copy over a whole note, Ownsync can see it as a fresh edit. It cannot tell that the program meant to keep the newer text.
- Use ordinary files and folders edited through Obsidian on every device. The vault APIs can follow filesystem links and cannot prevent another program’s simultaneous save from being overwritten. Avoid linked files and folders and concurrent outside writers.
- If the only remaining device is a phone and the vault exceeds its opening allowance, it may be unable to publish the sealed list after a device is removed. Use another authorized device that can open the required data when one is available.
- A later key rotation alone does not make an older version that was omitted from the sealed list safe to adopt automatically. It may still be available for inspection and explicit restore.
- If a membership fork is found between fetching older text and merging it, a merged draft can remain on the device. Sync stays suspended and the draft is not sent.
- A forced exit shortly after pairing or a key change can lose the locally saved vault keys. Obsidian may show Ownsync as unconfigured. Ordinary files stay on disk. Pairing again from a working device can restore sync. Private typing saved under the previous local identity may stay in storage without appearing after pairing. Text held only in the editor can be lost.
- A damaged old record can block a move, and the daily write budget can make a large move span several days. See [Updating](updating.md) and [Cost and limits](cost-and-limits.md).
- If a phone starts the move and needs an attachment above its opening allowance, it stops. Move the vault on a computer first, then open it on the phone.
- A build with a smaller opening allowance can still try to read a whole file when it reopens a backup made by an earlier build.
- If Obsidian is killed during the first catch-up after pairing, some files may end up with separate copies.
- A file growing during backup can pass the size check before it is read. Verification then fails if the file changed.
- A very large tracked note can be copied in one piece from the old local replica before the move can refuse it. A phone may run out of memory while making that backup, before the move changes anything.

[Protocol](PROTOCOL.md) · [Security](security.md)
