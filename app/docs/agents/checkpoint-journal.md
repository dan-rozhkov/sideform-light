> Moved from `app/CLAUDE.md`. A section named in quotes that is not here is in that file or in another file of this folder.

## Checkpoint journal (`startJournal` / `stopJournal` / `captureCheckpoint`)

`window.penAgentPanel.browser.startJournal(opts?)` / `stopJournal(token?)` /
`captureCheckpoint(token?)` go through `browser:command` and call the
`BrowserController` methods of the same name (`@sideform/browser-agent`
v0.2.16). `startJournal({origins?})` resolves to the owner token (a string), or
`{error}` when another sender is recording; `stopJournal({token})` resolves
to a boolean; `captureCheckpoint({token})` resolves to `CheckpointResult`
(`{ok:true, fixture, complete, gap?, summary}` or `{ok:false, error}`). The
journal lives in the main-process controller (one per window) and records the agent's state-changing steps after the last new
document. Args are untrusted: `src/main/checkpointArgs.ts` accepts `origins`
only as an array of at most 20 strings of at most 512 chars (`[]` is valid,
absent means defaults). Malformed `origins` make `startJournal` return
`{error: "invalid origins"}`. Journal `token` args are a string of at most 512
chars, else ignored; `releaseFixture` passes its token as is.

The checkpoint holds secrets (cookies, storage of the listed origins; default is
the base page's origin only). It is returned to the calling agent panel only,
and the panel keeps it in memory; main never stores or logs it.

**Saved passwords are scrubbed.** The journal records `fillLogin`'s typing as a
`type` step. `src/main/browser/checkpointSecrets.ts` keeps a main-only set of
typed secrets per controller (owned by that controller's `JournalOwners`,
wired in `window.ts`); `captureCheckpoint` drops the first fixture step whose
`text`/`value` equals one and every step after it, and returns
`complete:false, gap:"secret"` with a note in `summary`. The set is cleared on
`startJournal`, `stopJournal` and when the owner tab's journal is stopped.
Tests: `checkpointSecrets`, `fillLogin`.

Ownership: because the controller is shared, `src/main/journalOwners.ts`
(pure, tested) maps token -> owner webContents id. A start from a sender B while a
live sender A owns a journal is refused without touching the controller; the owner
may restart its own. `stopJournal` and `captureCheckpoint` require a token owned
by the sender, else `false` / `{ok:false, error}`; no tokenless call ever
reaches the controller.

Isolation: a page-changing `browser:command` (all but `snapshot`, `read`,
`screenshot`, `findImages`, `captureCheckpoint`, `stopJournal`,
`startJournal`, and `tabs` with action `list`) from a sender that does not own the
running journal first stops that journal. The owner then gets no checkpoint
(its capture fails) instead of one with another sender's steps. An owner mapping
older than 20 minutes may be taken over by another sender's start; this frees a
lock left by a missed stop.

Orphan stop: the agent panel on reload/crash/close skips its renderer cleanup,
and a running journal costs marker reads on every page-changing command. So
`window.ts` calls `journalOwners.stopOwnedBy(panelId)` in the same places
as `releaseFixture()`: `render-process-gone`, a committed main-frame navigation
(`did-frame-navigate`; also fires on the panel's first load; harmless, it owns
nothing yet), and window close. It stops only the journals the panel
owns, with their tokens.
