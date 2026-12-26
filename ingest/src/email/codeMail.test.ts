import { describe, expect, it } from "vitest";
import { CLAVE_UNICA_CODE_SENDER, waitForClaveUnicaCode } from "../claveUnica/codeMail.js";
import { METLIFE_CODE_SENDER, waitForMetlifeCode } from "../metlife/codeMail.js";
import { assertSomeInboxOpens } from "./codeMail.js";
import { fakeCodeMail, type FakeInbox } from "./fakeCodeMail.testHelper.js";

const REQUESTED = new Date("2030-01-10T12:00:00Z");

const SERVICES = [
  {
    name: "MetLife",
    read: waitForMetlifeCode,
    /** Seconds a code stays one a service may use again without mailing it. */
    validity: 15 * 60,
    mail: (code: string, at: number) => ({
      from: METLIFE_CODE_SENDER,
      subject: "Solicitud de código de acceso temporal de MetLife",
      text: `Usa tu Clave Dinámica para confirmar tu identidad. ${code} Este código caducará en 15 minutos.`,
      at,
    }),
  },
  {
    name: "ClaveÚnica",
    read: waitForClaveUnicaCode,
    validity: 5 * 60,
    mail: (code: string, at: number) => ({
      from: CLAVE_UNICA_CODE_SENDER,
      subject: "ClaveÚnica - Código de validación de autenticación",
      text: `Debes ingresar el código y así acceder a la plataforma solicitada: ${code} Te recordamos que vence.`,
      at,
    }),
  },
];

describe.each(SERVICES)("the wait for a mailed code: $name", ({ read, mail, validity }) => {
  const wait = (inboxes: FakeInbox[]) => {
    const fake = fakeCodeMail(REQUESTED, inboxes);
    return { fake, code: read({ requestedAt: REQUESTED }, fake.deps) };
  };

  it("takes the code that arrives, over an earlier one, with INBOX opened read-only", async () => {
    const { fake, code } = wait([[mail("111111", -200), mail("222222", 20)]]);
    expect(await code).toBe("222222");
    expect(fake.locks).toEqual([["INBOX", { readOnly: true }]]);
    expect(fake.used.filter((k) => /flag|delete|move|copy|append/i.test(k))).toEqual([]);
  });

  it("takes a still-valid earlier code only after 30 s without a new one, and never an expired one", async () => {
    const reused = wait([[mail("111111", -200)]]);
    expect(await reused.code).toBe("111111");
    expect(reused.fake.waited()).toBeGreaterThanOrEqual(30);
    const expired = wait([[mail("111111", -validity - 1)]]);
    await expect(expired.code).rejects.toMatchObject({ reason: "no_code_mail" });
    expect(expired.fake.waited()).toBe(180);
  });

  it("goes on after a search the server refused, and never calls refused searches «no mail»", async () => {
    expect(await wait([{ mails: [mail("222222", 1)], searches: [false, false, true] }]).code).toBe("222222");
    const refused = wait([{ mails: [mail("222222", 1)], searches: [false] }]);
    await expect(refused.code).rejects.toMatchObject({ reason: "inboxes_unreadable", message: expect.stringMatching(/the search .* failed/) as string });
    expect(refused.fake.waited()).toBe(180);
  });

  it("one inbox that does not open only loses", async () => {
    expect(await wait([new Error("refused"), [mail("222222", 10)]]).code).toBe("222222");
  });
});

describe("assertSomeInboxOpens", () => {
  const check = (inboxes: FakeInbox[]) => {
    const fake = fakeCodeMail(REQUESTED, inboxes);
    return { fake, done: assertSomeInboxOpens("Fintual", fake.deps) };
  };

  it("passes when one inbox opens, read-only", async () => {
    const { fake, done } = check([new Error("refused"), []]);
    await done;
    expect(fake.locks).toEqual([["INBOX", { readOnly: true }]]);
  });

  it("rejects at once when none does, naming each, with a lost connection as the cause", async () => {
    const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    const { fake, done } = check([new Error("refused"), reset]);
    await expect(done).rejects.toMatchObject({ reason: "inboxes_unreadable", message: "refused; reset", cause: reset });
    expect(fake.waited()).toBe(0);
  });
});
