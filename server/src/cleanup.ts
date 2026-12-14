// Deleting means everything goes. A session lives in four places: its record and event
// log (/data/sessions), its own working folder (uploads and what its turns wrote), its
// system-prompt file, and Claude Code's own record of its conversation in the space's
// home. Every way of deleting a session goes through purgeSession, which removes all four.
//
// The idle cleanup deletes the sessions nobody has used for CCAAS_IDLE_DAYS (30 by
// default), when the server starts and once a day.
import { config } from "./config.js";
import { killTurn } from "./runner.js";
import { claudeIdsOf, deleteSession, listSessions, ownFolder, type SessionMeta } from "./store.js";
import { type Space, spaceOfSession } from "./spaces.js";
import { removeConversations, removeFolder, removeOrphanProjects, removePrompt, wipeSpace } from "./workspace.js";

const complain = (what: string) => (err: unknown) => console.error(`${what}:`, (err as Error)?.message ?? err);

/**
 * Deletes a session with everything that belongs to it. A running turn is stopped at once,
 * with all it started. The record goes first and without waiting, so the session is gone
 * for every caller before the files are; the files follow. `keepWorkspace`: the working
 * folder stays (the owner asked to keep it).
 */
export async function purgeSession(session: SessionMeta, opts: { keepWorkspace?: boolean } = {}): Promise<void> {
  killTurn(session.id);
  deleteSession(session.id);
  let space: Space;
  try { space = spaceOfSession(session); } catch (err) { complain(`the files of session ${session.id} are left`)(err); return; }
  const own = ownFolder(space.workspaceRoot, session.id);
  const removeOwn = !opts.keepWorkspace;
  await Promise.all([
    removeOwn ? removeFolder(space, own).catch(complain("could not remove the working folder")) : undefined,
    space.user ? removePrompt(space, session.id).catch(() => { /* there may be none */ }) : undefined,
    // With its own folder gone, all Claude Code keeps about that folder goes too.
    removeConversations(space, claudeIdsOf(session), removeOwn && session.cwd === own ? own : undefined).catch(complain("could not remove the conversation")),
  ]);
}

/**
 * Deletes every session of a client space and empties the space: for a deleted
 * application. Without users of their own (a development run) every space is the
 * owner's, which is never emptied: the sessions are deleted one by one instead.
 */
export async function purgeSpace(spaceId: string): Promise<number> {
  const sessions = listSessions().filter((s) => s.space === spaceId);
  let space: Space | undefined;
  try { space = spaceOfSession({ space: spaceId }); } catch { /* a space never used */ }
  if (!space || space.id === "owner" || !space.user) {
    for (const s of sessions) await purgeSession(s);
    return sessions.length;
  }
  for (const s of sessions) { killTurn(s.id); deleteSession(s.id); }
  await wipeSpace(space).catch(complain(`could not empty the space of ${spaceId}`));
  return sessions.length;
}

/** Deletes the sessions nobody has used for config.idleDays. Returns how many. */
export async function sweepIdle(now = Date.now()): Promise<number> {
  if (!config.idleDays) return 0;
  const before = new Date(now - config.idleDays * 86_400_000).toISOString();
  const old = listSessions().filter((s) => s.status === "idle" && !s.pending && s.updatedAt < before);
  for (const s of old) await purgeSession(s);
  if (old.length) console.log(`cleanup: deleted ${old.length} session${old.length === 1 ? "" : "s"} nobody used for ${config.idleDays} days`);
  return old.length;
}

/** Removes what Claude Code still keeps of sessions deleted before deleting removed it. */
export async function sweepOrphans(spaces: Space[]): Promise<number> {
  const known = listSessions().map((s) => s.id);
  let removed = 0;
  for (const space of spaces) removed += await removeOrphanProjects(space, known).catch(() => 0);
  if (removed) console.log(`cleanup: removed Claude Code's record of ${removed} deleted session${removed === 1 ? "" : "s"}`);
  return removed;
}
