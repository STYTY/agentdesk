/** Tiny class-name joiner — avoids pulling in `clsx` for eight call sites. */
export type ClassValue = string | false | null | undefined;

export function cx(...parts: ClassValue[]): string {
  let out = '';
  for (const p of parts) {
    if (!p) continue;
    out = out ? `${out} ${p}` : p;
  }
  return out;
}
