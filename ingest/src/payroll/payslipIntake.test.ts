import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { employmentPayslipsKind, type ClPayslip, type EmploymentPayslipsPayload, type IngestClient, type PayslipDraft, type PayslipForm, type PayslipProblem, type PayslipUploadAnswer } from "nw-tracker-contracts";
import { ingestPython, pythonDir } from "../pythonEnv.js";
import { payslipFile, payslipCopyFile } from "../buk/payslipCopies.js";
import { createFeederServer, type FeederDeps } from "../service/feederServer.js";
import { confirmPayslip, discardWaitingPayslip, judgeWaitingPayslips, listWaitingPayslips, readyPayslips, takeInboxPayslips, uploadPayslip, waitingForReview } from "./payslipIntake.js";
import { readPayslipPdfs } from "./payslipReading.js";
import { filedPayslips } from "./payslipFiles.js";

// Each file is read by a Python process of its own.
vi.setConfig({ testTimeout: 60_000 });

// Every payslip is invented (`python/payslip_fixture.py`).
const pdfs: Record<string, Buffer> = {};
let made = "";
beforeAll(() => {
  made = fs.mkdtempSync(path.join(os.tmpdir(), "nw-payslip-fixtures-"));
  for (const design of ["one_column", "two_columns", "amount_columns", "bare_list", "scan"]) {
    const out = path.join(made, `${design}.pdf`);
    execFileSync(ingestPython(), [path.join(pythonDir(), "payslip_fixture.py"), design, out]);
    pdfs[design] = fs.readFileSync(out);
  }
}, 60_000);
afterAll(() => fs.rmSync(made, { recursive: true, force: true }));

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-payslip-intake-"));
  vi.stubEnv("CFRASER_CSV_DIR", dir);
  setup("11.111.111-1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const setup = (rut: string | null) => fs.writeFileSync(path.join(dir, "setup.json"), JSON.stringify({ version: 1, ...(rut ? { rut } : {}), sources: {} }));

function server(refuse?: string, doubts?: PayslipProblem[]) {
  const sent: ClPayslip[] = [];
  const send = async (_kind: unknown, payload: EmploymentPayslipsPayload) => {
    employmentPayslipsKind.payload.parse(payload);
    const [p] = payload.payslips as ClPayslip[];
    sent.push(p!);
    return { status: "applied", details: { links: [], refused: refuse ? [{ document: p!.document, reason: refuse, ...(doubts ? { doubts } : {}) }] : [] } };
  };
  return { sent, client: { send } as unknown as Pick<IngestClient, "send"> };
}
const upload = (design: string, s = server(), password?: string) => uploadPayslip({ content_base64: pdfs[design]!.toString("base64"), ...(password ? { password } : {}) }, s.client);
const files = () => (fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== "setup.json").map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort());
function draft(a: PayslipUploadAnswer): PayslipDraft {
  if (a.status !== "review") throw new Error(`expected a draft, got ${a.status}`);
  return a.draft;
}
const codes = (d: PayslipDraft) => d.problems.map((p) => p.code);
/** The draft as the person sends it back, every line said. */
const answered = (d: PayslipDraft, over: Partial<PayslipForm> = {}): PayslipForm => ({ ...(d.form as PayslipForm), ...over });
const DOC = "liquidaciones/2025/2025-03-panaderia-ficticia-ltda.pdf";

