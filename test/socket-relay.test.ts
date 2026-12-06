import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultSocketPath, reconnectWindowMs, runRelay as relayInProcess } from "../src/socket-relay.js";
import { evaluateWiring } from "../src/wiring-check.js";
import { SocketTransport } from "../src/socket-transport.js";

const relayEntry = fileURLToPath(new URL("../src/socket-relay-cli.js", import.meta.url));
const posixOnly = { skip: process.platform === "win32" ? "Unix socket relay is macOS/Linux only" : false } as const;

function runRelay(socketPath: string, input: string[], endInput: boolean) {
  const child = spawn(process.execPath, [relayEntry], {
    env: { ...process.env, LCB_SOCKET_PATH: socketPath },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  for (const line of input) child.stdin.write(`${line}\n`);
  if (endInput) child.stdin.end();
  return { child, out: () => stdout, err: () => stderr };
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("default socket path follows LCB_SOCKET_PATH, then XDG_RUNTIME_DIR, then Linux /run/user", () => {
  assert.equal(defaultSocketPath({ LCB_SOCKET_PATH: "/s/codex.sock" }, "linux", 1000), "/s/codex.sock");
  assert.equal(
    defaultSocketPath({ XDG_RUNTIME_DIR: "/run/user/7" }, "linux", 1000),
    "/run/user/7/worker-neutral-supervisor/codex.sock",
  );
  assert.equal(defaultSocketPath({}, "linux", 1000), "/run/user/1000/worker-neutral-supervisor/codex.sock");
  assert.throws(() => defaultSocketPath({}, "darwin", 501), /cannot resolve/);
  assert.throws(() => defaultSocketPath({ LCB_SOCKET_PATH: "relative.sock" }, "linux", 1000), /absolute/);
  assert.throws(() => defaultSocketPath({}, "linux", null), /cannot resolve/);
  assert.throws(() => defaultSocketPath({}, "win32", null), /macOS and Linux/);
});

test("relay carries MCP initialize and tools/list to the shared socket Bridge with clean stdout", posixOnly, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lcb-relay-"));
  const socketPath = join(directory, "codex.sock");
  const transport = new SocketTransport();
  transport.listener.listen(socketPath);
  await once(transport.listener, "listening");
  t.after(async () => {
    await transport.shutdown();
    rmSync(directory, { recursive: true, force: true });
  });

  const relay = runRelay(
    socketPath,
    [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "relay-test", version: "1" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    ],
    false,
  );
  t.after(() => {
    if (relay.child.exitCode === null) relay.child.kill("SIGKILL");
  });
  await until(() => relay.out().split("\n").filter(Boolean).length >= 2, "two responses");
  const exited = once(relay.child, "exit");
  relay.child.stdin.end();
  const [code] = await exited;

  const messages = relay.out().trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
  assert.deepEqual(messages.map((message) => message.id), [1, 2]);
  assert.equal(messages[0]!.result.serverInfo.name, "local-codex-bridge");
  assert.equal(messages[1]!.result.tools.length, 18);
  assert.equal(code, 0);
  assert.equal(relay.err(), "");
});

test("relay fails closed with empty stdout when the Bridge socket is absent", posixOnly, async () => {
  const directory = mkdtempSync(join(tmpdir(), "lcb-relay-missing-"));
  try {
    const relay = runRelay(join(directory, "absent.sock"), [], false);
    const [code] = await once(relay.child, "exit");
    assert.equal(code, 1);
    assert.equal(relay.out(), "");
    assert.match(relay.err(), /ENOENT on Bridge socket/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const healthy = {
  launchedArgs: "/usr/bin/node /deploy/dist/src/socket-relay-cli.js",
  launchedDescendants: 0,
  serverInfo: { name: "local-codex-bridge", version: "2.2.0" },
  serviceMainPid: 42,
  projectionPid: 42,
  relaySocketPath: "/run/user/1000/worker-neutral-supervisor/codex.sock",
  serviceListenPath: "/run/user/1000/worker-neutral-supervisor/codex.sock",
};

test("wiring check accepts a relay that reaches the projection-owning service", () => {
  assert.deepEqual(evaluateWiring({ ...healthy, expectedVersion: "2.2.0" }), { ok: true, problems: [] });
});

test("wiring check rejects the per-session stdio Bridge regression", () => {
  const verdict = evaluateWiring({
    ...healthy,
    launchedArgs: "/usr/bin/node /repo/dist/src/index.js",
    launchedDescendants: 1,
    projectionPid: 7,
    expectedVersion: "2.3.0",
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.problems.length, 4);
  assert.match(verdict.problems.join("\n"), /does not exec the socket relay/);
  assert.match(verdict.problems.join("\n"), /projection belongs to pid 7/);
});

test("wiring check rejects a missing projection sink or a mismatched socket", () => {
  const verdict = evaluateWiring({ ...healthy, projectionPid: null, relaySocketPath: "/tmp/other.sock" });
  assert.deepEqual(verdict.problems.length, 2);
  assert.match(verdict.problems[0]!, /no projection sink/);
  assert.match(verdict.problems[1]!, /not the service listen socket/);
});

// ---- bounded reconnect ---------------------------------------------------

type Json = Record<string, any>;
const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "relay-test", version: "1" } } };
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };

/**
 * Scripted stand-in for the Bridge. Each accepted connection gets an index and
 * its received JSON lines; `respond` decides what to do with each message.
 */
function fakeBridge(socketPath: string, respond: (message: Json, socket: Socket, connection: number) => void) {
  const connections: Json[][] = [];
  const sockets = new Set<Socket>();
  let server: Server | null = null;
  const listen = async () => {
    server = createServer((socket) => {
      const index = connections.push([]) - 1;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const message = JSON.parse(buffer.slice(0, newline)) as Json;
          buffer = buffer.slice(newline + 1);
          connections[index]!.push(message);
          respond(message, socket, index);
        }
      });
      socket.on("error", () => undefined);
    });
    server.listen(socketPath);
    await once(server, "listening");
  };
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  };
  return { connections, listen, stop, dropAll: () => sockets.forEach((socket) => socket.destroy()) };
}

