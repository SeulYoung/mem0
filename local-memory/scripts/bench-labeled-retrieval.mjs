#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [labelsFile, ...flags] = process.argv.slice(2);
const worker = flags.includes("--snapshot-worker");
const bgeOption = flags.find((flag) => flag.startsWith("--bge-cache="));
const bgeCache = bgeOption?.slice("--bge-cache=".length);
const options = flags.filter((flag) => flag !== "--snapshot-worker" && !flag.startsWith("--bge-cache="));
assert.ok(labelsFile && (bgeOption === undefined || bgeCache) &&
  options.every((flag) => ["--check", "--json", "--default-window"].includes(flag)),
  "Usage: node scripts/bench-labeled-retrieval.mjs <labels.json> [--check] [--json] [--default-window] [--bge-cache=<directory>]");

const groups = JSON.parse(fs.readFileSync(labelsFile, "utf8").replace(/^\uFEFF/, ""));
assert.ok(Array.isArray(groups) && groups.length > 0, "Expected an array of labelled groups");
for (const group of groups) {
  assert.ok(group.project && group.module && group.cases?.length, "Expected project, module and cases");
  for (const sample of group.cases) {
    assert.ok(typeof sample.query === "string" && sample.query.trim() && Array.isArray(sample.relevant),
      "Expected a nonempty query and relevant IDs");
    assert.equal(new Set(sample.relevant).size, sample.relevant.length, "Repeated label in one case");
    assert.ok(sample.relevant.every((id) => typeof id === "string" && /^[0-9a-f-]{8,36}$/i.test(id)),
      "Expected UUIDs or prefixes with at least eight characters");
    if (sample.literal !== undefined) {
      assert.ok(typeof sample.literal === "string" && sample.literal.trim(), "Expected a nonempty literal");
    }
    if (sample.expect) {
      assert.ok(["candidates", "results"].includes(sample.expect.stage ?? "results"), "Unknown expectation stage");
      assert.ok(Number.isInteger(sample.expect.maxRank) && sample.expect.maxRank > 0, "Expected a positive maxRank");
    }
  }
}
const POOLS = [25, 40, 60];
const OUTPUT = 6;
const BGE = "Xenova/bge-reranker-base";
const SNAPSHOT_PREFIX = "mem0-labeled-retrieval-";

if (worker) {
  const home = path.resolve(process.env.MEM0_LOCAL_HOME ?? "");
  assert.ok(path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith(SNAPSHOT_PREFIX),
    "Expected a temporary SQLite snapshot");
  await benchmark();
} else {
  await withSnapshot();
}

async function withSnapshot() {
  const { default: Database } = await import("better-sqlite3");
  const source = path.resolve(process.env.MEM0_LOCAL_HOME || path.join(os.homedir(), ".mem0-local"));
  const { userId, embedder, reranker, search } = JSON.parse(
    fs.readFileSync(path.join(source, "config.json"), "utf8"),
  );
  assert.equal(embedder?.provider ?? "fastembed", "fastembed", "The benchmark needs a cached local embedder");
  const provider = bgeCache ? "sentence_transformer" : reranker?.provider ?? "sentence_transformer";
  const defaultModels = {
    sentence_transformer: "Xenova/ms-marco-MiniLM-L-6-v2",
    huggingface: BGE,
  };
  assert.ok(Object.hasOwn(defaultModels, provider), "The benchmark needs a cached local reranker");
  const model = (bgeCache ? undefined : reranker?.model) || defaultModels[provider];
  const embeddingModel = embedder?.model ?? "fast-bge-small-en-v1.5";

  const snapshot = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), SNAPSHOT_PREFIX));
  try {
    const config = {
      userId, embedder: { model: embeddingModel, dimension: embedder?.dimension, dimensionModel: embedder?.dimensionModel },
      search, telemetry: false,
    };
    for (const name of ["vectors.db", "vectors_entities.db"]) {
      const dbPath = path.join(source, name);
      if (name === "vectors_entities.db" && !fs.existsSync(dbPath)) continue;
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        await db.backup(path.join(snapshot, name));
      } finally {
        db.close();
      }
    }
    for (const modelPath of [embeddingModel, path.join("transformers", model)]) {
      fs.cpSync(path.join(source, "models", modelPath), path.join(snapshot, "models", modelPath), { recursive: true });
    }
    const run = (reranker, runOptions, capture = false) => {
      fs.writeFileSync(path.join(snapshot, "config.json"), JSON.stringify({ ...config, reranker }));
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(import.meta.url), labelsFile, ...runOptions, "--snapshot-worker"],
        {
          stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"],
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, MEM0_LOCAL_HOME: snapshot, MEM0_LOCAL_NO_LLM: "1", MEM0_LOCAL_NO_RERANK: "0" },
        },
      );
      if (result.error) throw result.error;
      assert.equal(result.status, 0, `Benchmark failed for ${reranker.model} (${result.signal ?? result.status})`);
      return capture ? JSON.parse(result.stdout) : undefined;
    };
    const baseline = { enabled: true, provider, model };
    if (!bgeCache) {
      run(baseline, options);
      return;
    }
    const destination = path.join(snapshot, "models", "transformers", BGE);
    fs.cpSync(path.join(bgeCache, BGE), destination, { recursive: true });
    const reports = {
      baseline: run(baseline, ["--json", "--default-window", ...options.filter((flag) => flag === "--check")], true),
      bge: run({ enabled: true, provider: "huggingface", model: BGE }, ["--json", "--default-window"], true),
    };
    if (options.includes("--json")) {
      process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
    } else {
      for (const report of Object.values(reports)) {
        process.stdout.write(`\n${report.models.reranker}\n`);
        console.table(report.total);
      }
    }
  } finally {
    assert.ok(path.dirname(snapshot) === path.resolve(os.tmpdir()) && path.basename(snapshot).startsWith(SNAPSHOT_PREFIX),
      "Refusing to remove a path outside the benchmark temporary directory");
    fs.rmSync(snapshot, { recursive: true, force: true, maxRetries: 5 });
  }
}

