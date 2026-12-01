export const meta = {
  purpose:
    "Unity Catalog browsing by name. No name: the catalogs. `catalog`: its schemas. `catalog.schema`: its tables. `catalog.schema.table`: columns with types and comments, owner, comment, tags, type and format, storage location, created and last changed (who and when), properties; with `detail`, DESCRIBE DETAIL through a SQL warehouse (size, files, last data change).",
  params: {
    name: "catalog, catalog.schema or catalog.schema.table; or give catalog, schema and table separately",
    catalog: "optional",
    schema: "optional",
    table: "optional",
    detail: "true to add DESCRIBE DETAIL (starts a warehouse if none is running), default false",
    max: "most items listed, default 200",
  },
  returns:
    "{level:'catalogs'|'schemas'|'tables'|'table', items?:[{name, owner, comment, type, created}], table?:{fullName, type, format, owner, comment, created, createdBy, updated, updatedBy, storage, columns:[{pos, name, type, nullable, comment}], tags:[{key, value}], properties, viewDefinition, detail?}, count, truncated, errors}",
  example: 'await scripts.run("table-info", { name: "main.sales.orders" })',
};

const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : null);
const safe = (s) => /^[A-Za-z0-9_\-$]+$/.test(s);

export default async function ({ databricks }, { name, catalog, schema, table, detail = false, max = 200 } = {}) {
  const parts = name ? String(name).replace(/`/g, "").split(".") : [catalog, schema, table].filter(Boolean);
  const errors = {};
  const cut = (arr) => ({ items: arr.slice(0, max), count: arr.length, truncated: arr.length > max });
  if (parts.length === 0) {
    const r = await databricks.json("catalogs", "list");
    const arr = (Array.isArray(r) ? r : r?.catalogs ?? []).map((c) => ({ name: c.name, owner: c.owner ?? null, comment: c.comment ?? null, type: c.catalog_type ?? null, created: iso(c.created_at) }));
    return { level: "catalogs", ...cut(arr), errors };
  }
  if (parts.length === 1) {
    const r = await databricks.json("schemas", "list", parts[0]);
    const arr = (Array.isArray(r) ? r : r?.schemas ?? []).map((s) => ({ name: s.name, owner: s.owner ?? null, comment: s.comment ?? null, created: iso(s.created_at) }));
    return { level: "schemas", catalog: parts[0], ...cut(arr), errors };
  }
  if (parts.length === 2) {
    const r = await databricks.json("tables", "list", parts[0], parts[1], "--omit-columns", "--omit-properties");
    const arr = (Array.isArray(r) ? r : r?.tables ?? []).map((t) => ({ name: t.name, owner: t.owner ?? null, comment: t.comment ?? null, type: t.table_type ?? null, format: t.data_source_format ?? null, created: iso(t.created_at) }));
    return { level: "tables", catalog: parts[0], schema: parts[1], ...cut(arr), errors };
  }
  const full = parts.slice(0, 3).join(".");
  const t = await databricks.json("tables", "get", full);
  const out = {
    level: "table",
    table: {
      fullName: t.full_name ?? full,
      type: t.table_type ?? null,
      format: t.data_source_format ?? null,
      owner: t.owner ?? null,
      comment: t.comment ?? null,
      created: iso(t.created_at),
      createdBy: t.created_by ?? null,
      updated: iso(t.updated_at),
      updatedBy: t.updated_by ?? null,
      storage: t.storage_location ?? null,
      columns: (t.columns ?? []).map((c) => ({ pos: c.position, name: c.name, type: c.type_text ?? c.type_name, nullable: c.nullable ?? null, comment: c.comment ?? null })),
      tags: [],
      properties: t.properties ?? null,
      viewDefinition: t.view_definition ?? null,
    },
    errors,
  };
  try {
    const tg = await databricks.json("entity-tag-assignments", "list", "tables", full);
    out.table.tags = (Array.isArray(tg) ? tg : tg?.tag_assignments ?? []).map((x) => ({ key: x.tag_key, value: x.tag_value ?? null }));
  } catch (e) {
    errors.tags = e.message.slice(0, 200);
  }
  if (detail) {
    if (parts.slice(0, 3).every(safe)) {
      const d = await databricks.sql(`DESCRIBE DETAIL ${parts[0]}.${parts[1]}.${parts[2]}`);
      out.table.detail = d.error ? { error: d.error.message } : d.rows[0] ?? null;
      out.warehouse = d.warehouse;
    } else errors.detail = "the name has characters this script does not quote; run the SQL by hand";
  }
  return out;
}
