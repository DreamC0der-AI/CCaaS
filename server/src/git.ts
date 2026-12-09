// Git for a session's working folder: clone a repository into it, and report its state.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export class GitError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

function git(args: string[], cwd: string, timeoutMs: number): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    // GIT_TERMINAL_PROMPT=0: a private repository without stored credentials fails at once instead of waiting for a password.
    execFile("git", args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout, stderr) => resolve({ ok: !error, out: String(stdout).trim(), err: String(stderr).trim() }));
  });
}

export interface GitInfo { repo: boolean; branch?: string; remote?: string; changed?: number }

export async function gitInfo(cwd: string): Promise<GitInfo> {
  const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd, 10_000);
  if (!branch.ok) return { repo: false };
  const [remote, status] = await Promise.all([
    git(["remote", "get-url", "origin"], cwd, 10_000),
    git(["status", "--porcelain"], cwd, 20_000),
  ]);
  return {
    repo: true,
    branch: branch.out,
    // Never show credentials that are part of the remote address.
    remote: remote.ok ? remote.out.replace(/\/\/[^/@]+@/, "//") : undefined,
    changed: status.ok ? status.out.split("\n").filter(Boolean).length : undefined,
  };
}

/** Clones `url` into a new folder inside `dir` and returns that folder's path. */
export async function gitClone(dir: string, url: string, branch?: string): Promise<string> {
  if (!/^(https:\/\/|http:\/\/|ssh:\/\/|git@)[^\s]+$/.test(url) || url.length > 500) {
    throw new GitError(400, "url must be an https://, ssh:// or git@ repository address");
  }
  if (branch !== undefined && !/^[\w.\/-]{1,200}$/.test(branch)) throw new GitError(400, "branch has unexpected characters");
  const name = (url.replace(/\/+$/, "").split(/[\/:]/).pop() ?? "").replace(/\.git$/, "").replace(/[^\w.-]/g, "_");
  if (!name || name.startsWith(".")) throw new GitError(400, "cannot tell the folder name from this url");
  const dest = join(dir, name);
  if (existsSync(dest)) throw new GitError(409, `a folder named ${name} already exists in the working folder`, "folder_exists");
  const args = ["clone", ...(branch ? ["--branch", branch] : []), "--", url, dest];
  const result = await git(args, dir, 5 * 60_000);
  if (!result.ok) throw new GitError(502, `git clone failed: ${result.err.split("\n").slice(-3).join(" ") || "timed out"}`, "git_clone_failed");
  return dest;
}
