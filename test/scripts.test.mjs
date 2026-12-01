import { test } from "node:test";
import assert from "node:assert/strict";
import { fake, runScript, statement } from "./fake.mjs";

const NO_LOGIN = { code: 1, out: "", err: "Error: default auth: cannot configure default credentials, please check x" };

test("workspace: profiles, identity, warehouses", async () => {
  const d = fake([
    [/^auth profiles/, { profiles: [{ name: "dev", host: "https://dev.example.com", cloud: "aws", auth_type: "databricks-cli", valid: true }, { name: "prod", host: "https://prod.example.com", cloud: "aws", valid: false }] }],
    [/^auth describe/, { status: "success", details: { host: "https://dev.example.com", auth_type: "databricks-cli", username: "ann@example.com", workspace_id: "1234", configuration: { profile: { value: "dev" } } } }],
    [/^current-user me/, { id: "7", userName: "ann@example.com", displayName: "Ann Acme", active: true, groups: [{ display: "admins" }, { display: "data-eng" }] }],
    [/^warehouses list/, [{ id: "w1", name: "wh-small", state: "RUNNING", cluster_size: "Small", warehouse_type: "PRO", enable_serverless_compute: true, min_num_clusters: 1, max_num_clusters: 2, auto_stop_mins: 10, num_clusters: 1, creator_name: "ann@example.com" }, { id: "w2", name: "wh-big", state: "STOPPED", cluster_size: "Large" }]],
  ]);
  const r = await runScript("workspace", d);
  assert.deepEqual(r.profiles.map((p) => [p.name, p.valid]), [["dev", true], ["prod", false]]);
  assert.equal(r.inUse.host, "https://dev.example.com");
  assert.equal(r.inUse.profile, "dev");
  assert.equal(r.identity.user, "ann@example.com");
  assert.deepEqual(r.identity.groups, ["admins", "data-eng"]);
  assert.equal(r.runningWarehouses, 1);
  assert.equal(r.warehouses[0].serverless, true);
  assert.equal(r.warehouses[1].size, "Large");
  assert.deepEqual(r.errors, {});
});

