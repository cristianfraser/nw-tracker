/**
 * The terminal the setup wizard talks through. Tests script one; the real one reads a secret
 * without showing it: readline redraws the line through its output, which is silenced meanwhile.
 */
import readline from "node:readline/promises";
import { Writable } from "node:stream";

export type Terminal = {
  say(line?: string): void;
  /** One line typed by the person, trimmed. Aborting `signal` withdraws the question: it rejects. */
  ask(question: string, signal?: AbortSignal): Promise<string>;
  /** One line typed without echo, exactly as typed. */
  askSecret(question: string): Promise<string>;
};

/** Thrown when the person closes the terminal's input (Ctrl-C, Ctrl-D) in the middle of a question. */
export class TerminalClosedError extends Error {
  override name = "TerminalClosedError";
}

export function processTerminal(): Terminal & { close(): void } {
  if (!process.stdin.isTTY) throw new Error("npm run setup asks questions: run it in a terminal window, not through a pipe or a script");
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  let closed = false;
  let pending: ((err: Error) => void) | null = null;
  rl.on("close", () => {
    closed = true;
    pending?.(new TerminalClosedError("the terminal was closed"));
  });
  const question = (text: string, signal?: AbortSignal): Promise<string> => {
    if (closed) return Promise.reject(new TerminalClosedError("the terminal was closed"));
    return new Promise<string>((resolve, reject) => {
      pending = reject;
      rl.question(text, signal ? { signal } : {}).then(resolve, reject);
    })
      .catch((err: unknown) => {
        // A withdrawn question drops what was half typed, or it would start the next answer.
        if (signal?.aborted) {
          rl.write(null, { ctrl: true, name: "u" });
          process.stdout.write("\n");
        }
        throw err;
      })
      .finally(() => {
        pending = null;
      });
  };
  return {
    say: (line = "") => void process.stdout.write(`${line}\n`),
    ask: async (text, signal) => (await question(text, signal)).trim(),
    async askSecret(text) {
      process.stdout.write(text);
      muted = true;
      try {
        return await question("");
      } finally {
        muted = false;
        process.stdout.write("\n");
      }
    },
    close: () => rl.close(),
  };
}
