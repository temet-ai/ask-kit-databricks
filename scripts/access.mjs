export const meta = {
  purpose:
    "Who can do what. With a securable (`name`, `type` default table): every principal holding a privilege on it, direct or inherited (from which catalog or schema), the owner for a table, and who can read it (SELECT or ALL PRIVILEGES). With `expand`, the members of each group among them. With `principal` (a group, user or service principal) and no securable: what it was granted on tables, schemas and catalogs (through a SQL warehouse and system.information_schema). With `group`: that group's members and parent groups; no `group` and no securable lists the groups. `account: true` reads the account's groups instead of the workspace's.",
  params: {
    name: "full name of the securable, such as catalog.schema.table",
    type: "securable type: table (default), schema, catalog, volume, function, external_location, ...",
    principal: "a group, user or service principal name",
    group: "a group's display name (members) ",
    expand: "true to list the members of the groups that hold a privilege, default false",
    account: "true for account-level groups (needs an account profile), default false",
    catalog: "with principal: limit the search to this catalog",
    max: "most groups or rows listed, default 200",
  },
  returns:
    "{securable?:{type, name, owner}, grants?:[{principal, privileges:[{privilege, inheritedFrom}]}], readers?:[principal], members?:{group:[{type, name, id}]}, principalGrants?:{principal, rows:[{level, object, privilege, grantable, inheritedFrom}]}, group?:{id, name, external, members:[{type, name, id}], memberOf:[name]}, groups?:[{id, name, external}], errors}",
  example: 'await scripts.run("access", { name: "main.sales.orders", expand: true })',
};

const READ = new Set(["SELECT", "ALL_PRIVILEGES", "ALL PRIVILEGES"]);
const q = (s) => String(s).replace(/"/g, '\\"');
const sqlStr = (s) => "'" + String(s).replace(/\\/g, "\\\\").replace(/'/g, "''") + "'";
const safeName = (s) => /^[A-Za-z0-9_\-$.]+$/.test(s);

function groupCmd(account) {
  return account ? ["account", "groups"] : ["groups"];
}

async function findGroup(databricks, display, account) {
  const r = await databricks.json(...groupCmd(account), "list", "--filter", `displayName eq "${q(display)}"`);
  const arr = Array.isArray(r) ? r : r?.Resources ?? [];
  const g = arr[0];
  if (!g) return null;
  const full = await databricks.json(...groupCmd(account), "get", String(g.id));
  return full;
}

function shapeGroup(g) {
  const kind = (m) => (/Groups/i.test(m.$ref ?? "") ? "group" : /ServicePrincipals/i.test(m.$ref ?? "") ? "service principal" : /Users/i.test(m.$ref ?? "") ? "user" : "unknown");
  return {
    id: g.id,
    name: g.displayName,
    external: g.externalId ?? null,
    members: (g.members ?? []).map((m) => ({ type: kind(m), name: m.display ?? null, id: m.value ?? null })),
    memberOf: (g.groups ?? []).map((x) => x.display).filter(Boolean),
  };
}

export default async function ({ databricks }, { name, type = "table", principal, group, expand = false, account = false, catalog, max = 200 } = {}) {
  const out = { errors: {} };
  if (name) {
    out.securable = { type, name, owner: null };
    if (type === "table") {
      try {
        out.securable.owner = (await databricks.json("tables", "get", name)).owner ?? null;
      } catch (e) {
        out.errors.owner = e.message.slice(0, 200);
      }
    }
    const r = await databricks.json("grants", "get-effective", type, name);
    const pa = r?.privilege_assignments ?? [];
    out.grants = pa.map((p) => ({ principal: p.principal, privileges: (p.privileges ?? []).map((x) => ({ privilege: x.privilege, inheritedFrom: x.inherited_from_name ? `${x.inherited_from_type ?? ""} ${x.inherited_from_name}`.trim() : null })) }));
    out.readers = out.grants.filter((g) => g.privileges.some((p) => READ.has(p.privilege))).map((g) => g.principal);
    if (out.securable.owner && !out.readers.includes(out.securable.owner)) out.ownerNote = `the owner (${out.securable.owner}) can read it without a grant`;
    if (expand) {
      out.members = {};
      for (const p of out.grants.map((g) => g.principal).filter((p) => !p.includes("@") && !/^[0-9a-f-]{36}$/i.test(p)).slice(0, 10)) {
        try {
          const g = await findGroup(databricks, p, account);
          if (g) out.members[p] = shapeGroup(g).members;
        } catch (e) {
          out.errors[`members ${p}`] = e.message.slice(0, 150);
        }
      }
    }
    return out;
  }
  if (principal) {
    const cat = catalog && safeName(catalog) ? catalog : null;
    const w = (col) => `grantee = ${sqlStr(principal)}${cat ? ` AND ${col} = ${sqlStr(cat)}` : ""}`;
    const stmt = `
      SELECT 'catalog' AS level, catalog_name AS object, privilege_type, is_grantable, inherited_from FROM system.information_schema.catalog_privileges WHERE ${w("catalog_name")}
      UNION ALL
      SELECT 'schema', concat_ws('.', catalog_name, schema_name), privilege_type, is_grantable, inherited_from FROM system.information_schema.schema_privileges WHERE ${w("catalog_name")}
      UNION ALL
      SELECT 'table', concat_ws('.', table_catalog, table_schema, table_name), privilege_type, is_grantable, inherited_from FROM system.information_schema.table_privileges WHERE ${w("table_catalog")}
      ORDER BY 1, 2, 3`;
    const r = await databricks.sql(stmt, { rowLimit: max });
    out.principalGrants = { principal, warehouse: r.warehouse, ...(r.error ? { error: r.error.message } : {}), truncated: r.truncated, rows: r.rows.map((x) => ({ level: x.level, object: x.object, privilege: x.privilege_type, grantable: x.is_grantable === "YES", inheritedFrom: x.inherited_from && x.inherited_from !== "NONE" ? x.inherited_from : null })) };
    return out;
  }
  if (group) {
    const g = await findGroup(databricks, group, account);
    out.group = g ? shapeGroup(g) : null;
    if (!g) out.errors.group = `no ${account ? "account" : "workspace"} group named ${group}`;
    return out;
  }
  const r = await databricks.json(...groupCmd(account), "list");
  const arr = Array.isArray(r) ? r : r?.Resources ?? [];
  out.scope = account ? "account" : "workspace";
  out.count = arr.length;
  out.groups = arr.slice(0, max).map((g) => ({ id: g.id, name: g.displayName, external: g.externalId ?? null }));
  return out;
}
