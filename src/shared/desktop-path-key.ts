export function desktopPathKey(raw: string): string {
  const value = raw.trim();
  const unc = /^[\\/]{2}[^\\/]/.test(value);
  if (unc || /^[A-Z]:[\\/]/i.test(value)) {
    const normalized = value.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
    return unc ? '/' + normalized : normalized;
  }
  return value.replace(/\/+$/, '') || (value.startsWith('/') ? '/' : value);
}