function ranks(rows) {
  return new Map(rows.map(({ id }, index) => [id, index + 1]));
}

function rankPositions(rows, relevant) {
  const positions = ranks(rows);
  return relevant.map((id) => positions.get(id) ?? null);
}

function summary(cases, strategy) {
  const labelled = cases.filter(({ relevant }) => relevant.length);
  const missing = cases.filter(({ relevant }) => !relevant.length);
  const count = (getCount) => labelled.reduce((sum, item) => sum + getCount(item.strategies[strategy]), 0);
  const covered = (positions, limit) => positions.filter((position) => position && position <= limit).length;
  const goldTotal = labelled.reduce((sum, { relevant }) => sum + relevant.length, 0);
  const ratio = (numerator, denominator) => `${numerator}/${denominator}`;
  const times = cases.map(({ strategies }) => strategies[strategy].ms).filter(Number.isFinite).sort((a, b) => a - b);
  return {
    top1: ratio(count(({ results }) => Number(results[0] === 1)), labelled.length),
    primaryTop6: ratio(count(({ results }) => covered(results.slice(0, 1), OUTPUT)), labelled.length),
    evidenceTop6: ratio(count(({ results }) => covered(results, OUTPUT)), goldTotal),
    evidenceInPool: ratio(count(({ candidates }) => candidates.filter(Boolean).length), goldTotal),
    unanswerableWithHits: ratio(missing.filter(({ strategies }) => strategies[strategy].returned > 0).length, missing.length),
    p50ms: times.length ? Math.round(times[Math.ceil(times.length * 0.5) - 1]) : null,
    p95ms: times.length ? Math.round(times[Math.ceil(times.length * 0.95) - 1]) : null,
  };
}

