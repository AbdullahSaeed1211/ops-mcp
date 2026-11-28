# Contributing

Contributions are welcome. This guide covers setup, checks, conventions and how to add a composite tool.

## Setup

Requires Node.js 22 or newer.

```sh
git clone https://github.com/AbdullahSaeed1211/ops-mcp.git
cd ops-mcp
npm install
npm test
```

To run the gateway locally against a CRM, see [Quick start](README.md#quick-start). `npx wrangler dev` runs it in the Workers runtime; for that, copy `wrangler.example.jsonc` to `wrangler.jsonc` (git-ignored).

## Checks

`npm test` runs `node --test test/unit`. Run it before every pull request. The other files in `test/` are harnesses for a live gateway and CRM (see [Testing](README.md#testing)); run the ones your change touches when you have a CRM to point at, and say which you ran in the pull request.

If you change a tool definition or a profile, regenerate the tool reference and commit the result:

```sh
npm run docs:tools
```

## Conventions

- JavaScript ES modules, no TypeScript, no build step. The code must run unchanged on Cloudflare Workers and Node, so `src/core.mjs`, `src/app.mjs` and the composite tools use no Node-only APIs.
- Keep comments to one terse line that explains why, not what.
- Keep the gateway stateless. Caches are in-memory and bounded; do not add storage that must survive a restart.
- Never make a write retry. Reads that go through `src/crm.mjs` already retry once.
- Tools return compact JSON with names instead of ids, and a failure returns an error result with a message a person can act on.
- The `daily` profile (`DAILY` in `src/core.mjs`) is a stable contract of 13 tools. Adding, removing or renaming a tool in it is a breaking change; say so in the pull request.
- Documentation follows the same rules as the existing docs: sentence case headings, no em dashes or en dashes, conclusion first, current behaviour only, no changelog sections.
- Conventional Commits for commit messages (`feat:`, `fix:`, `docs:`, `test:`).

## Adding a composite tool

1. **Pick the file.** Put the tool in the area file that fits: `agent.mjs`, `admin.mjs`, `agency.mjs`, `dialer.mjs`, `billing.mjs` or `staff.mjs`. A new area is a new file with the same three exports.
2. **Define it.** Add an entry to the file's `*_TOOLS` array: `name`, `description` (what it returns and any caveat the model needs), `inputSchema` (use the `obj` and `str` helpers; list required inputs), and `annotations: { readOnlyHint: true }` if it only reads.
3. **Implement it.** Add a branch in the file's `call*Tool` function. Build on `crmClient(ctx)` from `src/crm.mjs` (`api`, `members`, `pick`, `listAll`, `findOrg`) so reads retry and lookups are cached. Run independent CRM calls with `Promise.all`; fewer sequential steps is the point. Return `out(...)` or `fail(...)`.
4. **Register a new area.** If you added a file, import its `*_TOOLS`, `call*Tool` and `is*Tool` in `src/core.mjs`, add the tools to `COMPOSITES`, and add a branch in `dispatch`.
5. **Place it in profiles.** Add the name to `DAILY` or `STAFF` in `src/core.mjs` if it belongs there; the `agent`, `admin` and `full` profiles take tools by area. Do not add to `DAILY` lightly.
6. **Test it.** Add a unit test in `test/unit` with a stub `fetchImpl` that returns the CRM's JSON shapes (`{ ok, data }`); cover the success path and one failure.
7. **Document it.** Run `npm run docs:tools`, check the diff in `docs/TOOLS.md`, and add the tool to the README table in [What you can ask it to do](README.md#what-you-can-ask-it-to-do) if it opens a new capability.

## Keeping tenant names out of the repository

This repository is public and generic. Do not commit customer, tenant, company or person names, real domains, account identifiers, project names or DNS targets, in code, tests, docs, examples or commit messages. Use `acme`, `crm.example.com` and `mcp.example.com`. Real deployment values belong in `wrangler.jsonc` (git-ignored), `.dev.vars` (git-ignored) or the host's environment settings.

## Reporting problems

Open a GitHub issue with the steps to reproduce, what you expected, what happened, the profile and runtime (Workers or Node) you used, and the tool's `_meta` and log line if you have them. Do not paste tokens. Report security problems privately, as described in [SECURITY.md](SECURITY.md).
