# How Ownsync was built

I wanted my Obsidian notes on my own devices, through a Worker I control. I built Ownsync with AI. I decided what I wanted it to do, reviewed the trade-offs and sent work back when it did not fit.

For 0.2.7, I chose to change how a device saves a file and how it keeps both versions when edits clash. I wanted each device to back up its own work before moving an existing vault. A device that was offline can still have text that no other device received.

The work was checked in real Obsidian vaults with a local Worker. The [test results](stress-test-results.md) describe what was exercised. The [design notes](DESIGN.md) describe the behavior and its limits.
