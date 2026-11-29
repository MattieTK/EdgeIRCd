// Deploys with the secrets from .env: `npm run deploy`, or `node scripts/deploy.mjs [cf deploy options]`.
//
// `cf deploy --secrets-file` uploads every key of the file it is given as a secret, and .env
// also holds settings that are not secrets. So this passes it a temporary file with only the
// secrets in it, and removes the file afterwards.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";

/** The bindings declared with `bindings.secret()` in cloudflare.config.ts. */
const SECRETS = ["OPERS", "CLOAK_KEY", "CLOUDFLARE_DNS_TOKEN"];

let env;
try {
	env = parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8"));
} catch {
	console.error("No .env file. Copy .env.example to .env and edit it first.");
	process.exit(1);
}

const secrets = Object.fromEntries(SECRETS.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
const missing = SECRETS.filter((name) => !(name in secrets));
if (missing.length) console.warn(`Not in .env, so left as deployed: ${missing.join(", ")}`);

const dir = mkdtempSync(join(tmpdir(), "edgeircd-"));
const file = join(dir, "secrets.json");
let status = 1;
try {
	writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
	const run = spawnSync("npx", ["cf", "deploy", "--secrets-file", file, ...process.argv.slice(2)], {
		stdio: "inherit",
		cwd: new URL("..", import.meta.url),
	});
	status = run.status ?? 1;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
