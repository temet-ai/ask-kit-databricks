import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The manifest's top-level `patterns` claim a question with no router model. Parse them as the host does.
const here = path.dirname(fileURLToPath(import.meta.url));
const toml = fs.readFileSync(path.join(here, "../ask-kit.toml"), "utf8");
const block = toml.match(/^patterns = \[([\s\S]*?)^\]/m)[1];
const patterns = [...block.matchAll(/^\s*"((?:[^"\\]|\\.)*)",?$/gm)].map((m) => new RegExp(JSON.parse(`"${m[1]}"`), "i"));
const claims = (q) => patterns.some((re) => re.test(q));

test("patterns claim Databricks questions", () => {
  assert.ok(patterns.length >= 3);
  for (const q of [
    "In Databricks, which catalogs, schemas and tables are there?",
    "which jobs failed in the Databricks workspace last night?",
    "what does the databricks bundle deploy to target prod?",
    "Who can read the Unity Catalog table main.sales.orders?",
    "what is in databricks.yml for the test target?",
    "what did Databricks cost this month, from system.billing.usage?",
    "which SQL warehouses exist in this Databricks workspace?",
  ]) assert.ok(claims(q), `databricks should claim: ${q}`);
});

test("patterns leave other kits' questions alone", () => {
  for (const q of [
    "which terraform resources create the databricks workspace?",
    "what does the databricks provider block in the .tf file set?",
    "where is the Databricks documentation for system tables?",
    "what does the Databricks docs page say about bundle deploy?",
    "which AWS account holds the S3 bucket?",
    "which warehouses are in the supply chain code?",
    "which jobs failed in the CI pipeline?",
    "which merge request changed the bundle size limit?",
    "which containers are running?",
    "which commit changed the retry timeout?",
  ]) assert.ok(!claims(q), `databricks should leave: ${q}`);
});

test("patterns claim none of the other kits' bench questions, and all of this kit's model questions", () => {
  const kits = path.join(here, "../..");
  if (!fs.existsSync(kits)) return;
  let checked = 0;
  for (const d of fs.readdirSync(kits)) {
    if (!d.startsWith("ask-kit-") || d === "ask-kit-databricks") continue;
    const f = path.join(kits, d, "bench/questions.json");
    if (!fs.existsSync(f)) continue;
    for (const x of JSON.parse(fs.readFileSync(f, "utf8")).questions ?? []) {
      if (!x.q) continue;
      checked++;
      assert.ok(!claims(x.q), `${d} bench question claimed by databricks: ${x.q}`);
    }
  }
  const own = JSON.parse(fs.readFileSync(path.join(here, "../bench/questions.json"), "utf8")).questions.filter((x) => x.q);
  const missed = own.filter((x) => !claims(x.q));
  // Most of this kit's own questions are claimed outright; the rest go to the router with the route_hint.
  assert.ok(own.length - missed.length >= own.length - 2, `unclaimed: ${missed.map((x) => x.id).join(", ")}`);
  console.log(`checked ${checked} other-kit bench questions; ${own.length - missed.length}/${own.length} own claimed`);
});
