#!/usr/bin/env node
/**
 * Keeps this layer's prompt text honest about mem0's.
 *
 * The agent-facing texts restate a contract that lives upstream, because the
 * default write path is verbatim and never runs mem0's extraction prompt. mem0
 * exports no prompts, so the restatement cannot be generated from one — but the
 * text is in the shipped bundle, so drift can be detected: every claim
 * `wording.mjs` restates is still in mem0's prompt, the absence the English-only
 * policy leans on still holds, and every site still composes the shared claims.
 *
 * Reading a dependency's bundle is confined to this file, and failing loudly when
 * it moves is the point. Free and deterministic — no store, no model.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.mjs";
import { MCP_INSTRUCTIONS, MEMORY_PROTOCOL } from "../src/injection.mjs";
import { KINDS, EVIDENCE_LEVELS, MAX_CONFIDENCE_REASON_CHARS, queryReachWarning } from "../src/memory.mjs";
import { memoryTools } from "../src/tools.mjs";
import { ENGLISH_ONLY, KEEP_IDENTIFIERS, MEMORY_LENGTH, SPLIT_NOT_COMPRESS } from "../src/wording.mjs";

const out = (line) => process.stdout.write(`${line}\n`);

let failures = 0;
const check = (label, ok, detail) => {
  out(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

// Resolved through the package rather than a guessed path, so a hoisted or
// relocated install is followed instead of silently skipped.
const bundlePath = fileURLToPath(import.meta.resolve("mem0ai/oss"));
const bundle = fs.readFileSync(bundlePath, "utf8");
out(`mem0 bundle: ${bundlePath} (${Math.round(bundle.length / 1024)} KB)`);

/**
 * The sentences mem0's ADDITIVE_EXTRACTION_PROMPT states and this layer repeats.
 * Each is paired with what would silently go wrong here if mem0 dropped it.
 *
 * Two of them this layer now restates with a change rather than verbatim — see
 * `MEMORY_LENGTH` — but they are still asserted, because the change is a
 * deliberate departure from a standard that exists, and it stops being that the
 * moment the standard does.
 */
const UPSTREAM_CLAIMS = [
  ["15-80 words", "the band this layer keeps, having changed only what is counted"],
  ["up to 100 for detail-rich content", "the allowance this layer's 120-word cap replaces"],
  ["completeness beats brevity", "the priority rule — without it the count outranks the content"],
  ["up to 3 for content with multiple proper nouns", "the three-sentence allowance memory_update used to contradict"],
  ["split into multiple focused memories", "the escape this layer renders as a second memory_add call"],
  ["### Self-Contained", "the standard the tools call self-contained"],
  ["Your sole operation is ADD", "what memory_update means by memory_add only ever adding"],
  ["## Custom Instructions", "the slot llm.customInstructions arrives in, and its priority"],
];

for (const [claim, why] of UPSTREAM_CLAIMS) {
  check(`mem0 still states: ${claim}`, bundle.includes(claim), why);
}

/**
 * Neither OSS build imposes a language of its own. The TS port has no
 * `useInputLanguage` parameter, and the Python builder's `## Language
 * Requirement` block — which calls translating into English CRITICAL to avoid —
 * sits behind a flag `Memory.add` never passes. That absence is load-bearing: it
 * is why `llm.customInstructions` can ask for English without arguing with the
 * system prompt above it. What is read here is the TS bundle, so this guards the
 * build this layer actually runs on. If any of these appears, the policy needs
 * rethinking rather than repeating.
 */
const LANGUAGE_MARKERS = ["SAME LANGUAGE", "detect the language", "Language Requirement", "in the same language"];
for (const marker of LANGUAGE_MARKERS) {
  check(
    `mem0 still imposes no language of its own: ${marker}`,
    !bundle.includes(marker),
    "the English-only policy in llm.customInstructions would now be contradicting mem0's own prompt",
  );
}

/**
 * The two places this layer knowingly departs from mem0. Both look like tidy-up
 * bait — an odd counting unit, a sentence about Chinese in a rule about
 * identifiers — and deleting either one restores a contradiction rather than a
 * simplification: without the first the count is spent on paths, and without
 * the second `ENGLISH_ONLY` and `KEEP_IDENTIFIERS` give opposite instructions
 * for a repository whose table names are Chinese.
 */
