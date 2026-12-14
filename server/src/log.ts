// The server's log: what it prints (start-up, every run's end and outcome, cleanups,
// errors) goes to the console as before, for `docker logs`, and also to
// <data>/logs/server.log, which stays when the container is made anew. When that file
// reaches CCAAS_LOG_MAX_MB (10 by default) it becomes server.log.1, and so on up to
// CCAAS_LOG_FILES (5) files; the oldest goes. Each line starts with its time.
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";
import { config } from "./config.js";

const dir = join(config.dataDir, "logs");
const file = join(dir, "server.log");
const maxBytes = config.logMaxMb * 1024 * 1024;
let size = -1;
let broken = false;

function rotate(): void {
  rmSync(`${file}.${config.logFiles - 1}`, { force: true });
  for (let i = config.logFiles - 2; i >= 1; i--) if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
  if (config.logFiles > 1) renameSync(file, `${file}.1`); else rmSync(file, { force: true });
  size = 0;
}

function write(level: string, args: unknown[]): void {
  if (broken) return;
  try {
    if (size < 0) { mkdirSync(dir, { recursive: true, mode: 0o700 }); size = existsSync(file) ? statSync(file).size : 0; }
    const line = `${new Date().toISOString()} ${level} ${format(...args)}\n`;
    if (size > 0 && size + line.length > maxBytes) rotate();
    appendFileSync(file, line, { mode: 0o600 });
    size += Buffer.byteLength(line);
  } catch (err) {
    // A log that cannot be written must not stop the server: it says so once, on the console only.
    broken = true;
    original.error(`the log file ${file} cannot be written, the log goes to the console only:`, (err as Error).message);
  }
}

const original = { log: console.log.bind(console), error: console.error.bind(console), warn: console.warn.bind(console) };
// `server.js check-apps` only reads files and prints: it writes no log.
if (process.argv[2] !== "check-apps") {
  console.log = (...args: unknown[]) => { original.log(...args); write("info", args); };
  console.warn = (...args: unknown[]) => { original.warn(...args); write("warn", args); };
  console.error = (...args: unknown[]) => { original.error(...args); write("error", args); };
}
