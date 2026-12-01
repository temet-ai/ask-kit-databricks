import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, makeDatabricks } from "../databricks.mjs";

// Split on spaces, but keep a `--json {...}` body (it may hold spaces) as one argument.
const words = (s) => {
  const m = s.match(/^(.*?--json )(\{.*\})(.*)$/);
  return m ? [...words(m[1].trim()), m[2], ...words(m[3].trim())] : s.split(/\s+/).filter(Boolean);
};
const c = (s) => classify(words(s));

const READS = [
  "--version",
  "version",
  "auth describe -o json",
  "auth profiles",
  "current-user me",
  "catalogs list",
  "catalogs get main",
  "schemas list main",
  "tables list main sales --omit-columns",
  "tables get main.sales.orders",
  "tables exists main.sales.orders",
  "grants get table main.sales.orders",
  "grants get-effective table main.sales.orders --principal admins",
  "entity-tag-assignments list tables main.sales.orders",
  "jobs list",
  "jobs list-runs --completed-only --limit 20",
  "jobs get 123",
  "jobs get-run 456",
  "jobs get-run-output 456",
  "jobs export-run 456",
  "jobs get-permissions 123",
  "pipelines list-pipelines",
  "pipelines get abc",
  "pipelines list-pipeline-events abc",
  "warehouses list",
  "warehouses get w1",
  "warehouses get-workspace-warehouse-config",
  "clusters list",
  "clusters spark-versions",
  "clusters events c1",
  "groups list --filter displayName eq x",
  "groups get 12",
  "account groups list",
  "account groups get 12",
  "account workspaces list",
  "account billable-usage download --start-month 2026-01 --end-month 2026-02",
  "users list",
  "service-principals list",
  "permissions get jobs 123",
  "apps list",
  "apps get my-app",
  "apps logs my-app --tail-lines 50",
  "fs ls dbfs:/",
  "fs cat dbfs:/tmp/x",
  "workspace list /Users",
  "workspace get-status /Users/x",
  "workspace export /Users/x/nb --format SOURCE",
  "repos list",
  "secrets list-scopes",
  "secrets list-secrets scope1",
  "serving-endpoints list",
  "vector-search-indexes query-index ix --json {}",
  "bundle validate -t dev -o json",
  "bundle summary -t prod",
  "bundle schema",
  "bundle plan -t dev",
  "bundle deployment summary",
  "settings default-namespace get",
  "account settings csp-enablement-account get",
  "query-history list",
  "metastores summary",
  "metastores current",
  "lakewatch get-rule r1",
  "api get /api/2.0/sql/warehouses",
  "api get /api/2.0/preview/scim/v2/Groups",
  `api post /api/2.0/sql/statements --json {"statement":"SELECT 1","warehouse_id":"w"}`,
  `api post /api/2.0/sql/statements --json {"statement":"show grants on table a.b.c","warehouse_id":"w"}`,
  `api post /api/2.0/sql/statements --json {"statement":"WITH x AS (SELECT 1) SELECT * FROM x","warehouse_id":"w"}`,
  "--profile dev jobs list",
  "-p dev -o json jobs list",
  "jobs --help",
];
const ACTS = [
  "jobs create --json {}",
  "jobs update --json {}",
  "jobs reset --json {}",
  "jobs delete 123",
  "jobs run-now 123",
  "jobs submit --json {}",
  "jobs cancel-run 456",
  "jobs cancel-all-runs 123",
  "jobs repair-run 456 --json {}",
  "jobs delete-run 456",
  "jobs set-permissions 123 --json {}",
  "jobs update-permissions 123 --json {}",
  "pipelines create --json {}",
  "pipelines start-update abc",
  "pipelines stop abc",
  "pipelines delete abc",
  "warehouses create --name x",
  "warehouses start w1",
  "warehouses stop w1",
  "warehouses edit w1 --name y",
  "warehouses delete w1",
  "clusters start c1",
  "clusters restart c1",
  "clusters resize c1 --num-workers 2",
  "clusters delete c1",
  "clusters permanent-delete c1",
  "catalogs create x",
  "catalogs update x --comment c",
  "catalogs delete x",
  "schemas create s main",
  "tables delete main.a.b",
  "grants update table main.a.b --json {}",
  "permissions set jobs 1 --json {}",
  "permissions update jobs 1 --json {}",
  "groups create --display-name g",
  "groups patch 1 --json {}",
  "groups delete 1",
  "account groups create --display-name g",
  "account groups delete 1",
  "users create --user-name a@b.c",
  "service-principals delete 1",
  "workspace import /x --file a.py",
  "workspace import-dir ./a /x",
  "workspace mkdirs /x",
  "workspace delete /x",
  "workspace export /x --file out.py",
  "workspace export-dir /x ./out",
  "fs cp a dbfs:/b",
  "fs mv dbfs:/a dbfs:/b",
  "fs rm dbfs:/a",
  "fs mkdir dbfs:/a",
  "sync . /Workspace/x",
  "bundle deploy -t dev",
  "bundle destroy -t dev",
  "bundle run my_job",
  "bundle generate job --existing-job-id 1",
  "bundle init default-python",
  "bundle sync",
  "bundle deployment bind my_job 123",
  "bundle deployment unbind my_job",
  "apps create x",
  "apps deploy x",
  "apps start x",
  "apps stop x",
  "apps delete x",
  "secrets create-scope s",
  "secrets put-secret s k",
  "secrets delete-secret s k",
  "repos create --url u",
  "repos update 1 --branch b",
  "git-credentials create --json {}",
  "serving-endpoints query ep --json {}",
  "serving-endpoints delete ep",
  "genie start-conversation sp --content x",
  "tokens create",
  "tokens delete t",
  "token-management create-obo-token --json {}",
  "service-principal-secrets-proxy create 1",
  "settings default-namespace update --json {}",
  "settings default-namespace delete",
  "workspace-conf set-status --json {}",
  "api post /api/2.0/jobs/run-now --json {}",
  "api put /api/2.0/x --json {}",
  "api patch /api/2.0/x --json {}",
  "api delete /api/2.0/x",
  "api post /api/2.0/sql/warehouses/w1/start",
  `api post /api/2.0/sql/statements --json {"statement":"DROP TABLE a.b.c","warehouse_id":"w"}`,
  `api post /api/2.0/sql/statements --json {"statement":"SELECT 1; DELETE FROM a.b.c","warehouse_id":"w"}`,
  `api post /api/2.0/sql/statements --json {"statement":"INSERT INTO a.b.c VALUES (1)","warehouse_id":"w"}`,
  `api post /api/2.0/sql/statements --json {"statement":"GRANT SELECT ON TABLE a.b.c TO g","warehouse_id":"w"}`,
  "api post /api/2.0/sql/statements --json @body.json",
  "api post /api/2.0/sql/statements/abc/cancel",
  "auth logout",
  "auth switch",
  "labs install x",
  "aitools install",
  "unknown-group do-something",
  "jobs frobnicate 1",
];
const DENIES = [
  ["auth login --host https://x", /sign/i],
  ["auth token", /credential/],
  ["auth env", /credential/],
  ["auth docker", /credential/],
  ["configure", /human/],
  ["configure --token", /human/],
  ["secrets get-secret s k", /credential/],
  ["secrets-uc get-secret a.b.c", /credential/],
  ["temporary-table-credentials generate-temporary-table-credentials --json {}", /credential/],
  ["credentials generate-temporary-service-credential --json {}", /credential/],
  ["recipient-activation retrieve-token abc", /credential/],
  ["postgres generate-database-credential --json {}", /credential/],
  ["psql my-instance", /interactive/],
  ["sync --watch . /x", /never ends/],
  ["bundle sync --watch", /never ends/],
  ["bundle generate dashboard --resource d --watch", /never ends/],
  ["apps logs my-app --follow", /never ends/],
  ["apps logs my-app -f", /never ends/],
  ["air run --watch", /never ends/],
  ["bundle open my_job", /browser/],
  ["apps run-local", /stopped/],
  ["jobs list --debug", /headers/],
  ["api get /api/2.0/secrets/get", /credentials/],
  ["api post /api/2.0/token/create --json {}", /credentials/],
  ["api get /api/2.0/accounts/x/oauth2/service-principals/1/secrets/2", /credentials/],
  ["api get /api/2.0/jobs/list -H Authorization:x", /headers/],
];

