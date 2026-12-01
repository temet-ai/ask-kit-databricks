export const meta = {
  purpose:
    "What Databricks cost: usage from system.billing.usage priced with system.billing.list_prices, through a SQL warehouse, totalled by product, SKU, workspace and day. Prices are list prices, before discounts and commit credits, so the total is an estimate of the bill. Default period: this month so far (UTC).",
  params: {
    since: "first day, YYYY-MM-DD, default the first of this month",
    until: "end day, exclusive, YYYY-MM-DD, default tomorrow (today included)",
    top: "rows kept per breakdown, default 15",
    warehouse: "SQL warehouse id, optional (default DATABRICKS_WAREHOUSE_ID or the first running one)",
  },
  returns:
    "{period:{since, until}, currency, total, unpriced, byProduct:[{product, cost, quantity}], bySku:[{sku, product, unit, cost, quantity}], byWorkspace:[{workspace, cost}], byDay:[{day, cost}], warehouse, rows, truncated, note, error?}",
  example: 'await scripts.run("spend", { since: "2026-11-01", until: "2026-12-01" })',
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const num = (x) => (x == null ? 0 : Number(x));
const round = (x) => Math.round(x * 100) / 100;

export default async function ({ databricks }, { since, until, top = 15, warehouse } = {}) {
  const now = new Date();
  const day = (d) => d.toISOString().slice(0, 10);
  since ??= day(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
  until ??= day(new Date(now.getTime() + 86_400_000));
  if (!DAY.test(since) || !DAY.test(until)) throw new Error("since and until are YYYY-MM-DD");
  const stmt = `
    SELECT u.usage_date AS day, u.workspace_id, u.billing_origin_product AS product, u.sku_name, u.usage_unit AS unit,
           SUM(u.usage_quantity) AS quantity,
           SUM(u.usage_quantity * p.pricing.\`default\`) AS cost,
           SUM(CASE WHEN p.sku_name IS NULL THEN u.usage_quantity ELSE 0 END) AS unpriced_quantity,
           MAX(p.currency_code) AS currency
    FROM system.billing.usage u
    LEFT JOIN system.billing.list_prices p
      ON u.sku_name = p.sku_name AND u.cloud = p.cloud
     AND u.usage_end_time >= p.price_start_time
     AND (p.price_end_time IS NULL OR u.usage_end_time < p.price_end_time)
    WHERE u.usage_date >= DATE '${since}' AND u.usage_date < DATE '${until}'
    GROUP BY 1, 2, 3, 4, 5`;
  const r = await databricks.sql(stmt, { rowLimit: 20000, warehouse });
  const out = { period: { since, until }, warehouse: r.warehouse, rows: r.rowCount, truncated: r.truncated, note: "list prices from system.billing.list_prices, before discounts and commit credits; usage lags by hours" };
  if (r.error || r.timedOut) return { ...out, error: r.error?.message ?? r.note, state: r.state };
  const sum = (key, shape) => {
    const m = new Map();
    for (const x of r.rows) {
      const k = key(x);
      const e = m.get(k) ?? shape(x);
      e.cost += num(x.cost);
      e.quantity = (e.quantity ?? 0) + num(x.quantity);
      m.set(k, e);
    }
    return [...m.values()].map((e) => ({ ...e, cost: round(e.cost), quantity: e.quantity == null ? undefined : round(e.quantity) })).sort((a, b) => b.cost - a.cost);
  };
  out.currency = r.rows.find((x) => x.currency)?.currency ?? null;
  out.total = round(r.rows.reduce((s, x) => s + num(x.cost), 0));
  out.unpriced = round(r.rows.reduce((s, x) => s + num(x.unpriced_quantity), 0));
  out.byProduct = sum((x) => x.product, (x) => ({ product: x.product, cost: 0 })).slice(0, top);
  out.bySku = sum((x) => x.sku_name, (x) => ({ sku: x.sku_name, product: x.product, unit: x.unit, cost: 0 })).slice(0, top);
  out.byWorkspace = sum((x) => x.workspace_id, (x) => ({ workspace: x.workspace_id, cost: 0 })).slice(0, top).map(({ quantity, ...e }) => e);
  out.byDay = sum((x) => x.day, (x) => ({ day: x.day, cost: 0 })).map(({ quantity, ...e }) => e).sort((a, b) => (a.day < b.day ? -1 : 1));
  return out;
}
