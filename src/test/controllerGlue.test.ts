// Controller glue test: drives the REAL PortatoController wiring (discovery
// -> client -> SSE -> tree/statusbar/logs) against a fake daemon on a
// temporary unix socket, with vscode aliased to the stub (esbuild.js).
// Hermetic: PORTATO_SOCKET env override short-circuits discovery, so the
// host machine's daemon marker/runtime paths are never consulted.
//
// These tests pin the adopt/teardown lifecycle at the seam the unit tests
// cannot see (constructor surface, context keys, status bar updates, dispose
// ordering), plus the commands that target the daemon's config. The
// scenarios stay deliberately small; anything deeper belongs in the pure
// modules' own suites.

import * as assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// vscode -> src/test/vscodeStub.ts through the esbuild alias. The stub's
// shared state is the assertion surface for context keys and UI calls.
import {
  type OutputChannelStub,
  type StatusBarItemStub,
  lastContext,
  resetStub,
  stubState,
} from "./vscodeStub";
import { PortatoController } from "../extension";
import { computedConfigPath } from "../configPath";
import {
  type FakeHandler,
  type FakeDaemon,
  startFakeDaemon,
} from "./fakeDaemon";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const TUBERS = [
  {
    name: "web",
    type: "local",
    local: "localhost:8080",
    remote: "example.com:80",
    state: "connected",
    connected_at: "2026-10-25T10:00:00Z",
  },
  {
    name: "db",
    type: "local",
    local: "localhost:5432",
    remote: "example.com:5432",
    state: "off",
    connected_at: "0001-01-01T00:00:00Z",
  },
];

const ctx: {
  dir: string;
  daemon: FakeDaemon | undefined;
  handler: { fn: FakeHandler };
  controller: PortatoController | undefined;
} = { dir: "", daemon: undefined, handler: { fn: () => {} }, controller: undefined };

function tubersRequests(): number {
  return ctx.daemon!.requests.filter((r) => r.url === "/tubers").length;
}

function eventsRequests(): number {
  return ctx.daemon!.requests.filter((r) => r.url === "/events").length;
}

function bar(): StatusBarItemStub {
  const items = stubState.statusBarItems;
  const item = items[items.length - 1];
  assert.ok(item, "no status bar item was created");
  return item;
}

const happyHandler: FakeHandler = (req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: "1.11.0" }));
    return;
  }
  if (req.url === "/tubers") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(TUBERS));
    return;
  }
  if (req.url === "/logs") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
    return;
  }
  if (req.url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
    res.write("data: {}\n\n");
    return; // never end: the stream stays open
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
};

before(async () => {
  ctx.dir = await fsp.mkdtemp(path.join(os.tmpdir(), "portato-glue-"));
  ctx.handler.fn = happyHandler;
  ctx.daemon = await startFakeDaemon({
    dir: ctx.dir,
    handler: (req, res, body) => ctx.handler.fn(req, res, body),
  });
  process.env.PORTATO_SOCKET = ctx.daemon.socketPath;
});

after(async () => {
  ctx.controller?.dispose();
  await ctx.daemon?.close();
  delete process.env.PORTATO_SOCKET;
  await fsp.rm(ctx.dir, { recursive: true, force: true });
});

test("adopts a live daemon: viewState ok, daemonRunning true, live bar", async () => {
  resetStub();
  const controller = new PortatoController();
  ctx.controller = controller;
  try {
    await controller.connect();
    await sleep(300);

    assert.equal(lastContext("portato:viewState"), "ok");
    assert.equal(lastContext("portato:daemonRunning"), true);
    assert.match(bar().text, /^\$\(plug\) Portato: 1 connected/);
    // initial load + the first SSE frame's debounced refresh
    assert.ok(tubersRequests() >= 2, `tubers fetched ${tubersRequests()} times`);
    assert.equal(eventsRequests(), 1);
  } finally {
    // dispose even when an assert fails: the reconnect poll otherwise
    // re-arms a ref'd timer forever and node --test never exits.
    controller.dispose();
    ctx.controller = undefined;
  }
});

test("dispose tears everything down and a later connect() is a no-op", async () => {
  resetStub();
  const controller = new PortatoController();
  ctx.controller = controller;
  try {
    await controller.connect();
    await sleep(200);
    const item = bar();
    const channels: OutputChannelStub[] = [...stubState.channels];
    const before = tubersRequests();

    controller.dispose();
    assert.equal(item.disposed, true);
    assert.ok(channels.length > 0, "channels were created during connect");
    assert.ok(
      channels.every((c) => c.disposed),
      "every output channel is disposed",
    );

    await controller.connect();
    await sleep(50);
    assert.equal(tubersRequests(), before, "no requests after dispose");
  } finally {
    controller.dispose();
    ctx.controller = undefined;
  }
});