describe("a payslip of any employer", () => {
  it("one that is whole is booked at once with every line, and kept private", async () => {
    const s = server();
    expect(await upload("one_column", s)).toEqual({ status: "booked", period_month: "2025-03", employer_name: "Panaderia Ficticia Ltda", net_pay: 1_266_515, movement_id: null });
    expect(s.sent).toMatchObject([
      {
        document: DOC,
        kind: "salary",
        entry: "read",
        computed_totals: [],
        pension_fund: "habitat",
        health_provider: "fonasa",
        employer: { rut: "76543210-3" },
        earnings: { base_salary: 1_200_000, bonus: 209_396, meal_allowance: 60_000, transport_allowance: 45_000, taxable_total: 1_450_000, non_taxable_total: 105_000, total: 1_555_000 },
        deductions: { pension: 163_415, health: 101_500, income_tax: 10_170, unemployment_insurance: 8_700, voluntary_pension: 0, other: 4_700, total: 288_485 },
      },
    ]);
    expect(s.sent[0]!.first_reading).toBe(true);
    expect(s.sent[0]!.lines).toHaveLength(10);
    expect(files()).toEqual([DOC, expect.stringMatching(/^payroll-parsing-output\/per-pdf\/[0-9a-f]{64}\.json$/)]);
    for (const f of files()) expect(fs.statSync(path.join(dir, f)).mode & 0o777).toBe(0o600);
  });

  it("the totals it does not print are its lines', and are named", async () => {
    const s = server();
    await upload("amount_columns", s);
    expect(s.sent[0]).toMatchObject({ computed_totals: ["non_taxable_total"], earnings: { taxable_total: 1_450_000, non_taxable_total: 105_000 } });
  });

  it("one that prints its net pay alone asks for a look before it is booked", async () => {
    const s = server();
    const d = draft(await upload("bare_list", s));
    expect(codes(d)).toEqual(["few_totals"]);
    expect(s.sent).toEqual([]);
    expect(await confirmPayslip({ id: d.id, form: answered(d) }, s.client)).toMatchObject({ status: "booked" });
    expect(s.sent[0]).toMatchObject({ entry: "confirmed", computed_totals: ["taxable_base", "non_taxable_total", "total_earnings", "total_deductions"] });
    expect(listWaitingPayslips()).toEqual([]);
  });

  it("the same file twice, and the same payslip in another file, are one", async () => {
    const s = server();
    await upload("one_column", s);
    expect(await upload("one_column", s)).toMatchObject({ status: "duplicate", net_pay: 1_266_515 });
    expect(await upload("amount_columns", s)).toMatchObject({ status: "duplicate" });
    expect(s.sent).toHaveLength(1);
  });

  it("refuses another person's payslip, a file that is no payslip and one that is no PDF, and keeps none", async () => {
    setup("22.222.222-2");
    await expect(upload("one_column")).rejects.toMatchObject({ status: 400, code: "another_person" });
    const s = server();
    await expect(uploadPayslip({ content_base64: Buffer.from("a photo").toString("base64") }, s.client)).rejects.toMatchObject({ code: "not_a_pdf" });
    expect(files()).toEqual([]);
  });

  it("an install that names nobody asks once whose payslips these are", async () => {
    setup(null);
    const s = server();
    const d = draft(await upload("one_column", s));
    expect(codes(d)).toEqual(["whose"]);
    await confirmPayslip({ id: d.id, form: answered(d) }, s.client);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "payslip-answers.json"), "utf8"))).toMatchObject({ worker_rut: "11111111-1" });
    fs.rmSync(path.join(dir, "liquidaciones"), { recursive: true });
    expect(await upload("one_column", s)).toMatchObject({ status: "booked" });
  });

  it("a password opens it: the usual ones are tried, else it is asked for", async () => {
    const lock = (password: string) => {
      const [from, to] = [path.join(made, "one_column.pdf"), path.join(made, `locked-${password}.pdf`)];
      execFileSync("qpdf", ["--encrypt", password, "owner", "256", "--", from, to]);
      return fs.readFileSync(to);
    };
    pdfs.usual = lock("1111");
    pdfs.own = lock("secreta");
    expect(await upload("own")).toEqual({ status: "password", wrong: false });
    expect(await upload("own", server(), "otra")).toEqual({ status: "password", wrong: true });
    expect(files()).toEqual([]);
    expect(await upload("own", server(), "secreta")).toMatchObject({ status: "booked" });
    fs.rmSync(path.join(dir, "liquidaciones"), { recursive: true });
    expect(await upload("usual")).toMatchObject({ status: "booked" });
  });
});

it("a PDF that keeps the reader busy is one that cannot be read, and holds back only itself", () => {
  const file = path.join(dir, "busy.pdf");
  fs.writeFileSync(file, pdfs.one_column!);
  expect(readPayslipPdfs([file, file], 1)).toEqual([{ error: expect.stringMatching(/longer than/) as string }, { error: expect.stringMatching(/longer than/) as string }]);
});

