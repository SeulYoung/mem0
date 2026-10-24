/**
 * Periodic check that the memory layer would actually work if you opened a
 * session right now.
 *
 * The obvious design — alert when the heartbeat goes stale — does not survive
 * contact with reality: the heartbeat only ticks when you start a chat, so a
 * quiet afternoon is indistinguishable from a dead server. This instead *starts
 * the server itself*, exactly the way the IDE would, and sees whether it comes
 * up. No user activity required, and no false alarm from a day off.
 *
 * Codex resolves its own effective MCP configuration. Probe only that launch
 * command, arguments, environment and working directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { loadConfig } from "./config.mjs";
import { SERVER_KEY, codexServerProblem, readCodexServer, readHeartbeat, readJson, writeJsonAtomic } from "./health.mjs";
import { notify } from "./notify.mjs";
import { PATHS, log } from "./paths.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(here, "mcp-server.mjs");
const REPO_ROOT = path.resolve(here, "..");

/**
 * Start the server the way the IDE does and complete a real MCP handshake.
 * Stderr goes to a file rather than a pipe because the interesting output — a
 * native module refusing to load — arrives before the transport hands us the
 * stream.
 */
export async function probeRuntime(executable, {
  projectDir = REPO_ROOT,
  timeoutMs = 90000,
  args = [SERVER_PATH, "--project-dir", projectDir],
  cwd = projectDir,
  env = {},
} = {}) {
  const started = Date.now();
  const stderrFile = path.join(os.tmpdir(), `mem0-probe-${process.pid}-${Date.now()}.log`);
  const stderrFd = fs.openSync(stderrFile, "w");
  const client = new Client({ name: "mem0-local-watchdog", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: executable,
    args,
    cwd,
    env: { ...process.env, ...env, MEM0_LOCAL_PROBE: "1", MEM0_TELEMETRY: "false" },
    stderr: stderrFd,
  });

  /**
   * A crashing node prints a stack and then its own version banner, so the last
   * line is always the least useful one. The line naming the error is what turns
   * "the server did not start" into "it could not load better_sqlite3.node".
   */
  const readStderr = () => {
    try {
      const lines = fs.readFileSync(stderrFile, "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
      const meaningful = lines.find((line) => /error|cannot|failed|not found/i.test(line)) ?? lines.at(-1) ?? "";
      return meaningful.slice(0, 300);
    } catch {
      return "";
    }
  };

  let timer;
  try {
    if (path.isAbsolute(executable) && !fs.existsSync(executable)) throw new Error(`launcher not found: ${executable}`);
    return await Promise.race([
      (async () => {
        await client.connect(transport);
        const tools = (await client.listTools()).tools.map((tool) => tool.name);
        if (!tools.includes("memory_search")) throw new Error("handshake succeeded but memory_search is missing");
        const instructions = client.getInstructions() ?? "";
        // Guidance may be disabled. A real read checks storage in that case too.
        if (!instructions.includes("NOT WORKING")) {
          const stats = await client.callTool({ name: "memory_stats", arguments: {} });
          if (stats.isError) throw new Error("memory_stats cannot read the memory store");
        }
        return { ok: true, ms: Date.now() - started, tools: tools.length, instructions };
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`probe did not finish within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    const detail = readStderr();
    return { ok: false, ms: Date.now() - started, error: detail ? `${error.message} | ${detail}` : error.message };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.closeSync(stderrFd);
    fs.rmSync(stderrFile, { force: true });
  }
}

/**
 * Whether this exact problem was already announced recently. Alert fatigue is
 * the failure mode of a monitor: the second popup for a problem you already
 * know about is what teaches you to ignore the first one.
 */
export function isSilenced(previous, signature, repeatHours, now = Date.now()) {
  if (previous?.signature !== signature || !previous?.notifiedAt) return false;
  return now - Date.parse(previous.notifiedAt) < repeatHours * 3600 * 1000;
}

function alertText(problems) {
  const body = problems.slice(0, 2).map((problem) => problem.message);
  if (problems.length > 2) body.push(`(and ${problems.length - 2} more)`);
  body.push(`Run: node "${path.join(here, "cli.mjs")}" doctor`);
  return { title: "mem0-local health check failed", body: body.join("\n") };
}

/**
 * One full check. Returns the verdict so the CLI can print it; alerting is a
 * side effect, suppressed while the same problem keeps repeating so that a
 * broken week does not train you to dismiss the popup.
 */
export async function runWatchdog({ notifications = true, verbose = false, readServer = readCodexServer } = {}) {
  const config = loadConfig();
  const report = (message) => {
    log("watchdog", message);
    if (verbose) process.stdout.write(`${message}\n`);
  };

  if (config.watchdog?.enabled === false) {
    report("disabled in config, skipping");
    return { status: "disabled", problems: [] };
  }

  const problems = [];
  const checked = [];

  try {
    const heartbeat = readHeartbeat();
    const projectDir = heartbeat?.root && fs.existsSync(heartbeat.root) ? heartbeat.root : REPO_ROOT;
    const server = readServer({ projectDir, command: config.watchdog?.codexCommand });
    const wiringProblem = codexServerProblem(server);
    if (wiringProblem) {
      problems.push({ key: "wiring:codex", message: wiringProblem });
    } else {
      const label = `Codex / ${SERVER_KEY}`;
      const transport = server.transport;
      const executable = transport.command;
      const result = await probeRuntime(executable, {
        projectDir,
        args: transport.args ?? [],
        cwd: transport.cwd ?? projectDir,
        env: transport.env ?? {},
        timeoutMs: config.watchdog?.probeTimeoutMs ?? 90000,
      });
      // Instructions contain guidance (or a startup failure); keep the verdict
      // file to a summary of them.
      checked.push({
        runtime: label,
        executable,
        cwd: transport.cwd ?? projectDir,
        ok: result.ok,
        ms: result.ms,
        ...(result.ok ? { tools: result.tools, guidance: result.instructions.length > 0 } : { error: result.error }),
      });
      report(`probe ${label}: ${result.ok ? `ok in ${result.ms}ms` : `FAILED — ${result.error}`}`);

      if (!result.ok) {
        problems.push({ key: `runtime:${label}`, message: `${label} cannot start the memory server: ${result.error}` });
      } else if (result.instructions.includes("NOT WORKING")) {
        problems.push({ key: `store:${label}`, message: `${label} starts the server but cannot read the memory store` });
      }
    }
  } catch (error) {
    // A watchdog that dies quietly is worse than no watchdog, so its own
    // failure is a reportable problem like any other.
    problems.push({ key: "watchdog", message: `the Codex watchdog failed: ${error.message}` });
  }

  const previous = readJson(PATHS.watchdogFile) ?? {};
  const at = new Date().toISOString();

  if (problems.length === 0) {
    if (previous.signature) report(`recovered from: ${previous.signature}`);
    writeJsonAtomic(PATHS.watchdogFile, { at, status: "ok", checked });
    report(`all ${checked.length} runtime(s) healthy`);
    return { status: "ok", problems, checked };
  }

  const signature = problems.map((problem) => problem.key).sort().join("|");
  const silenced = isSilenced(previous, signature, config.watchdog?.repeatHours ?? 12);

  if (notifications && config.watchdog?.notify !== false && !silenced) {
    await notify(alertText(problems));
  } else if (silenced) {
    report(`same problem as ${previous.notifiedAt}, notification suppressed`);
  }

  writeJsonAtomic(PATHS.watchdogFile, {
    at,
    status: "problem",
    signature,
    problems,
    notifiedAt: silenced ? previous.notifiedAt : at,
    checked,
  });
  report(`problems: ${problems.map((problem) => problem.message).join(" | ")}`);
  return { status: "problem", problems, checked };
}
