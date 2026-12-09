// Files in a session's working folder: list, download, upload, delete.
// Every path is checked to stay inside that folder, also through symlinks.
// Apart from fileHeaders and changedFiles, this runs in the workspace worker
// (worker.ts), as Claude's user; the server reaches it through workspace.ts.
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Readable } from "node:stream";
import { dirname, extname, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { config } from "./config.js";

export class FileError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

export interface FileEntry { path: string; size: number; mtime: string }

const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__"]);
const MAX_LISTED = 2000;

/** Turns URL path segments into an absolute path inside root, or throws. */
function resolveInside(root: string, segments: string[]): string {
  if (segments.length === 0 || segments.length > 32) throw new FileError(400, "bad file path");
  for (const s of segments) {
    if (!s || s === "." || s === ".." || s.length > 255 || /[\/\\\0]/.test(s)) {
      throw new FileError(400, "bad file path");
    }
  }
  return join(root, ...segments);
}

/** True when `path` (which must exist) really is inside root after resolving symlinks. */
async function isInside(root: string, path: string): Promise<boolean> {
  const [r, p] = await Promise.all([realpath(root), realpath(path)]);
  return p === r || p.startsWith(r + sep);
}

export async function listFiles(root: string): Promise<{ files: FileEntry[]; truncated: boolean }> {
  const files: FileEntry[] = [];
  let truncated = false;
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= MAX_LISTED) { truncated = true; return; }
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && depth < 12) await walk(join(dir, e.name), relPath, depth + 1);
      } else if (e.isFile()) {
        try {
          const s = await stat(join(dir, e.name));
          files.push({ path: relPath, size: s.size, mtime: s.mtime.toISOString() });
        } catch { /* removed meanwhile */ }
      }
    }
  };
  await walk(root, "", 0);
  return { files, truncated };
}

// Only these are shown inline by the browser. Everything else downloads, so a file
// written by a session can never run as a page on this site.
const INLINE: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml",
};

export type SendMode = "inline" | "download" | "render";

/**
 * The response headers for a file of this name, decided from the name alone.
 * inline: images as images, everything else as plain text. download: as an attachment.
 * render: an .html file as a page, inside a CSP sandbox. The sandbox gives the page an
 * origin of its own, so its scripts can run but cannot use this site's login or API.
 */
export function fileHeaders(name: string, size: number, mode: SendMode): Record<string, string | number> {
  const ext = extname(name).toLowerCase();
  let type = "text/plain; charset=utf-8";
  let csp = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
  if (mode === "download") type = "application/octet-stream";
  else if (INLINE[ext]) type = INLINE[ext];
  else if (mode === "render" && (ext === ".html" || ext === ".htm")) {
    type = "text/html; charset=utf-8";
    csp = "sandbox allow-scripts allow-popups";
  }
  return {
    "Content-Type": type,
    "Content-Length": size,
    "Content-Disposition": `${mode === "download" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    "Content-Security-Policy": csp,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
}

/** Opens a file of the folder for reading. */
export async function openFile(root: string, segments: string[]): Promise<{ size: number; stream: Readable }> {
  const path = resolveInside(root, segments);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || !(await isInside(root, path))) throw new FileError(404, "no such file", "file_not_found");
  return { size: info.size, stream: createReadStream(path) };
}

/** Files that are new or modified compared with an earlier listing. */
export function changedFiles(before: FileEntry[], after: FileEntry[]): { path: string; size: number }[] {
  const old = new Map(before.map((f) => [f.path, f]));
  return after
    .filter((f) => {
      const o = old.get(f.path);
      return !f.path.split("/").pop()!.startsWith(".upload-") && (!o || o.size !== f.size || o.mtime !== f.mtime);
    })
    .slice(0, 100)
    .map(({ path, size }) => ({ path, size }));
}

export async function receiveFile(
  req: IncomingMessage, root: string, segments: string[], unique: boolean,
): Promise<FileEntry> {
  let path = resolveInside(root, segments);
  const limit = config.maxUploadMb * 1024 * 1024;
  if (Number(req.headers["content-length"] ?? 0) > limit) {
    throw new FileError(413, `file is larger than ${config.maxUploadMb} MB`, "file_too_large");
  }
  const dir = dirname(path);
  // A link in the path can lead to a folder of another user, where nothing can be made.
  await mkdir(dir, { recursive: true }).catch(() => { throw new FileError(400, "bad file path"); });
  if (!(await isInside(root, dir))) throw new FileError(400, "bad file path");

  const existing = await lstat(path).catch(() => undefined);
  if (existing && unique) {
    const ext = extname(path);
    const stem = path.slice(0, path.length - ext.length);
    for (let i = 2; ; i++) {
      path = `${stem}-${i}${ext}`;
      if (!(await lstat(path).catch(() => undefined))) break;
    }
  } else if (existing && !existing.isFile()) {
    throw new FileError(409, "a folder or link with this name already exists");
  }

  const tmp = join(dir, `.upload-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  let size = 0;
  try {
    await pipeline(
      req,
      async function* (source) {
        for await (const chunk of source) {
          size += (chunk as Buffer).length;
          if (size > limit) throw new FileError(413, `file is larger than ${config.maxUploadMb} MB`, "file_too_large");
          yield chunk;
        }
      },
      createWriteStream(tmp, { flags: "wx", mode: 0o644 }),
    );
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  const rootReal = await realpath(root);
  const rel = (await realpath(path)).slice(rootReal.length + 1).split(sep).join("/");
  return { path: rel, size, mtime: new Date().toISOString() };
}

export async function removeFile(root: string, segments: string[]): Promise<void> {
  const path = resolveInside(root, segments);
  const info = await lstat(path).catch(() => undefined);
  if (!info) throw new FileError(404, "no such file", "file_not_found");
  if (!(await isInside(root, dirname(path)))) throw new FileError(400, "bad file path");
  await rm(path, { recursive: info.isDirectory(), force: true });
}

/** Checks attachment paths sent with a prompt; returns them normalised. */
export async function checkAttachments(root: string, paths: unknown): Promise<FileEntry[]> {
  if (paths === undefined || paths === null) return [];
  if (!Array.isArray(paths) || paths.length > 50 || paths.some((p) => typeof p !== "string")) {
    throw new FileError(400, "attachments must be a list of file paths");
  }
  const out: FileEntry[] = [];
  for (const p of paths as string[]) {
    const segments = p.split("/");
    const abs = resolveInside(root, segments);
    const info = await stat(abs).catch(() => undefined);
    if (!info?.isFile() || !(await isInside(root, abs))) throw new FileError(400, `attachment not found: ${p}`, "attachment_not_found");
    out.push({ path: segments.join("/"), size: info.size, mtime: info.mtime.toISOString() });
  }
  return out;
}