describe("the person's form", () => {
  it("a line nobody knows is asked about once per employer", async () => {
    const s = server();
    const d = draft(await uploadPayslip({ content_base64: fixture({ "Cuota Sindical": "Concepto 417" }).toString("base64") }, s.client));
    expect(d.problems).toEqual([{ code: "unknown_lines", items: ["Concepto 417"] }]);
    const unsaid = answered(d);
    expect(codes(draft(await confirmPayslip({ id: d.id, form: unsaid }, s.client)))).toEqual(["unknown_lines"]);
    const lines = unsaid.lines.map((l) => (l.kind === null ? { ...l, kind: "other_deduction" as const } : l));
    expect(await confirmPayslip({ id: d.id, form: { ...unsaid, lines } }, s.client)).toMatchObject({ status: "booked" });
    expect(s.sent[0]!.lines.at(-1)).toMatchObject({ label: "Concepto 417", kind: "other_deduction" });
    expect(await uploadPayslip({ content_base64: fixture({ "Cuota Sindical": "Concepto 418", "Período: Marzo 2025": "Período: Abril 2025" }).toString("base64") }, s.client)).toMatchObject({ status: "booked", period_month: "2025-04" });
    expect(s.sent[1]!.lines.at(-1)).toMatchObject({ label: "Concepto 418", kind: "other_deduction" });
  });

  it("two amounts exchanged add up, and are asked about", async () => {
    const d = draft(await uploadPayslip({ content_base64: fixture({ "$ 163.415": "$ 101.500", "$ 101.500": "$ 163.415" }).toString("base64") }, server().client));
    expect(d.problems).toEqual([{ code: "taxable_base", items: [] }, { code: "odd_amounts", items: ["AFP Habitat", "Fonasa 7%"] }]);
  });

  it("more than Fonasa's 7 %, and a gratificación above the salary it is a part of, are asked about", async () => {
    const exchanged = async (a: string, b: string) => draft(await uploadPayslip({ content_base64: fixture({ [a]: b, [b]: a }).toString("base64") }, server().client)).problems;
    expect(await exchanged("$ 1.200.000", "$ 209.396")).toEqual([{ code: "odd_amounts", items: ["Gratificación Legal"] }]);
    const more = { "$ 101.500": "$ 111.500", "$ 288.485": "$ 298.485", "$ 1.266.515": "$ 1.256.515" };
    expect(draft(await uploadPayslip({ content_base64: fixture(more).toString("base64") }, server().client)).problems).toEqual([{ code: "odd_amounts", items: ["Fonasa 7%"] }]);
  });

  it("a pay of a few thousand is in another currency", async () => {
    const dollars = { "$ 1.200.000": "$ 1.200", "$ 209.396": "$ 209", "$ 40.604": "$ 41", "$ 1.450.000": "$ 1.450", "$ 60.000": "$ 60", "$ 45.000": "$ 45", "$ 105.000": "$ 105", "$ 1.555.000": "$ 1.555", "$ 163.415": "$ 163", "$ 101.500": "$ 102", "$ 8.700": "$ 9", "$ 10.170": "$ 10", "$ 4.700": "$ 5", "$ 288.485": "$ 289", "$ 1.266.515": "$ 1.266" };
    expect(codes(draft(await uploadPayslip({ content_base64: fixture(dollars).toString("base64") }, server().client)))).toEqual(["odd_amounts"]);
  });

  it("one the server doubts waits with its doubt, and the person's word books it", async () => {
    const d = draft(await upload("one_column", server("income_tax", [{ code: "income_tax", items: [] }])));
    expect(d.problems).toEqual([{ code: "income_tax", items: [] }]);
    const s = server();
    expect(await confirmPayslip({ id: d.id, form: answered(d) }, s.client)).toMatchObject({ status: "booked" });
    expect(s.sent[0]).toMatchObject({ entry: "confirmed" });
  });

  it("is refused while its sums do not hold", async () => {
    const s = server();
    const d = draft(await uploadPayslip({ content_base64: fixture({ "$ 60.000": "$ 61.000" }).toString("base64") }, s.client));
    expect(codes(d)).toEqual(["sums"]);
    expect(d.problems[0]!.items).toEqual(expect.arrayContaining(["earnings", "not_taxable", "net"]));
    expect(draft(await confirmPayslip({ id: d.id, form: answered(d) }, s.client)).problems).toEqual([{ code: "sums", items: ["earnings", "net"] }]);
    expect(s.sent).toEqual([]);
    const lines = d.form.lines.map((l) => (l.amount === 61_000 ? { ...l, amount: 60_000 } : l)) as PayslipForm["lines"];
    expect(await confirmPayslip({ id: d.id, form: answered(d, { lines }) }, s.client)).toMatchObject({ status: "booked" });
  });

  const TYPED: PayslipForm = {
    period_month: "2025-05",
    employer_name: "Taller Inventado",
    employer_rut: null,
    kind: "salary",
    pension_fund: "modelo",
    health_provider: null,
    taxable_base: null,
    total_earnings: null,
    total_deductions: null,
    net_pay: 820_000,
    lines: [
      { side: "haber", section: null, label: "Sueldo Base", amount: 1_000_000, kind: "base_salary" },
      { side: "descuento", section: null, label: "AFP", amount: 105_800, kind: "pension" },
      { side: "descuento", section: null, label: "Salud", amount: 70_000, kind: "health" },
      { side: "descuento", section: null, label: "Otros", amount: 4_200, kind: "other_deduction" },
    ],
  };

  it("types a payslip with no PDF, and corrects it: the old one is kept aside, the document stays", async () => {
    const s = server();
    expect(await confirmPayslip({ id: null, form: TYPED }, s.client)).toMatchObject({ status: "booked" });
    const document = "liquidaciones/2025/2025-05-taller-inventado.typed.json";
    expect(s.sent[0]).toMatchObject({ document, entry: "typed", earnings: { taxable_total: 1_000_000 } });
    const again = draft(await confirmPayslip({ id: null, form: { ...TYPED, net_pay: 815_800, lines: TYPED.lines.map((l) => (l.label === "Otros" ? { ...l, amount: 8_400 } : l)) } }, s.client));
    expect(again).toMatchObject({ problems: [{ code: "same_month" }], same_month: { document, net_pay: 820_000, replaceable: true } });
    expect(await confirmPayslip({ id: null, form: again.form as PayslipForm, same_month: "replace" }, s.client)).toMatchObject({ status: "booked", net_pay: 815_800 });
    expect(s.sent[1]!.document).toBe(document);
    expect(files().filter((f) => f.startsWith("liquidaciones"))).toEqual([document, expect.stringMatching(/^liquidaciones\/2025\/kept\/2025-05-taller-inventado\.[0-9a-f]{8}\.typed\.json$/)]);
    expect(filedPayslips().filed.map((f) => f.row.liquido_clp)).toEqual([815_800]);
  });

  it("pay above the pension cap needs its base: the AFP does not say which part of it is the tenth", async () => {
    // Taxable 3.300.000 with a base capped at 3.200.000: 11,44 % of the cap is still within what an AFP takes of the whole.
    const over = {
      ...TYPED,
      net_pay: 3_300_000 - 366_080,
      lines: [
        { side: "haber" as const, section: null, label: "Sueldo Base", amount: 3_300_000, kind: "base_salary" as const },
        { side: "descuento" as const, section: null, label: "AFP Habitat", amount: 366_080, kind: "pension" as const },
      ],
    };
    const s = server();
    const asked = await confirmPayslip({ id: null, form: over }, s.client);
    expect(asked).toMatchObject({ status: "review", draft: { problems: [{ code: "taxable_base" }] } });
    // A base the AFP is less than a tenth of would leave its commission below zero.
    expect(await confirmPayslip({ id: null, form: { ...over, taxable_base: 3_700_000 } }, s.client)).toMatchObject({ status: "review", draft: { problems: [{ code: "taxable_base" }] } });
    expect(s.sent).toEqual([]);
    expect(await confirmPayslip({ id: null, form: { ...over, taxable_base: 3_200_000 } }, s.client)).toMatchObject({ status: "booked" });
    expect(s.sent[0]).toMatchObject({ earnings: { taxable_total: 3_200_000 }, computed_totals: ["non_taxable_total", "total_earnings", "total_deductions"] });
  });

  it("one typed without the employer's RUT and its PDF are the same payslip", async () => {
    const s = server();
    const d = draft(await upload("bare_list", s));
    await confirmPayslip({ id: null, form: answered(d, { employer_name: "Panadería", employer_rut: null }) }, s.client);
    expect(await upload("one_column", s)).toMatchObject({ status: "duplicate", employer_name: "Panadería" });
    // Another net pay of the same name is the month's too.
    await confirmPayslip({ id: null, form: { ...TYPED, period_month: "2025-04", employer_name: "Panaderia Ficticia Ltda." } }, s.client);
    const april = fixture({ "Período: Marzo 2025": "Período: Abril 2025" });
    expect(codes(draft(await uploadPayslip({ content_base64: april.toString("base64") }, s.client)))).toEqual(["same_month"]);
  });

  it("a second payslip of the month, another employer's and a finiquito stand beside the first", async () => {
    const s = server();
    await confirmPayslip({ id: null, form: TYPED }, s.client);
    await confirmPayslip({ id: null, form: { ...TYPED, net_pay: 820_000 }, same_month: "add" }, s.client);
    await confirmPayslip({ id: null, form: { ...TYPED, employer_name: "Otro Taller", net_pay: 820_001, lines: TYPED.lines.map((l) => (l.label === "Otros" ? { ...l, amount: 4_199 } : l)) } }, s.client);
    await confirmPayslip({ id: null, form: { ...TYPED, kind: "severance" } }, s.client);
    expect(s.sent.map((p) => [path.basename(p.document), p.kind])).toEqual([
      ["2025-05-taller-inventado.typed.json", "salary"],
      ["2025-05-taller-inventado-2.typed.json", "salary"],
      ["2025-05-otro-taller.typed.json", "salary"],
      ["2025-05-taller-inventado-finiquito.typed.json", "severance"],
    ]);
  });

  it("a corrected PDF takes the first one's place", async () => {
    const s = server();
    await upload("one_column", s);
    const corrected = fixture({ "$ 60.000": "$ 70.000", "$ 105.000": "$ 115.000", "$ 1.555.000": "$ 1.565.000", "$ 1.266.515": "$ 1.276.515" });
    const d = draft(await uploadPayslip({ content_base64: corrected.toString("base64") }, s.client));
    expect(codes(d)).toEqual(["same_month"]);
    expect(await confirmPayslip({ id: d.id, form: answered(d), same_month: "replace" }, s.client)).toMatchObject({ status: "booked", net_pay: 1_276_515 });
    expect(s.sent[1]!.document).toBe(DOC);
    expect(fs.readFileSync(path.join(dir, DOC)).equals(corrected)).toBe(true);
    expect(filedPayslips()).toMatchObject({ filed: [{ row: { liquido_clp: 1_276_515 } }], unread: [] });
    // The first one, whole: its PDF and its reading.
    expect(files().filter((f) => f.includes("/kept/")).map((f) => path.extname(f))).toEqual([".json", ".pdf"]);
  });

  it("what the server does not take is not filed", async () => {
    const s = server("AFP habitat took no contributions in 2025-03");
    const d = draft(await upload("one_column", s));
    expect(d.problems).toEqual([{ code: "refused", items: ["AFP habitat took no contributions in 2025-03"] }]);
    expect(filedPayslips().filed).toEqual([]);
  });

  it("a scan waits with an empty form, until it is left out", async () => {
    const d = draft(await upload("scan"));
    expect(d).toMatchObject({ discardable: true, problems: [{ code: "no_text" }, { code: "whose" }], form: { lines: [], net_pay: null } });
    expect(listWaitingPayslips().map((w) => w.id)).toEqual([d.id]);
    discardWaitingPayslip(d.id!);
    expect(files()).toEqual([]);
    expect(() => discardWaitingPayslip("waiting:../setup.json")).toThrow(/no longer waits/);
  });
});

