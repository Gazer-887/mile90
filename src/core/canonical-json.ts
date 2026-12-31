export function sortJsonForCanonicalKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonForCanonicalKey);
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, sortJsonForCanonicalKey(record[key])]));
  }
  return value;
}
