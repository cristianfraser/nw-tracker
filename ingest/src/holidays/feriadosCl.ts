/**
 * The national holidays of one year as feriados.cl's page lists them (the monthly check of
 * `calendar.holidays`): rows «Viernes, 01 de Enero» up to the section of «Feriados específicos»
 * (regional days, left out). A row the page marks «Por Confirmar» (an election runoff that may not
 * happen) is left out too: `ingest/data/chileElectionDays.json` adds such a day only once Servel
 * confirms it, and the check names it again when the page drops the mark. Pure: the page's HTML in,
 * ISO dates out; a page with no date throws.
 */
const MONTHS: Readonly<Record<string, string>> = {
  enero: "01", febrero: "02", marzo: "03", abril: "04", mayo: "05", junio: "06",
  julio: "07", agosto: "08", septiembre: "09", setiembre: "09", octubre: "10", noviembre: "11", diciembre: "12",
};

/** The page of one year: the front page's own year is served there only (its `<year>.php` answers 404). */
export function feriadosClPageUrl(base: string, year: number, frontYear: number): string {
  return year === frontYear ? `${base}/` : `${base}/${year}.php`;
}

/** The year a page says it is of, or null when its title names none. */
function pageYear(html: string): number | null {
  const year = /Año\s+(\d{4})\b/.exec(/<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "")?.[1];
  return year === undefined ? null : Number(year);
}

/**
 * The reference pages of `currentYear` and the next two. The front page is the year its title names,
 * which in late December is already next year: the site then has no page for the current year at all
 * (`<year>.php` answers 404), and that year's entry says so. A year that cannot be read is always an
 * entry with its error, never left out: the server takes a year it is not sent as past and closes its
 * open notice.
 */
export async function readFeriadosClYears(
  base: string,
  currentYear: number,
  fetchPage: (url: string) => Promise<string>
): Promise<{ year: number; dates: string[] | null; error: string | null }[]> {
  const failed = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
  let front: { html: string; year: number | null } | { error: string };
  try {
    const html = await fetchPage(`${base}/`);
    front = { html, year: pageYear(html) };
  } catch (err) {
    front = { error: failed(err) };
  }
  // Only a front page that names next year says the current one is gone.
  const frontYear = "year" in front && front.year === currentYear + 1 ? front.year : currentYear;
  const years: { year: number; dates: string[] | null; error: string | null }[] = [];
  for (let year = currentYear; year <= currentYear + 2; year += 1) {
    try {
      if (year < frontYear) throw new Error(`the site already shows ${frontYear} and has no page for ${year} any more, so ${year} is not checked`);
      let html: string;
      if (year !== frontYear) html = await fetchPage(feriadosClPageUrl(base, year, frontYear));
      else if ("html" in front) html = front.html;
      else throw new Error(front.error);
      years.push({ year, dates: parseFeriadosClPage(html, year), error: null });
    } catch (err) {
      years.push({ year, dates: null, error: failed(err) });
    }
  }
  return years;
}

export function parseFeriadosClPage(html: string, year: number): string[] {
  const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
  if (!new RegExp(`Año\\s+${year}\\b`).test(title)) throw new Error(`feriados.cl ${year}: the page is not that year's («${title.trim()}»)`);
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<tr\b[^>]*>(?:(?!<\/tr>)[\s\S])*?por\s+confirmar[\s\S]*?<\/tr>/gi, " ")
    .replace(/<[^>]+>/g, "|")
    .replace(/&nbsp;/g, " ")
    // The front page writes some accents as entities («espec&iacute;ficos»).
    .replace(/&([aeiouAEIOU])acute;/g, (_, v: string) => v.normalize("NFD") + "́")
    .replace(/&ntilde;/g, "ñ")
    .normalize("NFC")
    .replace(/\s+/g, " ");
  const end = text.indexOf("Feriados específicos");
  const national = end >= 0 ? text.slice(0, end) : text;
  const dates = new Set<string>();
  for (const m of national.matchAll(/(?:Lunes|Martes|Miércoles|Miercoles|Jueves|Viernes|Sábado|Sabado|Domingo), (\d{1,2}) de ([A-Za-zÁÉÍÓÚáéíóú]+)/g)) {
    const month = MONTHS[m[2]!.toLowerCase()];
    if (month == null) throw new Error(`feriados.cl ${year}: unknown month «${m[2]}»`);
    dates.add(`${year}-${month}-${m[1]!.padStart(2, "0")}`);
  }
  if (dates.size === 0) throw new Error(`feriados.cl ${year}: the page lists no holiday`);
  return [...dates].sort();
}
