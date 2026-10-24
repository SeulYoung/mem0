import fs from "node:fs";
import os from "node:os";

import { PATHS, ensureDirs } from "./paths.mjs";

/**
 * mem0 validates user/agent/run ids and rejects anything empty or containing
 * whitespace. The default owner here is the OS account name, which on Windows
 * routinely has a space in it, so fold whitespace into hyphens rather than let
 * every single write fail.
 */
export function normalizeUserId(value) {
  return String(value ?? "").trim().replace(/\s+/g, "-") || "local-user";
}

export const DEFAULT_CONFIG = {
  /** Owner of the memories. Every record is scoped to this id. */
  userId: normalizeUserId(os.userInfo().username),

  embedder: {
    /** "fastembed" = fully local ONNX model. "openai" = any OpenAI-compatible /embeddings endpoint. */
    provider: "fastembed",
    /**
     * Compare language and model choices with `scripts/bench-embedding.mjs`.
     * The assistant writes and searches memory in English. Changing this model
     * requires re-embedding the existing text.
     */
    model: "fast-bge-small-en-v1.5",
    /** Only used when provider is "openai". */
    baseURL: null,
    apiKey: null,
    /** Filled in automatically on first use so later runs skip loading the model. */
    dimension: null,
    /** Which model the cached `dimension` belongs to; a mismatch discards it. */
    dimensionModel: null,
  },

  /** Optional fact extraction through mem0's OpenAI-compatible client. */
  llm: {
    enabled: false,
    provider: "openai",
    model: "gpt-4o-mini",
    baseURL: null,
    /** Set a key or use "env:NAME" to read it from the environment. */
    apiKey: null,
    customInstructions:
      "Write every memory in English, translating from the source language when needed. Open each memory with the topic it is about, so a question about that topic matches it. Keep identifiers, file names, paths, command names and quoted strings exactly as they appear in the source — never translate or reformat them. This holds for identifiers that are themselves Chinese: keep the original characters, and describe in English what they are, in the same sentence.",
  },

  /** SDK cross-encoder that reads the query and each retrieved memory together. */
  reranker: {
    enabled: true,
    /**
     * "sentence_transformer" is Xenova/ms-marco-MiniLM-L-6-v2 (~87MB), the
     * smaller of mem0's two local options; "huggingface" is Xenova/bge-reranker-base
     * (~4x bigger, multilingual). mem0 also offers "cohere" and "zero_entropy",
     * which are HTTP APIs — using them would send your memory text off the machine.
     */
    provider: "sentence_transformer",
    /** null keeps the provider's default model. */
    model: null,
    /**
     * Floor on how many hits to hand the cross-encoder before cutting down to
     * the caller's topK. Reranking only re-orders what the first stage found, so
     * this is the window it gets to work in: too narrow and the right memory was
     * already cut. The window actually used is `max(topK * 4, this)`, which is
     * mem0's own over-fetch factor — it pulls `max(topK * 4, 60)` into the pool
     * it fuses and scores — so the window keeps growing with topK instead of
     * being overtaken by it.
     */
    candidates: 25,
  },

  /** Retrieval knobs that belong to mem0's search, not to ours. */
  search: {
    /** Maximum results returned to the caller. A full page can include weak matches. */
    topK: 6,
    /** Minimum semantic score before fusion and reranking. null uses the SDK default of 0.1. */
    threshold: null,
  },

  /**
   * Refusing to store the same thing twice. mem0 only compares memories on its
   * extraction path, so on every other path this is the only thing standing
   * between you and three copies of one fact.
   */
  dedupe: {
    /**
     * Cosine similarity above which a new memory counts as a restatement of an
     * existing one. Measured against this project's own memories: an identical
     * text scores 1.00, a genuine reword of one memory 0.93, and the nearest
     * "same topic, different fact" case 0.85. 0.92 sits in that gap, deliberately
     * nearer the top: missing a near-duplicate only leaves you with two similar
     * memories, while a false match would silently drop a new fact.
     */
    similarity: 0.92,
  },

  /** What a fresh session is told about this repository before you type. */
  inject: {
    enabled: true,
    /**
     * MCP short entry guidance only; never embeds memories or the full protocol.
     * ACP agents fetch context explicitly with memory_context. Disabling this
     * or inject.enabled suppresses automatic guidance, not the read tool.
     */
    mcpInstructions: true,
    recent: 8,
    /**
     * Has to be able to hold `recent` records, or the smaller of the two limits
     * wins and the other one is a lie. Original measurements of this
     * repository's injected lines were 400-800 characters, averaging around
     * 530. This budget includes entry headings, prose and separators between
     * entries; the context heading, selection summary and protocol are extra.
     */
    maxChars: 5000,
    /** Categories eligible for memory_context. */
    kinds: ["preference", "convention", "decision", "gotcha", "fact", "context", "note"],
    /**
     * Kinds that each get the first pick of a slot, before recency fills the
     * rest. Without this the whole list is whatever was stored most recently,
     * and the memories worth having are the ones that are structurally old: a
     * convention and a preference read as instructions, and a decision is why
     * the code looks the way it does. `gotcha` and `fact` are left out because
     * they usually arrive alongside recent work and are already near the front.
     *
     * Order is the order they are picked in, and it is also the order they are
     * injected in. Keep it short — every reserved kind is a slot recency does
     * not get, and mem0's own plugin reserves two.
     */
    reserve: ["convention", "preference", "decision"],
    /** Include full guidance in memory_context output, never in MCP instructions. */
    includeProtocol: true,
  },

  /**
   * Deleting what has expired. Expiry itself only hides a memory from `search`
   * and `getAll`; the row stays, and an expired row is not inert — neither mem0's
   * keyword pass nor its entity pass looks at the expiry date, so an expired
   * memory of this repository can still raise the divisor that visible results
   * are normalised by. Install the monthly sweep with `npm run install-sweeper`.
   */
  prune: {
    /**
     * Days between a memory's expiry date and the sweep deleting it. Expiry is
     * documented as reversible (`list --expired`, `update --clear-expiry`), and
     * deleting on the expiry date itself would quietly withdraw that promise, so
     * the sweep only takes what has been expired for a whole grace window.
     * Read at sweep time, so changing it needs no re-registration of the task.
     */
    expiredGraceDays: 30,
    /** Only read when installing the task: which day of the month it runs. */
    dayOfMonth: 1,
  },

  /**
   * Scheduled check that the memory layer would still start if you opened a
   * session now. It exists because every way this breaks is silent: a model
   * with no memory tools answers exactly like a model whose search found
   * nothing. Install it with `npm run install-watchdog`.
   */
  watchdog: {
    enabled: true,
    /** null finds the stable Codex launcher; pin an absolute executable if needed. */
    codexCommand: null,
    /**
     * How often the scheduled task runs. Only read when installing the task.
     * Two hours is plenty: the failures this catches (an upgrade, a rewired
     * config) happen at most a few times a year, and the task also runs shortly
     * after every logon, which is when they actually land.
     */
    everyMinutes: 120,
    /** Re-notify about a problem that is still unfixed at most this often. */
    repeatHours: 12,
    /** Generous: the first probe of the day may pay for loading the ONNX model. */
    probeTimeoutMs: 90000,
    /** Off leaves the verdict in watchdog.json and the log, with no popup. */
    notify: true,
  },

  /** mem0 sends anonymous telemetry by default; off here. */
  telemetry: false,
};

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    out[key] = isPlainObject(value) && isPlainObject(base?.[key]) ? deepMerge(base[key], value) : value;
  }
  return out;
}