it("is reached through the feeder, a refusal as a 400", async () => {
  const s = server();
  const { server: feeder } = createFeederServer({
    run: vi.fn(), report: vi.fn(), santanderState: vi.fn(), liderState: vi.fn(), sourceSwitches: vi.fn(), log: () => {},
    payslips: { upload: (r) => uploadPayslip(r, s.client), confirm: (r) => confirmPayslip(r, s.client), waiting: listWaitingPayslips, discard: discardWaitingPayslip },
  } as Partial<FeederDeps> as FeederDeps);
  await new Promise<void>((done) => feeder.listen(0, "127.0.0.1", done));
  try {
    const call = async (route: string, body?: object) => {
      const res = await fetch(`http://127.0.0.1:${(feeder.address() as AddressInfo).port}/payslips${route}`, body ? { method: "POST", body: JSON.stringify(body) } : {});
      return [res.status, await res.json()] as const;
    };
    const content_base64 = pdfs.bare_list!.toString("base64");
    const [status, answer] = (await call("/upload", { content_base64 })) as [number, PayslipUploadAnswer];
    const { id, form } = draft(answer);
    expect(status).toBe(200);
    expect(await call("/waiting")).toMatchObject([200, { drafts: [{ id }] }]);
    expect(await call("", { id, form })).toMatchObject([200, { status: "booked" }]);
    expect(await call("/discard", { id })).toMatchObject([400, { error: "draft_gone" }]);
    expect(await call("", { id: null, form: { ...form, lines: [] } })).toMatchObject([400, { error: "invalid upload" }]);
  } finally {
    await new Promise((done) => feeder.close(done));
  }
});

