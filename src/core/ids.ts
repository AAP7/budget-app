// Random ids and deterministic hashes.

/** New random id (UUID v4 from the platform CSPRNG). */
export function randomId(): string {
  return crypto.randomUUID();
}

/** SHA-256 of a UTF-8 string, lowercase hex. */
export async function sha256HexText(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Import key for a bank-file row without a bank id: sha256(account|date|amount|payee|k). */
export function rowImportKey(
  accountId: string,
  date: string,
  amount: number,
  normalizedPayee: string,
  k: number,
): Promise<string> {
  return sha256HexText([accountId, date, amount, normalizedPayee, k].join('|'));
}

/** Import key for an OFX row: sha256(account|FITID). */
export function fitImportKey(accountId: string, fitId: string): Promise<string> {
  return sha256HexText(`${accountId}|${fitId}`);
}
