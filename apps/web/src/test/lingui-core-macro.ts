/** Stands in for `@lingui/core/macro` in tests, which run without the build step behind it. */
export function t(parts: TemplateStringsArray, ...values: unknown[]): string {
  return String.raw({ raw: parts }, ...values);
}

export function msg(parts: TemplateStringsArray, ...values: unknown[]) {
  const message = t(parts, ...values);
  return { id: message, message };
}
