/**
 * Direct access to mem0's own SQLite payloads. The only file in this layer that
 * does, and the only one that may.
 *
 * Everything else here is an adapter: it reaches mem0 through its public API so
 * that upgrading the npm package cannot break us in a way a smoke test would
 * miss. This file is the exception, and it exists for exactly one reason:
 * `agent_id` is an identity key, and mem0 runs `stripIdentityKeys` over the
 * metadata handed to `update()`, so which repository an existing memory belongs
 * to cannot be changed through the public API at all. The alternative would be
 * delete-and-re-add, which mints a new id and a new createdAt — losing the two
 * things a memory is addressed by.
 *
 * So the rule is narrow rather than absent: this module only ever rewrites the
 * scoping keys of rows mem0 wrote, never creates a memory, never touches the
 * vectors, and backs up each changed database when rekey-project.mjs runs.
 *
 * What it relies on about mem0's storage (all verified against mem0ai 3.1.6's
 * `MemoryVectorStore`, and all of it visible in the first 200 lines of that
 * class):
 *   - one table, `vectors (id TEXT PRIMARY KEY, vector BLOB, payload TEXT)`
 *   - `payload` is flat JSON: metadata keys sit next to `data`, `hash`,
 *     `createdAt` and the identity keys, not nested under a `metadata` object
 *   - the entity index is the same schema in a sibling file, `*_entities.db`,
 *     whose payloads carry `linkedMemoryIds` back to the memories
 */
import crypto from "node:crypto";
import fs from "node:fs";

import { PATHS } from "./paths.mjs";

const VECTOR_DB = PATHS.vectorDb;
const ENTITY_DB = PATHS.vectorDb.replace(/\.db$/, "_entities.db");

/**
 * Copy the file aside before rewriting it. Cheap insurance for a store measured
 * in megabytes, and the reason none of these scripts needs an undo path: the
 * backup is the undo path.
 *
 * The checkpoint first is not optional. These files are in WAL mode, so recently
 * committed rows may live only in the sidecar `-wal` file; copying the database
 * on its own would silently back up a state that is missing them.
 */
function backup(file, db) {
  if (!fs.existsSync(file)) return null;
  try {
    db?.pragma("wal_checkpoint(TRUNCATE)");
  } catch {
    // Another process is mid-write; the copy below is still a consistent
    // snapshot of everything checkpointed so far.
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, target);
  return target;
}

async function openDb(file) {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(file);
  // WAL is how the rest of this layer opens these files; matching it keeps a
  // maintenance run from blocking a live MCP session for the whole rekey.
  db.pragma("journal_mode = WAL");
  // A live MCP server may hold the write lock for the length of one call. Wait
  // for it rather than failing the rekey half way through.
  db.pragma("busy_timeout = 5000");
  return db;
}

/**
 * Every row of a store, payload already parsed. Reads the lot into memory on
 * purpose: a personal store is tens of thousands of rows at most, and holding
 * them means the caller can decide what to write after seeing everything —
 * which is what splitting an entity across repositories needs.
 */
async function readRows(file) {
  if (!fs.existsSync(file)) return { rows: [], db: null };
  const db = await openDb(file);
  const rows = db
    .prepare("SELECT id, vector, payload FROM vectors")
    .all()
    .map((row) => ({ id: row.id, vector: row.vector, payload: JSON.parse(row.payload) }));
  return { rows, db };
}

/** Apply payload rewrites and inserts in one transaction. */
function writeRows(db, { updated, inserted = [] }) {
  const update = db.prepare("UPDATE vectors SET payload = ? WHERE id = ?");
  const insert = db.prepare("INSERT OR REPLACE INTO vectors (id, vector, payload) VALUES (?, ?, ?)");
  const run = db.transaction(() => {
    for (const row of updated) update.run(JSON.stringify(row.payload), row.id);
    for (const row of inserted) insert.run(row.id, row.vector, JSON.stringify(row.payload));
  });
  run();
}

/**
 * How many memories sit under each repository id, straight from the payloads.
 *
 * The only view that shows the ids rather than the names: `list` and `stats`
 * both print the repository's folder name.
 */
export async function inventory() {
  const { rows, db } = await readRows(VECTOR_DB);
  const counts = new Map();
  for (const { payload } of rows) {
    const id = payload.agent_id ?? "(unscoped)";
    const seen = counts.get(id) ?? { count: 0, name: null };
    counts.set(id, {
      id,
      count: seen.count + 1,
      name: seen.name ?? payload.project_name ?? null,
    });
  }
  db?.close();
  return [...counts.values()].sort((a, b) => b.count - a.count);
}

/**
 * Re-scope memories, and keep the entity index consistent with the result.
 *
 * The entity index is the half that is easy to forget and impossible to ignore:
 * mem0 scopes its entity lookups by `agent_id` too, so an entity row left
 * untagged stops contributing its boost, and one tagged with the wrong
 * repository contributes it to the wrong search. Rows are tagged from the
 * memories they link to — and a row whose memories now belong to different
 * repositories has to become one row per repository, because a single row can
 * only carry one `agent_id`. Splitting reuses the stored vector, so no embedding
 * model is needed and the result is identical to what mem0 would have written.
 */
export async function retag({ fromId, toId, apply }) {
  const report = {
    memories: { changed: 0 },
    entities: { tagged: 0, split: 0 },
    backups: [],
  };

  const { rows: memoryRows, db: memoryDb } = await readRows(VECTOR_DB);
  const changed = [];
  /** Final owner of every memory, whether or not this run moved it. */
  const ownerOf = new Map();
  for (const row of memoryRows) {
    if (row.payload.agent_id === fromId) {
      row.payload.agent_id = toId;
      changed.push(row);
    }
    if (row.payload.agent_id) ownerOf.set(row.id, row.payload.agent_id);
  }
  report.memories.changed = changed.length;

  const { rows: entityRows, db: entityDb } = await readRows(ENTITY_DB);
  const entityUpdates = [];
  const entityInserts = [];
  for (const row of entityRows) {
    const linked = Array.isArray(row.payload.linkedMemoryIds) ? row.payload.linkedMemoryIds : [];
    const groups = new Map();
    for (const memoryId of linked) {
      const owner = ownerOf.get(memoryId);
      if (!owner) continue;
      if (!groups.has(owner)) groups.set(owner, []);
      groups.get(owner).push(memoryId);
    }
    if (groups.size === 0) continue;
    const [first, ...rest] = [...groups];
    if (row.payload.agent_id !== first[0] || linked.length !== first[1].length) {
      row.payload.agent_id = first[0];
      row.payload.linkedMemoryIds = first[1];
      entityUpdates.push(row);
      report.entities.tagged += 1;
    }
    for (const [owner, memoryIds] of rest) {
      entityInserts.push({
        id: crypto.randomUUID(),
        vector: row.vector,
        payload: { ...row.payload, agent_id: owner, linkedMemoryIds: memoryIds },
      });
      report.entities.split += 1;
    }
  }

  if (apply) {
    if (changed.length > 0) {
      report.backups.push(backup(VECTOR_DB, memoryDb));
      writeRows(memoryDb, { updated: changed });
    }
    if (entityUpdates.length > 0 || entityInserts.length > 0) {
      report.backups.push(backup(ENTITY_DB, entityDb));
      writeRows(entityDb, { updated: entityUpdates, inserted: entityInserts });
    }
  }
  memoryDb?.close();
  entityDb?.close();
  return report;
}
