# Recipe: databricks kit

## What it answers

A Databricks workspace or account, through the Databricks CLI: which workspace and profile is in
use and who the caller is, Unity Catalog (catalogs, schemas, tables, columns, owner, tags, dates,
grants), jobs and why runs failed, SQL warehouses and SQL statements, what a bundle deploys to a
target and where, groups and their members, apps, files, permissions, and spend from
`system.billing`. It changes things when asked: run or cancel jobs, start or stop warehouses,
deploy or destroy bundles, create, delete, grant, import, copy, write SQL.

## What it needs

- `databricks` (CLI v1.x) on PATH, signed in by the human (`databricks auth login`). The kit never
  signs in and says so when there is no login.
- Node 20+. No other dependencies, no build step.
- A SQL warehouse for SQL-backed answers (`DATABRICKS_WAREHOUSE_ID`, else the first running one).

## What it reads and runs

- Runs `databricks` (no shell, stdin closed, a timeout on every call) through `databricks.mjs`.
  `--profile` is added from `DATABRICKS_CONFIG_PROFILE`; commands that wait for a run get
  `--no-wait`; `bundle destroy` gets `--auto-approve`.
- Classifies every call as a read or a change by verb (`list`, `get*`, `describe`, `summary`,
  `export` to stdout, `fs ls|cat`, `api get`, `bundle validate|summary|schema|plan`, `auth
  describe|profiles` read; everything else changes). `api post` to the statement API is a read when
  the SQL is (SELECT, SHOW, DESCRIBE, EXPLAIN, VALUES, WITH ... SELECT, every statement of a
  multi-statement string). A change needs `act`.
- Refuses credential output (`auth token|env|docker`, `get|retrieve|generate-*token|credential|secret*`
  verbs, token and secret API paths), what needs a person (`auth login`, `configure`, `psql`,
  `bundle open`) and what never ends (`--watch`, `--follow`, `apps run-local`).
- Masks token shapes, auth headers, URL passwords and values of secret-named keys; turns the CLI's
  login errors into one message that tells the human to run `databricks auth login`.
- Reads `databricks.yml` and its `include` globs itself (a small YAML reader in `lib/yaml.mjs`,
  merge and interpolation in `lib/bundle.mjs`) when there is no workspace login.

## Rebuild it from an empty folder

`ask-kit.toml` with one `module` source named `databricks`, settings `DATABRICKS_CONFIG_PROFILE`,
`DATABRICKS_WAREHOUSE_ID` and `WORKDIR` (detected by `pwd`), `acts` as prose lists, `reads` as the
read commands agents type by hand. The module exports `make({settings, push, cwd, act})` returning
`run(...args)`, `json(...args)` (adds `-o json`, parses, throws the login message), `api(method,
path, {query, body, account})`, `sql(statement, {warehouse, catalog, schema, rowLimit})` (statement
execution API: post with `wait_timeout`, poll, fetch chunks, type numbers and booleans, cancel a
read that is not done), `warehouse()` (configured id, else first running, else first),
`localBundle(dir, {target, vars})`, `inDir(dir)` and `plan(args)`. The executor is injectable.
Describe it exactly in `api.d.ts`.

Scripts: `workspace`, `table-info`, `access`, `job-failures`, `bundle-info`, `spend` (each in
`scripts/` with `meta`: purpose, params, returns, example). The spend script joins
`system.billing.usage` to `system.billing.list_prices` on SKU, cloud and the price's validity
window, and sums `usage_quantity * pricing.default` by product, SKU, workspace and day.

## Bench

`bench/questions.json`: nine questions of the kinds agents answer by hand, written as "in
Databricks" with patterns that check shape (and accept a clear no-login answer), plus two script
runs.
