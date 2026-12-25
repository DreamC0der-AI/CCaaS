// Whose content is whose. What an application's users send and get back (the text of a
// request, the reply, the files, the steps in between) belongs to the application: only
// its own key reads it. The owner's login runs the service, so it sees that a task exists,
// when, how it ended and what it cost, and may stop or delete it, but not what was said.
//
// A task the owner's login sent itself, to try a request, is the owner's own to read. It
// never touches a user's: it has a track-id and a space of its own (see POST /tasks), and
// is marked `ownerTrial`. A task without the mark is closed, whoever began it: before 0.5.0
// the owner's login and the application could share one.
import type { SessionMeta, TurnSummary } from "./store.js";

/** Whether a session is a task of an application (also one from before there was a registry). */
export const isTask = (s: Pick<SessionMeta, "application" | "trackId">): boolean => s.application !== undefined || s.trackId !== undefined;

/** Whether the content of a session is closed to the owner's login. */
export const closedToOwner = (s: SessionMeta): boolean => isTask(s) && s.ownerTrial !== true;

/** How a run ended, without what was said: no reply, no error text (it may quote the reply), no file names. */
export function withoutContent(last: TurnSummary | null | undefined): Omit<TurnSummary, "result"> | null | undefined {
  if (!last) return last;
  const { result: _result, error: _error, files: _files, ...rest } = last;
  return rest;
}

/** A session as the owner's login sees it. A title may be the caller's words, so the track-id stands in for it. */
export function forOwner(s: SessionMeta): SessionMeta {
  if (!closedToOwner(s)) return s;
  return { ...s, title: s.trackId ?? s.id, last: withoutContent(s.last) as SessionMeta["last"] };
}

/** What stands for the user when an application names none: the task, so that no task reaches another's files. */
export const spaceOfTask = (trackId: string): string => `@task/${trackId}`;

/** The user a task of the owner's login runs as. "@" is in no user token, so this is never a real user's space. */
export const ownersTrial = (userToken: string): string => `@owner/${userToken}`;
