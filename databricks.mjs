// A client for Databricks through the `databricks` command: the workspace and account REST APIs
// (Unity Catalog, jobs, pipelines, warehouses and SQL, apps, files, groups, permissions) and bundles.
// It reads and, when the caller asked for a change, acts (create, update, delete, run, deploy, grant):
// whatever the CLI can do with the user's login.
//
// Three checks. A call that changes anything needs `act` (the caller asked for a change); answers go to
// a cloud model, so output never carries a credential (token shapes, Authorization headers and URL
// passwords are masked, values of keys named token, secret or password are replaced, commands whose
// purpose is to print a credential are refused); and what never ends or waits for a person (--watch,
// --follow, sign-in, psql, a browser) is refused, while a run that would be waited for is started with
// --no-wait.
import { execFile } from "node:child_process";
import { readBundle } from "./lib/bundle.mjs";

const deny = (why) => {
  throw new Error(`not allowed: ${why}`);
};
const notInThisAsk = (what) => {
  throw new Error(`not in this ask: ${what} changes things, and the caller did not ask for a change (act: true), so nothing was done. Answer what you can, and say that this needs \`ask\` with act: true. Do not look for another way to do it.`);
};

export const NO_LOGIN = "no login: the human runs `databricks auth login --host <workspace url>` (and `--profile <name>` for a named profile); this kit cannot sign in. Nothing was changed.";
export const LOGIN_EXPIRED = "the login has expired or was refused: the human runs `databricks auth login --host <workspace url>` again. Nothing was changed.";

// ---- classifying a command ----

const VALUE_FLAGS = new Set(["-p", "--profile", "-t", "--target", "-o", "--output", "--var"]);

/** Split an argument list into positional words (before and after the verb) and flags. */
export function parseArgs(a) {
  const pos = [];
  const flags = [];
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === "--") {
      pos.push(...a.slice(i + 1));
      break;
    }
    if (x.startsWith("-") && x.length > 1) {
      flags.push(x);
      if (VALUE_FLAGS.has(x)) i++;
    } else pos.push(x);
  }
  return { pos, flags };
}

const hasFlag = (a, ...names) => a.some((x) => names.some((n) => x === n || x.startsWith(n + "=")));
export const flagValue = (a, ...names) => {
  for (let i = 0; i < a.length; i++) {
    for (const n of names) {
      if (a[i] === n) return a[i + 1];
      if (a[i].startsWith(n + "=")) return a[i].slice(n.length + 1);
    }
  }
  return undefined;
};

// Verbs that only read. Anything not listed needs `act`.
const READ_VERB = /^(list|get|describe|summary|exists|show|status|me|search|events|current|read|validate|plan|schema|version|spark-versions|node-types|logs|build-logs|cluster-status|all-cluster-statuses|ls|cat|stat|head|export|query-index|scan-index|query-next-page|(?:list|get|search|describe|read|check|find|export|query|download)-[a-z0-9-]+)$/;
// Verbs that return a credential. Reading them is refused, whatever the group.
const CREDENTIAL_VERB = /^(?:get|retrieve|generate|fetch|read|export)-.*(?:token|credential|secret)/;
// Groups whose commands sit one level deeper: `settings <name> <verb>`.
const NESTED = new Set(["settings", "labs", "aitools", "cache"]);

// SQL statement endpoint and its SQL, for `api post` and `statement-execution-v2 execute-statement`.
const STATEMENTS = /^\/?api\/2\.0\/sql\/statements\/?(?:\?.*)?$/;
const SECRET_PATH = /(?:^|\/)(?:secrets\/get|temporary-[a-z-]*credentials|temporary-[a-z-]*credential|generate-[a-z-]*credentials?|oauth2\/service-principals\/[^/]+\/secrets\/[^/]+|token\/create|token-management\/on-behalf-of\/tokens)(?:\/|\?|$)/i;

