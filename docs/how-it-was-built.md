# How Ownsync was built

I wanted my Obsidian notes on my own devices, through a Worker I control. I built Ownsync with AI.

It wasn't a one-shot prompt. I directed it over many sessions: I set what it should be, chose between the options it laid out, turned down some of its ideas, and sent work back when it did not fit. These are the decisions that shaped it.

## What I wanted

- Live sync for Obsidian where the Worker can never read my notes, and only my devices hold the keys.
- Between my own devices. Not shared vaults.
- From scratch, with no code borrowed from other sync plugins.
- Easy enough for someone who isn't technical: one click to deploy, a guided setup, and big vaults of 10,000 notes and more.
- Quality over speed.

For 0.2.7, I chose to change how a device saves a file and how it keeps both versions when edits clash. I wanted each device to back up its own work before moving an existing vault. A device that was offline can still have text that no other device received.

## How it keeps notes safe

- Every security decision went to an independent AI reviewer before it was built. What it found got fixed, or written down in the [design notes](DESIGN.md) and [security notes](security.md).
- Pairing a device: I asked for the safest option that's still easy. That became a one-time QR code and a mailbox the Worker opens only once.
- Recovery: an optional recovery kit, and offering a new recovery key when removing a device.

## Setup and the dashboard

- A setup key, so that finding your Worker's address isn't enough to take it over.
- One way in: the setup key works only on your Worker's own page, only in the first 10 minutes after you deploy, and only until your first passkey exists. After that you sign in with the passkey. A new setup key is the way back in.
- A dashboard for devices, when each was last online, conflicts and free-plan usage. Devices show the name you set in Obsidian, or their short ID.
- One Worker for as many vaults as you like.
- Installed from Obsidian's own plugin browser.
- Everything runs on your own Worker. No page is hosted anywhere else.

## What I left out, on purpose

- Recovery with a passkey. It would let whoever controls the Cloudflare account steal the recovery code.
- Restoring the vault from the dashboard. History copies and snapshots live on your Worker, encrypted, and only a device with the key can open them.

## Look, name and license

- The calm look follows my own design style: neutral colours, thin borders, no shadows.
- The name, Ownsync, and the MIT license.

The work was checked in real Obsidian vaults with a local Worker. The [test results](stress-test-results.md) describe what was exercised. The [design notes](DESIGN.md) describe the behavior and its limits.
