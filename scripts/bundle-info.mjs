export const meta = {
  purpose:
    "What a bundle deploys to a target, and where: workspace host, root path and its file, artifact and state paths, resources by kind with names, variables with values and where they come from, mode and what it changes, run_as, the targets. It reads databricks.yml and its includes (always), and `bundle validate` / `bundle summary` from the workspace when there is a login (the answer then says source: workspace). Without a login it says the answer comes from the files, not the workspace.",
  params: {
    target: "target name, optional (default: the target marked default, else the only one)",
    dir: "bundle folder, optional (default WORKDIR)",
    live: "false to skip the workspace calls, default true",
  },
  returns:
    "{source:'workspace'|'files', note, bundle:{name, target, mode}, workspace:{host, root_path, file_path, artifact_path, state_path}, variables:[{name, value, from}], resources:{kind:[{key, name}]}, deployed?:{kind:[{key, id, url}]}, runAs, modeEffects, includes, targets:[{name, default, mode, host}], unresolved:[text], files:<the same read from the files>, validateError?}",
  example: 'await scripts.run("bundle-info", { target: "prod" })',
};

const pick = (o, ...ks) => Object.fromEntries(ks.filter((k) => o?.[k] !== undefined).map((k) => [k, o[k]]));

export default async function ({ databricks }, { target, dir, live = true } = {}) {
  const d = dir ?? databricks.workdir;
  const files = databricks.localBundle(d, { target });
  if (!live) return files;
  const b = databricks.inDir(d);
  // No profile file and no host in the environment: there is no login, and `bundle validate` would wait for the bundle's host to answer.
  const env = globalThis.process?.env ?? {};
  const anyEnv = env.DATABRICKS_HOST || env.DATABRICKS_TOKEN || env.DATABRICKS_CLIENT_ID || env.DATABRICKS_CONFIG_PROFILE;
  if (!anyEnv) {
    try {
      await databricks.json("auth", "profiles");
    } catch (e) {
      if (/no login/.test(e.message)) return { ...files, validateError: e.message.slice(0, 300), note: `${files.note}; there is no login (no profile file, no DATABRICKS_HOST), so \`bundle validate\` was not tried` };
    }
  }
  const targetArgs = target ? ["-t", target] : [];
  let v;
  try {
    v = await b.json("bundle", "validate", ...targetArgs);
  } catch (e) {
    return { ...files, validateError: e.message.slice(0, 300), note: `${files.note}; \`bundle validate\` did not answer (${e.message.slice(0, 120)})` };
  }
  const resources = {};
  for (const [kind, items] of Object.entries(v.resources ?? {})) resources[kind] = Object.entries(items ?? {}).map(([key, def]) => ({ key, name: def?.name ?? null }));
  const out = {
    source: "workspace",
    note: "from `bundle validate` against the workspace (configuration with the target applied and variables resolved); `deployed` is from `bundle summary`",
    bundle: pick(v.bundle ?? {}, "name", "target", "mode", "uuid"),
    workspace: pick(v.workspace ?? {}, "host", "root_path", "file_path", "artifact_path", "state_path", "resource_path"),
    user: v.workspace?.current_user?.userName ?? null,
    variables: Object.entries(v.variables ?? {}).map(([name, x]) => ({ name, value: x?.value ?? x?.default ?? null, from: x?.value !== undefined ? "resolved" : "default" })),
    resources,
    runAs: v.run_as ?? null,
    presets: v.presets ?? null,
    modeEffects: files.modeEffects,
    includes: files.includes,
    targets: files.targets,
    unresolved: [],
    files,
  };
  try {
    const s = await b.json("bundle", "summary", ...targetArgs);
    out.deployed = {};
    for (const [kind, items] of Object.entries(s.resources ?? {})) out.deployed[kind] = Object.entries(items ?? {}).map(([key, x]) => ({ key, id: x?.id ?? null, url: x?.url ?? null }));
  } catch (e) {
    out.deployedError = e.message.slice(0, 200);
  }
  return out;
}
