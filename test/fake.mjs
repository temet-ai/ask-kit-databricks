// A fake `databricks` executor: answers by the first matching rule, with made-up (ACME) values.
import { makeDatabricks } from "../databricks.mjs";

/** rules: [[regexOnJoinedArgs, response | (args) => response]]; a response is an object (JSON) or {code, out, err}. */
export function fake(rules, opts = {}) {
  const calls = [];
  const executor = async (args, o) => {
    const line = args.join(" ");
    calls.push(line);
    for (const [re, resp] of rules) {
      if (re.test(line)) {
        const r = typeof resp === "function" ? resp(args, o) : resp;
        if (r && typeof r === "object" && "code" in r && "out" in r) return { err: "", ...r };
        return { code: 0, out: JSON.stringify(r), err: "" };
      }
    }
    return { code: 1, out: "", err: `Error: no fixture for: ${line}` };
  };
  const d = makeDatabricks({ executor, ...opts });
  d.calls = calls;
  return d;
}

export const runScript = async (name, databricks, params) => (await import(`../scripts/${name}.mjs`)).default({ databricks }, params);

/** The statement-execution API as a rule: `rows` come back as a finished statement. */
export const statement = (columns, rows, extra = {}) => (args) => ({
  statement_id: "01ef-0000",
  status: { state: "SUCCEEDED" },
  manifest: { schema: { columns: columns.map(([name, type_name], position) => ({ name, type_name, position })) }, total_row_count: rows.length, truncated: false },
  result: { data_array: rows },
  ...extra,
});
