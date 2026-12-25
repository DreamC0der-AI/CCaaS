// Deleting means everything goes. A session lives in four places: its record and event
// log (/data/sessions), its own working folder (uploads and what its turns wrote), its
// system-prompt file, and Claude Code's own record of its conversation in the space's
// home. Every way of deleting a session goes through purgeSession, which removes all four.
//
// The idle cleanup deletes the sessions nobody has used for CCAAS_IDLE_DAYS (30 by
// default), when the server starts and once a day.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { isTask } from "./privacy.js";
import { isRunningIn, killTurn } from "./runner.js";
import { claudeIdsOf, clientOf, deleteSession, listSessions, ownFolder, type SessionMeta } from "./store.js";
import { endUserOf, endUserSpacesOf, forgetEndUsers, hasSpaceList, releaseSpace, returnUser, type Space, spaceOfSession, takeStraySpaces } from "./spaces.js";
import { removeConversations, removeFolder, removeOrphanProjects, removePrompt, stopWorker, wipeSpace } from "./workspace.js";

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
  await retireIfUnused(space);
}

/**
 * An end user's space whose last task is gone is emptied, and its operating-system user
 * given back (releaseSpace), so that end users who come and go do not use up the users.
 */
async function retireIfUnused(space: Space): Promise<void> {
  if (!endUserOf(space.id) || !space.user) return;
  if (listSessions().some((s) => s.space === space.id)) return;
  // A run of the space that was just stopped is given a few seconds to end.
  for (let i = 0; i < 40 && isRunningIn(space.id); i++) await new Promise((r) => setTimeout(r, 200));
  const used = () => listSessions().some((s) => s.space === space.id) || isRunningIn(space.id);
  if (used()) return;
  try { await wipeSpace(space); } catch (err) { complain(`could not empty the space of an end user (${space.user})`)(err); return; }
  stopWorker(space.id);
  // A task of this end user may have been made while the space was emptied: then it keeps its user.
  if (!used()) releaseSpace(space.id);
}

/**
 * Deletes every session of a client space and empties the space: for a deleted
 * application. Without users of their own (a development run) every space is the
 * owner's, which is never emptied: the sessions are deleted one by one instead.
 */
export async function purgeSpace(spaceId: string): Promise<number> {
  // The client's own space, and the spaces of its end users (an application's).
  const sessions = listSessions().filter((s) => clientOf(s) === spaceId);
  let space: Space | undefined;
  try { space = spaceOfSession({ space: spaceId }); } catch { /* a space never used */ }
  if (!space || space.id === "owner" || !space.user) {
    for (const s of sessions) await purgeSession(s);
    return sessions.length;
  }
  for (const s of sessions) { killTurn(s.id); deleteSession(s.id); }
  await wipeSpace(space).catch(complain(`could not empty the space of ${spaceId}`));
  for (const theirs of endUserSpacesOf(spaceId)) await retireIfUnused(theirs);
  return sessions.length;
}

/** How many days the result of a single call is kept when the application does not delete it. */
export const RESULT_DAYS = 7;

/** Deletes the sessions nobody has used for config.idleDays, and results older than RESULT_DAYS. Returns how many. */
export async function sweepIdle(now = Date.now()): Promise<number> {
  const stale = new Date(now - RESULT_DAYS * 86_400_000).toISOString();
  for (const s of listSessions().filter((x) => x.oneCall && x.status === "idle" && !x.pending && x.updatedAt < stale)) await purgeSession(s);
  if (!config.idleDays) return 0;
  const before = new Date(now - config.idleDays * 86_400_000).toISOString();
  const old = listSessions().filter((s) => s.status === "idle" && !s.pending && s.updatedAt < before);
  for (const s of old) await purgeSession(s);
  if (old.length) console.log(`cleanup: deleted ${old.length} session${old.length === 1 ? "" : "s"} nobody used for ${config.idleDays} days`);
  return old.length;
}

/**
 * Empties the spaces of an application's end users that have no task any more: after a
 * restore, whose backup holds no tasks of applications, their files are still there.
 */
export async function sweepSpaces(tokenId: string): Promise<void> {
  for (const space of endUserSpacesOf(tokenId)) await retireIfUnused(space);
}

/**
 * The first start after a restore (docker/restore.sh leaves the mark), before any request is
 * taken. The restored list of who has which user may be older than the folders, so no end
 * user keeps a folder: a backup from before 0.5.0 may still hold tasks of applications, which
 * go, and every end user's folder is emptied. One that cannot be emptied stays out of use.
 */
export async function cleanAfterRestore(): Promise<void> {
  if (existsSync(join(config.dataDir, ".restoring"))) {
    throw new Error(`a restore was cut short, so ${config.dataDir} is not whole: restore a backup again before starting (./ccaas restore <name>)`);
  }
  const mark = join(config.dataDir, ".restored");
  const restored = existsSync(mark);
  if (!restored && hasSpaceList()) return;
  if (restored) {
    for (const s of listSessions().filter(isTask)) deleteSession(s.id);
    forgetEndUsers();
  }
  let emptied = 0;
  for (const space of takeStraySpaces()) {
    try { await wipeSpace(space); returnUser(space); emptied++; }
    catch (err) { complain(`could not empty ${space.user}, which stays out of use`)(err); }
    stopWorker(space.id);
  }
  rmSync(mark, { force: true });
  if (restored) console.log(`after a restore: emptied ${emptied} folder${emptied === 1 ? "" : "s"} of end users`);
}

/** Removes what Claude Code still keeps of sessions deleted before deleting removed it. */
export async function sweepOrphans(spaces: Space[]): Promise<number> {
  const known = listSessions().map((s) => s.id);
  let removed = 0;
  for (const space of spaces) removed += await removeOrphanProjects(space, known).catch(() => 0);
  if (removed) console.log(`cleanup: removed Claude Code's record of ${removed} deleted session${removed === 1 ? "" : "s"}`);
  return removed;
}
