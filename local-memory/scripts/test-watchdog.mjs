#!/usr/bin/env node
/** Codex watchdog regressions in disposable stores, without a live CLI or LLM. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runWatchdog } from "../src/watchdog.mjs";

if (process.argv.includes("--worker")) {
  const server = JSON.parse(process.env.MEM0_TEST_SERVER);
  const verdict = await runWatchdog({ notifications: false, readServer: () => server });
  process.stdout.write(JSON.stringify(verdict));
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mem0-watchdog-test-"));
const script = fileURLToPath(import.meta.url);
const serverPath = fileURLToPath(new URL("../src/mcp-server.mjs", import.meta.url));
let checks = 0;

function store(name, extra = {}) {
  const home = path.join(root, name);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    embedder: { dimension: 384, dimensionModel: "fast-bge-small-en-v1.5" },
    llm: { enabled: false },
    reranker: { enabled: false },
    ...extra,
  }));
  return home;
}

function run(server, home) {
  const child = spawnSync(process.execPath, [script, "--worker"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
    env: { ...process.env, CODEX_HOME: path.join(root, "codex"), MEM0_LOCAL_HOME: home,
      MEM0_LOCAL_NO_LLM: "1", MEM0_LOCAL_NO_RERANK: "1", MEM0_TEST_SERVER: JSON.stringify(server) },
  });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  return JSON.parse(child.stdout);
}

function problem(server, pattern, config = {}) {
  const home = store(`problem-${checks}`, config);
  const verdict = run(server, home);
  assert.equal(verdict.status, "problem");
  assert.match(verdict.problems.map((p) => p.message).join("\n"), pattern);
  assert.ok(!verdict.problems.some((p) => /no IDE|Nothing is being remembered/i.test(p.message)));
  checks += 1;
}

try {
  const home = store("healthy");
  const server = { name: "mem0-local", enabled: true, transport: {
    type: "stdio", command: process.execPath, args: [serverPath], cwd: root,
  } };
  const healthy = run(server, home);
  assert.equal(healthy.status, "ok", JSON.stringify(healthy.problems));
  assert.equal(healthy.checked.length, 1, "unused IDE runtimes must not be probed");
  assert.equal(healthy.checked[0].executable, process.execPath);
  assert.equal(healthy.checked[0].cwd, root);
  assert.equal(healthy.checked[0].tools, 9);
  assert.ok(!fs.existsSync(path.join(home, "heartbeat.json")), "a probe cannot forge a real session");
  checks += 1;

  problem(null, /Codex.*does not register/);
  problem({ ...server, enabled: false }, /Codex.*disabled/);
  problem({ ...server, disabled_tools: ["memory_search"] }, /memory_search.*disabled/);
  problem({ ...server, enabled_tools: ["memory_context"] }, /memory_search.*enabled_tools/);
  problem({ ...server, transport: { type: "streamable_http", url: "https://example.invalid" } }, /local STDIO/);
  problem({ ...server, transport: { ...server.transport, experimental_environment: "remote" } }, /run locally/);
  problem({ ...server, transport: { ...server.transport, command: "" } }, /no launcher command/);
  problem({ ...server, transport: { ...server.transport, args: [path.join(root, "missing-server.mjs")] } }, /Cannot find module/);
  problem({ ...server, transport: { ...server.transport, command: path.join(root, "missing-node.exe") } }, /ENOENT|not found/);

  const alternateHome = store("configured-store", { inject: { enabled: false } });
  const configured = { ...server, transport: { ...server.transport,
    env: { MEM0_LOCAL_HOME: alternateHome, MEM0_LOCAL_PROBE: "0" },
  } };
  assert.equal(run(configured, home).status, "ok", "configured environment and disabled guidance are supported");
  assert.ok(fs.existsSync(path.join(alternateHome, "vectors.db")), "the configured store is actually opened");
  assert.ok(!fs.existsSync(path.join(alternateHome, "heartbeat.json")), "probe mode overrides the configured environment");
  checks += 1;
  fs.writeFileSync(path.join(alternateHome, "vectors.db"), "Not a SQLite database.");
  problem(configured, /memory_stats|store/);

  const degradedHome = store("degraded-store");
  fs.writeFileSync(path.join(degradedHome, "vectors.db"), "Not a SQLite database.");
  problem({ ...server, transport: { ...server.transport, env: { MEM0_LOCAL_HOME: degradedHome } } }, /cannot read the memory store/);

  // This server handshakes and lists tools, but never finishes the storage read.
  const hangingServer = path.join(root, "hanging-server.mjs");
  fs.writeFileSync(hangingServer, [
    `import { Server } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/index.js"))};`,
    `import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};`,
    `import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/types.js"))};`,
    'const server = new Server({ name: "hanging", version: "1" }, { capabilities: { tools: {} } });',
    'server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ["memory_search", "memory_stats"].map(name => ({ name, inputSchema: { type: "object" } })) }));',
    'server.setRequestHandler(CallToolRequestSchema, () => new Promise(() => {}));',
    'await server.connect(new StdioServerTransport());',
  ].join("\n"));
  problem({ ...server, transport: { ...server.transport, args: [hangingServer] } }, /probe did not finish within 1s/,
    { watchdog: { probeTimeoutMs: 1000 } });

  process.stdout.write(`PASS: ${checks} Codex watchdog regressions in disposable stores.\n`);
} finally {
  if (path.dirname(root) !== os.tmpdir() || !path.basename(root).startsWith("mem0-watchdog-test-")) {
    throw new Error(`Refusing cleanup outside the test directory: ${root}`);
  }
  fs.rmSync(root, { recursive: true, force: true });
}
