import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRiskExplainer } from "./risk-explanation.mjs";

const run = promisify(execFile);
const explain = createRiskExplainer();
const project = fileURLToPath(new URL("../", import.meta.url));
const port = Number(process.env.FLASHSQUAD_DEMO_PORT ?? "4318");
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new RangeError("Invalid demo port");
const host = "127.0.0.1";
const origin = `http://${host}:${port}`;
const staticFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.mjs", ["app.mjs", "text/javascript; charset=utf-8"]],
  ["/receipt.json", ["receipt.json", "application/json; charset=utf-8"]],
  ["/combined.json", ["combined.json", "application/json; charset=utf-8"]],
  ["/worker.json", ["worker.json", "application/json; charset=utf-8"]],
]);
let scratch;
let executing = false;

async function prepare() {
  const work = await mkdtemp(join(tmpdir(), "flashsquad-desk."));
  try {
    await Promise.all([
      ...["src", "script", "test", "foundry.toml"].map((name) => cp(join(project, name), join(work, name), { recursive: true })),
      ...["lib", "node_modules"].map((name) => symlink(join(project, name), join(work, name), "dir")),
    ]);
    await run("forge", ["build", "--offline"], { cwd: work, timeout: 120_000, maxBuffer: 2_000_000 });
    return work;
  } catch (error) {
    await rm(work, { recursive: true, force: true });
    throw error;
  }
}

function respond(response, code, body, type = "text/plain; charset=utf-8") {
  response.writeHead(code, {
    "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  response.end(body);
}

const server = createServer(async (request, response) => {
  if (request.headers.host !== `${host}:${port}`) {
    respond(response, 403, "Use the advertised local address.");
    return;
  }
  const { pathname: path, searchParams } = new URL(request.url, origin);
  const asset = staticFiles.get(path);
  if (request.method === "GET" && asset) {
    try {
      respond(response, 200, await readFile(join(project, "demo", asset[0])), asset[1]);
    } catch {
      respond(response, 404, "Demo asset missing.");
    }
    return;
  }
  if (request.method === "GET" && path === "/api/agents") {
    try {
      const { stdout } = await run(process.execPath, ["script/verify-receipt.mjs"], {
        cwd: project,
        env: { PATH: process.env.PATH, FLASHSQUAD_ENS_NAMESPACE: "flashsquad.eth" },
        timeout: 25_000,
      });
      respond(response, 200, stdout, "application/json; charset=utf-8");
    } catch (error) {
      console.error(error.stderr || error.message);
      respond(response, 503, "Could not verify the public ENS records.");
    }
    return;
  }
  if (request.method !== "POST" || !["/api/demo", "/api/explain"].includes(path)) {
    respond(response, 404, "Not found.");
    return;
  }
  if (request.headers.origin && request.headers.origin !== origin) {
    respond(response, 403, "Run requests must come from the local demo.");
    return;
  }
  const scenario = searchParams.get("scenario") ?? "alone";
  if (!["alone", "combined"].includes(scenario)) {
    respond(response, 404, "Unknown demo scenario.");
    return;
  }
  if (path === "/api/explain") {
    const explanation = await explain(scenario);
    respond(response, 200, JSON.stringify(explanation), "application/json; charset=utf-8");
    return;
  }
  if (executing) {
    respond(response, 409, "A run is already in progress.");
    return;
  }
  executing = true;
  try {
    scratch ??= await prepare();
    const { stdout } = await run(process.execPath, ["script/local-demo.mjs"], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH, TMPDIR: tmpdir(), DEMO_NETWORK: "local", DEMO_STRATEGY: "liquidation",
        DEMO_LIQUIDATION_SKEW: scenario === "combined" ? "1" : "0",
      },
      timeout: 90_000,
    });
    const result = JSON.parse(stdout);
    const strategy = scenario === "combined" ? "LIQUIDATION_PLUS_ARB" : "LIQUIDATION_ALONE";
    if (result.strategy !== strategy || result.environment !== "local-anvil" || !result.allowed || !result.blocked?.hash) {
      throw new Error("Local chain receipt is incomplete");
    }
    respond(response, 200, JSON.stringify(result), "application/json; charset=utf-8");
  } catch (error) {
    console.error(error.stderr || error.message);
    respond(response, 500, "The local fixture could not complete.");
  } finally {
    executing = false;
  }
});

server.listen(port, host, () => console.log(`FlashSquad desk available at ${origin}`));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }));
}