async function benchmark() {
  process.env.MEM0_TELEMETRY = "false";
  const { env } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  const { openMemory, listMemories, scopeFilters, routeConsoleToStderr } = await import("../src/memory.mjs");
  routeConsoleToStderr();
  const { rerankerReady } = await import("../src/reranker.mjs");
  const { memory, config } = await openMemory();
  assert.ok(await rerankerReady(), "Could not load the local reranker");
  const defaultWindow = options.includes("--default-window");
  const packageInfo = JSON.parse(fs.readFileSync(new URL("../node_modules/mem0ai/package.json", import.meta.url), "utf8"));
  process.stderr.write(`Using mem0ai@${packageInfo.version} with ${config.reranker.model}\n`);
  const caseResults = [];
  const corpus = {};
  for (const group of groups) {
    const project = { id: group.project };
    const filters = scopeFilters(config, project, "project");
    const records = await listMemories({ project, limit: 100000 });
    assert.ok(records.length, `Empty project: ${group.project}`);
    corpus[group.project] = records.length;
    const search = async (query, topK, rerank) => (await memory.search(query, {
      filters, topK, rerank, explain: true,
      ...(typeof config.search.threshold === "number" ? { threshold: config.search.threshold } : {}),
    })).results;
    const warmup = await search(group.cases[0].query, POOLS[0], true);
    assert.ok(warmup.some(({ rerankScore }) => Number.isFinite(rerankScore) && rerankScore !== 0),
      "SDK reranker did not produce scores");

    for (const [index, sample] of group.cases.entries()) {
      const relevant = sample.relevant.map((id) => {
        const matches = records.filter((record) => record.id.startsWith(id.toLowerCase()));
        assert.equal(matches.length, 1, `Unknown, expired or ambiguous label ${id} in ${group.project}`);
        return matches[0].id;
      });
      const strategies = {};
      const record = (name, candidates, ordered, ms) => {
        strategies[name] = { candidates: rankPositions(candidates, relevant), results: rankPositions(ordered, relevant),
          returned: Math.min(OUTPUT, ordered.length), ...(ms === undefined ? {} : { ms }) };
      };
      const widths = defaultWindow ? [POOLS[0]] : POOLS.map((_, offset) => POOLS[(index + offset) % POOLS.length]);
      const noRerankStart = performance.now();
      const noRerank = await search(sample.query, OUTPUT, false);
      record("sdk:no-rerank", noRerank, noRerank, performance.now() - noRerankStart);
      for (const width of widths) {
        const firstStageStart = performance.now();
        const initial = await search(sample.query, width, false);
        const firstStageMs = performance.now() - firstStageStart;
        const start = performance.now();
        const ranked = await search(sample.query, width, true);
        const elapsed = performance.now() - start;
        const scores = new Map(initial.map(({ id, score }) => [id, score]));
        assert.equal(initial.length, ranked.length, "SDK changed the candidate count during reranking");
        assert.ok(ranked.every(({ id, score, rerankScore }) => scores.get(id) === score && Number.isFinite(rerankScore)),
          "SDK did not rerank the same candidates and scores");
        assert.ok(!ranked.length || ranked.some(({ rerankScore }) => rerankScore !== 0),
          "SDK cross-encoder returned only fallback scores");
        record(`sdk:${width}`, initial, ranked, elapsed);
        if (width === POOLS[0]) {
          record("initial:25", initial, initial, firstStageMs);
        }
      }

      const result = { module: group.module, query: sample.query, relevant: sample.relevant, strategies };
      if (sample.literal) {
        const start = performance.now();
        const literal = await memory.getAll({
          filters: { ...filters, data: { contains: sample.literal } },
          topK: OUTPUT,
        });
        assert.ok(literal.results.every(({ memory }) => memory.includes(sample.literal)),
          "SDK literal filter returned a nonmatching memory");
        assert.ok(literal.results.every(({ user_id, agent_id }) =>
          user_id === filters.user_id && agent_id === filters.agent_id),
          "SDK literal filter returned a memory outside the user and project scope");
        result.literal = {
          text: sample.literal,
          positions: rankPositions(literal.results, relevant),
          returned: literal.results.length,
          ms: performance.now() - start,
        };
      }
      caseResults.push(result);
      process.stderr.write(`Measured ${group.module} ${index + 1}/${group.cases.length}\n`);
    }
  }

  const strategies = Object.keys(caseResults[0].strategies).sort();
  const summarize = (cases) => Object.fromEntries(strategies.map((name) => [name, summary(cases, name)]));
  const byModule = Object.fromEntries([...new Set(caseResults.map(({ module }) => module))].map(
    (module) => [module, summarize(caseResults.filter((item) => item.module === module))],
  ));
  const report = { runtime: process.version, sdk: packageInfo.version,
    models: { embedding: config.embedder.model, reranker: config.reranker.model },
    corpus, total: summarize(caseResults), byModule, cases: caseResults };
  if (flags.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ corpus, models: report.models })}\n`);
    console.table(report.total);
    for (const [module, stats] of Object.entries(byModule)) {
      process.stdout.write(`\n${module}\n`);
      console.table(stats);
    }
  }
  if (flags.includes("--check")) {
    const expectations = groups.flatMap(({ cases }) => cases.map((sample) => sample.expect));
    assert.ok(expectations.some(Boolean), "No expectations in the labels file");
    for (const [index, sample] of groups.flatMap(({ cases }) => cases).entries()) {
      if (!sample.expect) continue;
      const result = caseResults[index];
      const { strategy, stage = "results", maxRank } = sample.expect;
      const position = result.strategies[strategy]?.[stage][0];
      assert.ok(position && position <= maxRank,
        `${strategy} ${stage} expected rank <= ${maxRank}, got ${position ?? "missing"}: ${sample.query}`);
    }
  }
}
