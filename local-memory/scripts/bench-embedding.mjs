#!/usr/bin/env node
/**
 * Measures retrieval quality on a Chinese corpus that looks like this project's
 * real memories, so the choice of embedding model and language is made on
 * numbers instead of intuition.
 *
 * Configurations compared (this list is the argument vocabulary, so keep it in
 * step with CONFIGS below):
 *   zh-small         bge-small-zh-v1.5, Chinese memories — the original setup
 *   zh-small+instr   same, plus bge's Chinese query instruction on the query
 *   zh-e5            multilingual-e5-large, Chinese memories, query:/passage:
 *   en-on-zh-model   English memories read by the Chinese model — the trap of
 *                    translating without also changing the model
 *   en-bge-en        bge-small-en-v1.5, English memories — what this layer ships
 *   en-bge-en+instr  same, plus the query instruction
 *   en-e5            English memories on e5
 *   bi-zh-query      both languages stored, Chinese queries
 *   bi-en-query      both languages stored, English queries
 *   cross-e5         Chinese memories, English queries (translate on read only)
 *
 * Reported per configuration:
 *   top1     share of queries whose best hit is the right memory
 *   MRR      mean reciprocal rank of the right memory
 *   margin   mean (score of right memory − best score among wrong ones).
 *            This is the number that matters: absolute similarity can sit at
 *            0.5 for everything and still rank perfectly, as long as the
 *            margin is positive and stable.
 *
 * Usage: node scripts/bench-embedding.mjs [config ...]
 */
import { PATHS, ensureDirs } from "../src/paths.mjs";

// A memory and its English rendering. `tag` is the ground-truth key.
const DOCS = [
  {
    tag: "wal",
    zh: "给 mem0 的 SQLite 文件设置 journal_mode = WAL 必须在 mem0 打开该文件之前完成。切换 journal mode 需要排他锁，晚了就是在跟它抢锁，Windows 上可能直接卡住。",
    en: "journal_mode = WAL must be set on mem0's SQLite files before mem0 opens them; switching journal mode needs an exclusive lock, so doing it late means fighting mem0 for the lock and can hang on Windows.",
  },
  {
    tag: "isolation",
    zh: "项目用 mem0 的 agent_id 标识，同时限制向量检索、实体索引和近期消息回放。不同项目可以共享一个历史数据库。",
    en: "Repository isolation uses mem0's agent_id for vector searches, entity indexing and recent-message replay, allowing repositories to share one history database.",
  },
  {
    tag: "filters",
    zh: "给 mem0 传项目过滤必须用数组简写。写成带 in 操作符的对象会被 mem0 的高级操作符逻辑判定，进而把所有对象取值的键删掉重写；数组被它明确排除在外，能原样透传到存储层。",
    en: "Project filters must be passed to mem0 as an array shorthand; writing them as an object with an in operator trips mem0's advanced-operator handling, which deletes and rewrites every object-valued key, whereas arrays are explicitly excluded and pass through to the store untouched.",
  },
  {
    tag: "signals",
    zh: "mem0 融合语义相似度、BM25 关键词和实体权重。英文标识符有助于检索，逐路分数取决于查询、词形还原和已建立的实体链接。",
    en: "mem0 fuses semantic similarity, BM25 keyword scoring and entity boosts. English identifiers can help retrieval; each score depends on the query, stemming and stored entity links.",
  },
  {
    tag: "entity-path",
    zh: "mem0 的原文新建路径不建立实体链接。抽取写入和修改记忆正文时可以建立实体链接。",
    en: "mem0 does not link entities when creating a verbatim record. Extraction and text-changing updates can create entity links.",
  },
  {
    tag: "dedupe",
    zh: "记忆判重用输入原文的 md5 哈希，而不是比对存储文本：开启抽取后存下来的文本和输入已经不一样，比文本会让重发的同一条 prompt 再白花一次模型调用。",
    en: "Deduplication keys on an md5 hash of the raw input rather than comparing stored text, because with inference on the stored text no longer resembles the input, so comparing text would let a resubmitted prompt pay for another model call.",
  },
  {
    tag: "schema",
    zh: "mem0 用严格 schema 校验模型回复：数组里每条要求字符串 id 和 text，可选归属字段和链接 id 列表，校验失败才退到宽松解析。",
    en: "mem0 validates the model's reply against a strict schema where every item needs a string id and text, with optional attribution and linked id fields, and only falls back to lenient parsing when validation fails.",
  },
  {
    tag: "stdout",
    zh: "MCP 用 stdout 传 JSON-RPC，所以本层把 console 的日志重定向到 stderr。mem0 自身从不直接写 stdout，且它的各类提示在关闭遥测后直接返回。",
    en: "MCP carries JSON-RPC over stdout, so this layer redirects console logging to stderr; mem0 itself never writes to stdout directly and all of its notices return immediately once telemetry is off.",
  },
  {
    tag: "cli-args",
    zh: "命令行参数解析必须显式声明不带值的开关，否则 add 命令会把 kind 的值当成正文存进记忆，而 search 会把查询词当成开关的值吞掉。",
    en: "The command-line parser must declare which flags take no value, otherwise the add command stores the kind's value as part of the memory body and search swallows the query as if it were a flag's value.",
  },
];

