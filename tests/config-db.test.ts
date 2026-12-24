import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { loadConfig, parseConfig } from "../src/config/index.js";
import { migrate, openDb } from "../src/db/db.js";
import { enqueue, propose, recordChange } from "../src/db/store.js";
import { testConfig } from "./helpers.js";

describe("configuration", () => {
  it("parses the checked-in example with polling disabled and deterministic hashes", () => {
    const raw = parse(readFileSync("config.example.yaml", "utf8"));
    const result = parseConfig(raw);
    expect(result.retired).toEqual([]);
    expect(result.config.polling.enabled).toBe(false);
    expect(parseConfig(Object.fromEntries(Object.entries(raw).reverse())).configHash).toBe(
      result.configHash,
    );
    const changed = structuredClone(result.config);
    changed.polling.batchSize++;
    expect(parseConfig(changed).configHash).not.toBe(result.configHash);
  });
  it.each([
    { fields: { total: { kind: "float" } } },
    { decision: { unknown: true } },
    { paperless: { token: "forbidden-in-yaml" } },
    { llm: { maxJsonRepairRetries: 2 } },
  ])("rejects unsafe config %j", (override) => {
    const { config } = testConfig();
    const raw = structuredClone(config) as Record<string, unknown>;
    for (const [key, value] of Object.entries(override))
      raw[key] = { ...(raw[key] as object), ...value };
    expect(() => parseConfig(raw)).toThrow();
  });
  it("rejects credential-bearing URLs and duplicate service tags", () => {
    expect(() =>
      testConfig((config) => {
        config.paperless.url = "https://user:pass@paperless.test";
      }),
    ).toThrow();
    expect(() =>
      testConfig((config) => {
        config.tags.review = config.tags.requested;
      }),
    ).toThrow();
  });
  it("ignores v1.0.0 keys with a warning and without changing the config hash", () => {
    const raw = parse(readFileSync("config.example.yaml", "utf8"));
    const legacy = structuredClone(raw);
    legacy.ocr = { enabled: false, notBefore: "2026-11-22" };
    legacy.stagingMode = "dependency_aware";
    legacy.documentTypes = {};
    legacy.jev = { model: "jev-latest", shortlistLimit: 50 };
    legacy.polling.maxAttempts = 5;
    const result = parseConfig(legacy);
    expect(result.retired).toEqual([
      "documentTypes",
      "stagingMode",
      "ocr",
      "jev",
      "polling.maxAttempts",
    ]);
    expect(result.configHash).toBe(parseConfig(raw).configHash);
    expect(legacy.ocr).toBeDefined();
    const path = join(mkdtempSync(join(tmpdir(), "paperless-config-")), "config.yaml");
    writeFileSync(path, JSON.stringify(legacy));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    loadConfig({ PAPERLESS_LLM_CONFIG: path, PAPERLESS_TOKEN: "fixture" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("documentTypes, stagingMode, ocr"));
    warn.mockRestore();
    expect(() => parseConfig({ ...raw, stagingMode: "document" })).toThrow("stagingMode");
    expect(() => parseConfig({ ...raw, documentTypes: { Invoice: {} } })).toThrow("move the field");
    expect(() => parseConfig({ ...legacy, decision: undefined })).toThrow("configure decision");
    expect(() => parseConfig({ ...raw, decision: undefined })).toThrow("decision");
  });
  it("never uses the key of the former provider", () => {
    const path = join(mkdtempSync(join(tmpdir(), "paperless-config-")), "config.yaml");
    writeFileSync(path, readFileSync("config.example.yaml"));
    const env = { PAPERLESS_LLM_CONFIG: path, PAPERLESS_TOKEN: "fixture", JEV_API_KEY: "former" };
    expect(loadConfig(env).secrets.decisionApiKey).toBeUndefined();
  });
  it("loads secrets only from env and never exposes their values", () => {
    const path = join(mkdtempSync(join(tmpdir(), "paperless-config-")), "config.yaml");
    writeFileSync(path, readFileSync("config.example.yaml"));
    const loaded = loadConfig({
      PAPERLESS_LLM_CONFIG: path,
      PAPERLESS_TOKEN: "fixture-private",
      LLM_API_KEY: "fixture-cloud",
    });
    expect(JSON.stringify(loaded.config)).not.toContain("fixture-private");
    expect(() => loadConfig({ PAPERLESS_LLM_CONFIG: path })).toThrow("PAPERLESS_TOKEN");
  });
});
describe("database", () => {
  it("has its tables, durable pragmas, and idempotent migrations", () => {
    const path = join(mkdtempSync(join(tmpdir(), "paperless-db-")), "test.db");
    const db = openDb(path);
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("synchronous", { simple: true })).toBe(2);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toHaveLength(5);
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(3);
    db.close();
  });
  it("upgrades a populated v1.0.0 database and keeps metadata history", () => {
    const directory = mkdtempSync(join(tmpdir(), "paperless-v2-"));
    for (const file of ["001_core.sql", "002_runtime_state.sql"])
      copyFileSync(join("src/db/migrations", file), join(directory, file));
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db, pathToFileURL(`${directory}/`));
    db.exec(`
      INSERT INTO sources(doc_id,ocr_status,updated_at) VALUES(1,'done','t');
      INSERT INTO runtime_state VALUES('last_reconcile','t');
      INSERT INTO aliases VALUES('a','tag',1,'A','B','b','name','t');
      INSERT INTO jobs(id,idempotency_key,doc_id,stage,state,config_hash,created_at,updated_at) VALUES
        ('j1','k1',1,'metadata','done','h','t','t'),
        ('j2','k2',1,'ocr','failed','h','t','t'),
        ('j3','k3',0,'consolidation','done','h','t','t');
      INSERT INTO proposals(id,proposal_kind,entity_kind,dedup_key,payload_json,status,created_at) VALUES
        ('p1','new_entity','tag','new','{"name":"N"}','pending','t'),
        ('p2','merge','tag','merge','{}','approved','t'),
        ('p4','new_entity','correspondent','new:correspondent:muster','{"name":"Muster e.V."}','rejected','t'),
        ('p5','new_entity','correspondent','new:correspondent:muster e v','{"name":"Muster e-V"}','rejected','t'),
        ('p3','new_entity','correspondent','new:correspondent:n','{"name":"N GmbH"}','pending','t');
      INSERT INTO changes(id,doc_id,proposal_id,kind,field_name,status,verified_at,created_at) VALUES
        ('c1',1,'p1','document_field','tag:N','staged',NULL,'t'),
        ('c2',1,'p2','consolidation_merge','correspondent','applied','t','t'),
        ('c3',1,'p2','consolidation_merge','correspondent','undone','t','t'),
        ('c5',1,'p3','document_field','correspondent','staged',NULL,'t'),
        ('c4',NULL,'p2','entity_create','retired_entity','applied','t','t');
    `);
    migrate(db);
    const ids = (table: string) =>
      (db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map(
        (row) => row.id,
      );
    expect(ids("jobs")).toEqual(["j1"]);
    expect(ids("proposals")).toEqual(["p3", "p4", "p5"]);
    expect(ids("changes")).toEqual(["c2", "c5"]);
    const key = db.prepare("SELECT dedup_key FROM proposals WHERE id='p3'").pluck().get();
    expect(key).toBe("new:correspondent:n gmbh");
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("user_version", { simple: true })).toBe(3);
    recordChange(db, { docId: 2, field: "title", original: "", proposed: "New" });
    enqueue(db, 2, "metadata", "k4", "h");
    propose(db, "tag", "another", { name: "M" });
    db.close();
  });
  it("refuses to upgrade while 1.0.0 still has to read documents", () => {
    const directory = mkdtempSync(join(tmpdir(), "paperless-v2-"));
    for (const file of ["001_core.sql", "002_runtime_state.sql"])
      copyFileSync(join("src/db/migrations", file), join(directory, file));
    const db = new Database(":memory:");
    migrate(db, pathToFileURL(`${directory}/`));
    db.exec("INSERT INTO sources(doc_id,ocr_status,updated_at) VALUES(1,'discovered','t')");
    // While its page budget is used up, 1.0.0 knows a document only by its job.
    db.exec(
      "INSERT INTO jobs(id,idempotency_key,doc_id,stage,state,config_hash,created_at,updated_at) VALUES('j','k',2,'ocr','retry_wait','h','t','t')",
    );
    expect(() => migrate(db)).toThrow("2 documents still wait for OCR");
    expect(db.pragma("user_version", { simple: true })).toBe(2);
    db.exec("UPDATE sources SET ocr_status='failed'; UPDATE jobs SET state='done'");
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(3);
  });
  it("rolls back a broken migration transaction", () => {
    const db = openDb(":memory:");
    const directory = mkdtempSync(join(tmpdir(), "paperless-migration-"));
    writeFileSync(
      join(directory, "004_bad.sql"),
      "CREATE TABLE should_rollback(id INTEGER); INVALID SQL;",
    );
    expect(() => migrate(db, pathToFileURL(`${directory}/`))).toThrow();
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name='should_rollback'").get(),
    ).toBeUndefined();
    expect(db.pragma("user_version", { simple: true })).toBe(3);
    db.close();
  });
  it("deduplicates jobs and rejected proposals", () => {
    const db = openDb(":memory:");
    const a = enqueue(db, 1, "metadata", "same", "hash");
    expect(enqueue(db, 1, "metadata", "same", "hash").id).toBe(a.id);
    const proposal = propose(db, "correspondent", "same", { name: "Acme" });
    db.prepare("UPDATE proposals SET status='rejected' WHERE id=?").run(proposal.id);
    expect(propose(db, "correspondent", "same", { name: "Acme" }).status).toBe("rejected");
    db.close();
  });
});
