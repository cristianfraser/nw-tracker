/** A certificado de transacciones as Fintual writes it, with invented lines. */
export const CERTIFICADO_HEADER =
  "Fecha,Hora,Id Inversión,Nombre Inversión,Nombre Fondo,Serie Fondo,Aporte Cuotas,Rescate Cuotas,Valor Cuota,Saldo Cuotas Final Dia,Aporte Pesos Chilenos,Rescate Pesos Chilenos,Medio,Saldo Pesos Chilenos Final Dia";

const units = (n: number) => `"${n.toFixed(4).replace(".", ",")}"`;

export function certLine(inv: { id: string; name: string; fund: string; serie: string }, day: string, o: { in?: number; out?: number; held: number; value?: number }): string {
  const value = o.value ?? 1000;
  const pesos = (n: number) => `$${Math.round(n * value)}`;
  return [day.split("-").reverse().join("/"), "12:00:00", inv.id, inv.name, inv.fund, inv.serie, units(o.in ?? 0), units(o.out ?? 0), units(value), units(o.held), pesos(o.in ?? 0), pesos(o.out ?? 0), o.in || o.out ? "Transferencia electronica" : '""', pesos(o.held)].join(",");
}

export const certificadoCsv = (lines: readonly string[]): string => [CERTIFICADO_HEADER, ...lines].join("\r\n");