function answerInitialize(message: Json, socket: Socket, version = "2.2.0"): boolean {
  if (message.method !== "initialize") return false;
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "local-codex-bridge", version } } })}\n`);
  return true;
}

function inProcessRelay(socketPath: string, windowMs: number) {
  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = new PassThrough();
  let stdout = "";
  let stderr = "";
  output.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  diagnostics.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const exit = relayInProcess(socketPath, { input, output, diagnostics }, { reconnectWindowMs: windowMs });
  return {
    exit,
    input,
    send: (message: Json) => input.write(`${JSON.stringify(message)}\n`),
    out: () => stdout,
    err: () => stderr,
    messages: () => stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Json),
  };
}

function relayTempDir(t: { after: (fn: () => unknown) => void }): string {
  const directory = mkdtempSync(join(tmpdir(), "lcb-relay-reconnect-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "codex.sock");
}

test("reconnect window parses LCB_RELAY_RECONNECT_MS within bounds", () => {
  assert.equal(reconnectWindowMs({}), 10_000);
  assert.equal(reconnectWindowMs({ LCB_RELAY_RECONNECT_MS: "0" }), 0);
  assert.equal(reconnectWindowMs({ LCB_RELAY_RECONNECT_MS: " 2500 " }), 2_500);
  assert.throws(() => reconnectWindowMs({ LCB_RELAY_RECONNECT_MS: "60001" }), /0 to 60000/);
  assert.throws(() => reconnectWindowMs({ LCB_RELAY_RECONNECT_MS: "-1" }), /integer/);
  assert.throws(() => reconnectWindowMs({ LCB_RELAY_RECONNECT_MS: "1e3" }), /integer/);
});

test("relay survives a real Bridge restart by replaying only the MCP handshake", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  let transport = new SocketTransport();
  transport.listener.listen(socketPath);
  await once(transport.listener, "listening");
  t.after(async () => transport.shutdown());

  const relay = runRelay(socketPath, [JSON.stringify(INITIALIZE), JSON.stringify(INITIALIZED)], false);
  t.after(() => {
    if (relay.child.exitCode === null) relay.child.kill("SIGKILL");
  });
  await until(() => relay.out().includes('"id":1'), "initialize response");

  await transport.shutdown(); // The service stops: the socket closes under a live client.
  await until(() => /reconnecting/.test(relay.err()), "reconnect notice");
  transport = new SocketTransport();
  transport.listener.listen(socketPath);
  await once(transport.listener, "listening");

  relay.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  await until(() => relay.out().includes('"id":2'), "tools/list after restart");
  const exited = once(relay.child, "exit");
  relay.child.stdin.end();
  const [code] = await exited;

  const messages = relay.out().trim().split("\n").map((line) => JSON.parse(line) as Json);
  assert.deepEqual(messages.map((message) => message.id), [1, 2], "the replayed initialize response stays inside the relay");
  assert.equal(messages[1]!.result.tools.length, 18);
  assert.equal(code, 0);
  assert.match(relay.err(), /reconnected to the Bridge socket and replayed initialize/);
});

test("requests in flight when the Bridge drops get an error and are never resent", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  const bridge = fakeBridge(socketPath, (message, socket, connection) => {
    if (answerInitialize(message, socket)) return;
    if (message.method === "tools/call" && connection === 0) socket.destroy();
    if (message.method === "ping") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
  });
  await bridge.listen();
  t.after(bridge.stop);

  const relay = inProcessRelay(socketPath, 2_000);
  relay.send(INITIALIZE);
  relay.send(INITIALIZED);
  relay.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "codex_turn", arguments: {} } });
  await until(() => relay.messages().some((message) => message.id === 7), "lost-request error");
  relay.send({ jsonrpc: "2.0", id: 8, method: "ping" });
  await until(() => relay.messages().some((message) => message.id === 8), "ping after reconnect");
  relay.input.end();
  assert.equal(await relay.exit, 0);

  const [first, second] = relay.messages().filter((message) => message.id === 7 || message.id === 8);
  assert.equal(first!.error.code, -32000);
  assert.match(first!.error.message, /outcome is unknown.*did not retry/);
  assert.deepEqual(second!.result, {});
  const replayed = bridge.connections[1]!;
  assert.deepEqual(replayed.map((message) => message.method), ["initialize", "notifications/initialized", "ping"]);
  assert.match(String(replayed[0]!.id), /^local-codex-bridge-relay:reinitialize:/);
  assert.deepEqual(replayed[0]!.params, INITIALIZE.params);
  assert.ok(relay.messages().every((message) => !String(message.id).startsWith("local-codex-bridge-relay")));
});

test("relay gives up with a clear stderr diagnosis once the reconnect window expires", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  const bridge = fakeBridge(socketPath, (message, socket) => void answerInitialize(message, socket));
  await bridge.listen();
  t.after(bridge.stop);

  const relay = inProcessRelay(socketPath, 300);
  relay.send(INITIALIZE);
  await until(() => relay.messages().length === 1, "initialize response");
  const started = Date.now();
  await bridge.stop();
  assert.equal(await relay.exit, 1);
  assert.ok(Date.now() - started < 2_000, "the window is bounded");
  assert.match(relay.err(), /could not re-establish the Bridge session within 300 ms.*reconnect the MCP server/);
  assert.deepEqual(relay.messages().map((message) => message.id), [1]);
});

test("relay exits 1 when the restarted Bridge rejects the replayed initialize", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  const bridge = fakeBridge(socketPath, (message, socket, connection) => {
    if (connection === 0) {
      answerInitialize(message, socket);
    } else if (message.method === "initialize") {
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "unsupported" } })}\n`);
    }
  });
  await bridge.listen();
  t.after(bridge.stop);

  const relay = inProcessRelay(socketPath, 2_000);
  relay.send(INITIALIZE);
  await until(() => relay.messages().length === 1, "initialize response");
  bridge.dropAll();
  assert.equal(await relay.exit, 1);
  assert.match(relay.err(), /rejected the replayed initialize: unsupported/);
  assert.deepEqual(relay.messages().map((message) => message.id), [1], "the rejection is reported on stderr, not stdout");
});

