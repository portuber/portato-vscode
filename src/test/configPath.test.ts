import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { DaemonClient } from "../daemonClient";
import { configArgs, configPathOf, computedConfigPath, daemonConfigPath } from "../configPath";
import { makeTempDir, startFakeDaemon } from "./fakeDaemon";

const CUSTOM = "/srv/portato/custom.yaml";

describe("configPathOf", () => {
  it("accepts the protocol-1 body and returns config_path", () => {
    assert.equal(configPathOf({ protocol: 1, config_path: CUSTOM }), CUSTOM);
  });

  it("rejects any other protocol version outright", () => {
    assert.equal(configPathOf({ protocol: 2, config_path: CUSTOM }), null);
    assert.equal(configPathOf({ protocol: "1", config_path: CUSTOM }), null);
    assert.equal(configPathOf({ config_path: CUSTOM }), null);
  });

  it("rejects a missing, empty or relative config_path", () => {
    assert.equal(configPathOf({ protocol: 1 }), null);
    assert.equal(configPathOf({ protocol: 1, config_path: "" }), null);
    assert.equal(configPathOf({ protocol: 1, config_path: "portato/config.yaml" }), null);
    assert.equal(configPathOf({ protocol: 1, config_path: 42 }), null);
  });

  it("rejects a body that is not an object", () => {
    assert.equal(configPathOf(null), null);
    assert.equal(configPathOf(undefined), null);
    assert.equal(configPathOf(CUSTOM), null);
  });
});

describe("computedConfigPath", () => {
  const xdg = process.env["XDG_CONFIG_HOME"];

  after(() => {
    if (xdg === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = xdg;
  });

  it("is <ConfigHome>/portato/config.yaml", () => {
    process.env["XDG_CONFIG_HOME"] = "/tmp/xdgcfg";
    assert.equal(computedConfigPath(), path.join("/tmp/xdgcfg", "portato", "config.yaml"));
  });
});

describe("configArgs", () => {
  it("is --config <path> for a known path and empty otherwise", () => {
    assert.deepEqual(configArgs(CUSTOM), ["--config", CUSTOM]);
    assert.deepEqual(configArgs(null), []);
    assert.deepEqual(configArgs(undefined), []);
    assert.deepEqual(configArgs(""), []);
  });
});

describe("daemonConfigPath", () => {
  let dir: string;

  before(async () => {
    dir = await makeTempDir();
  });

  after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  /** What daemonConfigPath sees when a daemon answers every request with `raw`. */
  async function served(status: number, raw: string): Promise<string | null> {
    const daemon = await startFakeDaemon({
      dir,
      handler: (_req, res) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(raw);
      },
    });
    try {
      const client = await DaemonClient.create(daemon.socketPath);
      try {
        return await daemonConfigPath(client);
      } finally {
        client.destroy();
      }
    } finally {
      await daemon.close();
    }
  }

  it("no client (daemon down) is null, without any request", async () => {
    assert.equal(await daemonConfigPath(undefined), null);
  });

  it("a daemon serving GET /info yields its config_path", async () => {
    assert.equal(
      await served(200, JSON.stringify({ protocol: 1, config_path: CUSTOM })),
      CUSTOM,
    );
  });

  it("a daemon older than v1.12.0 answers 404: null, never an error", async () => {
    assert.equal(await served(404, JSON.stringify({ error: "not found" })), null);
  });

  it("any other answer or failure is null too", async () => {
    assert.equal(await served(500, JSON.stringify({ error: "resolve config path: gone" })), null);
    assert.equal(await served(200, JSON.stringify({ protocol: 2, config_path: CUSTOM })), null);
    assert.equal(await served(200, "<html>not the daemon</html>"), null);
    // No daemon at the socket at all: a transport failure.
    const gone = await DaemonClient.create(path.join(dir, "missing.sock"));
    try {
      assert.equal(await daemonConfigPath(gone), null);
    } finally {
      gone.destroy();
    }
  });
});
