// How a run (one turn of a session, or one request of a task) ended. Each ending has one
// name, and that name is the same everywhere: `outcome` in the API (turn_end events,
// task replies, the record of runs), the chip in the console, and the server's log.
// An ending that is not "completed" also has the HTTP status and error `code` a waiting
// caller gets. This file has no imports, so the console uses it as it is.

export interface Outcome {
  /** HTTP status of a waiting call that ended this way. */
  status: number;
  /** The error `code` of such a call; unset for "completed". */
  code?: string;
  /** A few words for a person: the console chip, the log. */
  label: string;
  /** For the console: good, worth a look, or bad. */
  tone?: "ok" | "warn" | "bad";
  /** What happened, in one sentence: the `error` of a waiting call when there is nothing better. */
  text: string;
  /**
   * Whether a request of an application that ended this way is charged its price. The work
   * was done when it completed, and also when it ran into a limit (its own or the server's
   * time limit): those are charged. Endings caused by the server's side are not.
   */
  charged?: boolean;
}

export const OUTCOMES = {
  completed: { status: 200, label: "completed", tone: "ok", text: "the run finished", charged: true },
  failed: { status: 502, code: "turn_failed", label: "failed", tone: "bad", text: "the run ended without a result" },
  interrupted: { status: 409, code: "turn_interrupted", label: "stopped", text: "the run was stopped before it finished" },
  timed_out: { status: 504, code: "turn_timed_out", label: "timed out", tone: "warn", text: "the run took longer than the server's time limit and was stopped", charged: true },
  over_limit: { status: 409, code: "over_limit", label: "over limit", tone: "warn", text: "the run reached a limit of its request and was stopped", charged: true },
  deleted: { status: 410, code: "session_deleted", label: "deleted", text: "the session was deleted while the run was going on", charged: true },
  not_started: { status: 503, code: "not_started", label: "not started", text: "the run could not be started" },
  server_restarted: { status: 503, code: "server_restarted", label: "server restarted", tone: "bad", text: "the server restarted before the run could finish" },
} satisfies Record<string, Outcome>;

export type OutcomeName = keyof typeof OUTCOMES;

export const outcomeOf = (name: unknown): Outcome & { name: string } => {
  const key = typeof name === "string" && Object.hasOwn(OUTCOMES, name) ? (name as OutcomeName) : "failed";
  return { name: key, ...(OUTCOMES[key] as Outcome) };
};
