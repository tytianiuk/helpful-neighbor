const MAX_KOPIYKAS = 2_147_483_647;

/** «250», «250,5», «250.50» → копійки. Без float: гривні й копійки розбираються з рядка. */
export function parseHryvnia(input: string): number | null {
  const match = /^(\d{1,8})(?:[.,](\d{1,2}))?$/.exec(input.replace(/\s/g, ''));
  if (!match) return null;
  const kopiykas = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return kopiykas > 0 && kopiykas <= MAX_KOPIYKAS ? kopiykas : null;
}

export function formatMoney(kopiykas: number): string {
  const hryvnias = Math.trunc(kopiykas / 100);
  const rest = String(kopiykas % 100).padStart(2, '0');
  return `${hryvnias.toLocaleString('uk-UA')},${rest} грн`;
}
