import { connect, type Socket } from "node:net";
import { posix } from "node:path";
import type { Readable, Writable } from "node:stream";

/**
 * stdio <-> Unix socket relay for strict MCP stdio clients.
 * Socket paths are always POSIX paths, independent of the host running tests.
 *
 * It lets a stdio-only client (for example a desktop MCP entry) reach the one
 * long-lived socket-activated Bridge instead of spawning a private Bridge and
 * app-server per client. Message bytes are forwarded unchanged, one complete
 * newline-delimited JSON-RPC line at a time; stdout carries only complete
 * lines, and diagnostics go to stderr.
 *
 * When the Bridge side closes while the client is still connected (a service
 * restart), the relay may reconnect inside one short bounded window. Native
 * Codex threads survive a restart; the relay's MCP session does not, so the
 * relay replays only the client's original initialize/initialized handshake.
 * It never resends client requests: every request still in flight when the
 * socket dropped is answered with a JSON-RPC error saying its outcome is
 * unknown. Its only state is that handshake and the ids of in-flight requests.
 */

export const SOCKET_PATH_ENV = "LCB_SOCKET_PATH";
export const RECONNECT_WINDOW_ENV = "LCB_RELAY_RECONNECT_MS";
export const DEFAULT_RECONNECT_WINDOW_MS = 10_000;
export const MAX_RECONNECT_WINDOW_MS = 60_000;
/** Reconnects allowed inside one rolling period before the relay gives up. */
export const MAX_RECONNECTS_PER_PERIOD = 3;
export const RECONNECT_PERIOD_MS = 60_000;
/** JSON-RPC server-error code for requests lost with a dropped Bridge connection. */
export const CONNECTION_LOST_ERROR_CODE = -32000;
/** Larger than the Bridge's own 10 MiB line limit, so it still rejects oversized lines itself. */
const MAX_FRAMED_LINE_BYTES = 16 * 1024 * 1024;
/** Client bytes read ahead while reconnecting, so client EOF is still noticed; beyond this, input pauses. */
const MAX_HELD_INPUT_BYTES = 1024 * 1024;
const FIRST_RETRY_DELAY_MS = 50;
const MAX_RETRY_DELAY_MS = 1_000;

export function defaultSocketPath(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  uid: number | null = process.getuid?.() ?? null,
): string {
  if (platform === "win32") {
    throw new Error("socket relay supports macOS and Linux Unix sockets only");
  }
  const configured = environment[SOCKET_PATH_ENV]?.trim();
  if (configured) {
    if (!posix.isAbsolute(configured)) throw new Error(`${SOCKET_PATH_ENV} must be an absolute path`);
    return configured;
  }
  // /run/user/<uid> is the Linux systemd runtime directory; macOS has no equivalent.
  const runtimeDirectory =
    environment.XDG_RUNTIME_DIR?.trim() || (platform === "linux" && uid !== null ? `/run/user/${uid}` : "");
  if (!runtimeDirectory || !posix.isAbsolute(runtimeDirectory)) {
    throw new Error(`cannot resolve the Bridge socket; set ${SOCKET_PATH_ENV} or XDG_RUNTIME_DIR`);
  }
  return posix.join(runtimeDirectory, "worker-neutral-supervisor", "codex.sock");
}

/** Reconnect window in milliseconds; 0 disables reconnecting. */
export function reconnectWindowMs(environment: NodeJS.ProcessEnv = process.env): number {
  const configured = environment[RECONNECT_WINDOW_ENV]?.trim();
  if (!configured) return DEFAULT_RECONNECT_WINDOW_MS;
  if (!/^\d+$/.test(configured) || Number(configured) > MAX_RECONNECT_WINDOW_MS) {
    throw new Error(`${RECONNECT_WINDOW_ENV} must be an integer from 0 to ${MAX_RECONNECT_WINDOW_MS}`);
  }
  return Number(configured);
}

export interface RelayStreams {
  input: Readable;
  output: Writable;
  diagnostics: Writable;
}

export interface RelayOptions {
  /** Bounded reconnect window after the Bridge drops a live session; 0 disables. */
  reconnectWindowMs?: number;
}

type RpcId = string | number;
type JsonRecord = Record<string, unknown>;

