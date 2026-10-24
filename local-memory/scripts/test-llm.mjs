#!/usr/bin/env node
/** Verify project isolation on mem0's extraction path with a stub model. */
import { createEmbedder } from "../src/embedder.mjs";
import { loadConfig } from "../src/config.mjs";
import {
  addMemory,
  deleteMemory,
  listMemories,
  memoryConfig,
  routeConsoleToStderr,
  scopeFilters,
} from "../src/memory.mjs";

routeConsoleToStderr();

const config = loadConfig();
const out = (line) => process.stdout.write(`${line}\n`);
const show = (label, value) => out(`\n== ${label}\n${JSON.stringify(value, null, 2)}`);

const projectA = { id: "llm-test-alpha", name: "llm-test-alpha", root: "C:\\nonexistent\\alpha" };
const projectB = { id: "llm-test-beta", name: "llm-test-beta", root: "C:\\nonexistent\\beta" };

const created = [];
let failures = 0;
const check = (label, ok, detail) => {
  out(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

/**
 * Part 1 — deterministic and free. A stub model records the prompt mem0 builds,
 * which is the only way to see which existing memories mem0 decided are in
 * scope. Costs nothing, so it runs even with the model turned off.
 */
async function checkExtractionScope() {
  const { Memory } = await import("mem0ai/oss");
  const prompts = [];
  const recorder = {
    model: "recorder",
    async invoke(messages) {
      prompts.push(
        (messages ?? [])
          .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
          .join("\n"),
      );
      // Empty under either key mem0 might read, so the run ends after extraction.
      return { content: '{"facts": [], "memory": []}' };
    },
  };
  const embedder = createEmbedder(config);
  // One instance for both repositories, exactly like the real thing. That is the
  // property under test: with the repository carried as mem0's `agent_id`, the
  // messages mem0 replays are keyed on it too, so a single history database is
  // still scoped per repository — no instance or file per repository needed.
  const probe = new Memory(memoryConfig({ config, embedder, llm: recorder }));

  const PLANTED = "项目 ALPHA 的灰度开关叫 alpha_rollout_7788，只能由发布负责人改动。";
  const planted = await addMemory({
    text: PLANTED,
    project: projectA,
    kind: "convention",
    source: "test:llm",
  });
  created.push(...planted.map((record) => record.id));

  // Deliberately different from PLANTED: if the planted text shows up in the
  // prompt at all, it got there as context, not as the input.
  const INPUT = "再记一条：发布前必须跑一遍冒烟测试，负责人是当班的值班同学。";

  const askedFor = async (project) => {
    prompts.length = 0;
    await probe.add(INPUT, {
      userId: config.userId,
      filters: scopeFilters(config, project, "project"),
      metadata: { project_name: project.name, kind: "convention", source: "test:llm" },
      infer: true,
    });
    return prompts.join("\n");
  };

  const forA = await askedFor(projectA);
  check(
    "extraction context includes this repository's own memories",
    forA.includes("alpha_rollout_7788"),
    "scoping must not filter out the memories that make dedup work",
  );

  // mem0 reads `agent_id` without `user_id` as "this store belongs to an agent"
  // and appends AGENT_CONTEXT_SUFFIX, which brings every extracted fact back as
  // agent knowledge ("Agent was informed that ..."). `scopeFilters` keeping
  // `user_id` is all that holds it off, and losing it would change the voice of
  // the store one memory at a time with nothing failing.
  check(
    "extraction stays in the third person rather than the agent's own voice",
    !forA.includes("## Entity Context") && !forA.includes("Agent was informed"),
    "mem0 appends AGENT_CONTEXT_SUFFIX as soon as filters carry agent_id without user_id",
  );

  // Project A's call left its input in project A's message history; project B's
  // prompt must show neither the memory nor that message.
  const forB = await askedFor(projectB);
  const section = (prompt, heading) => prompt.split(`## ${heading}`)[1]?.split("\n## ")[0] ?? "";
  check(
    "extraction context excludes another repository's memories",
    !section(forB, "Existing Memories").includes("alpha_rollout_7788"),
    "mem0 searches existing memories to decide what is new — unscoped, dedup drops facts across repositories",
  );
  check(
    "replayed messages exclude another repository's prompts",
    !section(forB, "Last k Messages").includes("值班同学"),
    "mem0 replays recent messages keyed on user + agent_id, from one shared history database",
  );
  const at = forB.indexOf("alpha_rollout_7788");
  check(
    "nothing from the other repository anywhere in the prompt",
    at < 0,
    at < 0 ? "" : `found at ${at}: ...${forB.slice(Math.max(0, at - 240), at + 60)}...`,
  );

}

try {
  for (const project of [projectA, projectB]) {
    for (const record of await listMemories({ project, limit: 100, scope: "project" })) {
      await deleteMemory(record.id, project);
    }
  }

  await checkExtractionScope();

  out(failures === 0 ? "\nExtraction isolation verified." : `\n${failures} check(s) failed.`);
} finally {
  for (const project of [projectA, projectB]) {
    for (const record of await listMemories({ project, limit: 100, scope: "project" })) {
      await deleteMemory(record.id, project);
      created.push(record.id);
    }
  }
  show("cleaned up", [...new Set(created)]);
}

process.exit(failures === 0 ? 0 : 1);
