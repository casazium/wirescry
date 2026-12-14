/**
 * The file name Android gives a certificate in its system and user stores: OpenSSL's older
 * subject-name hash (`openssl x509 -subject_hash_old`) in 8 lower-case hex digits, then `.0`
 * (`.1` and so on when two certificates' names share a hash).
 *
 * The hash is the first 4 bytes, read little-endian, of the MD5 of the subject name exactly as
 * the certificate encodes it (DER). Tested against OpenSSL's own output.
 */
import { createHash, X509Certificate } from 'node:crypto';

export class SubjectHashError extends Error {}

interface Element {
  tag: number;
  /** Where the element starts (its tag) and where its contents start and end. */
  start: number;
  body: number;
  end: number;
}

/** Reads one DER element at `at`, within `limit`. Only definite lengths: DER has no others. */
function element(der: Buffer, at: number, limit: number): Element {
  if (at + 2 > limit) throw new SubjectHashError('The certificate ends too soon.');
  // Within bounds: checked just above.
  const tag = der.readUInt8(at);
  // A multi-byte tag never appears in the parts of a certificate this reads.
  if ((tag & 0x1f) === 0x1f) throw new SubjectHashError('The certificate has a tag Wirescry can’t read.');
  let length = der.readUInt8(at + 1);
  let body = at + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    // 0x80 is BER's indefinite length; more than 4 bytes of length is far beyond any certificate.
    if (bytes === 0 || bytes > 4)
      throw new SubjectHashError('The certificate has a length Wirescry can’t read.');
    if (body + bytes > limit) throw new SubjectHashError('The certificate ends too soon.');
    length = 0;
    for (let i = 0; i < bytes; i++) length = length * 256 + der.readUInt8(body + i);
    body += bytes;
  }
  const end = body + length;
  if (end > limit) throw new SubjectHashError('The certificate ends too soon.');
  return { tag, start: at, body, end };
}

const SEQUENCE = 0x30;
/** [0] EXPLICIT, the version, present in v2 and v3 certificates. */
const VERSION = 0xa0;

/** The subject name's DER, as the certificate holds it (RFC 5280 §4.1: TBSCertificate). */
export function subjectDer(der: Buffer): Buffer {
  const certificate = element(der, 0, der.length);
  if (certificate.tag !== SEQUENCE || certificate.end !== der.length)
    throw new SubjectHashError('That isn’t a certificate.');
  const tbs = element(der, certificate.body, certificate.end);
  if (tbs.tag !== SEQUENCE) throw new SubjectHashError('That isn’t a certificate.');
  let at = tbs.body;
  const next = (): Element => {
    const found = element(der, at, tbs.end);
    at = found.end;
    return found;
  };
  // The version, if any; then the serial number.
  if (next().tag === VERSION) next();
  next(); // signature algorithm
  const issuer = next();
  const validity = next();
  const subject = next();
  if (issuer.tag !== SEQUENCE || validity.tag !== SEQUENCE || subject.tag !== SEQUENCE)
    throw new SubjectHashError('That isn’t a certificate.');
  return der.subarray(subject.start, subject.end);
}

/** `openssl x509 -subject_hash_old` for a PEM certificate. */
export function subjectHashOld(pem: string): string {
  let der: Buffer;
  try {
    der = Buffer.from(new X509Certificate(pem).raw);
  } catch {
    throw new SubjectHashError('That isn’t a certificate.');
  }
  const digest = createHash('md5').update(subjectDer(der)).digest();
  return digest.readUInt32LE(0).toString(16).padStart(8, '0');
}