test("a daemon that answers 401 lands in the rejected view state", async () => {
  resetStub();
  ctx.handler.fn = (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  };
  const controller = new PortatoController();
  ctx.controller = controller;
  try {
    await controller.connect();
    await sleep(200);

    assert.equal(lastContext("portato:viewState"), "rejected");
    // 401 means alive: the context key still reports a running daemon.
    assert.equal(lastContext("portato:daemonRunning"), true);
    assert.match(bar().text, /^\$\(key\) Portato: credentials rejected/);
  } finally {
    controller.dispose();
    ctx.handler.fn = happyHandler;
    ctx.controller = undefined;
  }
});

test("no daemon at the socket: stopped state, daemonRunning false", async () => {
  resetStub();
  const socket = process.env.PORTATO_SOCKET;
  process.env.PORTATO_SOCKET = path.join(ctx.dir, "missing.sock");
  const controller = new PortatoController();
  ctx.controller = controller;
  try {
    await controller.connect();
    await sleep(200);

    assert.equal(lastContext("portato:viewState"), "stopped");
    assert.equal(lastContext("portato:daemonRunning"), false);
    assert.match(
      bar().text,
      /^\$\(debug-disconnect\) Portato: daemon not running/,
    );
  } finally {
    controller.dispose();
    process.env.PORTATO_SOCKET = socket;
    ctx.controller = undefined;
  }
});

test("losing the daemon mid-stream flips to stopped after the backoff", async () => {
  resetStub();
  const controller = new PortatoController();
  ctx.controller = controller;
  try {
    await controller.connect();
    await sleep(200);
    assert.equal(lastContext("portato:viewState"), "ok");

    await ctx.daemon!.close();
    // SSE error -> onStreamChange(false) -> reconnect after the ~1s initial
    // backoff -> openStream fails -> showDaemonGone.
    await sleep(1800);

    assert.equal(lastContext("portato:viewState"), "stopped");
    assert.equal(lastContext("portato:daemonRunning"), false);
  } finally {
    controller.dispose();
    ctx.controller = undefined;
  }
});

// -- config-targeting commands ------------------------------------------------
// "Open Portato Config", the ssh import and `doctor` act on the config the
// daemon reports through GET /info (src/configPath.ts). happyHandler answers
// 404 for /info, i.e. it plays a daemon older than v1.12.0: the commands must
// then behave exactly as they did before /info existed.

const CUSTOM_CONFIG = "/srv/portato/custom.yaml";

/** happyHandler plus GET /info (portato v1.12.0 and newer). */
const infoHandler: FakeHandler = (req, res, body) => {
  if (req.url === "/info") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ protocol: 1, config_path: CUSTOM_CONFIG }));
    return;
  }
  happyHandler(req, res, body);
};