test("reads need no act", () => {
  for (const s of READS) assert.equal(c(s), false, `should read: ${s}`);
});
test("changes are classified as changes", () => {
  for (const s of ACTS) assert.equal(c(s), true, `should change: ${s}`);
});
test("refusals throw whatever act is", () => {
  for (const [s, why] of DENIES) {
    assert.throws(() => c(s), why, `should refuse: ${s}`);
    const d = makeDatabricks({ act: true, executor: async () => ({ code: 0, out: "{}", err: "" }) });
    assert.throws(() => d.plan(words(s)), /not allowed/, `act does not allow: ${s}`);
  }
});

test("every change is refused without act, with the 'not in this ask' message, and allowed with it", () => {
  const no = makeDatabricks({ act: false, executor: async () => assert.fail("must not run") });
  const yes = makeDatabricks({ act: true, executor: async () => ({ code: 0, out: "{}", err: "" }) });
  for (const s of ACTS) {
    const a = words(s);
    assert.throws(() => no.plan(a), /not in this ask/, s);
    assert.equal(yes.plan(a).changing, true, s);
  }
});

test("plan: profile, --no-wait, --auto-approve", () => {
  const d = makeDatabricks({ act: true, profile: "dev", executor: async () => ({ code: 0, out: "", err: "" }) });
  assert.deepEqual(d.plan(["jobs", "list"]).args, ["jobs", "list", "--profile", "dev"]);
  assert.deepEqual(d.plan(["jobs", "list", "-p", "other"]).args, ["jobs", "list", "-p", "other"]);
  assert.ok(d.plan(["jobs", "run-now", "1"]).args.includes("--no-wait"));
  assert.ok(d.plan(["warehouses", "start", "w"]).args.includes("--no-wait"));
  assert.ok(d.plan(["bundle", "run", "j"]).args.includes("--no-wait"));
  assert.ok(d.plan(["clusters", "start", "c"]).args.includes("--no-wait"));
  assert.ok(d.plan(["bundle", "destroy"]).args.includes("--auto-approve"));
  assert.ok(!d.plan(["bundle", "deploy"]).args.includes("--auto-approve"));
  assert.ok(!d.plan(["version"]).args.includes("--profile"));
  assert.ok(!d.plan(["jobs", "get", "1"]).args.includes("--no-wait"));
  const n = makeDatabricks({ executor: async () => ({ code: 0, out: "", err: "" }) });
  assert.deepEqual(n.plan(["jobs", "list"]).args, ["jobs", "list"]);
});
