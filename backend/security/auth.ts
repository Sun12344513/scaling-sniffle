const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function fromHex(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  const bytesA = fromHex(a);
  const bytesB = fromHex(b);
  if (!bytesA || !bytesB) return false;
  return constantTimeEqualBytes(bytesA, bytesB);
}

async function derivePbkdf2(password: string, saltHex: string): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(saltHex),
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const saltHex = toHex(saltBytes);
  const derived = await derivePbkdf2(password, saltHex);
  return `${saltHex}:${toHex(derived)}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [saltHex, keyHex] = parts;
  if (!saltHex || !keyHex) return false;
  const storedBytes = fromHex(keyHex);
  if (!storedBytes) return false;
  const derived = await derivePbkdf2(password, saltHex);
  return constantTimeEqualBytes(storedBytes, derived);
}

export function generateToken(bytes = 32): string {
  const random = crypto.getRandomValues(new Uint8Array(bytes));
  return toHex(random);
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token));
  return toHex(new Uint8Array(digest));
}

export function sanitizeFilename(name: string): string {
  const normalized = (name || 'file').replace(/\\/g, '/');
  const lastSegment = normalized.split('/').pop() || 'file';
  const cleaned = lastSegment.replace(/[^\w.\- ]+/g, '_').trim();
  return cleaned.slice(0, 140) || 'file';
}

function normalizePosix(input: string): string {
  const clean = input.replace(/\\/g, '/').replace(/\0/g, '');
  const parts = clean.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) {
        throw new Error('PATH_TRAVERSAL_BLOCKED');
      }
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

export function resolveSafePath(basePrefix: string, targetSegment: string): string {
  if (!targetSegment || targetSegment.includes('\0')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED');
  }
  const normalizedBase = normalizePosix(basePrefix).replace(/\/+$/, '');
  const cleanTarget = targetSegment.replace(/\\/g, '/').replace(/^\/+/, '');
  const combined = normalizedBase ? `${normalizedBase}/${cleanTarget}` : cleanTarget;
  const resolved = normalizePosix(combined);

  if (normalizedBase && resolved !== normalizedBase && !resolved.startsWith(`${normalizedBase}/`)) {
    throw new Error('PATH_TRAVERSAL_BLOCKED');
  }
  return resolved;
}

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const val = Number(part);
    if (!Number.isInteger(val) || val < 0 || val > 255) return null;
    nums.push(val);
  }
  return nums;
}

function isIPv6(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '');
  if (!clean.includes(':')) return false;
  return /^[0-9a-fA-F:.%]+$/.test(clean);
}

function isIpLiteral(host: string): boolean {
  return parseIPv4(host) !== null || isIPv6(host);
}

function isBlockedIp(ip: string): boolean {
  const ipv4 = parseIPv4(ip);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  const clean = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIPv6(clean)) {
    if (
      clean === '::1' ||
      clean === '::' ||
      clean === '0:0:0:0:0:0:0:1' ||
      clean === '0:0:0:0:0:0:0:0' ||
      clean.startsWith('fc') ||
      clean.startsWith('fd') ||
      clean.startsWith('fe80')
    ) {
      return true;
    }
    if (clean.startsWith('::ffff:')) {
      return isBlockedIp(clean.replace('::ffff:', ''));
    }
    return false;
  }

  return true;
}

async function resolveViaCloudflareDoh(hostname: string): Promise<string[]> {
  const types = ['A', 'AAAA'] as const;
  const ips: string[] = [];

  for (const recordType of types) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${recordType}`;
      const res = await fetch(url, {
        headers: { Accept: 'application/dns-json' },
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        Status?: number;
        Answer?: Array<{ type?: number; data?: string }>;
      };
      for (const ans of data.Answer || []) {
        if ((ans.type === 1 || ans.type === 28) && ans.data) {
          ips.push(ans.data.trim());
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return ips;
}

export async function validatePublicWebUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('INVALID_URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('UNSUPPORTED_URL_SCHEME');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('BLOCKED_PRIVATE_HOST');
  }

  if (isIpLiteral(host)) {
    if (isBlockedIp(host)) {
      throw new Error('BLOCKED_PRIVATE_IP');
    }
    return parsed;
  }

  try {
    const addresses = await resolveViaCloudflareDoh(host);
    if (!addresses.length) {
      throw new Error('DNS_RESOLUTION_FAILED');
    }
    for (const addr of addresses) {
      if (isBlockedIp(addr)) {
        throw new Error('BLOCKED_PRIVATE_IP');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'BLOCKED_PRIVATE_IP') {
      throw err;
    }
    throw new Error('DNS_RESOLUTION_FAILED');
  }

  return parsed;
}
