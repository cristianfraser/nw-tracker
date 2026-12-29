import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IngestRequestError, type IngestClient, type PensionAccountCertificatesPayload } from "nw-tracker-contracts";
import { createFeederServer } from "../service/feederServer.js";
import { uploadPensionCertificates } from "./upload.js";

// Synthetic: names, RUTs and figures invented.
const head = (issuer: string) => `Folio de Certificación Nº: 1A2B\n30 de septiembre de 2030\n${issuer}, certifica que el afiliado PERSONA DE PRUEBA R.U.T.: 11.111.111-1. Registra en su cuenta
entre 01/2030 y 09/2030. Desde 01/2030 Hasta 09/2030 Fecha Afiliación al Sistema : 02/03/2030\n`;
const contributions = (issuer = "AFP UNO") => `CERTIFICADO COTIZACIONES\n${head(issuer)} 04-2030 COTIZACION NORMAL 12/05/2030 20.000 2,00 10.000,00 22.222.222-2 G1\n`;
const movements = (issuer = "AFP UNO") => `CERTIFICADO DE MOVIMIENTOS CUENTA\n${head(issuer)} 04-2030 Abono 110101 Cotizacion Normal 20.000 2,00 10.000,00 22.222.222-2 G1\n`;
const b64 = (...texts: string[]) => texts.map((t) => Buffer.from(t).toString("base64"));
const textOf = (pdf: Buffer) => pdf.toString("utf8");

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-pension-upload-"));
  vi.stubEnv("CFRASER_CSV_DIR", dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const filed = () => (fs.existsSync(path.join(dir, "afp-uno-certs")) ? fs.readdirSync(path.join(dir, "afp-uno-certs")).sort() : []);

function server(answer: { status?: string; problems?: string[]; error?: IngestRequestError } = {}) {
  const sent: PensionAccountCertificatesPayload[] = [];
  const problems = answer.problems ?? [];
  const send = async (_kind: unknown, payload: PensionAccountCertificatesPayload) => {
    sent.push(payload);
    if (answer.error) throw answer.error;
    return { status: answer.status ?? "applied", details: { applied: problems.length === 0, inserted: 3, pending: 0, funds: [{ account_id: 8 }], problems } };
  };
  return { sent, opts: { client: { send } as unknown as Pick<IngestClient, "send">, textOf } };
}

it("reads both, sends them as one read and files them where a replay finds them, once", async () => {
  const { sent, opts } = server();
  const files_base64 = b64(movements(), contributions());
  expect(await uploadPensionCertificates({ files_base64, manager: "uno" }, opts)).toEqual({ status: "applied", afp: "AFP UNO", from_period: "2030-01", to_period: "2030-09", rows_added: 3, rows_waiting: 0, account_ids: [8] });
  expect(sent).toMatchObject([{ manager: "uno", balance_source: "certificate", holdings: [{ fund: "G1", cuotas: 2 }] }]);
  const names = ["upload-2030-09-30-1A2B-cotizaciones.pdf", "upload-2030-09-30-1A2B-movimientos.pdf"];
  expect(filed()).toEqual(names);
  // The owner's alone, as the ones the fetcher keeps.
  expect([dir + "/afp-uno-certs", ...names.map((n) => path.join(dir, "afp-uno-certs", n))].map((f) => fs.statSync(f).mode & 0o777)).toEqual([0o700, 0o600, 0o600]);
  expect(fs.readFileSync(path.join(dir, "afp-uno-certs", names[1]!), "utf8")).toBe(movements());
  expect(await uploadPensionCertificates({ files_base64 }, server({ status: "duplicate" }).opts)).toMatchObject({ status: "duplicate" });
  expect(filed()).toEqual(names);
});

it("files nothing the server does not take, and says why", async () => {
  const files_base64 = b64(contributions(), movements());
  expect(await uploadPensionCertificates({ files_base64 }, server({ problems: ["they start late"] }).opts)).toEqual({ status: "refused", afp: "AFP UNO", reasons: ["they start late"] });
  const refusal = new IngestRequestError(422, { error: "invalid_payload", message: "nothing prices it" } as never, "");
  expect(await uploadPensionCertificates({ files_base64 }, server({ error: refusal }).opts)).toMatchObject({ status: "refused", reasons: ["nothing prices it"] });
  await expect(uploadPensionCertificates({ files_base64 }, server({ error: new IngestRequestError(500, null, "boom") }).opts)).rejects.toThrow(/500/);
  expect(filed()).toEqual([]);
});

it.each([
  ["one that is no certificate", b64(contributions(), "photo"), undefined, /neither the contributions/],
  ["another AFP's account", b64(contributions(), movements()), "zeta", /they are AFP UNO's, and this account is AFP ZETA's/],
  ["AFP Modelo's", b64(contributions("A.F.P. Modelo S.A."), movements("A.F.P. Modelo S.A.")), undefined, /AFP Modelo: only its contributions certificate/],
])("sends nothing of a pair it does not read: %s", async (_what, files_base64, manager, why) => {
  const { sent, opts } = server();
  await expect(uploadPensionCertificates({ files_base64, ...(manager ? { manager } : {}) }, opts)).rejects.toMatchObject({ status: 400, code: "certificate_not_read", message: expect.stringMatching(why) as string });
  expect(sent).toEqual([]);
  expect(filed()).toEqual([]);
});

it("sends nothing of another person than the one the setup names, without printing a RUT", async () => {
  const { sent, opts } = server();
  const setup = (rut: string) => fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify({ version: 1, rut, sources: {} }));
  setup("22.222.222-2");
  const error = await uploadPensionCertificates({ files_base64: b64(contributions(), movements()) }, opts).catch((err: unknown) => err as Error);
  expect(error).toMatchObject({ status: 400, message: expect.stringMatching(/another person/) as string });
  expect((error as Error).message).not.toMatch(/\d-\d/);
  expect(sent).toEqual([]);
  setup("11.111.111-1");
  expect(await uploadPensionCertificates({ files_base64: b64(contributions(), movements()) }, opts)).toMatchObject({ status: "applied" });
});

it("is reached through the feeder, a refusal as a 400", async () => {
  const { server: feeder } = createFeederServer({
    run: vi.fn(), report: vi.fn(), santanderState: vi.fn(), liderState: vi.fn(), sourceSwitches: vi.fn(), log: () => {},
    pensionCertificates: (request: Parameters<typeof uploadPensionCertificates>[0]) => uploadPensionCertificates(request, server().opts),
  } as unknown as Parameters<typeof createFeederServer>[0]);
  await new Promise<void>((done) => feeder.listen(0, "127.0.0.1", done));
  try {
    const post = async (body: object) => {
      const res = await fetch(`http://127.0.0.1:${(feeder.address() as AddressInfo).port}/pension-certificates`, { method: "POST", body: JSON.stringify(body) });
      return [res.status, await res.json()] as const;
    };
    expect(await post({ files_base64: b64(contributions(), movements()) })).toMatchObject([200, { status: "applied" }]);
    expect(await post({ files_base64: b64(contributions(), contributions()) })).toMatchObject([400, { error: "certificate_not_read" }]);
    expect(await post({ files_base64: b64(contributions()) })).toMatchObject([400, { error: "invalid upload" }]);
  } finally {
    await new Promise((done) => feeder.close(done));
  }
});
