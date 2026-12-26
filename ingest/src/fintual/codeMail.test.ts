import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeCodeMail, type FakeMail } from "../email/fakeCodeMail.testHelper.js";
import { saveSetupConfig } from "../setup/setupConfig.js";
import { assertFintualCodeReadable, extractFintualCode, waitForFintualCode } from "./codeMail.js";

const REQUESTED = new Date("2030-01-10T12:00:00Z");
const SENDER = "hola@fintual.com";
type Mail = Omit<FakeMail, "from"> & { from?: string };
const codeMail = (code: string, at: number): Mail => ({
  subject: "Código para entrar",
  text: `Este es tu código para entrar a tu cuenta en Fintual Código para entrar Este es tu código para entrar a tu cuenta ${code} No compartas este código.`,
  at,
});
const fakeMail = (inboxes: (Mail[] | Error)[]) =>
  fakeCodeMail(REQUESTED, inboxes.map((mails) => (mails instanceof Error ? mails : mails.map((m) => ({ from: SENDER, ...m })))));

const wait = (mail: ReturnType<typeof fakeCodeMail>, signal = new AbortController().signal) => waitForFintualCode(REQUESTED, signal, mail.deps);

describe("the Fintual code mail", () => {
  it("reads the digits right after Fintual's own phrase, and nothing else", () => {
    expect(extractFintualCode(codeMail("123456", 0).text)).toBe("123456");
    expect(extractFintualCode("Este es tu código\n para entrar a tu cuenta\n\n 654321\n")).toBe("654321");
    expect(extractFintualCode("Este es tu código para entrar a tu cuenta 7654321")).toBeNull();
    // Racional's code mail.
    expect(extractFintualCode("123456 es tu código de verificación. Ingresa este código en la App.")).toBeNull();
    expect(extractFintualCode("Tu orden 111222 está lista")).toBeNull();
  });

  it("takes a fresh code at once, opening the mailbox read-only and changing nothing in it", async () => {
    const mail = fakeMail([[codeMail("123456", 1)]]);
    expect(await wait(mail)).toBe("123456");
    expect(mail.locks).toEqual([["INBOX", { readOnly: true }]]);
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

  it("counts Fintual's other mails without reading them", async () => {
    const mail = fakeMail([[{ subject: "Recibimos tu depósito", text: "x", at: 5 }]]);
    await expect(wait(mail)).rejects.toThrow(/1 other mail\(s\) from it did, none titled as a code mail/);
    expect(mail.bodies()).toBe(0);
  });

  it("takes no code from an address that is not on Fintual's domain, whatever its name says, nor lets such mails hide the real one", async () => {
    const foreign = (from: string, at: number): Mail => ({ ...codeMail("444444", at), from, header: `"Fintual hola@fintual.com" <${from}>` });
    const mail = fakeMail([["x@example.com", "hola@fintual.com.example.com", "hola@notfintual.com", "fintual.com@example.com"].map((from) => foreign(from, 5))]);
    await expect(wait(mail)).rejects.toThrow(/no code mail from fintual arrived within 120 s of the request\./);
    expect(mail.bodies()).toBe(0);
    const hidden = fakeMail([[codeMail("222222", 1), ...Array.from({ length: 6 }, () => foreign("x@example.com", 1))]]);
    expect(await wait(hidden)).toBe("222222");
    expect(await wait(fakeMail([[{ ...codeMail("333333", 1), from: "avisos@Acciones.Fintual.com" }]]))).toBe("333333");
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

  it("names the mail switched off, no inbox set up, or none that opens, and passes with one that does", async () => {
    const opens = fakeMail([[]]).deps;
    await expect(assertFintualCodeReadable(opens)).rejects.toThrow(/because no mail inbox is set up\. Set up the mail first.*No password was sent/);
    fs.writeFileSync(path.join(dir, "email-fetch.json"), JSON.stringify({ inboxes: [{ address: "me@example.com" }] }));
    await assertFintualCodeReadable(opens);
    await expect(assertFintualCodeReadable(fakeMail([new Error("Invalid credentials")]).deps)).rejects.toMatchObject({
      reason: "inbox_not_open",
      failureClass: { class: "needs_owner" },
      message: expect.stringMatching(/no inbox opens to read it: Invalid credentials.*No password was sent/) as string,
    });
    await expect(assertFintualCodeReadable(fakeMail([Object.assign(new Error("reset"), { code: "ECONNRESET" })]).deps)).rejects.toMatchObject({ failureClass: { class: "transient" } });
    saveSetupConfig({ version: 1, sources: { mail: { enabled: false }, fintual: { enabled: true } } });
    await expect(assertFintualCodeReadable(opens)).rejects.toThrow(/because mail is switched off/);
  });
});
