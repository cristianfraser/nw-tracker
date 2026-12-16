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

/** The page of one year: the current year is the site's front page (its `<year>.php` answers 404). */
export function feriadosClPageUrl(base: string, year: number, currentYear: number): string {
  return year === currentYear ? `${base}/` : `${base}/${year}.php`;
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
