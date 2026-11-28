interface WebCryptoSubtle {
  importKey(
    format: 'raw',
    keyData: Uint8Array,
    algorithm: { name: 'HMAC'; hash: 'SHA-256' },
    extractable: boolean,
    keyUsages: ['sign']
  ): Promise<unknown>;
  sign(algorithm: 'HMAC', key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

/**
 * Generates an HMAC-SHA256 signature from the API key and timestamp (in milliseconds)
 * using the standard Web Crypto API (`globalThis.crypto.subtle`).
 * Matches the Go SDK Client.generateHMACSignature implementation.
 *
 * @param key The API secret key used as the HMAC secret
 * @param timestamp Epoch timestamp in milliseconds
 * @returns Promise resolving to a 64-character lowercase hexadecimal hash
 */
export async function generateHMACSignature(key: string, timestamp: number): Promise<string> {
  if (!key) {
    return '';
  }

  const subtle = (globalThis as { crypto?: { subtle?: WebCryptoSubtle } }).crypto?.subtle;
  if (!subtle) {
    throw new Error('geoengine: Web Crypto API (crypto.subtle) is not available in this runtime');
  }

  const encoder = new TextEncoder();
  const keyBytes = encoder.encode(key);
  const dataBytes = encoder.encode(timestamp.toString());

  const cryptoKey = await subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await subtle.sign('HMAC', cryptoKey, dataBytes);
  const bytes = new Uint8Array(signature);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}