describe("config-targeting commands", () => {
  let dir: string;
  let daemon: FakeDaemon;
  let cli: { bin: string; argvLog: string };
  const handler: { fn: FakeHandler } = { fn: happyHandler };

  /** A stand-in for the portato CLI: records every argv and prints what the import flow expects. */
  function writeCliStub(): Promise<{ bin: string; argvLog: string }> {
    const argvLog = path.join(dir, "cli-argv.log");
    const bin = path.join(dir, "portato-cli-stub.js");
    const script = [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      'fs.appendFileSync(process.env.PORTATO_GLUE_ARGV, JSON.stringify(args) + "\\n");',
      'if (args.includes("--dry-run")) {',
      '  process.stdout.write("  web-8080  local  8080 -> 127.0.0.1:80  [ssh: web]\\n");',
      "} else {",
      '  process.stdout.write("imported web-8080 (disabled)\\n");',
      "}",
      "",
    ].join("\n");
    return fsp.writeFile(bin, script, { mode: 0o755 }).then(() => ({ bin, argvLog }));
  }

  before(async () => {
    // The "losing the daemon mid-stream" scenario above closed the shared
    // daemon: this group runs against its own.
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "portato-glue-"));
    daemon = await startFakeDaemon({
      dir,
      handler: (req, res, body) => handler.fn(req, res, body),
    });
    process.env.PORTATO_SOCKET = daemon.socketPath;
    cli = await writeCliStub();
  });

  after(async () => {
    ctx.controller?.dispose();
    await daemon.close();
    delete process.env.PORTATO_SOCKET;
    await fsp.rm(dir, { recursive: true, force: true });
  });

  function infoRequests(): number {
    return daemon.requests.filter((r) => r.url === "/info").length;
  }

  /** A controller adopted by the daemon, registered for the suite's cleanup. */
  async function connectedController(): Promise<PortatoController> {
    const controller = new PortatoController();
    ctx.controller = controller;
    await controller.connect();
    await sleep(200);
    return controller;
  }

  function opened(): string[] {
    return stubState.documents.map((u) => u.fsPath);
  }

  /** doctor's own argv: shellArgs is ["-c", <wrapper script>, "$0" = the binary, ...args]. */
  function doctorArgs(): string[] {
    const term = stubState.terminals[stubState.terminals.length - 1];
    assert.ok(term, "no terminal was created");
    const args = term.shellArgs ?? [];
    assert.equal(args[2], "portato", "$0 must be the configured binary");
    return args.slice(3);
  }

  /** One full ssh-import run against `fn`; the argv of every CLI call it made. */
  async function importCalls(fn: FakeHandler): Promise<string[][]> {
    resetStub();
    handler.fn = fn;
    stubState.config.binaryPath = cli.bin;
    stubState.quickPickAll = true;
    await fsp.rm(cli.argvLog, { force: true });
    process.env.PORTATO_GLUE_ARGV = cli.argvLog;
    try {
      const controller = await connectedController();
      try {
        await controller.importSshCommand();
      } finally {
        controller.dispose();
        ctx.controller = undefined;
      }
      const log = await fsp.readFile(cli.argvLog, "utf8");
      return log.trim().split("\n").map((line) => JSON.parse(line) as string[]);
    } finally {
      delete process.env.PORTATO_GLUE_ARGV;
      handler.fn = happyHandler;
    }
  }

  test("openConfig opens the config the daemon reports", async () => {
    resetStub();
    handler.fn = infoHandler;
    stubState.fsStat = async () => ({ type: 1 });
    const controller = await connectedController();
    try {
      await controller.openConfigCommand();
      assert.ok(infoRequests() >= 1, "GET /info was never requested");
      assert.deepEqual(opened(), [CUSTOM_CONFIG]);
    } finally {
      controller.dispose();
      handler.fn = happyHandler;
      ctx.controller = undefined;
    }
  });

  test("openConfig without a GET /info answer opens the computed default", async () => {
    resetStub();
    stubState.fsStat = async () => ({ type: 1 });
    const controller = await connectedController();
    try {
      await controller.openConfigCommand();
      assert.ok(infoRequests() >= 1, "GET /info was never requested");
      assert.deepEqual(opened(), [computedConfigPath()]);
      assert.equal(stubState.messages.length, 0);
    } finally {
      controller.dispose();
      ctx.controller = undefined;
    }
  });

  test("doctor receives --config only when the daemon reports one", async () => {
    resetStub();
    handler.fn = infoHandler;
    let controller = await connectedController();
    try {
      await controller.doctorCommand(true);
      assert.deepEqual(doctorArgs(), [
        "doctor",
        "--probe",
        "--socket",
        daemon.socketPath,
        "--config",
        CUSTOM_CONFIG,
      ]);
    } finally {
      controller.dispose();
      ctx.controller = undefined;
    }

    resetStub();
    handler.fn = happyHandler;
    controller = await connectedController();
    try {
      await controller.doctorCommand(false);
      assert.deepEqual(doctorArgs(), ["doctor", "--socket", daemon.socketPath]);
    } finally {
      controller.dispose();
      ctx.controller = undefined;
    }
  });

  test("the ssh import passes the daemon's config as --config, preview and run alike", async () => {
    assert.deepEqual(await importCalls(infoHandler), [
      ["import", "--config", CUSTOM_CONFIG, "--all", "--dry-run"],
      ["import", "--config", CUSTOM_CONFIG, "--yes", "--", "web"],
    ]);
    assert.ok(infoRequests() >= 1, "GET /info was never requested");
  });

  test("the ssh import without a GET /info answer runs exactly as before", async () => {
    assert.deepEqual(await importCalls(happyHandler), [
      ["import", "--all", "--dry-run"],
      ["import", "--yes", "--", "web"],
    ]);
    assert.ok(infoRequests() >= 1, "GET /info was never requested");
  });
});
