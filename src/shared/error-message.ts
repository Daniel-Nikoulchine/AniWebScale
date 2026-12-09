export function errorMessage(error: unknown): string {
  try {
    const message = (error as { message?: unknown })?.message;
    if (typeof message === 'string' && message) return message;
  } catch { void 0; }
  try {
    return String(error);
  } catch {
    return '<unreadable cross-compartment error>';
  }
}
