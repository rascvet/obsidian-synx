// Core modules use `window` timers (Obsidian's popout-safe convention); in Node, `window` is the global object.
(globalThis as { window?: unknown }).window ??= globalThis;
