import { test } from "node:test";
import assert from "node:assert/strict";
import { isReadSql, sqlStatements } from "../databricks.mjs";
import { fake, statement } from "./fake.mjs";

test("SQL reads", () => {
  for (const s of [
    "SELECT 1",
    "  select * from a.b.c where x = 'DROP TABLE'",
    "SHOW CATALOGS",
    "SHOW GRANTS ON TABLE a.b.c",
    "DESCRIBE TABLE EXTENDED a.b.c",
    "DESC a.b.c",
    "DESCRIBE DETAIL a.b.c",
    "DESCRIBE HISTORY a.b.c",
    "EXPLAIN SELECT 1",
    "EXPLAIN EXTENDED DELETE FROM a.b.c",
    "WITH x AS (SELECT 1 AS a) SELECT * FROM x",
    "WITH x AS (SELECT 1), y AS (SELECT 2) SELECT * FROM x, y",
    "-- note\nSELECT 1",
    "/* DROP TABLE x; */ SELECT 1",
    "(SELECT 1) UNION (SELECT 2)",
    "VALUES (1), (2)",
    "TABLE a.b.c",
    "LIST '/Volumes/a/b/c'",
    "SELECT 'a;b' AS s; SELECT 2",
    "SELECT 1;",
  ]) assert.equal(isReadSql(s), true, s);
});

test("SQL changes", () => {
  for (const s of [
    "INSERT INTO a.b.c VALUES (1)",
    "UPDATE a.b.c SET x = 1",
    "DELETE FROM a.b.c",
    "MERGE INTO a.b.c USING d ON 1=1 WHEN MATCHED THEN DELETE",
    "CREATE TABLE a.b.c (x INT)",
    "CREATE OR REPLACE VIEW v AS SELECT 1",
    "ALTER TABLE a.b.c ADD COLUMN y INT",
    "DROP TABLE a.b.c",
    "TRUNCATE TABLE a.b.c",
    "GRANT SELECT ON TABLE a.b.c TO g",
    "REVOKE SELECT ON TABLE a.b.c FROM g",
    "OPTIMIZE a.b.c",
    "VACUUM a.b.c",
    "COPY INTO a.b.c FROM '/x'",
    "ANALYZE TABLE a.b.c COMPUTE STATISTICS",
    "REFRESH TABLE a.b.c",
    "SET spark.x = 1",
    "USE CATALOG a",
    "CALL p()",
    "SELECT 1; DROP TABLE a.b.c",
    "SELECT 1; -- x\nINSERT INTO t VALUES (1)",
    "WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x",
    "WITH x AS (DELETE FROM t RETURNING *) SELECT 1",
    "",
    "   ;  ",
    "EXECUTE IMMEDIATE 'DROP TABLE x'",
  ]) assert.equal(isReadSql(s), false, JSON.stringify(s));
});

test("sqlStatements drops comments and string contents", () => {
  assert.deepEqual(sqlStatements("SELECT 'x;y' -- c\n; /* z; */ SELECT 2"), ["SELECT ''", "SELECT 2"]);
});

test("sql(): a read runs, a write needs act, results are typed", async () => {
  const rules = [
    [/^warehouses list/, [{ id: "w-stopped", name: "wh-a", state: "STOPPED", cluster_size: "Small" }, { id: "w-run", name: "wh-b", state: "RUNNING", cluster_size: "Medium" }]],
    [/^api post \/api\/2\.0\/sql\/statements /, statement([["n", "LONG"], ["s", "STRING"], ["ok", "BOOLEAN"], ["api_token", "STRING"]], [["3", "a", "true", "xyz"], [null, "b", "false", "q"]])],
  ];
  const d = fake(rules);
  const r = await d.sql("SELECT 1");
  assert.equal(r.warehouse.id, "w-run");
  assert.equal(r.warehouse.source, "first running warehouse");
  assert.deepEqual(r.rows[0], { n: 3, s: "a", ok: true, api_token: "***" });
  assert.equal(r.rows[1].n, null);
  const post = d.calls.find((x) => x.startsWith("api post /api/2.0/sql/statements"));
  assert.match(post, /"warehouse_id":"w-run"/);
  await assert.rejects(() => d.sql("DROP TABLE a.b.c"), /not in this ask/);
  assert.equal(d.calls.filter((x) => x.startsWith("api post")).length, 1);
  const a = fake(rules, { act: true });
  const w = await a.sql("OPTIMIZE a.b.c");
  assert.equal(w.state, "SUCCEEDED");
});

test("sql(): the configured warehouse wins; none anywhere is an error; failures are reported", async () => {
  const d = fake([[/^warehouses list/, [{ id: "w1", name: "x", state: "RUNNING" }]], [/statements/, { statement_id: "s1", status: { state: "FAILED", error: { error_code: "PARSE_SYNTAX_ERROR", message: "bad syntax near x" } } }]], { warehouseId: "w9" });
  const r = await d.sql("SELECT oops");
  assert.equal(r.warehouse.id, "w9");
  assert.equal(r.warehouse.source, "DATABRICKS_WAREHOUSE_ID");
  assert.equal(r.state, "FAILED");
  assert.equal(r.error.code, "PARSE_SYNTAX_ERROR");
  const none = fake([[/^warehouses list/, []]]);
  await assert.rejects(() => none.sql("SELECT 1"), /no SQL warehouse/);
});

test("sql(): a read that does not finish is cancelled; a change is left running", async () => {
  const rules = [
    [/^warehouses list/, [{ id: "w1", name: "x", state: "RUNNING" }]],
    [/^api post \/api\/2\.0\/sql\/statements\/s1\/cancel/, {}],
    [/^api (post|get) \/api\/2\.0\/sql\/statements/, { statement_id: "s1", status: { state: "RUNNING" } }],
  ];
  const d = fake(rules);
  const r = await d.sql("SELECT 1", { maxWaitMs: 5, pollMs: 1 });
  assert.equal(r.timedOut, true);
  assert.ok(d.calls.some((x) => x.includes("/s1/cancel")));
  const a = fake(rules, { act: true });
  const w = await a.sql("OPTIMIZE a.b.c", { maxWaitMs: 5, pollMs: 1 });
  assert.equal(w.timedOut, true);
  assert.ok(!a.calls.some((x) => x.includes("/cancel")));
});

test("sql(): further chunks are fetched", async () => {
  const d = fake(
    [
      [/^warehouses list/, [{ id: "w1", name: "x", state: "RUNNING" }]],
      [/chunks\/1/, { data_array: [["3"]] }],
      [/^api post/, statement([["n", "INT"]], [["1"], ["2"]], { result: { data_array: [["1"], ["2"]], next_chunk_internal_link: "/api/2.0/sql/statements/s/result/chunks/1" } })],
    ],
  );
  const r = await d.sql("SELECT n FROM t");
  assert.deepEqual(r.rows.map((x) => x.n), [1, 2, 3]);
});
