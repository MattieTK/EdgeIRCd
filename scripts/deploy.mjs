// Deploys with the secrets from .env: `npm run deploy`, or `node scripts/deploy.mjs [cf deploy options]`.
//
// `cf deploy --secrets-file` uploads every key of the file it is given as a secret, and .env
// also holds settings that are not secrets. So this passes it a temporary file with only the
// secrets in it, and removes the file afterwards.
//
// With no .env (Workers Builds, behind the Deploy to Cloudflare button, or other CI) it takes
// the secrets from environment variables of the same names. If there are none either, it
// deploys without uploading any, which leaves the Worker's existing secrets as they are.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";

/** The bindings declared with `bindings.secret()` in cloudflare.config.ts. */
const SECRETS = ["OPERS", "CLOAK_KEY", "CLOUDFLARE_DNS_TOKEN"];

const ci = Boolean(process.env.CI || process.env.WORKERS_CI);
let env = {};
try {
	env = parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8"));
} catch {
	if (!ci) {
		console.error("No .env file. Copy .env.example to .env and edit it first.");
		process.exit(1);
	}
}

const secrets = {};
for (const name of SECRETS) {
	const value = process.env[name] ?? env[name];
	if (value !== undefined) secrets[name] = value;
}
const missing = SECRETS.filter((name) => !(name in secrets));
if (missing.length) console.warn(`Not set here, so left as deployed: ${missing.join(", ")}`);

// Workers Builds names the Worker it deploys to in Wrangler's variables. `cf` reads its own.
const childEnv = { ...process.env };
childEnv.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME ??= process.env.WRANGLER_CI_OVERRIDE_NAME;
childEnv.CLOUDFLARE_CI_MATCH_WORKER_TAG ??= process.env.WRANGLER_CI_MATCH_TAG;
for (const [name, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[name];

const args = ["cf", "deploy", ...process.argv.slice(2)];
const dir = mkdtempSync(join(tmpdir(), "edgeircd-"));
let status = 1;
try {
	if (Object.keys(secrets).length) {
		const file = join(dir, "secrets.json");
		writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
		args.push("--secrets-file", file);
	}
	const run = spawnSync("npx", args, { stdio: "inherit", cwd: new URL("..", import.meta.url), env: childEnv });
	status = run.status ?? 1;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
