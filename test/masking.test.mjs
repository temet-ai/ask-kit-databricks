import { test } from "node:test";
import assert from "node:assert/strict";
import { mask, redact, loginProblem, makeDatabricks, NO_LOGIN, LOGIN_EXPIRED } from "../databricks.mjs";

const FAKE_PAT = "dapi" + "0123456789abcdef0123456789abcdef";
const FAKE_OAUTH = "dose" + "0123456789abcdef0123456789abcdef";
const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop";

test("mask: token shapes", () => {
  for (const t of [FAKE_PAT, FAKE_OAUTH, FAKE_JWT, "ghp_" + "a".repeat(30), "AKIA" + "A".repeat(16)]) {
    const m = mask(`value ${t} end`);
    assert.ok(!m.includes(t), m);
  }
  assert.match(mask(`Authorization: Bearer ${FAKE_PAT}`), /Authorization: \*\*\*/);
  assert.match(mask("curl -H 'Bearer abcdefghijkl1234'"), /Bearer \*\*\*/);
  assert.equal(mask("https://user:hunter2pass@example.com/x"), "https://***@example.com/x");
  assert.match(mask('{"client_secret": "abcdef"}'), /"client_secret": "\*\*\*"/);
  assert.match(mask("DB_PASSWORD=hunter2 and API_KEY: 'abc'"), /DB_PASSWORD=\*\*\*.*API_KEY: \*\*\*/);
  assert.match(mask("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"), /PRIVATE KEY----- \*\*\*/);
});

test("mask: the environment's own secrets", () => {
  process.env.DATABRICKS_TOKEN = "an-opaque-secret-value-123";
  try {
    assert.equal(mask("x an-opaque-secret-value-123 y"), "x *** y");
  } finally {
    delete process.env.DATABRICKS_TOKEN;
  }
});

test("redact: secret keys, pairs and pagination", () => {
  const r = redact({
    token_value: "abc",
    token_info: { token_id: "id1", comment: "ci", creation_time: 1 },
    next_page_token: "keep-me",
    client_secret: "s3",
    password: "pw",
    activation_url: "https://x/y?z",
    storage_credential_name: "cred1",
    spark_conf: { "spark.hadoop.fs.s3a.secret.key": "zzz", "spark.executor.memory": "4g" },
    env: [{ key: "DB_PASSWORD", value: "hunter2" }, { key: "REGION", value: "eu" }],
    note: `see ${FAKE_PAT}`,
  });
  assert.equal(r.token_value, "***");
  assert.equal(r.token_info.token_id, "id1");
  assert.equal(r.next_page_token, "keep-me");
  assert.equal(r.client_secret, "***");
  assert.equal(r.password, "***");
  assert.equal(r.activation_url, "***");
  assert.equal(r.storage_credential_name, "cred1");
  assert.equal(r.spark_conf["spark.hadoop.fs.s3a.secret.key"], "***");
  assert.equal(r.spark_conf["spark.executor.memory"], "4g");
  assert.equal(r.env[0].value, "***");
  assert.equal(r.env[1].value, "eu");
  assert.ok(!r.note.includes(FAKE_PAT));
});

test("run: output of a created token is masked, JSON and text", async () => {
  const d = makeDatabricks({ act: true, executor: async () => ({ code: 0, out: JSON.stringify({ token_value: FAKE_PAT, token_info: { token_id: "t1" } }), err: "" }) });
  const r = await d.run("tokens", "create");
  assert.ok(!r.out.includes(FAKE_PAT));
  assert.match(r.out, /"token_value":"\*\*\*"/);
  const t = makeDatabricks({ executor: async () => ({ code: 0, out: `plain ${FAKE_OAUTH} text`, err: `err ${FAKE_PAT}` }) });
  const x = await t.run("fs", "cat", "dbfs:/x");
  assert.ok(!x.out.includes(FAKE_OAUTH) && !x.err.includes(FAKE_PAT));
});

test("token-management and secrets responses never leak", async () => {
  const d = makeDatabricks({ act: true, executor: async () => ({ code: 0, out: JSON.stringify({ token_value: FAKE_PAT, secret: FAKE_OAUTH, secret_hash: "h" }), err: "" }) });
  for (const args of [["token-management", "create-obo-token", "--json", "{}"], ["service-principal-secrets-proxy", "create", "1"]]) {
    const r = await d.run(...args);
    assert.ok(!r.out.includes(FAKE_PAT) && !r.out.includes(FAKE_OAUTH), r.out);
  }
});

test("login problems become one clear message", async () => {
  assert.equal(loginProblem("Error: default auth: cannot configure default credentials, please check https://x"), NO_LOGIN);
  assert.equal(loginProblem("cannot parse config file: no configuration file found at ~/.databrickscfg"), NO_LOGIN);
  assert.equal(loginProblem("Error: invalid_grant: refresh token expired"), LOGIN_EXPIRED);
  assert.equal(loginProblem("Error: Unauthorized"), LOGIN_EXPIRED);
  assert.equal(loginProblem("Error: table not found"), null);
  const d = makeDatabricks({ executor: async () => ({ code: 1, out: "", err: "Error: default auth: cannot configure default credentials, please check x" }) });
  const r = await d.run("jobs", "list");
  assert.equal(r.loginProblem, NO_LOGIN);
  await assert.rejects(() => d.json("jobs", "list"), /no login: the human runs `databricks auth login/);
});