check(
  "the length rule still counts prose only, and still names a ceiling",
  /prose/.test(MEMORY_LENGTH) && /120/.test(MEMORY_LENGTH) && /Exclude/.test(MEMORY_LENGTH),
  MEMORY_LENGTH,
);
check(
  "the identifier rule still settles the case where the identifier is itself CJK",
  /CJK/.test(KEEP_IDENTIFIERS),
  KEEP_IDENTIFIERS,
);

// --- and every site still says it the same way -------------------------------

const tools = memoryTools(loadConfig());
const tool = (name) => tools.find((entry) => entry.name === name);
const add = tool("memory_add");
const search = tool("memory_search");
const list = tool("memory_list");
const update = tool("memory_update");
const remove = tool("memory_delete");
const stats = tool("memory_stats");

check(
  "MCP guidance is short, self-contained and free of full protocol or memory data",
  MCP_INSTRUCTIONS.length <= 512 && MCP_INSTRUCTIONS.includes("memory_context") &&
    MCP_INSTRUCTIONS.includes("English") && MCP_INSTRUCTIONS.includes("without kind") &&
    !MCP_INSTRUCTIONS.includes(MEMORY_PROTOCOL) && !MCP_INSTRUCTIONS.includes("Remembered from earlier sessions"),
);
check(
  "context retrieval is discoverable and not suppressed after a first read",
  tool("memory_context")?.description.includes("Reads current data on every call") &&
    tool("memory_context")?.inputSchema.additionalProperties === false,
);

check(
  "opening searches cover the task without a category and retain operation-specific conventions",
  MEMORY_PROTOCOL.includes("without kind") &&
    MEMORY_PROTOCOL.includes('kind: "convention"') &&
    MEMORY_PROTOCOL.includes("one factor") &&
    !MEMORY_PROTOCOL.includes("Open every session with two"),
);
check(
  "read diagnostics are discoverable without weakening write ownership",
  tool("memory_get")?.inputSchema.properties.scope.enum.includes("all") &&
    tool("memory_history")?.inputSchema.properties.limit.maximum === 50 &&
    search.inputSchema.properties.explain?.type === "boolean" &&
    [tool("memory_get"), tool("memory_history")].every((entry) => entry?.annotations?.readOnlyHint === true),
);

check(
  "read tools advertise closed-world, side-effect-free annotations",
  [search, list, stats, tool("memory_get"), tool("memory_history"), tool("memory_context")].every(
    (entry) =>
      entry?.annotations?.readOnlyHint === true &&
      entry.annotations?.destructiveHint === false &&
      entry.annotations?.idempotentHint === true &&
      entry.annotations?.openWorldHint === false,
  ),
);
check(
  "memory_add advertises an additive, non-idempotent local write",
  add.annotations?.readOnlyHint === false &&
    add.annotations?.destructiveHint === false &&
    add.annotations?.idempotentHint === false &&
    add.annotations?.openWorldHint === false,
);
check(
  "memory_update advertises a destructive, non-idempotent local write",
  update.annotations?.readOnlyHint === false &&
    update.annotations?.destructiveHint === true &&
    update.annotations?.idempotentHint === false &&
    update.annotations?.openWorldHint === false,
);
check(
  "memory_delete advertises a destructive, idempotent local write",
  remove.annotations?.readOnlyHint === false &&
    remove.annotations?.destructiveHint === true &&
    remove.annotations?.idempotentHint === true &&
    remove.annotations?.openWorldHint === false,
);

check(
  "the injected protocol carries the length rule verbatim",
  MEMORY_PROTOCOL.includes(MEMORY_LENGTH) && MEMORY_PROTOCOL.includes(SPLIT_NOT_COMPRESS),
);
check(
  "memory_add's description carries the same length rule",
  add.description.includes(MEMORY_LENGTH) && add.description.includes(SPLIT_NOT_COMPRESS),
);
check(
  "the language rule is shared by the protocol and both text-bearing tools",
  MEMORY_PROTOCOL.includes(ENGLISH_ONLY) &&
    add.inputSchema.properties.text.description.includes(ENGLISH_ONLY) &&
    search.inputSchema.properties.query.description.includes(ENGLISH_ONLY),
);
check(
  "so is the identifier rule, which is what the keyword and entity signals need",
  MEMORY_PROTOCOL.includes(KEEP_IDENTIFIERS) &&
    add.inputSchema.properties.text.description.includes(KEEP_IDENTIFIERS) &&
    search.inputSchema.properties.query.description.includes(KEEP_IDENTIFIERS),
);

