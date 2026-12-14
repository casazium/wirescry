import type { BodyContent, ExchangeDetail, ExchangeSummary } from '../../shared/api';
import { toCurl } from '../../shared/curl';
import { REDACTED } from '../../shared/redact';
import type { KnownValues } from '../../shared/redact-body';
import type { Command } from './api-client';
import { base64ToBytes } from './bytes';
import { knownValueLeft } from './remask';
import { maskField, maskHeaders, maskUrl, ownValues, type Masking } from './secrets';

/**
 * Whether a body asked for masked goes out as `[redacted]`: one the backend hid, one that didn't
 * come back masked, or one where a value the window knows still shows (the backend didn't know
 * it), which the screen holds back too.
 */
export function bodyLeftOut(requestBody: BodyContent, known: readonly KnownValues[]): boolean {
  const masked = requestBody.masked;
  return !masked || 'hidden' in masked || known.some((set) => knownValueLeft(requestBody, set));
}

/**
 * A curl command that repeats this exchange's request. With `known` (View › Hide Secrets), its
 * secrets are hidden as the window hides them, and `requestBody` is the body getBody masked.
 */
export function curlCommand(
  summary: ExchangeSummary,
  detail: ExchangeDetail,
  requestBody: BodyContent | null | undefined,
  known?: readonly KnownValues[],
): string {
  let headers = detail.requestHeaders;
  let body: Uint8Array | undefined;
  if (requestBody) {
    const masked = known ? requestBody.masked : undefined;
    // A body masked as text reads as the window shows it: `[redacted]` where each secret was.
    const hidden = known !== undefined && bodyLeftOut(requestBody, known);
    body = hidden
      ? new TextEncoder().encode(REDACTED)
      : masked && 'ranges' in masked && masked.text !== undefined
        ? new TextEncoder().encode(masked.text)
        : base64ToBytes(requestBody.base64);
    // The UI has the decoded body, so send it unencoded.
    if (hidden || requestBody.decodedSize !== undefined) {
      headers = headers.filter(([name]) => name.toLowerCase() !== 'content-encoding');
    }
  }
  if (!known) return toCurl({ method: summary.method, url: summary.url, headers, body });
  return toCurl({
    method: maskField(summary.method, known),
    url: maskUrl(summary.url, known),
    headers: maskHeaders(headers, known),
    body,
  });
}

/** A curl command, and whether its body was left out as `[redacted]` (see bodyLeftOut). */
export interface CurlCopy {
  command: string;
  bodyLeftOut: boolean;
}

/**
 * Fetches what's needed, then builds the curl command; for when the details aren't loaded. With
 * `masking` (View › Hide Secrets, and the window has every value), the command hides secrets.
 */
export async function fetchCurlCommand(
  summary: ExchangeSummary,
  send: (command: Command) => Promise<unknown>,
  masking?: Masking,
): Promise<CurlCopy> {
  const detail = (await send({ command: 'getExchange', exchangeId: summary.id })) as ExchangeDetail;
  const body = detail.requestBody?.size
    ? ((await send({
        command: 'getBody',
        exchangeId: summary.id,
        side: 'request',
        ...(masking ? { mask: true } : {}),
      })) as BodyContent | null)
    : null;
  // The exchange's own values first, as its detail masks them: hidden even when the set is full.
  const known = masking ? [ownValues(detail), masking.known] : undefined;
  return {
    command: curlCommand(summary, detail, body, known),
    bodyLeftOut: !!known && !!body && bodyLeftOut(body, known),
  };
}