// Questions phrased the way they would actually be asked, not as keyword lists.
const QUERIES = [
  { tag: "wal", zh: "WAL 应该在什么时候设置", en: "when should WAL be enabled" },
  { tag: "isolation", zh: "别的仓库的记忆会不会串进来", en: "can memories from another repository leak in" },
  { tag: "filters", zh: "过滤条件该怎么写才不会被改掉", en: "how should filters be written so they are not rewritten" },
  { tag: "signals", zh: "中文查询的关键词匹配有效吗", en: "does keyword matching work for Chinese queries" },
  { tag: "entity-path", zh: "什么情况下才会有实体加权", en: "when does entity boosting actually apply" },
  { tag: "dedupe", zh: "同一句话重复记录会不会浪费调用", en: "does repeating the same input waste a model call" },
  { tag: "schema", zh: "模型回复的格式有什么要求", en: "what format is required of the model's reply" },
  { tag: "stdout", zh: "日志会不会破坏协议通道", en: "can logging corrupt the protocol channel" },
  { tag: "cli-args", zh: "为什么记忆正文末尾多了个词", en: "why did an extra word end up in the memory body" },
];

const BGE_ZH_INSTRUCTION = "为这个句子生成表示以用于检索相关文章：";

const CONFIGS = {
  "zh-small": { model: "fast-bge-small-zh-v1.5", lang: "zh", doc: (t) => t, query: (t) => t },
  "zh-small+instr": {
    model: "fast-bge-small-zh-v1.5",
    lang: "zh",
    doc: (t) => t,
    query: (t) => `${BGE_ZH_INSTRUCTION}${t}`,
  },
  "zh-e5": {
    model: "fast-multilingual-e5-large",
    lang: "zh",
    doc: (t) => `passage: ${t}`,
    query: (t) => `query: ${t}`,
  },
  // English memories read by the Chinese model — the naive version of "just
  // store English", kept to show why the model has to change too.
  "en-on-zh-model": { model: "fast-bge-small-zh-v1.5", lang: "en", doc: (t) => t, query: (t) => t },
  // The fair version: English memories on an English model.
  "en-bge-en": { model: "fast-bge-small-en-v1.5", lang: "en", doc: (t) => t, query: (t) => t },
  "en-bge-en+instr": {
    model: "fast-bge-small-en-v1.5",
    lang: "en",
    doc: (t) => t,
    query: (t) => `Represent this sentence for searching relevant passages: ${t}`,
  },
  "en-e5": {
    model: "fast-multilingual-e5-large",
    lang: "en",
    doc: (t) => `passage: ${t}`,
    query: (t) => `query: ${t}`,
  },
  // Bilingual storage: the Chinese fact with an English rendering appended, so
  // a query in either language has something to match.
  "bi-zh-query": {
    model: "fast-bge-small-zh-v1.5",
    lang: "zh",
    docLang: "bi",
    queryLang: "zh",
    doc: (t) => t,
    query: (t) => t,
  },
  "bi-en-query": {
    model: "fast-bge-small-zh-v1.5",
    lang: "en",
    docLang: "bi",
    queryLang: "en",
    doc: (t) => t,
    query: (t) => t,
  },
  "cross-e5": {
    model: "fast-multilingual-e5-large",
    lang: "zh",
    docLang: "zh",
    queryLang: "en",
    doc: (t) => `passage: ${t}`,
    query: (t) => `query: ${t}`,
  },
};

