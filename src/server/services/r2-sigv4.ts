import crypto from 'node:crypto';
import fs from 'node:fs';

export interface R2Credentials {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional override (e.g. http://127.0.0.1:9000 for local testing). Defaults to https://<accountId>.r2.cloudflarestorage.com */
  endpointUrl?: string;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

function encodeS3Key(key: string): string {
  return key
    .replace(/^\/+/, '')
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

function formatAmzDates(date = new Date()): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

function getSigningKey(secretAccessKey: string, dateStamp: string, region = 'auto', service = 's3'): Buffer {
  const kDate = hmacSha256('AWS4' + secretAccessKey, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

export function resolveR2Endpoint(creds: Pick<R2Credentials, 'accountId' | 'endpointUrl'>): URL {
  const raw = (creds.endpointUrl || '').trim();
  if (raw) return new URL(raw);
  return new URL(`https://${creds.accountId.trim()}.r2.cloudflarestorage.com`);
}

/**
 * Generates an AWS Signature V4 presigned URL (path-style: /<bucket>/<key>) for Cloudflare R2.
 * Uses region="auto" per Cloudflare R2 S3 API specification.
 */
export function presignR2Url(params: {
  creds: R2Credentials;
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
  key: string;
  expiresSeconds?: number;
  contentType?: string;
  responseContentDisposition?: string;
  responseContentType?: string;
  extraQuery?: Record<string, string>;
}): string {
  const region = 'auto';
  const service = 's3';
  const expires = Math.max(60, Math.min(604_800, Math.floor(params.expiresSeconds ?? 900))); // 1 min .. 7 days
  const endpoint = resolveR2Endpoint(params.creds);
  const host = endpoint.host;
  const bucketEncoded = encodeRfc3986(params.creds.bucket.trim());
  const keyEncoded = params.key ? '/' + encodeS3Key(params.key) : '';
  const canonicalUri = `/${bucketEncoded}${keyEncoded}`;

  const { amzDate, dateStamp } = formatAmzDates();
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const signedHeadersList = ['host'];
  const canonicalHeadersLines = [`host:${host}`];
  if (params.contentType && params.method === 'PUT') {
    signedHeadersList.push('content-type');
    canonicalHeadersLines.push(`content-type:${params.contentType.trim()}`);
  }
  signedHeadersList.sort();
  canonicalHeadersLines.sort();
  const signedHeaders = signedHeadersList.join(';');
  const canonicalHeaders = canonicalHeadersLines.join('\n') + '\n';

  const queryParams: Record<string, string> = {
    ...(params.extraQuery || {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${params.creds.accessKeyId.trim()}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  if (params.responseContentDisposition) {
    queryParams['response-content-disposition'] = params.responseContentDisposition;
  }
  if (params.responseContentType) {
    queryParams['response-content-type'] = params.responseContentType;
  }

  const sortedQuery = Object.keys(queryParams)
    .sort()
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
    .join('&');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    sortedQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(params.creds.secretAccessKey.trim(), dateStamp, region, service);
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  return `${endpoint.origin}${canonicalUri}?${sortedQuery}&X-Amz-Signature=${signature}`;
}

export async function testR2Connection(creds: R2Credentials): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const url = presignR2Url({
      creds,
      method: 'GET',
      key: '',
      expiresSeconds: 120,
      extraQuery: { 'list-type': '2', 'max-keys': '1' },
    });
    const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(12_000) });
    if (res.ok) return { ok: true, status: res.status };
    const text = (await res.text().catch(() => '')).slice(0, 240);
    return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function headR2Object(creds: R2Credentials, key: string): Promise<boolean> {
  try {
    const url = presignR2Url({ creds, method: 'HEAD', key, expiresSeconds: 120 });
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function uploadFileToR2(params: {
  creds: R2Credentials;
  key: string;
  absPath: string;
  contentType?: string;
}): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const contentType = params.contentType || 'application/octet-stream';
    const url = presignR2Url({
      creds: params.creds,
      method: 'PUT',
      key: params.key,
      expiresSeconds: 900,
      contentType,
    });
    const body = fs.readFileSync(params.absPath);
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body,
      signal: AbortSignal.timeout(120_000),
    });
    if (res.ok) return { ok: true, status: res.status };
    const text = (await res.text().catch(() => '')).slice(0, 240);
    return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