test("workspace: no login is reported per part, not thrown", async () => {
  const d = fake([[/^auth profiles/, { code: 1, out: "", err: "Error: cannot parse config file: no configuration file found at ~/.databrickscfg" }], [/^auth describe/, { status: "error", error: {}, details: { auth_type: "", configuration: { profile: { value: "default" } } } }], [/^current-user/, NO_LOGIN], [/^warehouses list/, NO_LOGIN]]);
  const r = await runScript("workspace", d);
  assert.match(r.errors.profiles, /no login/);
  assert.match(r.errors.identity, /no login: the human runs `databricks auth login --host/);
  assert.match(r.errors.warehouses, /no login/);
  assert.equal(r.inUse.profile, "default");
  assert.equal(r.runningWarehouses, 0);
  const only = await runScript("workspace", d, { what: "warehouses" });
  assert.deepEqual(Object.keys(only.errors), ["warehouses"]);
});

test("table-info: each level", async () => {
  const d = fake([
    [/^catalogs list/, [{ name: "main", owner: "admins", created_at: 1767225600000 }, { name: "acme_dev", catalog_type: "MANAGED_CATALOG" }]],
    [/^schemas list main/, [{ name: "sales", owner: "ann@example.com", comment: "sales data" }]],
    [/^tables list main sales/, [{ name: "orders", table_type: "MANAGED", data_source_format: "DELTA", owner: "ann@example.com" }]],
    [/^tables get main\.sales\.orders/, { full_name: "main.sales.orders", table_type: "MANAGED", data_source_format: "DELTA", owner: "ann@example.com", comment: "raw orders", created_at: 1767225600000, created_by: "ann@example.com", updated_at: 1767312000000, updated_by: "bob@example.com", columns: [{ position: 0, name: "id", type_text: "bigint", nullable: false, comment: "key" }, { position: 1, name: "amount", type_text: "decimal(10,2)", nullable: true }], properties: { "delta.minReaderVersion": "1" } }],
    [/^entity-tag-assignments list tables main\.sales\.orders/, [{ entity_name: "main.sales.orders", tag_key: "pii", tag_value: "no" }]],
    [/^api post \/api\/2\.0\/sql\/statements/, statement([["format", "STRING"], ["numFiles", "LONG"], ["sizeInBytes", "LONG"]], [["delta", "4", "2048"]])],
    [/^warehouses list/, [{ id: "w1", name: "x", state: "RUNNING" }]],
  ]);
  const c = await runScript("table-info", d);
  assert.equal(c.level, "catalogs");
  assert.equal(c.count, 2);
  assert.equal(c.items[0].created, "2026-01-01T00:00:00.000Z");
  assert.equal((await runScript("table-info", d, { name: "main" })).items[0].name, "sales");
  assert.equal((await runScript("table-info", d, { name: "main.sales" })).items[0].format, "DELTA");
  const t = await runScript("table-info", d, { name: "main.sales.orders", detail: true });
  assert.equal(t.table.owner, "ann@example.com");
  assert.equal(t.table.updatedBy, "bob@example.com");
  assert.deepEqual(t.table.columns.map((x) => [x.name, x.type]), [["id", "bigint"], ["amount", "decimal(10,2)"]]);
  assert.deepEqual(t.table.tags, [{ key: "pii", value: "no" }]);
  assert.equal(t.table.detail.numFiles, 4);
  assert.equal(t.warehouse.id, "w1");
  const split = await runScript("table-info", d, { catalog: "main", schema: "sales", table: "orders" });
  assert.equal(split.table.fullName, "main.sales.orders");
});

test("table-info: tags failing does not fail the table", async () => {
  const d = fake([[/^tables get/, { full_name: "a.b.c", columns: [] }], [/^entity-tag/, { code: 1, out: "", err: "Error: PERMISSION_DENIED" }]]);
  const t = await runScript("table-info", d, { name: "a.b.c" });
  assert.match(t.errors.tags, /PERMISSION_DENIED/);
});

test("access: grants on a table, readers, and group members", async () => {
  const d = fake([
    [/^tables get main\.sales\.orders/, { owner: "ann@example.com" }],
    [/^grants get-effective table main\.sales\.orders/, { privilege_assignments: [{ principal: "analysts", privileges: [{ privilege: "SELECT", inherited_from_name: "main", inherited_from_type: "CATALOG" }] }, { principal: "etl", privileges: [{ privilege: "MODIFY" }] }, { principal: "admins", privileges: [{ privilege: "ALL_PRIVILEGES" }] }] }],
    [/^groups list --filter displayName eq "analysts"/, { Resources: [{ id: "5", displayName: "analysts" }] }],
    [/^groups list --filter displayName eq "admins"/, [{ id: "6", displayName: "admins" }]],
    [/^groups get 5/, { id: "5", displayName: "analysts", externalId: "idp-1", members: [{ display: "bob@example.com", value: "9", $ref: "Users/9" }, { display: "etl-sp", value: "10", $ref: "ServicePrincipals/10" }, { display: "sub", value: "11", $ref: "Groups/11" }] }],
    [/^groups get 6/, { id: "6", displayName: "admins", members: [] }],
    [/^groups list --filter displayName eq "etl"/, { Resources: [] }],
  ]);
  const r = await runScript("access", d, { name: "main.sales.orders", expand: true });
  assert.deepEqual(r.readers, ["analysts", "admins"]);
  assert.equal(r.grants[0].privileges[0].inheritedFrom, "CATALOG main");
  assert.match(r.ownerNote, /ann@example\.com/);
  assert.deepEqual(r.members.analysts.map((m) => m.type), ["user", "service principal", "group"]);
});

test("access: group members, group list, account scope, principal grants", async () => {
  const d = fake([
    [/^account groups list --filter displayName eq "ops"/, { Resources: [{ id: "1" }] }],
    [/^account groups get 1/, { id: "1", displayName: "ops", externalId: "scim-9", members: [{ display: "cy@example.com", value: "3", $ref: "Users/3" }], groups: [{ display: "everyone" }] }],
    [/^groups list$|^groups list -o json$/, { Resources: [{ id: "1", displayName: "ops", externalId: "x" }, { id: "2", displayName: "dev" }] }],
    [/^warehouses list/, [{ id: "w1", name: "x", state: "RUNNING" }]],
    [/^api post \/api\/2\.0\/sql\/statements/, (args) => {
      const body = JSON.parse(args[args.indexOf("--json") + 1]);
      assert.match(body.statement, /grantee = 'it''s a group'/);
      return statement([["level", "STRING"], ["object", "STRING"], ["privilege_type", "STRING"], ["is_grantable", "STRING"], ["inherited_from", "STRING"]], [["table", "main.sales.orders", "SELECT", "NO", "NONE"], ["catalog", "main", "USE_CATALOG", "NO", "NONE"]])();
    }],
  ]);
  const g = await runScript("access", d, { group: "ops", account: true });
  assert.equal(g.group.external, "scim-9");
  assert.deepEqual(g.group.members, [{ type: "user", name: "cy@example.com", id: "3" }]);
  assert.deepEqual(g.group.memberOf, ["everyone"]);
  const all = await runScript("access", d);
  assert.equal(all.count, 2);
  assert.equal(all.scope, "workspace");
  const p = await runScript("access", d, { principal: "it's a group" });
  assert.equal(p.principalGrants.rows[0].privilege, "SELECT");
  assert.equal(p.principalGrants.rows[0].inheritedFrom, null);
  const none = await runScript("access", fake([[/groups list/, { Resources: [] }]]), { group: "ghost" });
  assert.match(none.errors.group, /no workspace group named ghost/);
});

test("job-failures: failed runs with the failing task and error", async () => {
  const now = Date.now();
  const d = fake([
    [/^jobs list-runs --completed-only --start-time-from \d+ --limit 500/, [
      { run_id: 11, job_id: 1, run_name: "nightly", start_time: now - 3600_000, end_time: now - 3000_000, state: { life_cycle_state: "TERMINATED", result_state: "FAILED", state_message: "Task load failed" }, run_page_url: "https://x/jobs/1/runs/11" },
      { run_id: 12, job_id: 1, run_name: "nightly", start_time: now - 90000_000, end_time: now - 89000_000, state: { life_cycle_state: "TERMINATED", result_state: "SUCCESS" } },
      { run_id: 13, job_id: 2, run_name: "hourly", start_time: now - 7200_000, end_time: now - 7100_000, state: { life_cycle_state: "INTERNAL_ERROR", state_message: "cluster failed to start" } },
    ]],
    [/^jobs get-run 11/, { tasks: [{ run_id: 111, task_key: "extract", state: { result_state: "SUCCESS" } }, { run_id: 112, task_key: "load", attempt_number: 1, state: { result_state: "FAILED", state_message: "boom" } }] }],
    [/^jobs get-run 13/, { tasks: [] }],
    [/^jobs get-run-output 112/, { error: "AnalysisException: table not found", error_trace: "Traceback...\n" + "x".repeat(900) }],
  ]);
  const r = await runScript("job-failures", d, { days: 2 });
  assert.equal(r.completed, 3);
  assert.equal(r.failed, 2);
  assert.deepEqual(r.byJob.map((j) => [j.jobId, j.failed]), [[1, 1], [2, 1]]);
  assert.equal(r.runs[0].runId, 11);
  assert.equal(r.runs[0].seconds, 600);
  assert.equal(r.runs[0].tasks.length, 1);
  assert.equal(r.runs[0].tasks[0].key, "load");
  assert.equal(r.runs[0].tasks[0].error, "AnalysisException: table not found");
  assert.equal(r.runs[0].tasks[0].trace.length, 600);
  assert.equal(r.runs[1].state, "INTERNAL_ERROR");
});

test("job-failures: a job name is resolved to an id; an unknown name is reported", async () => {
  const d = fake([[/^jobs list --name nightly/, [{ job_id: 77 }]], [/^jobs list-runs .*--job-id 77/, []]]);
  const r = await runScript("job-failures", d, { job: "nightly" });
  assert.equal(r.failed, 0);
  assert.ok(d.calls.some((c) => c.includes("--job-id 77")));
  const n = await runScript("job-failures", fake([[/^jobs list --name/, []]]), { job: "ghost" });
  assert.match(n.errors.job, /no job named ghost/);
});

test("spend: totals by product, sku, workspace and day", async () => {
  const cols = [["day", "DATE"], ["workspace_id", "LONG"], ["product", "STRING"], ["sku_name", "STRING"], ["unit", "STRING"], ["quantity", "DECIMAL"], ["cost", "DECIMAL"], ["unpriced_quantity", "DECIMAL"], ["currency", "STRING"]];
  const d = fake([
    [/^warehouses list/, [{ id: "w1", name: "x", state: "RUNNING" }]],
    [/^api post \/api\/2\.0\/sql\/statements/, (args) => {
      const body = JSON.parse(args[args.indexOf("--json") + 1]);
      assert.match(body.statement, /system\.billing\.usage/);
      assert.match(body.statement, /system\.billing\.list_prices/);
      assert.match(body.statement, /DATE '2026-11-01'/);
      return statement(cols, [
        ["2026-11-02", "1001", "JOBS", "PREMIUM_JOBS_COMPUTE", "DBU", "10", "5.5", "0", "USD"],
        ["2026-11-02", "1001", "SQL", "PREMIUM_SQL_PRO_COMPUTE", "DBU", "20", "14.25", "0", "USD"],
        ["2026-11-03", "1002", "JOBS", "PREMIUM_JOBS_COMPUTE", "DBU", "4", "2.2", "0", "USD"],
        ["2026-11-03", "1002", "SQL", "NEW_SKU", "DBU", "1", null, "1", "USD"],
      ])();
    }],
  ]);
  const r = await runScript("spend", d, { since: "2026-11-01", until: "2026-12-01" });
  assert.equal(r.total, 21.95);
  assert.equal(r.currency, "USD");
  assert.equal(r.unpriced, 1);
  assert.deepEqual(r.byProduct.map((x) => [x.product, x.cost]), [["SQL", 14.25], ["JOBS", 7.7]]);
  assert.equal(r.bySku[0].sku, "PREMIUM_SQL_PRO_COMPUTE");
  assert.deepEqual(r.byWorkspace.map((x) => [x.workspace, x.cost]), [[1001, 19.75], [1002, 2.2]]);
  assert.deepEqual(r.byDay.map((x) => x.day), ["2026-11-02", "2026-11-03"]);
  assert.equal(r.warehouse.id, "w1");
  await assert.rejects(() => runScript("spend", d, { since: "last month" }), /YYYY-MM-DD/);
});

test("spend: a refused query is an error field, and no login is a clear throw", async () => {
  const d = fake([[/^warehouses list/, [{ id: "w1", name: "x", state: "RUNNING" }]], [/^api post/, { statement_id: "s", status: { state: "FAILED", error: { error_code: "INSUFFICIENT_PERMISSIONS", message: "User does not have SELECT on system.billing.usage" } } }]]);
  const r = await runScript("spend", d, { since: "2026-11-01", until: "2026-11-02" });
  assert.match(r.error, /SELECT on system\.billing/);
  await assert.rejects(() => runScript("spend", fake([[/./, NO_LOGIN]]), {}), /no login: the human runs `databricks auth login/);
});

test("every script has meta with purpose, params, returns and example", async () => {
  for (const n of ["workspace", "table-info", "access", "job-failures", "bundle-info", "spend"]) {
    const m = (await import(`../scripts/${n}.mjs`)).meta;
    for (const k of ["purpose", "params", "returns", "example"]) assert.ok(m[k], `${n}.meta.${k}`);
    assert.ok(m.example.includes(`"${n}"`), n);
  }
});

test("scripts only read: no call to a changing command", async () => {
  const d = fake([[/./, []]]);
  for (const n of ["workspace", "table-info", "access", "job-failures", "bundle-info", "spend"]) {
    try {
      await runScript(n, d, n === "access" ? { group: "x" } : {});
    } catch {}
  }
  assert.ok(d.calls.every((c) => !/ (create|update|delete|start|stop|run-now|deploy|destroy)\b/.test(c) && !/^api (put|patch|delete)/.test(c)), d.calls.join("\n"));
});
