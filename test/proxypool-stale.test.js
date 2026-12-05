import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "fake-mihomo.mjs");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function version(port, secret) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/version",
        headers: { Authorization: `Bearer ${secret}` },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("condition timed out");
}

test("apply cleans an orphaned mihomo that holds the controller port", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webgate-stale-"));
  const proxyDir = path.join(dir, "proxy");
  fs.mkdirSync(proxyDir, { recursive: true });
  const configFile = path.join(proxyDir, "config.yaml");
  const [proxyPort, controllerPort] = await Promise.all([freePort(), freePort()]);
  const proxies = [
    {
      name: "stale-node",
      type: "ss",
      server: "127.0.0.1",
      port: 1,
      cipher: "aes-128-gcm",
      password: "x",
    },
  ];
  const staleSecret = "stale-secret";
  fs.writeFileSync(
    configFile,
    YAML.stringify({
      "mixed-port": proxyPort,
      "external-controller": `127.0.0.1:${controllerPort}`,
      secret: staleSecret,
      proxies,
      "proxy-groups": [{ name: "POOL", type: "select", proxies: ["stale-node"] }],
      rules: ["MATCH,POOL"],
    }),
  );
  const stale = spawn(process.execPath, [fixture, "-d", proxyDir, "-f", configFile], {
    stdio: "ignore",
  });
  const exited = new Promise((resolve) => stale.once("exit", resolve));

  try {
    await waitFor(async () => (await version(controllerPort, staleSecret)) === 200);

    process.env.DATA_DIR = dir;
    process.env.PROXY_PORT = String(proxyPort);
    process.env.PROXY_CONTROLLER_PORT = String(controllerPort);
    process.env.MIHOMO_PATH = fixture;
    process.env.AUTO_FASTEST = "0";
    const { proxyPool } = await import("../src/proxypool.js");

    // Start a fresh pool on the same ports: apply must kill the orphan before
    // spawning, otherwise the old secret answers and startup times out.
    const status = await proxyPool.apply(proxies);
    await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("stale mihomo survived")), 3000)),
    ]);
    assert.equal(status.running, true);
    assert.deepEqual(status.nodes, ["stale-node"]);
    assert.equal(await version(controllerPort, proxyPool.secret), 200);
    await proxyPool.stop({ persist: false });
  } finally {
    if (stale.exitCode === null && stale.signalCode === null) stale.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