function parseRecord(line: Buffer): JsonRecord | null {
  try {
    const value = JSON.parse(line.toString("utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
  } catch {
    return null;
  }
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function idKey(id: RpcId): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Splits a byte stream into newline-terminated lines. A line that outgrows the
 * framing limit is passed through raw and the framer reports itself mid-line
 * until its newline arrives, so the relay never buffers without bound.
 */
class LineFramer {
  #buffer = Buffer.alloc(0);
  #midLine = false;

  /** True while an oversized line has been partly passed through; a buffered partial line was never sent. */
  get midLine(): boolean {
    return this.#midLine;
  }

  /** Feed bytes; `line` gets complete lines (with their newline), `raw` gets oversized passthrough. */
  push(chunk: Buffer, line: (bytes: Buffer) => void, raw: (bytes: Buffer) => void): void {
    let data = this.#buffer.length > 0 ? Buffer.concat([this.#buffer, chunk]) : chunk;
    this.#buffer = Buffer.alloc(0);
    while (data.length > 0) {
      const newline = data.indexOf(0x0a);
      if (this.#midLine) {
        if (newline < 0) {
          raw(data);
          return;
        }
        raw(data.subarray(0, newline + 1));
        this.#midLine = false;
      } else if (newline < 0) {
        if (data.length > MAX_FRAMED_LINE_BYTES) {
          raw(data);
          this.#midLine = true;
        } else {
          this.#buffer = Buffer.from(data);
        }
        return;
      } else {
        line(data.subarray(0, newline + 1));
      }
      data = data.subarray(newline + 1);
    }
  }

  /** Discard any incomplete line; returns whether bytes of it were already passed through raw. */
  reset(): boolean {
    const passedThrough = this.#midLine;
    this.#buffer = Buffer.alloc(0);
    this.#midLine = false;
    return passedThrough;
  }
}

type Phase = "connecting" | "open" | "reconnecting" | "reinitializing" | "done";

class Relay {
  readonly #socketPath: string;
  readonly #streams: RelayStreams;
  readonly #windowMs: number;
  readonly #resolve: (code: number) => void;

  #phase: Phase = "connecting";
  #socket: Socket | null = null;
  #inputEnded = false;
  readonly #client = new LineFramer();
  readonly #server = new LineFramer();
  /** Client requests forwarded on the current connection and not yet answered. */
  readonly #pending = new Map<string, RpcId>();
  /** The client's first initialize request, until the Bridge answers it. */
  #initializeCandidate: { key: string; request: JsonRecord } | null = null;
  #initializeRequest: JsonRecord | null = null;
  #initializeResult: JsonRecord | null = null;
  #initializedLine: Buffer | null = null;
  #reinitializeId: string | null = null;
  #deadline = 0;
  #retryDelay = FIRST_RETRY_DELAY_MS;
  #timer: NodeJS.Timeout | null = null;
  #retryTimer: NodeJS.Timeout | null = null;
  /** Client bytes read while the Bridge cannot take them, bounded by MAX_HELD_INPUT_BYTES. */
  #held: Buffer[] = [];
  #heldBytes = 0;
  #outputBlocked = false;
  readonly #reconnectStarts: number[] = [];

  constructor(socketPath: string, streams: RelayStreams, windowMs: number, resolve: (code: number) => void) {
    this.#socketPath = socketPath;
    this.#streams = streams;
    this.#windowMs = windowMs;
    this.#resolve = resolve;
  }

  start(): void {
    this.#streams.input.on("data", this.#onInputData);
    this.#streams.input.once("end", this.#onInputEnd);
    this.#open(connect(this.#socketPath));
    this.#applyInputBackpressure();
  }

  #diagnose(message: string): void {
    this.#streams.diagnostics.write(`local-codex-bridge relay: ${message}\n`);
  }

  // ---- client -> Bridge -------------------------------------------------

  readonly #onInputData = (chunk: Buffer): void => {
    if (this.#phase === "done") return;
    if (this.#phase !== "open") {
      this.#held.push(chunk);
      this.#heldBytes += chunk.length;
      this.#applyInputBackpressure();
      return;
    }
    this.#client.push(
      chunk,
      (line) => this.#forwardClientLine(line),
      (bytes) => this.#socket?.write(bytes),
    );
    this.#applyInputBackpressure();
  };

  readonly #onInputEnd = (): void => {
    this.#inputEnded = true;
    if (this.#phase === "open" && this.#socket) {
      this.#socket.end(); // Half-close; the Bridge ends the session and the socket "end" finishes the relay.
    } else if (this.#phase !== "connecting") {
      this.#finish(0);
    }
  };

  #forwardClientLine(line: Buffer): void {
    const record = parseRecord(line);
    if (record && typeof record.method === "string") {
      if (isRpcId(record.id)) {
        const key = idKey(record.id);
        this.#pending.set(key, record.id);
        if (record.method === "initialize" && !this.#initializeRequest && !this.#initializeCandidate) {
          this.#initializeCandidate = { key, request: record };
        }
      } else if (record.method === "notifications/initialized" && !this.#initializedLine) {
        this.#initializedLine = Buffer.from(line);
      }
    }
    this.#socket?.write(line);
  }

  /**
   * While open, input follows socket backpressure. Otherwise the relay reads
   * ahead only up to a small bound (so it still sees client EOF) and leaves
   * the rest in the client pipe rather than queueing it.
   */
  #applyInputBackpressure(): void {
    const ready =
      this.#phase === "open"
        ? this.#socket !== null && !this.#socket.writableNeedDrain
        : this.#phase !== "done" && this.#heldBytes < MAX_HELD_INPUT_BYTES;
    if (ready) this.#streams.input.resume();
    else this.#streams.input.pause();
  }

  // ---- Bridge -> client -------------------------------------------------

  #open(socket: Socket): void {
    this.#socket = socket;
    socket.once("connect", () => this.#onConnect(socket));
    socket.on("data", (chunk: Buffer) => this.#onSocketData(socket, chunk));
    socket.on("drain", () => this.#applyInputBackpressure());
    socket.once("error", (error: NodeJS.ErrnoException) => this.#onSocketLost(socket, error));
    socket.once("close", () => this.#onSocketLost(socket, null));
  }

  #onConnect(socket: Socket): void {
    if (socket !== this.#socket || this.#phase === "done") return;
    if (this.#phase === "connecting") {
      this.#enterOpen();
      return;
    }
    if (!this.#initializeRequest) {
      // The client never finished a handshake; it will send its own initialize.
      this.#diagnose("reconnected to the Bridge socket");
      this.#enterOpen();
      return;
    }
    this.#phase = "reinitializing";
    this.#reinitializeId = `local-codex-bridge-relay:reinitialize:${this.#reconnectStarts.length}`;
    socket.write(`${JSON.stringify({ ...this.#initializeRequest, id: this.#reinitializeId })}\n`);
  }

  #enterOpen(): void {
    this.#phase = "open";
    this.#deadline = 0;
    this.#retryDelay = FIRST_RETRY_DELAY_MS;
    this.#clearTimer();
    const held = this.#held;
    this.#held = [];
    this.#heldBytes = 0;
    for (const chunk of held) {
      this.#client.push(
        chunk,
        (line) => this.#forwardClientLine(line),
        (bytes) => this.#socket?.write(bytes),
      );
    }
    if (this.#inputEnded) {
      this.#socket?.end();
      return;
    }
    this.#applyInputBackpressure();
  }

  #onSocketData(socket: Socket, chunk: Buffer): void {
    if (socket !== this.#socket || this.#phase === "done") return;
    this.#server.push(
      chunk,
      (line) => this.#forwardServerLine(line),
      (bytes) => this.#writeOutput(bytes),
    );
  }

  #forwardServerLine(line: Buffer): void {
    const record = parseRecord(line);
    if (record && record.method === undefined && isRpcId(record.id)) {
      if (this.#phase === "reinitializing" && record.id === this.#reinitializeId) {
        this.#onReinitializeResponse(record);
        return; // The client never sent this request, so it never sees the response.
      }
      const key = idKey(record.id);
      this.#pending.delete(key);
      if (this.#initializeCandidate?.key === key) {
        const result = record.result;
        if (result !== null && typeof result === "object" && !Array.isArray(result)) {
          this.#initializeRequest = this.#initializeCandidate.request;
          this.#initializeResult = result as JsonRecord;
        }
        this.#initializeCandidate = null;
      }
    }
    this.#writeOutput(line);
  }

  #onReinitializeResponse(response: JsonRecord): void {
    const result = response.result as JsonRecord | undefined;
    const before = this.#initializeResult;
    if (!result || typeof result !== "object") {
      const message = (response.error as JsonRecord | undefined)?.message;
      this.#diagnose(`the restarted Bridge rejected the replayed initialize: ${String(message ?? "no result")}`);
      this.#finish(1);
      return;
    }
    if (result.protocolVersion !== before?.protocolVersion) {
      this.#diagnose(
        `the restarted Bridge negotiated MCP ${String(result.protocolVersion)} instead of ${String(before?.protocolVersion)}; reconnect the MCP server`,
      );
      this.#finish(1);
      return;
    }
    const versionBefore = (before?.serverInfo as JsonRecord | undefined)?.version;
    const versionAfter = (result.serverInfo as JsonRecord | undefined)?.version;
    this.#diagnose(
      versionBefore === versionAfter
        ? `reconnected to the Bridge socket and replayed initialize (server ${String(versionAfter)})`
        : `reconnected to the Bridge socket; server version changed from ${String(versionBefore)} to ${String(versionAfter)}`,
    );
    this.#reinitializeId = null;
    if (this.#initializedLine) this.#socket?.write(this.#initializedLine);
    this.#enterOpen();
  }

  #writeOutput(bytes: Buffer | string): void {
    if (!this.#streams.output.write(bytes) && !this.#outputBlocked) {
      this.#outputBlocked = true;
      const socket = this.#socket;
      socket?.pause();
      this.#streams.output.once("drain", () => {
        this.#outputBlocked = false;
        socket?.resume();
      });
    }
  }

  // ---- connection loss --------------------------------------------------

  #onSocketLost(socket: Socket, error: NodeJS.ErrnoException | null): void {
    if (socket !== this.#socket || this.#phase === "done") return;
    this.#socket = null;
    socket.destroy();

    if (this.#phase === "connecting") {
      // The first connection is never retried: an absent Bridge fails fast.
      if (error) this.#diagnose(`${error.code ?? "socket error"} on Bridge socket`);
      this.#finish(error ? 1 : 0);
      return;
    }
    if (this.#phase === "reconnecting") {
      this.#scheduleRetry(error);
      return;
    }

    const brokeOutputLine = this.#server.reset();
    this.#failPending();
    if (this.#inputEnded) {
      this.#finish(error ? 1 : 0);
      return;
    }
    if (brokeOutputLine || this.#client.midLine) {
      this.#diagnose("Bridge socket closed in the middle of a message; not reconnecting");
      this.#finish(1);
      return;
    }
    if (this.#windowMs <= 0) {
      if (error) this.#diagnose(`${error.code ?? "socket error"} on Bridge socket`);
      this.#finish(error ? 1 : 0);
      return;
    }
    const wasReinitializing = this.#phase === "reinitializing";
    this.#phase = "reconnecting";
    this.#applyInputBackpressure();
    if (!wasReinitializing) {
      const now = Date.now();
      while (this.#reconnectStarts.length > 0 && now - this.#reconnectStarts[0]! > RECONNECT_PERIOD_MS) {
        this.#reconnectStarts.shift();
      }
      if (this.#reconnectStarts.length >= MAX_RECONNECTS_PER_PERIOD) {
        this.#diagnose(
          `Bridge socket closed ${MAX_RECONNECTS_PER_PERIOD + 1} times within ${RECONNECT_PERIOD_MS} ms; not reconnecting`,
        );
        this.#finish(1);
        return;
      }
      this.#reconnectStarts.push(now);
      this.#deadline = now + this.#windowMs;
      this.#clearTimer();
      this.#timer = setTimeout(() => this.#giveUp(), this.#windowMs);
      this.#diagnose(`Bridge socket closed; reconnecting for up to ${this.#windowMs} ms`);
    }
    this.#scheduleRetry(null, 0);
  }

  #scheduleRetry(error: NodeJS.ErrnoException | null, delay = this.#retryDelay): void {
    if (Date.now() + delay >= this.#deadline) {
      this.#giveUp(error);
      return;
    }
    if (delay > 0) this.#retryDelay = Math.min(this.#retryDelay * 2, MAX_RETRY_DELAY_MS);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (this.#phase === "reconnecting") this.#open(connect(this.#socketPath));
    }, delay);
  }

  #giveUp(error: NodeJS.ErrnoException | null = null): void {
    if (this.#phase === "done" || this.#phase === "open") return;
    const reason = error?.code ? ` (last error ${error.code})` : "";
    this.#diagnose(`could not re-establish the Bridge session within ${this.#windowMs} ms${reason}; reconnect the MCP server`);
    this.#finish(1);
  }

  /** In-flight requests are answered, never resent: their side effects may already have happened. */
  #failPending(): void {
    if (this.#initializeCandidate) this.#initializeCandidate = null;
    for (const id of this.#pending.values()) {
      this.#writeOutput(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: CONNECTION_LOST_ERROR_CODE,
            message:
              "Local Codex Bridge connection closed before this request completed; its outcome is unknown and the relay did not retry it",
          },
        })}\n`,
      );
    }
    this.#pending.clear();
  }

  #clearTimer(): void {
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#timer = null;
    this.#retryTimer = null;
  }

  #finish(code: number): void {
    if (this.#phase === "done") return;
    this.#phase = "done";
    this.#clearTimer();
    this.#streams.input.off("data", this.#onInputData);
    this.#streams.input.off("end", this.#onInputEnd);
    this.#streams.input.pause();
    const socket = this.#socket;
    this.#socket = null;
    socket?.destroy();
    // Flush what was already relayed before reporting the exit code.
    this.#streams.output.write("", () => this.#resolve(code));
  }
}

/**
 * Relay until the client leaves or the Bridge session cannot be kept.
 * Resolves with the exit code: 0 when the client or the Bridge closes cleanly,
 * 1 when the socket fails or a dropped session cannot be re-established.
 */
export function runRelay(socketPath: string, streams: RelayStreams, options: RelayOptions = {}): Promise<number> {
  const windowMs = options.reconnectWindowMs ?? DEFAULT_RECONNECT_WINDOW_MS;
  return new Promise((resolve) => new Relay(socketPath, streams, windowMs, resolve).start());
}
