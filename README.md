# ask-kit-databricks

An [ask-kit](https://github.com/temet-ai/ask-kit) kit that lets your coding agent's `ask` tool
answer questions about a Databricks workspace or account, and act on it when asked. A cheap model
runs the Databricks CLI and its REST API outside your agent's context, with your own login, and
answers with full table names, job and run ids, warehouse ids, bundle targets and paths.

Questions of the kinds its bench holds, which agents had answered by hand:

- Which workspaces and profiles are configured, which one is in use, and who am I there?
- Which catalogs, schemas and tables are there, and what is in this table (columns, owner, tags, last changed)?
- Who can read this table, and what grants does this group have?
- Which jobs failed recently, and why (the failing task and its error)?
- Which SQL warehouses exist, are they running, and what size?
- What does this bundle deploy to target `prod`, and where (host, root path, resources, variables)?
- Which groups exist, and who is in this one?
- What did Databricks cost this month, by product, SKU and workspace?

## Install

You need [ask-kit](https://github.com/temet-ai/ask-kit#set-it-up), Node 20 or later and the
[Databricks CLI](https://docs.databricks.com/dev-tools/cli/install) (`databricks`, tested with
v1.28.0), signed in by you (`databricks auth login --host <workspace url>`). The kit cannot sign
in; without a login it says so and the answers that need none (a bundle read from its files)
still work.

Paste this into your agent:

```
Read ~/.config/ask-kit/AGENTS.md, then add this kit: github.com/temet-ai/ask-kit-databricks
```

Or run it yourself:

```sh
ask-kit kit install temet-ai/ask-kit-databricks        # shows what it reads, changes and runs
ask-kit kit install temet-ai/ask-kit-databricks --yes  # installs and enables it
```

Restart your agents so `ask` lists `databricks`.

## Settings

| Setting | Default | What it is |
|---|---|---|
| `DATABRICKS_CONFIG_PROFILE` | the CLI's own default | the profile in `~/.databrickscfg` to use |
| `DATABRICKS_WAREHOUSE_ID` | the first running SQL warehouse (the answer says which) | the warehouse for SQL questions: spend, grants by principal, `DESCRIBE DETAIL` |
| `WORKDIR` | the folder your agent works in | the bundle folder, the one holding `databricks.yml` |

Set them in the environment or in ask-kit's config as `domains.databricks.settings.<KEY>`. The CLI
also reads its own `DATABRICKS_HOST`, `DATABRICKS_TOKEN` and the rest of its environment.

## What it carries

| | |
|---|---|
| Scripts | `workspace` (profiles, the one in use, who you are, SQL warehouses with state and size), `table-info` (catalogs, schemas, tables, and one table's columns, owner, comment, tags, created and last changed), `access` (grants on a securable with inheritance and readers, what a principal was granted, groups and their members), `job-failures` (failed runs with the failing task and its error), `bundle-info` (what a bundle deploys to a target and where, from `bundle validate` or from the files), `spend` (cost by product, SKU, workspace and day from `system.billing`) |

Each script also runs with no model: `ask-kit run databricks workspace`, or
`ask(do: "databricks.workspace")` from an agent.

The investigator can also call any CLI command (`databricks.run("jobs", "list")`), the REST API
(`databricks.api("GET", "/api/2.0/...")`) and SQL (`databricks.sql("SELECT ...")`) itself.

## What it can change

When the request asks for a change, it can do whatever the CLI can with your login's rights: run
or cancel a job, start or stop a warehouse, deploy or destroy a bundle, create or delete objects,
grant and revoke, import to the workspace, copy files, run SQL that writes. A question never
changes anything: `databricks.mjs` sorts every command, every `api` method and every SQL
statement into reading or changing, and a changing call is refused unless the caller asked for a
change (`act`). Commands that would wait for a run get `--no-wait`. Two kinds of call are refused
with or without `act`.

## What it refuses

- output whose purpose is a credential: `auth token`, `auth env`, `secrets get-secret`,
  temporary credential generation, token and secret endpoints. Tokens created on request
  (`tokens create`) are masked in what comes back;
- what needs a person or never ends: `auth login`, `configure`, `psql`, `bundle open`,
  `apps run-local`, `--watch`, `--follow`.

Token shapes (`dapi...`, `dose...`, JWTs, `Bearer` headers), URL passwords and values of keys named
token, secret or password are masked in everything the investigator sees.

## Tested how

There is no Databricks login where this kit was built, so every workspace call was tested offline,
against fixtures in the shapes the CLI and REST API return, with made-up values. Run live: the CLI's
`--version`, `bundle schema`, the parsing of a sample `databricks.yml` with includes and targets,
and the refusal of every workspace call without a login. Expect shape differences against a real
workspace (for example `auth profiles` and SCIM list output): the scripts accept both an array and
the wrapped form, and report the CLI's error rather than guess. Run `ask-kit kit test databricks`
in a folder with a bundle and a login to check the bench against a real workspace.

```sh
npm test    # offline: classifier, masking, SQL classification, bundle parsing, every script, routing
```

## Licence

MIT.