const models = new Map();
async function embedWith(modelName, texts) {
  if (!models.has(modelName)) {
    ensureDirs();
    const { FlagEmbedding } = await import("fastembed");
    process.stderr.write(`loading ${modelName} (first run downloads it)\n`);
    models.set(
      modelName,
      await FlagEmbedding.init({ model: modelName, cacheDir: PATHS.modelCache, showDownloadProgress: false }),
    );
  }
  const out = [];
  for await (const batch of models.get(modelName).embed(texts)) out.push(...batch.map((v) => Array.from(v)));
  return out;
}

const cosine = (a, b) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
};

async function run(name) {
  const config = CONFIGS[name];
  const docLang = config.docLang ?? config.lang;
  const queryLang = config.queryLang ?? config.lang;

  const textOf = (entry, lang) => (lang === "bi" ? `${entry.zh}\n${entry.en}` : entry[lang]);
  const docVectors = await embedWith(config.model, DOCS.map((doc) => config.doc(textOf(doc, docLang))));
  const queryVectors = await embedWith(config.model, QUERIES.map((query) => config.query(textOf(query, queryLang))));

  let top1 = 0;
  let reciprocalRanks = 0;
  let margins = 0;
  const misses = [];

  QUERIES.forEach((query, qi) => {
    const ranked = DOCS.map((doc, di) => ({ tag: doc.tag, score: cosine(queryVectors[qi], docVectors[di]) })).sort(
      (a, b) => b.score - a.score,
    );
    const rank = ranked.findIndex((entry) => entry.tag === query.tag) + 1;
    const right = ranked.find((entry) => entry.tag === query.tag).score;
    const bestWrong = ranked.find((entry) => entry.tag !== query.tag).score;
    if (rank === 1) top1 += 1;
    else misses.push(`${query.tag}→${ranked[0].tag}@${rank}`);
    reciprocalRanks += 1 / rank;
    margins += right - bestWrong;
  });

  const n = QUERIES.length;
  return {
    name,
    dims: docVectors[0].length,
    top1: top1 / n,
    mrr: reciprocalRanks / n,
    margin: margins / n,
    misses,
  };
}

// Silently dropping an unknown name would fall back to running everything,
// which quietly pulls the 2GB e5 model down — so a name that is not a
// configuration is an error, not a no-op.
const requested = process.argv.slice(2);
const unknown = requested.filter((token) => !CONFIGS[token]);
if (unknown.length > 0) {
  process.stderr.write(
    `unknown configuration: ${unknown.join(", ")}\navailable: ${Object.keys(CONFIGS).join(", ")}\n`,
  );
  process.exit(2);
}
const wanted = requested.length > 0 ? requested : Object.keys(CONFIGS);

process.stdout.write(`corpus: ${DOCS.length} memories, ${QUERIES.length} queries\n\n`);
process.stdout.write("config           dims  top1   MRR    margin\n");
const rows = [];
for (const name of wanted) {
  const row = await run(name);
  rows.push(row);
  process.stdout.write(
    `${row.name.padEnd(16)} ${String(row.dims).padStart(4)}  ${(row.top1 * 100).toFixed(0).padStart(3)}%  ` +
      `${row.mrr.toFixed(3)}  ${row.margin >= 0 ? "+" : ""}${row.margin.toFixed(3)}\n`,
  );
}
process.stdout.write("\nmisses (query→wrong top hit @rank of the right one):\n");
for (const row of rows) process.stdout.write(`  ${row.name.padEnd(16)} ${row.misses.join("  ") || "(none)"}\n`);
