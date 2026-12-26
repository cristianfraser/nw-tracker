import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImapFlow } from "imapflow";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MailedCodeDeps } from "../email/codeMail.js";
import { saveSetupConfig } from "../setup/setupConfig.js";
import { assertFintualCodeReadable, extractFintualCode, waitForFintualCode } from "./codeMail.js";

const REQUESTED = new Date("2030-01-10T12:00:00Z");
const SENDER = "hola@fintual.com";
type Mail = { from?: string; subject: string; text: string; /** Seconds from the request. */ at: number };
const codeMail = (code: string, at: number): Mail => ({
  subject: `${code} Es tu código de seguridad para iniciar sesión`,
  text: `${code} es tu código de verificación. Ingresa este código en la App.`,
  at,
});

/** Inboxes of synthetic mails over a clock only `sleep` moves: a mail is there once its time has come. */
function fakeMail(inboxes: (Mail[] | Error)[]) {
  let clock = REQUESTED.getTime();
  const locks: unknown[] = [];
  const used: string[] = [];
  let bodies = 0;
  const deps: MailedCodeDeps = {
    now: () => clock,
    sleep: async (ms, wake) => {
      if (!wake.aborted) clock += ms;
    },
    inboxes: inboxes.map((mails, i) => ({
      address: `inbox${i}@example.com`,
      connect: async () => {
        if (mails instanceof Error) throw mails;
        const there = () => mails.filter((m) => REQUESTED.getTime() + m.at * 1000 <= clock);
        const client = {
          getMailboxLock: async (_box: string, opts: unknown) => (locks.push(opts), { release: () => undefined }),
          noop: async () => undefined,
          search: async (q: { from: string }) => there().flatMap((m, n) => ((m.from ?? SENDER).includes(q.from) ? [n + 1] : [])),
          fetch: async function* (seqs: number[]) {
            for (const seq of seqs) {
              const m = there()[seq - 1]!;
              yield { seq, envelope: { subject: m.subject }, internalDate: new Date(REQUESTED.getTime() + m.at * 1000), bodyStructure: { type: "text/plain" } };
            }
          },
          fetchOne: async (seq: string) => {
            bodies += 1;
            return { bodyParts: new Map([["text", Buffer.from(there()[Number(seq) - 1]!.text)]]) };
          },
          logout: async () => undefined,
        };
        // Any other command (a flag, a move, a delete) is not there to call: it would throw.
        return new Proxy(client, { get: (t, k) => (used.push(String(k)), Reflect.get(t, k)) }) as unknown as ImapFlow;
      },
    })),
  };
  return { deps, locks, used, waited: () => (clock - REQUESTED.getTime()) / 1000, bodies: () => bodies };
}

const wait = (mail: ReturnType<typeof fakeMail>, signal = new AbortController().signal) => waitForFintualCode(REQUESTED, signal, mail.deps);

describe("the Fintual code mail", () => {
  it("reads the digits before «es tu código», in the title or the text, and nothing else", () => {
    expect(extractFintualCode("", "123456 Es tu código de seguridad para iniciar sesión")).toBe("123456");
    expect(extractFintualCode("Hola\n 654321\n es tu código de verificación.", "Tu código")).toBe("654321");
    expect(extractFintualCode("Tu orden 111222 está lista. Ingresa este código 7654321", "Código")).toBeNull();
  });

  it("takes a fresh code at once, opening the mailbox read-only and changing nothing in it", async () => {
    const mail = fakeMail([[codeMail("123456", 1)]]);
    expect(await wait(mail)).toBe("123456");
    expect(mail.locks).toEqual([{ readOnly: true }]);
    expect(mail.used.filter((k) => /flag|delete|move|copy|append/i.test(k))).toEqual([]);
  });

  it("takes one that arrives during the wait, never the earlier one", async () => {
    const mail = fakeMail([[codeMail("111111", -300), codeMail("222222", 40)]]);
    expect(await wait(mail)).toBe("222222");
    expect(mail.waited()).toBeGreaterThanOrEqual(40);
  });

  it("with only an old code waits, then says no code mail arrived", async () => {
    const mail = fakeMail([[codeMail("111111", -60)]]);
    await expect(wait(mail)).rejects.toMatchObject({
      reason: "code_not_read",
      failureClass: { class: "needs_owner", kind: "login_challenge" },
      message: expect.stringMatching(/no code mail from fintual arrived within 120 s.*one sent to a phone or an app cannot be read here/) as string,
    });
    expect(mail.waited()).toBe(120);
  });

  it("takes the newest of two fresh codes, also across inboxes, and one inbox that cannot be read only loses", async () => {
    expect(await wait(fakeMail([[codeMail("111111", 1), codeMail("222222", 2)]]))).toBe("222222");
    expect(await wait(fakeMail([[codeMail("111111", -2)], [codeMail("222222", -1)]]))).toBe("222222");
    expect(await wait(fakeMail([new Error("refused"), [codeMail("333333", 10)]]))).toBe("333333");
  });

  it("is loud about a fresh code mail it cannot read, and never repeats a mail's words", async () => {
    const mail = fakeMail([[{ subject: "Tu código: 987654", text: "Usa 987654 para entrar", at: 5, from: "acceso@mail.fintual.com" }]]);
    const err = await wait(mail).catch((e: unknown) => e as Error);
    expect(String(err)).toMatch(/titled as its code mail arrived at 2030-01-10T12:00:05\.000Z, and no code could be read from it.*ingest\/src\/fintual\/codeMail\.ts/);
    expect(String(err)).not.toMatch(/987654|Usa/);
  });

  it("counts Fintual's other mails without reading them, and ignores other senders", async () => {
    const mail = fakeMail([[{ subject: "Recibimos tu depósito", text: "x", at: 5 }, { ...codeMail("444444", 6), from: "someone@example.com" }]]);
    await expect(wait(mail)).rejects.toThrow(/1 other mail\(s\) from it did, none titled as a code mail/);
    expect(mail.bodies()).toBe(0);
  });

  it("says when no inbox could be read, a lost connection as a passing cause", async () => {
    await expect(wait(fakeMail([new Error("Invalid credentials")]))).rejects.toMatchObject({
      failureClass: { class: "needs_owner" },
      message: expect.stringMatching(/no inbox could be read for it: Invalid credentials/) as string,
    });
    await expect(wait(fakeMail([Object.assign(new Error("reset"), { code: "ECONNRESET" })]))).rejects.toMatchObject({ failureClass: { class: "transient" } });
  });

  it("stops when the code is not needed any more", async () => {
    const withdraw = new AbortController();
    withdraw.abort();
    await expect(wait(fakeMail([[]]), withdraw.signal)).rejects.toThrow();
  });
});

describe("assertFintualCodeReadable", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fintual-code-"));
    vi.stubEnv("CFRASER_CSV_DIR", dir);
  });

  it("names the mail switched off, or no inbox set up, and passes with both there", () => {
    expect(assertFintualCodeReadable).toThrow(/because no mail inbox is set up\. Set up the mail first.*No password was sent/);
    fs.writeFileSync(path.join(dir, "email-fetch.json"), JSON.stringify({ inboxes: [{ address: "me@example.com" }] }));
    expect(assertFintualCodeReadable).not.toThrow();
    saveSetupConfig({ version: 1, sources: { mail: { enabled: false }, fintual: { enabled: true } } });
    expect(assertFintualCodeReadable).toThrow(/because mail is switched off/);
  });
});