// Each discovered tool must stand alone: the host may not expose other tools.
const updateText = update.inputSchema.properties.text.description;
check(
  "memory_update carries its own text, category and evidence guidance",
  updateText.includes(MEMORY_LENGTH) && updateText.includes(KEEP_IDENTIFIERS) &&
    KINDS.every((kind) => update.inputSchema.properties.kind.description.includes(`${kind}:`)) &&
    EVIDENCE_LEVELS.every((level) => update.inputSchema.properties.evidence.description.includes(`${level}:`)) &&
    !JSON.stringify(update.inputSchema).includes("memory_add"),
  updateText,
);
check(
  "both write tools derive confidence from named evidence",
  add.inputSchema.properties.evidence.description.includes("mapped to confidence") &&
    add.inputSchema.properties.evidence.description.includes("stated: unchecked explicit claim") &&
    add.inputSchema.properties.evidence.enum.includes("user_confirmed") &&
    update.inputSchema.properties.evidence.description.includes("stated: unchecked explicit claim") &&
    update.inputSchema.properties.evidence.description.includes("real evidence event") &&
    update.inputSchema.properties.confidenceReason.description.includes("whenever evidence is supplied"),
);
check(
  "both confidence reasons are short evidence accounts, not duplicate memories",
  add.inputSchema.properties.confidenceReason.maxLength === MAX_CONFIDENCE_REASON_CHARS &&
    update.inputSchema.properties.confidenceReason.maxLength === MAX_CONFIDENCE_REASON_CHARS &&
    add.inputSchema.properties.confidenceReason.description.includes("One short sentence") &&
    add.inputSchema.properties.confidenceReason.description.includes("without repeating the memory"),
);
check(
  "verifiedAt descriptions explain valid usage and avoid needless timestamps",
  add.inputSchema.properties.verifiedAt.description.includes("Only valid for those levels") &&
    add.inputSchema.properties.verifiedAt.description.includes("server timestamps high evidence now") &&
    add.inputSchema.properties.verifiedAt.format === "date-time" &&
    update.inputSchema.properties.verifiedAt.description.includes("otherwise preserves the existing time") &&
    update.inputSchema.properties.verifiedAt.description.includes("Downgrading evidence clears it automatically") &&
    update.inputSchema.properties.verifiedAt.type === "string" &&
    update.inputSchema.properties.verifiedAt.format === "date-time",
);

check("English requirement is scoped to tool content, not user replies",
  MCP_INSTRUCTIONS.includes("Memory text and queries in English") && !MCP_INSTRUCTIONS.includes("Use English;"));
check("cardinality and extraction fallback are explicit",
  !SPLIT_NOT_COMPRESS.includes("exactly one") &&
  add.inputSchema.properties.distil.description.includes("zero or more") &&
  add.inputSchema.properties.distil.description.includes("unavailable or fails"));
check("temporary context is allowed without conflating category with evidence",
  add.description.includes("context") && add.description.includes("expiresAt") &&
  !MEMORY_LENGTH.includes("months from now") &&
  !add.inputSchema.properties.kind.description.includes("verified state"));
check("larger topK may change ordering",
  search.inputSchema.properties.topK.description.includes("change ordering") &&
  !search.inputSchema.properties.topK.description.includes("extra ones are weaker"));
check("search guidance distinguishes locating a source from reading its exact values",
  search.description.includes("known identifier or file path") &&
  search.description.includes("read that source for exact values"));
const languageWarning = queryReachWarning('"中文标识符"');
check("language warning recommends an action without claiming executed signals",
  languageWarning?.includes("search again in English") &&
  !/only the embedding|saw nothing|ranked these memories by/.test(languageWarning) &&
  !/never enters|reaches neither|makes it unfindable/.test(ENGLISH_ONLY + KEEP_IDENTIFIERS));

/**
 * The one prompt that must NOT share these sentences: `llm.customInstructions`
 * is appended to mem0's own extraction prompt, so anything mem0 already says
 * belongs there once — in mem0's copy, not in a second one below it.
 */
const custom = loadConfig().llm?.customInstructions ?? "";
check(
  "llm.customInstructions does not repeat mem0's length rule back at mem0",
  !custom.includes("15-80") && !custom.includes("beats brevity"),
  custom.slice(0, 80),
);

out(failures === 0 ? "\nPrompt text agrees with mem0." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