test("relay stops reconnecting when the Bridge keeps dropping the session", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  const bridge = fakeBridge(socketPath, (message, socket) => {
    if (answerInitialize(message, socket)) setImmediate(() => socket.destroy());
  });
  await bridge.listen();
  t.after(bridge.stop);

  const relay = inProcessRelay(socketPath, 2_000);
  relay.send(INITIALIZE);
  assert.equal(await relay.exit, 1);
  assert.equal(bridge.connections.length, 4);
  assert.match(relay.err(), /closed 4 times within 60000 ms; not reconnecting/);
});

test("with reconnect disabled the relay keeps its old clean exit and never emits a partial line", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  const bridge = fakeBridge(socketPath, (message, socket) => {
    if (answerInitialize(message, socket)) return;
    socket.write('{"jsonrpc":"2.0","id":2,"res');
    setImmediate(() => socket.destroy());
  });
  await bridge.listen();
  t.after(bridge.stop);

  const relay = inProcessRelay(socketPath, 0);
  relay.send(INITIALIZE);
  await until(() => relay.messages().length === 1, "initialize response");
  relay.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(await relay.exit, 0);
  assert.equal(relay.err(), "");
  assert.ok(relay.out().endsWith("\n"));
  const messages = relay.messages();
  assert.deepEqual(messages.map((message) => message.id), [1, 2]);
  assert.equal(messages[1]!.error.code, -32000);
  assert.equal(bridge.connections.length, 1);
});

test("client EOF during reconnect ends the relay cleanly", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  const bridge = fakeBridge(socketPath, (message, socket) => void answerInitialize(message, socket));
  await bridge.listen();
  t.after(bridge.stop);

  const relay = inProcessRelay(socketPath, 5_000);
  relay.send(INITIALIZE);
  await until(() => relay.messages().length === 1, "initialize response");
  await bridge.stop();
  await until(() => /reconnecting/.test(relay.err()), "reconnect notice");
  relay.input.end();
  assert.equal(await relay.exit, 0);
});

test("a request sent while reconnecting reaches the Bridge only after the replayed handshake", posixOnly, async (t) => {
  const socketPath = relayTempDir(t);
  const bridge = fakeBridge(socketPath, (message, socket) => {
    if (answerInitialize(message, socket)) return;
    if (message.method === "ping") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
  });
  await bridge.listen();
  t.after(bridge.stop);

  const relay = inProcessRelay(socketPath, 5_000);
  relay.send(INITIALIZE);
  relay.send(INITIALIZED);
  await until(() => relay.messages().length === 1, "initialize response");
  await bridge.stop();
  await until(() => /reconnecting/.test(relay.err()), "reconnect notice");
  relay.send({ jsonrpc: "2.0", id: 9, method: "ping" });
  await new Promise((resolve) => setTimeout(resolve, 150));
  await bridge.listen();
  await until(() => relay.messages().some((message) => message.id === 9), "ping after restart");
  relay.input.end();
  assert.equal(await relay.exit, 0);
  assert.deepEqual(bridge.connections[1]!.map((message) => message.method), ["initialize", "notifications/initialized", "ping"]);
});
