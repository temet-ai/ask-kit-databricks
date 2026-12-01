// Reads a bundle from its files, with no workspace: databricks.yml, its `include` globs, the chosen target merged
// over the top level, `${var.x}`, `${bundle.name}` and `${bundle.target}` filled in. What needs a login (the current
// user, ids of deployed resources) stays as written and is listed in `unresolved`.
import fs from "node:fs";
import path from "node:path";
import { parseYaml } from "./yaml.mjs";

const isObj = (x) => x && typeof x === "object" && !Array.isArray(x);

export function deepMerge(a, b) {
  if (!isObj(a) || !isObj(b)) return b === undefined ? a : b;
  const o = { ...a };
  for (const [k, v] of Object.entries(b)) o[k] = k in a ? deepMerge(a[k], v) : v;
  return o;
}

function globToRegex(g) {
  const re = g
    .split("/")
    .map((seg) => (seg === "**" ? "(?:.*)" : seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")))
    .join("/");
  return new RegExp("^" + re + "$");
}

function walk(dir, out = [], base = dir, depth = 0) {
  if (depth > 8) return out;
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    if (e.name === "node_modules" || e.name === ".git" || e.name === ".databricks") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out, base, depth + 1);
    else out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out;
}

export function findBundleFile(dir) {
  for (const n of ["databricks.yml", "databricks.yaml", "bundle.yml", "bundle.yaml"]) {
    const f = path.join(dir, n);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

const MODE_EFFECTS = {
  development: [
    "resource names get the prefix `[dev <your short user name>] `",
    "job schedules and triggers are paused (trigger_pause_status: PAUSED)",
    "pipelines are deployed in development mode (pipelines_development: true)",
    "jobs allow more concurrent runs (jobs_max_concurrent_runs: 4)",
    "deployed under the user's home by default (~/.bundle/<bundle name>/<target>)",
  ],
  production: [
    "no name prefix and no paused schedules; the root path should not sit under a user's home",
    "run_as should name a service principal or another user, and the git branch is checked",
  ],
};

function resolver(vars, extra) {
  const get = (k) => (k in extra ? extra[k] : k.startsWith("var.") && vars[k.slice(4)] !== undefined ? vars[k.slice(4)] : undefined);
  const unresolved = new Set();
  const fill = (s, depth = 0) => {
    if (typeof s !== "string" || !s.includes("${")) return s;
    const out = s.replace(/\$\{([^}]+)\}/g, (m, k) => {
      const v = get(k.trim());
      if (v === undefined || v === null) {
        unresolved.add(m);
        return m;
      }
      return String(v);
    });
    return out !== s && depth < 5 ? fill(out, depth + 1) : out;
  };
  return { fill, unresolved };
}

/**
 * Read the bundle in `dir`. Returns {source:"files", file, bundle, workspace, variables, resources, includes, targets, ...}.
 * `target` defaults to the target marked `default: true`, else the only one, else none (top level only).
 */
export function readBundle(dir, { target, vars = {} } = {}) {
  const file = findBundleFile(dir);
  if (!file) throw new Error(`no databricks.yml in ${dir}`);
  const root = parseYaml(fs.readFileSync(file, "utf8")) ?? {};
  const base = path.dirname(file);

  // Includes: globs relative to the bundle root; each file may add resources, variables and targets.
  const includes = [];
  let merged = root;
  const patterns = Array.isArray(root.include) ? root.include : [];
  const all = patterns.length ? walk(base) : [];
  for (const pat of patterns) {
    const re = globToRegex(String(pat).replace(/^\.\//, ""));
    for (const f of all.filter((x) => re.test(x)).sort()) {
      if (includes.includes(f)) continue;
      includes.push(f);
      try {
        const inc = parseYaml(fs.readFileSync(path.join(base, f), "utf8"));
        if (isObj(inc)) merged = deepMerge(merged, { ...inc, include: undefined });
      } catch (e) {
        includes.push(`${f} (unreadable: ${e.message.slice(0, 60)})`);
      }
    }
  }

  const targets = isObj(merged.targets) ? merged.targets : {};
  const names = Object.keys(targets);
  const defaultTarget = names.find((n) => targets[n]?.default === true) ?? (names.length === 1 ? names[0] : null);
  const chosen = target ?? defaultTarget;
  if (target && !targets[target]) throw new Error(`no target "${target}" in ${path.basename(file)}; it has ${names.join(", ") || "none"}`);

  const t = chosen ? targets[chosen] ?? {} : {};
  const topVars = isObj(merged.variables) ? merged.variables : {};
  const values = {};
  const variables = [];
  for (const [name, def] of Object.entries(topVars)) {
    const d = isObj(def) ? def : { default: def };
    const tv = isObj(t.variables) ? t.variables[name] : undefined;
    const tvVal = isObj(tv) ? tv.default : tv;
    let value;
    let from = "none";
    if (name in vars) [value, from] = [vars[name], "--var"];
    else if (tvVal !== undefined) [value, from] = [tvVal, `target ${chosen}`];
    else if (d.default !== undefined) [value, from] = [d.default, "default"];
    if (value !== undefined) values[name] = value;
    variables.push({ name, value: value ?? null, from, description: d.description ?? null, hasLookup: !!d.lookup, type: d.type ?? null });
  }
  for (const [name, tv] of Object.entries(isObj(t.variables) ? t.variables : {})) {
    if (!(name in topVars)) {
      const v = isObj(tv) ? tv.default : tv;
      if (v !== undefined) values[name] = v;
      variables.push({ name, value: v ?? null, from: `target ${chosen} (not declared at the top level)`, description: null, hasLookup: false, type: null });
    }
  }

  const bundleName = merged.bundle?.name ?? null;
  const mode = t.mode ?? merged.bundle?.mode ?? null;
  const ws = deepMerge(isObj(merged.workspace) ? merged.workspace : {}, isObj(t.workspace) ? t.workspace : {});
  const extra = { "bundle.name": bundleName, "bundle.target": chosen };
  const r0 = resolver(values, extra);
  const rootRaw = ws.root_path ?? "~/.bundle/${bundle.name}/${bundle.target}";
  const rootPath = r0.fill(rootRaw);
  extra["workspace.root_path"] = rootPath;
  const sub = (v, d) => r0.fill(v ?? `\${workspace.root_path}/${d}`);
  const workspace = {
    host: r0.fill(ws.host ?? null),
    root_path: rootPath,
    rootPathIsDefault: ws.root_path === undefined,
    file_path: sub(ws.file_path, "files"),
    artifact_path: sub(ws.artifact_path, "artifacts"),
    state_path: sub(ws.state_path, "state"),
    profile: ws.profile ?? null,
  };

  const res = deepMerge(isObj(merged.resources) ? merged.resources : {}, isObj(t.resources) ? t.resources : {});
  const resources = {};
  const rr = resolver(values, extra);
  for (const [kind, items] of Object.entries(res)) {
    if (!isObj(items)) continue;
    resources[kind] = Object.entries(items).map(([key, def]) => ({ key, name: isObj(def) && typeof def.name === "string" ? rr.fill(def.name) : null }));
  }
  const unresolved = [...new Set([...r0.unresolved, ...rr.unresolved])];

  const presets = deepMerge(isObj(merged.presets) ? merged.presets : {}, isObj(t.presets) ? t.presets : {});
  return {
    source: "files",
    note: "read from the bundle files, not from a workspace: nothing here says what is deployed",
    file,
    bundle: { name: bundleName, target: chosen, mode },
    workspace,
    variables,
    resources,
    runAs: t.run_as ?? merged.run_as ?? null,
    presets: Object.keys(presets).length ? presets : null,
    modeEffects: mode && MODE_EFFECTS[mode] ? { effects: MODE_EFFECTS[mode], from: "Databricks documentation; not checked against the CLI version" } : null,
    includes,
    targets: names.map((n) => ({ name: n, default: targets[n]?.default === true, mode: targets[n]?.mode ?? null, host: targets[n]?.workspace?.host ?? merged.workspace?.host ?? null })),
    unresolved,
  };
}