/** Statements in `sql` (comments and string contents removed), each with its leading word. */
export function sqlStatements(sql) {
  let s = String(sql ?? "");
  let out = "";
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    const two = s.slice(i, i + 2);
    if (two === "--") {
      const j = s.indexOf("\n", i);
      i = j < 0 ? s.length : j;
    } else if (two === "/*") {
      const j = s.indexOf("*/", i + 2);
      i = j < 0 ? s.length : j + 2;
      out += " ";
    } else if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "\\" && c !== "`") j += 2;
        else if (s[j] === c) {
          if (s[j + 1] === c) j += 2;
          else break;
        } else j++;
      }
      out += c === "`" ? "x" : "''";
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out
    .split(";")
    .map((x) => x.trim())
    .filter(Boolean);
}

const WRITE_START = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);

/** True when every statement in `sql` only reads: SELECT, SHOW, DESCRIBE, EXPLAIN, VALUES, TABLE, LIST, WITH ... SELECT. */
export function isReadSql(sql) {
  const st = sqlStatements(sql);
  if (!st.length) return false;
  return st.every((x) => {
    const t = x.replace(/^[\s(]+/, "");
    const w = (t.match(/^[A-Za-z_]+/)?.[0] ?? "").toUpperCase();
    if (["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "VALUES", "TABLE", "LIST"].includes(w)) return true;
    if (w !== "WITH") return false;
    // A data-changing word anywhere in a WITH (a CTE body included) makes it a change; a false
    // alarm only means the caller must ask for a change.
    if (/\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|ALTER|TRUNCATE|GRANT|REVOKE)\b/i.test(x)) return false;
    // After the CTEs (parenthesised), the first top-level keyword decides.
    let depth = 0;
    const words = x.match(/[(),]|[A-Za-z_]+/g) ?? [];
    for (const k of words) {
      if (k === "(") depth++;
      else if (k === ")") depth--;
      else if (depth === 0) {
        const u = k.toUpperCase();
        if (u === "SELECT" || u === "VALUES" || u === "TABLE") return true;
        if (WRITE_START.has(u)) return false;
      }
    }
    return false;
  });
}

function jsonBody(a) {
  const v = flagValue(a, "--json");
  if (v == null) return { present: false };
  if (v.startsWith("@")) return { present: true, file: true };
  try {
    return { present: true, value: JSON.parse(v) };
  } catch {
    return { present: true, bad: true };
  }
}

const isReadStatement = (a) => {
  const b = jsonBody(a);
  const stmt = b.value?.statement ?? flagValue(a, "--statement");
  return typeof stmt === "string" && isReadSql(stmt);
};

/** Does `databricks <args>` change anything? Throws for what is never allowed. Returns true for a change. */
export function classify(a) {
  const { pos, flags } = parseArgs(a);
  if (!pos.length && !flags.length) deny("no databricks subcommand");
  if (hasFlag(a, "--debug")) deny("--debug prints request headers");
  if (hasFlag(a, "--watch", "--follow")) deny("it follows or watches and never ends; poll with a get or list command instead");
  if (hasFlag(a, "--web", "--open") && pos[0] === "bundle") deny("it opens a browser");
  let i = 0;
  const account = pos[0] === "account";
  if (account) i = 1;
  const group = pos[i];
  const verb = pos[i + 1];
  if (!group) return false; // `databricks --version`, `databricks --help`

  switch (group) {
    case "version":
    case "quickstart":
    case "help":
    case "completion":
      return false;
    case "configure":
      deny("`databricks configure` asks for a token or host interactively: the human runs it");
      break;
    case "psql":
      deny("psql opens an interactive database session");
      break;
    case "auth":
      if (verb === "login") deny("`auth login` signs in through a browser: the human runs `databricks auth login --host <url>`");
      if (verb === "token" || verb === "env") deny(`\`auth ${verb}\` prints the login's credentials`);
      if (verb === "docker") deny("auth docker configures registry credentials");
      if (verb === "describe" || verb === "profiles") return false;
      if (verb === "logout" || verb === "switch") return true;
      return !(verb == null);
    case "api": {
      const m = (verb ?? "").toLowerCase();
      const path = pos.slice(i + 2).find((x) => /^\/?(?:api|scim)\//.test(x)) ?? pos[i + 2] ?? "";
      if (SECRET_PATH.test(path)) deny("that endpoint returns or creates credentials, and answers go to a cloud model");
      if (hasFlag(a, "-H", "--header")) deny("auth headers are not needed: the CLI adds the login itself");
      if (m === "get" || m === "head") return false;
      if (m === "post" && STATEMENTS.test(path)) {
        const b = jsonBody(a);
        if (b.file || b.bad) return true; // a body that cannot be read here cannot be shown to be a read
        return !isReadStatement(a);
      }
      return true;
    }
    case "statement-execution-v2":
    case "statement-execution":
      if (verb === "execute-statement") return !isReadStatement(a);
      return verb === "cancel-statement";
    case "bundle": {
      const v = verb ?? "";
      if (!v) return false;
      if (v === "open") deny("`bundle open` opens a browser");
      if (["validate", "summary", "schema", "plan"].includes(v)) return false;
      if (v === "deployment") return !(pos[i + 2] === "summary" || pos[i + 2] === "list" || pos[i + 2] == null);
      return true; // deploy, destroy, run, generate, init, sync, ...
    }
    case "sync":
      return true;
    case "fs":
      return !["ls", "cat"].includes(verb);
    case "workspace":
      if (verb === "export") return hasFlag(a, "--file");
      if (verb === "export-dir") return true;
      break;
    case "billable-usage":
      if (account && verb === "download") return false;
      break;
    case "serving-endpoints":
      if (verb === "query") return true; // runs a model: costs money and can call tools
      break;
    case "apps":
      if (verb === "run-local") deny("`apps run-local` serves an app until stopped");
      if (verb === "logs" && hasFlag(a, "-f", "--follow")) deny("--follow never ends; use --tail-lines");
      break;
    case "air":
      if (verb === "logs" && hasFlag(a, "-f", "--follow")) deny("--follow never ends");
      break;
    default:
  }
  if (verb == null) return false; // a group alone prints its help
  if (CREDENTIAL_VERB.test(verb)) deny(`\`${group} ${verb}\` returns a credential, and answers go to a cloud model`);
  if (READ_VERB.test(verb)) return false;
  if (NESTED.has(group) && pos[i + 2] != null && READ_VERB.test(pos[i + 2])) return false;
  return true;
}

// Commands that wait for a run to finish unless given --no-wait (from `--help` of CLI v1.28).
const NO_WAIT = new Set([
  "apps create", "apps create-space", "apps create-update", "apps delete-space", "apps deploy", "apps start", "apps stop", "apps update-space",
  "bundle run", "clean-rooms create", "clusters create", "clusters delete", "clusters edit", "clusters resize", "clusters restart", "clusters start", "clusters update",
  "database create-database-instance", "genie create-message", "genie start-conversation", "jobs cancel-run", "jobs repair-run", "jobs run-now", "jobs submit",
  "online-tables create", "pipelines dry-run", "pipelines run", "pipelines stop", "pipelines test", "serving-endpoints create",
  "serving-endpoints create-provisioned-throughput-endpoint", "serving-endpoints update-config", "serving-endpoints update-provisioned-throughput-endpoint-config",
  "vector-search-endpoints create-endpoint", "warehouses create", "warehouses edit", "warehouses start", "warehouses stop",
]);
const noWaitCommand = (g, v) => NO_WAIT.has(`${g} ${v}`) || (g === "postgres" && /^(create|delete|update|undelete)-/.test(v ?? "")) || (g === "environments" && /^(create|refresh|update)-workspace-base-environment$/.test(v ?? ""));

// ---- masking: what reaches the model never carries a credential ----

const MASKS = [
  [/\b(?:dapi|dose|dkea|dsapi|dsc|dwapi|dtok)[A-Za-z0-9]{16,}(?:-\d+)?\b/g, (m) => m.slice(0, 4) + "***"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "jwt***"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, "$1 ***"],
  [/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}/g, "gh***"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "AKIA***"],
  [/((?:X-Databricks-[\w-]*Token|Authorization|Proxy-Authorization|Cookie)(?:"\s*)?)(\s*[:=]\s*)(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;]+/gi, "$1$2***"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+(?::[^\s/@'"]*)?@/gi, "$1***@"],
  [/("(?:[\w-]*(?:token|secret|password|passwd|private_key|client_secret|api_key|access_key)[\w-]*)"\s*:\s*")[^"]+(")/gi, "$1***$2"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "-----BEGIN PRIVATE KEY----- *** -----"],
];
const ASSIGN = /(\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)[A-Za-z0-9_]*\b)(\s*[=:]\s*)(?!\*\*\*)("[^"]*"|'[^']*'|[^\s"',;]+)/gi;

const ENV_SECRETS = ["DATABRICKS_TOKEN", "DATABRICKS_CLIENT_SECRET", "DATABRICKS_PASSWORD", "DATABRICKS_AZURE_CLIENT_SECRET", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "ARM_CLIENT_SECRET"];
const envSecrets = () => ENV_SECRETS.map((k) => process.env[k]).filter((v) => v && v.length >= 8);

export function mask(s, { assignments = true } = {}) {
  let t = String(s ?? "");
  for (const v of envSecrets()) t = t.split(v).join("***");
  for (const [re, to] of MASKS) t = t.replace(re, to);
  if (assignments) t = t.replace(ASSIGN, "$1$2***");
  return t;
}

const SECRET_KEY = /token|secret|password|passwd|private_key|api_key|access_key|activation_url|credential/i;
// Names that look secret but are identifiers, counts or pagination.
const NOT_SECRET_KEY = /(?:^|_)page_token$|_(?:id|ids|name|names|type|count|at|time|ms|arn|expiry|expiration|status|comment|owner|info|hash_id|length|lifetime_seconds|enabled)$|^(?:has|is)_/i;

/** Mask credential-looking values in parsed JSON: values of keys named token, secret or password, and {key, value} pairs whose key does. */
export function redact(x, parentKey) {
  if (Array.isArray(x)) return x.map((v) => redact(v, parentKey));
  if (x && typeof x === "object") {
    const o = {};
    const pair = typeof (x.key ?? x.name) === "string" && "value" in x && SECRET_KEY.test(String(x.key ?? x.name)) && !NOT_SECRET_KEY.test(String(x.key ?? x.name));
    for (const [k, v] of Object.entries(x)) {
      if (typeof v === "string" && v && ((SECRET_KEY.test(k) && !NOT_SECRET_KEY.test(k)) || (pair && k === "value"))) o[k] = "***";
      else o[k] = redact(v, k);
    }
    return o;
  }
  return typeof x === "string" ? mask(x) : x;
}

/** A readable reason when the CLI's error means there is no login or it expired; otherwise null. */
export function loginProblem(text) {
  const t = String(text ?? "");
  if (/cannot configure default credentials|no configuration file found|cannot parse config file|default auth:|host is not set|Unable to find .*credentials/i.test(t)) return NO_LOGIN;
  if (/invalid_grant|refresh token|token.{0,40}(?:expired|revoked)|\b401\b.{0,40}Unauthorized|Unauthorized|Invalid access token|credentials.{0,30}(?:expired|invalid)/i.test(t)) return LOGIN_EXPIRED;
  return null;
}

// ---- the program ----

function exec(args, { cwd, timeoutMs = 120_000 } = {}) {
  const env = { ...process.env, NO_COLOR: "1", TERM: "dumb", BROWSER: "true", EDITOR: "true", VISUAL: "true", GIT_TERMINAL_PROMPT: "0", DATABRICKS_CLI_DO_NOT_TRACK: "1" };
  for (const k of ["DEBUG", "DATABRICKS_DEBUG"]) delete env[k];
  return new Promise((resolve) => {
    const child = execFile("databricks", args, { cwd, timeout: timeoutMs, maxBuffer: 64 << 20, encoding: "utf8", env }, (err, stdout, stderr) => {
      if (err?.code === "ENOENT") resolve({ code: 127, out: "", err: "databricks is not installed: https://docs.databricks.com/dev-tools/cli/install" });
      else resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: stdout ?? "", err: stderr ?? "", ...(err?.killed ? { timedOut: true } : {}) });
    });
    child.stdin?.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arrayOf = (x, key) => (Array.isArray(x) ? x : Array.isArray(x?.[key]) ? x[key] : x == null ? [] : [x]);

const NUMERIC = /^(?:BYTE|TINYINT|SHORT|SMALLINT|INT|INTEGER|LONG|BIGINT|FLOAT|DOUBLE|DECIMAL)$/i;
function typed(v, type) {
  if (v == null) return null;
  if (NUMERIC.test(type ?? "")) {
    const n = Number(v);
    return Number.isFinite(n) ? n : v;
  }
  if (/^BOOLEAN$/i.test(type ?? "")) return v === "true" || v === true;
  return v;
}

// The module's source: make(ctx) returns the `databricks` global.
export function make({ settings, push, cwd, act }) {
  return makeDatabricks({
    profile: settings?.DATABRICKS_CONFIG_PROFILE || null,
    warehouseId: settings?.DATABRICKS_WAREHOUSE_ID || null,
    workdir: settings?.WORKDIR || cwd || process.cwd(),
    cwd: cwd || process.cwd(),
    push,
    act: !!act,
  });
}

export function makeDatabricks({ profile = null, warehouseId = null, workdir = null, cwd, push = () => {}, act = false, executor = exec }) {
  cwd = cwd || process.cwd();
  workdir = workdir || cwd;
  let warehouseCache = null;

  /** Build the exact argument list for a call, or throw. Exported through `plan` so a test can see it without running the CLI. */
  const plan = (args) => {
    const a = args.map(String);
    const changing = classify(a);
    if (changing && !act) notInThisAsk(`databricks ${a.slice(0, 5).join(" ").slice(0, 80)}`);
    let b = [...a];
    const { pos } = parseArgs(b);
    const i = pos[0] === "account" ? 1 : 0;
    const g = pos[i];
    const v = pos[i + 1];
    if (profile && !hasFlag(b, "-p", "--profile") && !["version", "quickstart", "help", "completion"].includes(g) && !(g === "auth" && v === "profiles") && g) b.push("--profile", profile);
    if (changing && noWaitCommand(g, v) && !hasFlag(b, "--no-wait")) b.push("--no-wait");
    if (changing && g === "bundle" && v === "destroy" && !hasFlag(b, "--auto-approve")) b.push("--auto-approve");
    return { args: b, changing };
  };

  const build = (dir) => {
    const run = async (...args) => {
      const { args: a, changing } = plan(args);
      const started = Date.now();
      const r = await executor(a, { cwd: dir, timeoutMs: a[0] === "bundle" && (a[1] === "validate" || a[1] === "summary") ? 25_000 : 120_000 });
      const hint = /^<claude-code-hint\b[^>]*\/>\s*$/gm; // a line the CLI prints for Claude Code's plugin hint
      const raw = r.out.replace(hint, "");
      r.err = r.err.replace(hint, "");
      let out;
      try {
        out = JSON.stringify(redact(JSON.parse(raw)));
      } catch {
        out = mask(raw);
      }
      const problem = r.code !== 0 ? loginProblem(`${r.err}\n${r.out}`) : null;
      const res = { code: r.code, out, err: mask(r.err).slice(0, 4000), ...(r.timedOut ? { timedOut: true } : {}), ...(problem ? { loginProblem: problem } : {}) };
      push({ kind: "databricks", detail: mask(`databricks ${a.join(" ")}`).slice(0, 200), ms: Date.now() - started, code: res.code, size: res.out.length, ...(changing ? { changed: true } : {}) });
      return res;
    };

    /** A call whose output is JSON (-o json is added where the command has it), parsed. Throws the CLI's error, or the login message. */
    const json = async (...args) => {
      const a = args.map(String);
      const { pos } = parseArgs(a);
      const g = pos[0] === "account" ? pos[1] : pos[0];
      const wantsFlag = g !== "api" && !hasFlag(a, "-o", "--output") && !(g === "fs" && pos.includes("cat")) && !(g === "bundle" && pos.includes("schema"));
      const r = await run(...a, ...(wantsFlag ? ["-o", "json"] : []));
      if (r.code !== 0) {
        if (r.loginProblem) throw new Error(r.loginProblem);
        if (r.timedOut) throw new Error(`databricks ${a.slice(0, 4).join(" ")}: no answer in time (the host may be unreachable or the login stalled)`);
        throw new Error(`databricks ${a.slice(0, 4).join(" ")}: ${(r.err || r.out).trim().slice(0, 500)}`);
      }
      if (!r.out.trim()) return null;
      try {
        return JSON.parse(r.out);
      } catch {
        throw new Error(`databricks ${a.slice(0, 4).join(" ")}: output is not JSON: ${r.out.trim().slice(0, 200)}`);
      }
    };

    /** The REST API: api("GET", "/api/2.0/sql/warehouses", {query}) or api("POST", path, {body}). Account-level calls: {account: true}. */
    const api = (method, path, o = {}) => {
      const m = String(method).toLowerCase();
      let p = path;
      if (o.query) {
        const q = new URLSearchParams();
        for (const [k, v] of Object.entries(o.query)) if (v != null) q.append(k, String(v));
        if (q.toString()) p += (p.includes("?") ? "&" : "?") + q.toString();
      }
      const args = ["api", m, p];
      if (o.body !== undefined) args.push("--json", JSON.stringify(o.body));
      if (o.account) args.push("--account");
      return json(...args);
    };

    const warehouse = async () => {
      if (warehouseCache) return warehouseCache;
      let list = [];
      try {
        list = arrayOf(await json("warehouses", "list"), "warehouses");
      } catch (e) {
        if (!warehouseId) throw e;
      }
      const brief = (w, source, note) => ({ id: w.id, name: w.name, state: w.state, size: w.cluster_size, source, ...(note ? { note } : {}) });
      let w;
      if (warehouseId) {
        w = list.find((x) => x.id === warehouseId);
        warehouseCache = w ? brief(w, "DATABRICKS_WAREHOUSE_ID") : { id: warehouseId, name: null, state: null, size: null, source: "DATABRICKS_WAREHOUSE_ID", note: "not in this workspace's warehouse list" };
      } else {
        w = list.find((x) => x.state === "RUNNING");
        if (w) warehouseCache = brief(w, "first running warehouse");
        else if (list[0]) warehouseCache = brief(list[0], "first warehouse (none running)", "it is not running; the statement starts it if auto-resume is on, which can take minutes");
        else throw new Error("no SQL warehouse in this workspace, and DATABRICKS_WAREHOUSE_ID is not set");
      }
      return warehouseCache;
    };

    /**
     * Run one SQL statement on a warehouse through the statement execution API and wait for it (default up to 3 minutes).
     * Reads (SELECT, SHOW, DESCRIBE, EXPLAIN, WITH ... SELECT) run freely; anything else needs act.
     * Returns {warehouse, statementId, state, columns:[{name,type}], rows:[{col: value}], rowCount, truncated, ms}; numbers and booleans are typed.
     * A read that has not finished in time is cancelled (timedOut: true); a change is left running (statementId says which).
     */
    const sql = async (statement, o = {}) => {
      const reads = isReadSql(statement);
      if (!reads && !act) notInThisAsk(`SQL \`${String(statement).trim().slice(0, 60)}\``);
      const wh = o.warehouse ? { id: o.warehouse, source: "argument" } : await warehouse();
      const started = Date.now();
      const body = { warehouse_id: wh.id, statement, wait_timeout: "30s", on_wait_timeout: "CONTINUE", disposition: "INLINE", format: "JSON_ARRAY", row_limit: o.rowLimit ?? 1000 };
      if (o.catalog) body.catalog = o.catalog;
      if (o.schema) body.schema = o.schema;
      let r = await api("POST", "/api/2.0/sql/statements", { body });
      const id = r.statement_id;
      const maxMs = o.maxWaitMs ?? 180_000;
      while (["PENDING", "RUNNING"].includes(r.status?.state) && Date.now() - started < maxMs) {
        await sleep(o.pollMs ?? 3000);
        r = await api("GET", `/api/2.0/sql/statements/${id}`);
      }
      const state = r.status?.state;
      if (["PENDING", "RUNNING"].includes(state)) {
        if (reads) await executor(["api", "post", `/api/2.0/sql/statements/${id}/cancel`, ...(profile ? ["--profile", profile] : [])], { cwd: dir }).catch(() => {});
        return { warehouse: wh, statementId: id, state, timedOut: true, columns: [], rows: [], rowCount: 0, truncated: false, ms: Date.now() - started, note: reads ? "the statement did not finish in time and was cancelled" : "the statement is still running; check it with api GET /api/2.0/sql/statements/<id>" };
      }
      if (state !== "SUCCEEDED") {
        const e = r.status?.error;
        return { warehouse: wh, statementId: id, state, error: { code: e?.error_code ?? null, message: mask(e?.message ?? "").slice(0, 1000) }, columns: [], rows: [], rowCount: 0, truncated: false, ms: Date.now() - started };
      }
      const cols = (r.manifest?.schema?.columns ?? []).map((c) => ({ name: c.name, type: c.type_name }));
      let data = r.result?.data_array ?? [];
      let next = r.result?.next_chunk_internal_link;
      while (next && data.length < (o.rowLimit ?? 1000)) {
        const c = await api("GET", next);
        data = data.concat(c.data_array ?? []);
        next = c.next_chunk_internal_link;
      }
      const secretCol = cols.map((c) => SECRET_KEY.test(c.name) && !NOT_SECRET_KEY.test(c.name));
      const cell = (v, k) => {
        if (secretCol[k] && v != null) return "***";
        const t = typed(v, cols[k].type);
        return typeof t === "string" ? mask(t) : t;
      };
      const rows = data.map((row) => Object.fromEntries(cols.map((c, k) => [c.name, cell(row[k], k)])));
      return { warehouse: wh, statementId: id, state, columns: cols, rows, rowCount: r.manifest?.total_row_count ?? rows.length, truncated: !!r.manifest?.truncated || !!next, ms: Date.now() - started };
    };

    return {
      /** The profile every call uses (DATABRICKS_CONFIG_PROFILE), or null for the CLI's default. */
      profile,
      /** The bundle folder (WORKDIR). */
      workdir,
      /** True when this ask may change things. */
      act,
      run,
      json,
      api,
      sql,
      warehouse,
      plan,
      /** The bundle in `dir` (default WORKDIR) read from its files: targets, workspace paths, resources, variables. No workspace call. */
      localBundle: (d, o) => readBundle(d ?? workdir, o),
      /** The same object, working in another folder (a bundle's). */
      inDir: (d) => build(d),
    };
  };
  return build(cwd);
}
