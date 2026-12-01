export const meta = {
  purpose:
    "Which workspaces and profiles are configured, which one is in use, who the caller is there, and which SQL warehouses exist (state, size, scaling, auto-stop). Each part that fails (no login, an expired login) is reported in `errors` and the rest still answers.",
  params: {
    what: "optional: profiles, identity or warehouses; default all three",
  },
  returns:
    "{profiles:[{name, host, cloud, authType, valid}], inUse:{profile, host, authType, accountId, workspaceId, user, status}, identity:{user, displayName, id, active, groups:[name]}|null, warehouses:[{id, name, state, size, type, serverless, minClusters, maxClusters, autoStopMins, activeClusters, sessions, creator}], runningWarehouses, errors:{part: message}}",
  example: 'await scripts.run("workspace", { what: "warehouses" })',
};

const first = (...x) => x.find((v) => v != null && v !== "") ?? null;

export default async function ({ databricks }, { what } = {}) {
  const want = (k) => !what || what === "all" || what === k || (what === "identity" && k === "inUse");
  const out = { profiles: [], inUse: null, identity: null, warehouses: [], errors: {} };
  const guard = async (part, fn) => {
    try {
      return await fn();
    } catch (e) {
      out.errors[part] = e.message.slice(0, 300);
      return null;
    }
  };

  if (want("profiles")) {
    const p = await guard("profiles", () => databricks.json("auth", "profiles"));
    out.profiles = (Array.isArray(p) ? p : p?.profiles ?? []).map((x) => ({ name: x.name, host: first(x.host, x.account_id), cloud: x.cloud ?? null, authType: x.auth_type || null, valid: x.valid ?? null }));
  }
  if (want("identity") || want("inUse")) {
    const d = await guard("inUse", () => databricks.json("auth", "describe"));
    if (d) {
      const det = d.details ?? {};
      const cfg = det.configuration ?? {};
      out.inUse = {
        profile: first(databricks.profile, cfg.profile?.value),
        host: first(det.host, cfg.host?.value),
        authType: first(det.auth_type),
        accountId: first(det.account_id, cfg.account_id?.value),
        workspaceId: first(det.workspace_id, cfg.workspace_id?.value),
        user: first(det.username),
        status: d.status ?? null,
      };
    }
    const me = await guard("identity", () => databricks.json("current-user", "me"));
    if (me) out.identity = { user: me.userName ?? null, displayName: me.displayName ?? null, id: me.id ?? null, active: me.active ?? null, groups: (me.groups ?? []).map((g) => g.display).filter(Boolean) };
  }
  if (want("warehouses")) {
    const w = await guard("warehouses", () => databricks.json("warehouses", "list"));
    const list = Array.isArray(w) ? w : w?.warehouses ?? [];
    out.warehouses = list.map((x) => ({
      id: x.id,
      name: x.name,
      state: x.state,
      size: x.cluster_size ?? null,
      type: x.warehouse_type ?? null,
      serverless: !!x.enable_serverless_compute,
      minClusters: x.min_num_clusters ?? null,
      maxClusters: x.max_num_clusters ?? null,
      autoStopMins: x.auto_stop_mins ?? null,
      activeClusters: x.num_clusters ?? null,
      sessions: x.num_active_sessions ?? null,
      creator: x.creator_name ?? null,
    }));
  }
  out.runningWarehouses = out.warehouses.filter((w) => w.state === "RUNNING").length;
  return out;
}
