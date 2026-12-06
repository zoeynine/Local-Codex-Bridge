import { defaultSocketPath, reconnectWindowMs, runRelay } from "./socket-relay.js";

// Strict MCP stdio entry: stdout carries only complete JSON-RPC lines; diagnostics go to stderr.
let code: number;
try {
  code = await runRelay(
    defaultSocketPath(),
    {
      input: process.stdin,
      output: process.stdout,
      diagnostics: process.stderr,
    },
    { reconnectWindowMs: reconnectWindowMs() },
  );
} catch (error) {
  process.stderr.write(`local-codex-bridge relay: ${error instanceof Error ? error.message : String(error)}\n`);
  code = 2;
}
process.exitCode = code;
process.stdin.destroy();
