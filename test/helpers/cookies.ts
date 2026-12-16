/** `refresh_token=abc; Max-Age=…; Domain=…` → `{ name, value, attrs }` (atributos em minúsculas). */
export function parseSetCookie(header: unknown) {
  const [pair, ...rest] = String(header)
    .split(';')
    .map((s) => s.trim());
  const [name, value] = pair!.split('=');
  const attrs = Object.fromEntries(
    rest.map((a) => {
      const [k, v] = a.split('=');
      return [k!.toLowerCase(), v ?? true];
    }),
  );
  return { name, value: value!, attrs };
}
