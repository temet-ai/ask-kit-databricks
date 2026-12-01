import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseYaml } from "../lib/yaml.mjs";
import { readBundle } from "../lib/bundle.mjs";
import { fake, runScript } from "./fake.mjs";

test("yaml: maps, lists, scalars, flow, block scalars, comments", () => {
  const y = parseYaml(`
# top
a: 1
b: "x # not a comment"   # a comment
c: [one, "two three", 3]
d: {k: v, n: 2}
e:
  - k: |
      line1
      line2
    j: true
  - plain
  - - nested
f:
- same
- indent
g: >
  folded
  text
h: ~
i: 'it''s'
`);
  assert.deepEqual(y.a, 1);
  assert.equal(y.b, "x # not a comment");
  assert.deepEqual(y.c, ["one", "two three", 3]);
  assert.deepEqual(y.d, { k: "v", n: 2 });
  assert.deepEqual(y.e[0], { k: "line1\nline2", j: true });
  assert.equal(y.e[1], "plain");
  assert.deepEqual(y.e[2], ["nested"]);
  assert.deepEqual(y.f, ["same", "indent"]);
  assert.equal(y.g, "folded text");
  assert.equal(y.h, null);
  assert.equal(y.i, "it's");
});

function sample() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "dbx-bundle-"));
  fs.mkdirSync(path.join(d, "resources"));
  fs.writeFileSync(path.join(d, "databricks.yml"), `
bundle:
  name: acme_etl
include:
  - resources/*.yml
variables:
  catalog:
    description: the catalog
    default: acme_dev
  region: {default: eu}
workspace:
  host: https://dev.example.com
targets:
  dev:
    mode: development
    default: true
  test:
    workspace:
      host: https://test.example.com
      root_path: /Shared/.bundle/\${bundle.name}/\${bundle.target}
    variables:
      catalog: acme_test
  prod:
    mode: production
    workspace:
      host: https://prod.example.com
      root_path: /Shared/prod/\${bundle.name}
      artifact_path: dbfs:/artifacts/\${var.region}
    variables:
      catalog: acme_prod
    run_as:
      service_principal_name: 00000000-0000-0000-0000-000000000000
    resources:
      jobs:
        prod_only:
          name: prod-only
`);
  fs.writeFileSync(path.join(d, "resources", "jobs.yml"), `
resources:
  jobs:
    load:
      name: load-\${bundle.target}-\${var.catalog}
      owner: \${workspace.current_user.userName}
  pipelines:
    silver:
      name: silver
`);
  return d;
}

test("bundle: default target, host, default paths, resources, variables", () => {
  const b = readBundle(sample());
  assert.equal(b.source, "files");
  assert.match(b.note, /not from a workspace/);
  assert.equal(b.bundle.target, "dev");
  assert.equal(b.bundle.mode, "development");
  assert.equal(b.workspace.host, "https://dev.example.com");
  assert.equal(b.workspace.root_path, "~/.bundle/acme_etl/dev");
  assert.equal(b.workspace.rootPathIsDefault, true);
  assert.equal(b.workspace.file_path, "~/.bundle/acme_etl/dev/files");
  assert.equal(b.workspace.artifact_path, "~/.bundle/acme_etl/dev/artifacts");
  assert.equal(b.workspace.state_path, "~/.bundle/acme_etl/dev/state");
  assert.deepEqual(b.resources.jobs, [{ key: "load", name: "load-dev-acme_dev" }]);
  assert.deepEqual(b.resources.pipelines, [{ key: "silver", name: "silver" }]);
  assert.deepEqual(b.variables.map((v) => [v.name, v.value, v.from]), [["catalog", "acme_dev", "default"], ["region", "eu", "default"]]);
  assert.deepEqual(b.includes, ["resources/jobs.yml"]);
  assert.ok(b.modeEffects.effects.length >= 3);
  assert.deepEqual(b.targets.map((t) => [t.name, t.default]), [["dev", true], ["test", false], ["prod", false]]);
});

test("bundle: a named target overrides host, paths, variables and adds resources", () => {
  const d = sample();
  const t = readBundle(d, { target: "test" });
  assert.equal(t.workspace.host, "https://test.example.com");
  assert.equal(t.workspace.root_path, "/Shared/.bundle/acme_etl/test");
  assert.equal(t.workspace.state_path, "/Shared/.bundle/acme_etl/test/state");
  assert.equal(t.variables[0].value, "acme_test");
  assert.equal(t.variables[0].from, "target test");
  const p = readBundle(d, { target: "prod" });
  assert.equal(p.workspace.root_path, "/Shared/prod/acme_etl");
  assert.equal(p.workspace.artifact_path, "dbfs:/artifacts/eu");
  assert.equal(p.workspace.file_path, "/Shared/prod/acme_etl/files");
  assert.deepEqual(p.resources.jobs.map((j) => j.key).sort(), ["load", "prod_only"]);
  assert.equal(p.resources.jobs.find((j) => j.key === "load").name, "load-prod-acme_prod");
  assert.equal(p.runAs.service_principal_name, "00000000-0000-0000-0000-000000000000");
  assert.deepEqual(readBundle(d, { target: "prod", vars: { catalog: "x" } }).variables[0].from, "--var");
  assert.throws(() => readBundle(d, { target: "nope" }), /no target "nope".*dev, test, prod/);
});

test("bundle: no databricks.yml is an error naming the folder", () => {
  assert.throws(() => readBundle(fs.mkdtempSync(path.join(os.tmpdir(), "dbx-empty-"))), /no databricks\.yml/);
});

test("bundle-info script: without a login it answers from the files and says so", async () => {
  const d = sample();
  const databricks = fake([[/^auth profiles/, { code: 1, out: "", err: "Error: cannot parse config file: no configuration file found at ~/.databrickscfg" }], [/^bundle validate/, { code: 1, out: "", err: "Error: default auth: cannot configure default credentials, please check x" }]], { workdir: d });
  const r = await runScript("bundle-info", databricks, { target: "test" });
  assert.equal(r.source, "files");
  assert.match(r.note, /not from a workspace/);
  assert.match(r.validateError, /no login/);
  assert.equal(r.workspace.host, "https://test.example.com");
});

test("bundle-info script: with a login it uses validate and summary", async () => {
  const d = sample();
  const databricks = fake(
    [
      [/^bundle validate .*-t prod/, { bundle: { name: "acme_etl", target: "prod", mode: "production" }, workspace: { host: "https://prod.example.com", root_path: "/Shared/prod/acme_etl", file_path: "/Shared/prod/acme_etl/files", artifact_path: "/Shared/prod/acme_etl/artifacts", state_path: "/Shared/prod/acme_etl/state", current_user: { userName: "sp-1" } }, resources: { jobs: { load: { name: "load-prod" } } }, variables: { catalog: { value: "acme_prod" } } }],
      [/^bundle summary/, { resources: { jobs: { load: { id: "123", url: "https://prod.example.com/jobs/123" } } } }],
    ],
    { workdir: d },
  );
  const r = await runScript("bundle-info", databricks, { target: "prod" });
  assert.equal(r.source, "workspace");
  assert.equal(r.workspace.root_path, "/Shared/prod/acme_etl");
  assert.deepEqual(r.deployed.jobs, [{ key: "load", id: "123", url: "https://prod.example.com/jobs/123" }]);
  assert.equal(r.files.source, "files");
  assert.ok(databricks.calls.every((c) => !/deploy|destroy|run /.test(c)));
});