describe("payslips a source filed", () => {
  const file = (at: string, bytes: Buffer) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, bytes);
  };

  it("one of an unknown layout is read by its columns and booked by the import; one that does not hold waits", () => {
    file(payslipFile("2025-03"), pdfs.one_column!);
    file(payslipFile("2025-04"), pdfs.one_column!);
    const judged = judgeWaitingPayslips();
    const ready = readyPayslips(judged);
    expect(ready.map((r) => r.payslip.document)).toEqual(["liquidaciones/2025/2025-03.pdf"]);
    expect(waitingForReview(judged)).toEqual([{ document: "liquidaciones/2025/2025-04.pdf", code: "review", reason: "its month is not clear" }]);
    ready[0]!.keep();
    expect(filedPayslips()).toMatchObject({ filed: [{ document: "liquidaciones/2025/2025-03.pdf" }], unread: ["liquidaciones/2025/2025-04.pdf"] });
    expect(listWaitingPayslips()).toMatchObject([{ id: "filed:liquidaciones/2025/2025-04.pdf", discardable: false }]);
  });

  it("a month two sources bring is not replaced here", async () => {
    file(payslipFile("2025-03"), pdfs.one_column!);
    file(payslipCopyFile("2025-03", "mail"), pdfs.one_column!);
    readyPayslips(judgeWaitingPayslips())[0]!.keep();
    const d = draft(await uploadPayslip({ content_base64: fixture({ "$ 4.700": "$ 5.700", "$ 288.485": "$ 289.485", "$ 1.266.515": "$ 1.265.515" }).toString("base64") }, server().client));
    expect(d.same_month).toMatchObject({ replaceable: false });
    expect(await confirmPayslip({ id: d.id, form: answered(d), same_month: "replace" }, server().client)).toMatchObject({ status: "review" });
  });

  it("the inbox's payslips are taken in, and nothing else of it is touched", async () => {
    const inbox = path.join(dir, "inbox");
    file(path.join(inbox, "a.pdf"), pdfs.one_column!);
    file(path.join(inbox, "scan.pdf"), pdfs.scan!);
    file(path.join(inbox, "b.pdf"), pdfs.bare_list!);
    const s = server();
    expect(await takeInboxPayslips(inbox, s.client)).toEqual([{ file: "a.pdf", status: "booked" }, { file: "b.pdf", status: "duplicate" }]);
    expect(fs.readdirSync(inbox)).toEqual(["scan.pdf"]);
  });
});

/** The one-column design with some of its texts printed otherwise. */
function fixture(texts: Record<string, string>): Buffer {
  const out = path.join(made, "changed.pdf");
  const script = `import sys, json; sys.path.insert(0, ${JSON.stringify(pythonDir())}); import payslip_fixture as F; m = json.loads(sys.argv[1]); F.write([(p, x, y, m.get(t, t)) for p, x, y, t in F.one_column(F.Slip())], F.Path(sys.argv[2]))`;
  execFileSync(ingestPython(), ["-c", script, JSON.stringify(texts), out]);
  return fs.readFileSync(out);
}
