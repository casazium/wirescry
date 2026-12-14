import { readFileSync } from 'node:fs';
import path from 'node:path';
import { generateCACertificate } from 'mockttp';
import { describe, expect, it } from 'vitest';
import { subjectDer, subjectHashOld, SubjectHashError } from '../src/backend/android/subject-hash';

const fixture = (name: string): string =>
  readFileSync(path.join(__dirname, 'fixtures', 'subject-hash', `${name}.crt`), 'utf8');

/** What `openssl x509 -noout -subject_hash_old` printed for each fixture (OpenSSL 4.1.1). */
const OPENSSL: Record<string, string> = {
  short: '0322822d', // CN=Wirescry CA (0a1b2c3d), like Wirescry's own; a leading zero kept
  multi: 'b2fba222', // five attributes
  utf8: 'a8cbcb5c', // UTF8String values with non-ASCII characters
  long: 'd09a057e', // a name over 127 bytes: a two-byte length
  longer: 'fc9a4ba3', // a name over 255 bytes: a three-byte length
  v1: '9001917b', // a version 1 certificate, with no version field
};

const pemOf = (der: Buffer): string =>
  `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
const derOf = (pem: string): Buffer =>
  Buffer.from(pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s/g, ''), 'base64');

describe('subjectHashOld', () => {
  for (const [name, hash] of Object.entries(OPENSSL)) {
    it(`matches OpenSSL for the ${name} certificate`, () => {
      expect(subjectHashOld(fixture(name))).toBe(hash);
    });
  }

  it('hashes only the subject: another issuer, key and dates give the same name', async () => {
    // Two CAs with the same subject have the same hash; another subject has another.
    const subject = { commonName: 'Wirescry CA (same)' };
    const a = await generateCACertificate({ subject });
    const b = await generateCACertificate({ subject });
    const c = await generateCACertificate({ subject: { commonName: 'Wirescry CA (other)' } });
    expect(a.cert).not.toBe(b.cert);
    expect(subjectHashOld(a.cert)).toBe(subjectHashOld(b.cert));
    expect(subjectHashOld(a.cert)).not.toBe(subjectHashOld(c.cert));
    expect(subjectHashOld(a.cert)).toMatch(/^[0-9a-f]{8}$/);
  });

  it('reads the subject, not the issuer, from a certificate signed by another', () => {
    // The fixtures are self-signed, so swap the issuer for another name of the same size.
    const der = derOf(fixture('multi'));
    const subject = subjectDer(der);
    const issuerAt = der.indexOf(subject);
    expect(der.indexOf(subject, issuerAt + 1)).toBeGreaterThan(issuerAt); // issuer first, subject later
    const changed = Buffer.from(der);
    const name = Buffer.from('Example Root');
    changed.set(Buffer.from('Example Toor'), changed.indexOf(name)); // the issuer's CN
    expect(subjectHashOld(pemOf(changed))).toBe(OPENSSL.multi);
  });
});

describe('subjectDer refuses what isn’t a certificate', () => {
  const der = derOf(fixture('multi'));

  it('refuses text and an empty input', () => {
    expect(() => subjectHashOld('not a certificate')).toThrow(SubjectHashError);
    expect(() => subjectDer(Buffer.alloc(0))).toThrow(SubjectHashError);
  });

  it('refuses a cut-off certificate at every length', () => {
    for (let n = 1; n < der.length; n += 7)
      expect(() => subjectDer(der.subarray(0, n))).toThrow(SubjectHashError);
  });

  it('refuses a certificate one byte short', () => {
    expect(() => subjectDer(der.subarray(0, der.length - 1))).toThrow('The certificate ends too soon.');
  });

  it('refuses trailing bytes after the certificate', () => {
    expect(() => subjectDer(Buffer.concat([der, Buffer.from([0])]))).toThrow(SubjectHashError);
  });

  it('refuses something that isn’t a SEQUENCE', () => {
    const changed = Buffer.from(der);
    changed[0] = 0x31;
    expect(() => subjectDer(changed)).toThrow(SubjectHashError);
  });

  it('refuses an indefinite length and a length of more than 4 bytes', () => {
    expect(() => subjectDer(Buffer.from([0x30, 0x80, 0, 0]))).toThrow(/length/);
    expect(() => subjectDer(Buffer.from([0x30, 0x85, 0, 0, 0, 0, 1, 0]))).toThrow(/length/);
  });

  it('refuses a multi-byte tag', () => {
    expect(() => subjectDer(Buffer.from([0x30, 0x03, 0x1f, 0x01, 0x00]))).toThrow(/tag/);
  });

  it('refuses a TBSCertificate without a subject', () => {
    // SEQUENCE { SEQUENCE { [0] {INTEGER 2}, INTEGER 1, SEQUENCE {}, SEQUENCE {}, SEQUENCE {} } }
    const tbs = [0xa0, 0x03, 0x02, 0x01, 0x02, 0x02, 0x01, 0x01, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00];
    expect(() => subjectDer(Buffer.from([0x30, tbs.length + 2, 0x30, tbs.length, ...tbs]))).toThrow(
      SubjectHashError,
    );
  });

  it('refuses a subject that isn’t a SEQUENCE', () => {
    const tbs = [0x02, 0x01, 0x01, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00, 0x31, 0x00];
    expect(() => subjectDer(Buffer.from([0x30, tbs.length + 2, 0x30, tbs.length, ...tbs]))).toThrow(
      /isn’t a certificate/,
    );
    const ok = [0x02, 0x01, 0x01, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00];
    expect(subjectDer(Buffer.from([0x30, ok.length + 2, 0x30, ok.length, ...ok]))).toEqual(
      Buffer.from([0x30, 0x00]),
    );
  });
});
