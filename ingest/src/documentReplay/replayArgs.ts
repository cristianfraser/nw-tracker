/** The replay's numeric options: a seed or a count that does not read throws instead of running without it. */
function whole(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`--${name} takes a whole number, got «${raw}»`);
  return Number(raw);
}

export function numberArgs(arg: (name: string) => string | undefined) {
  return {
    gaps: whole("gaps", arg("gaps")),
    gapsOlderThan: whole("gaps-older-than", arg("gaps-older-than")) ?? 3,
    shuffle: whole("shuffle", arg("shuffle")),
    batches: whole("batches", arg("batches")) ?? 3,
  };
}
