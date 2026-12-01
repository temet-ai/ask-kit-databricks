interface DatabricksResult { code: number; out: string; err: string; timedOut?: boolean; loginProblem?: string }

interface SqlResult {
  warehouse: { id: string; name: string | null; state: string | null; size: string | null; source: string; note?: string };
  statementId: string;
  state: string;                                  // SUCCEEDED, FAILED, CANCELED, PENDING, RUNNING
  columns: { name: string; type: string }[];
  rows: Record<string, string | number | boolean | null>[]; // numbers and booleans are typed; cells in columns named token, secret or password are "***"
  rowCount: number;
  truncated: boolean;
  ms: number;
  error?: { code: string | null; message: string };
  timedOut?: boolean;
  note?: string;
}

declare const databricks: {
  profile: string | null;  // DATABRICKS_CONFIG_PROFILE; null means the CLI's own default
  workdir: string;         // the bundle folder (WORKDIR)
  act: boolean;            // true when this ask may change things

  // Any databricks command, no shell: pass each argument separately. --profile is added when a profile is set.
  // Reads: run("jobs", "list"), run("tables", "get", "main.sales.orders"), run("grants", "get-effective", "table", "main.sales.orders"),
  //   run("account", "groups", "list"), run("bundle", "validate", "-t", "dev"), run("fs", "ls", "dbfs:/"), run("api", "get", "/api/2.0/sql/warehouses").
  // Never throws on a non-zero exit (a login problem is in `loginProblem`). It throws for:
  //  - a call that changes something (create, update, delete, start, stop, run-now, submit, cancel-run, repair-run, deploy, destroy, grants update,
  //    set-permissions, workspace import, fs cp/mv/rm, sync, `api post/put/patch/delete` except read SQL, SQL that is not a read, ...) when databricks.act is false;
  //  - what prints a credential: `auth token`, `auth env`, `secrets get-secret`, `generate-temporary-*-credentials`, token and secret API endpoints;
  //  - what never ends or waits for a person: --watch, --follow, `auth login`, `configure`, `psql`, `bundle open`, `apps run-local`.
  // Commands that would wait for a run (jobs run-now, warehouses start, clusters start, bundle run, ...) get --no-wait; `bundle destroy` gets --auto-approve.
  // Token shapes (dapi..., dose..., JWTs, Bearer headers), URL passwords and values of keys named token, secret or password are masked in all output.
  run(...args: string[]): Promise<DatabricksResult>;

  // As run, with `-o json` added, parsed. Throws the CLI's error, or the login message ("no login: the human runs `databricks auth login ...`").
  // List commands return an array (the CLI pages for you); SCIM lists (groups, users) return {Resources:[...]} or an array depending on the command: handle both.
  json(...args: string[]): Promise<any>;

  // The REST API: api("GET", "/api/2.0/sql/warehouses"), api("GET", path, {query}), api("POST", path, {body}) (a change unless it is a read statement), {account: true} for account-level paths.
  api(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, o?: { query?: Record<string, unknown>; body?: unknown; account?: boolean }): Promise<any>;

  // Run one SQL statement through the statement execution API on a SQL warehouse (DATABRICKS_WAREHOUSE_ID, else the first running one: `warehouse` in the result says which and why).
  // SELECT, SHOW, DESCRIBE, EXPLAIN, VALUES and WITH ... SELECT run freely; anything else needs databricks.act. Waits up to maxWaitMs (default 180000) and cancels a read that is not done.
  // rowLimit default 1000. Statements run on a warehouse: a stopped one starts, which costs money and takes minutes.
  sql(statement: string, o?: { warehouse?: string; catalog?: string; schema?: string; rowLimit?: number; maxWaitMs?: number }): Promise<SqlResult>;

  // The warehouse sql() would use: {id, name, state, size, source, note?}. Throws when the workspace has none.
  warehouse(): Promise<{ id: string; name: string | null; state: string | null; size: string | null; source: string; note?: string }>;

  // A bundle read from its files, with no workspace call: databricks.yml and its `include` globs, the target merged over the top level, ${var.x}, ${bundle.name} and ${bundle.target} filled in.
  // {source:"files", bundle:{name,target,mode}, workspace:{host,root_path,file_path,artifact_path,state_path}, variables, resources:{kind:[{key,name}]}, targets, includes, unresolved}.
  // dir defaults to WORKDIR; o.target picks the target; o.vars gives --var values.
  localBundle(dir?: string, o?: { target?: string; vars?: Record<string, unknown> }): any;

  // The same object working in another folder (a bundle's): databricks.inDir("/path/to/bundle").json("bundle", "validate", "-t", "dev")
  inDir(dir: string): typeof databricks;

  // The argument list the CLI would run for these arguments (after the act check, --profile and --no-wait), without running it.
  plan(args: string[]): { args: string[]; changing: boolean };
};