function storedConfig() {
  let onDisk = {};
  try {
    const data = JSON.parse(fs.readFileSync(PATHS.configFile, "utf8"));
    if (isPlainObject(data)) onDisk = data;
  } catch {
    // Missing or unreadable config uses the defaults.
  }
  return deepMerge(structuredClone(DEFAULT_CONFIG), onDisk);
}

export function loadConfig() {
  const config = storedConfig();

  // A dimension cached for a different model is worse than no cache: mem0 would
  // build its store around the wrong width. Forget it and re-probe.
  if (config.embedder.dimension && config.embedder.dimensionModel !== config.embedder.model) {
    config.embedder.dimension = null;
  }

  if (process.env.MEM0_LOCAL_USER_ID) config.userId = process.env.MEM0_LOCAL_USER_ID;
  config.userId = normalizeUserId(config.userId);
  // Escape hatch for tests and for working offline: keeps everything running,
  // just stores memories verbatim instead of calling the model.
  if (process.env.MEM0_LOCAL_NO_LLM === "1") config.llm.enabled = false;
  // Same escape hatch for the cross-encoder: lets a machine that has never
  // downloaded the model run everything, at mem0's fused ranking.
  if (process.env.MEM0_LOCAL_NO_RERANK === "1") config.reranker.enabled = false;
  if (!config.telemetry) process.env.MEM0_TELEMETRY = "false";

  return config;
}

export function saveConfig(config) {
  ensureDirs();
  // Overlapping sessions can write this file, so it
  // is replaced whole rather than truncated and refilled in place: a reader
  // arriving mid-write sees either version, never a half-written one.
  const temp = `${PATHS.configFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`);
  fs.renameSync(temp, PATHS.configFile);
}

/** Write an editable config file on first run. */
export function ensureConfigFile() {
  if (!fs.existsSync(PATHS.configFile)) saveConfig(DEFAULT_CONFIG);
  return loadConfig();
}

/** Persist the embedding dimension so list-only operations never load the model. */
export function rememberDimension(dimension) {
  if (!Number.isInteger(dimension) || dimension <= 0) return;
  const current = storedConfig();
  if (current.embedder.dimension === dimension && current.embedder.dimensionModel === current.embedder.model) return;
  current.embedder.dimension = dimension;
  current.embedder.dimensionModel = current.embedder.model;
  saveConfig(current);
}
