/**
 * Security review 2's masking fixes end to end (F1, F2, F3, F5, F6, F7, F8): real HTTPS traffic
 * through Wirescry's proxy, read back as an agent reads it (MCP), as a redacted HAR writes it, and
 * as the window shows it with Hide Secrets on. Each case also has a control that must come through
 * unchanged. The unit tests of each fix (named in each describe) cover the many forms; these check
 * the shipped path, together.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exchangesIn } from './helpers';
import { fakeSecret, holds, startReview2, type Har, type Review2 } from './review2-harness';

// Each case's traffic is sent in a hook: slow runners (Windows) need more than the default.
vi.setConfig({ hookTimeout: 60_000 });

let w: Review2;

beforeAll(async () => {
  w = await startReview2('masking');
  // The mask worker's first job starts it: done here, so no test pays for it.
  w.reply('/warm', { body: 'warm' });
  const id = await w.send('/warm');
  await w.windowBody(id, 'response');
}, 60_000);

afterAll(async () => {
  await w?.stop();
});

/** A body as each place shows it. */
async function shown(id: string, side: 'request' | 'response') {
  const window = await w.windowBody(id, side);
  const agent = await w.tool('get_body', { id, side });
  return {
    window: window.masked && 'text' in window.masked ? window.masked.text : undefined,
    windowBody: window,
    agent: agent.json as Record<string, unknown> | undefined,
    agentText: agent.json?.text as string | undefined,
  };
}

/** The HAR entries of these exchanges, redacted, in order, and the export's whole text and result. */
async function har(ids: string[]) {
  const { result, text, har: file } = await w.exportHar(ids);
  return { result, text, entries: (file as Har).log.entries };
}

const json = (value: unknown) => JSON.stringify(value);

describe('F1: known values in URLs, headers, header names and redirects (PR #216)', () => {
  const S = 'Zq9x' + 'Tk7Lm2Pw4Rt8Vn6Yb3';
  const OTHER = 'Nm4c' + 'Wd8Hs1Jq5Ux2Kv7Ea9';
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    w.reply(`/f1/u/${S}/p?who=${S}&page=2`, {
      status: 302,
      headers: { location: `/next/${S}`, 'x-echo': S, [`x-${S}`]: 'plain', 'content-type': 'text/plain' },
      body: '',
    });
    w.reply(`/f1/n/${OTHER}?page=2`, {
      headers: { 'content-type': 'text/plain', location: '/next/42' },
      body: 'ok',
    });
    ids.secret = await w.send(`/f1/u/${S}/p?who=${S}&page=2`, {
      headers: { authorization: `Bearer ${S}`, 'x-echo': S, [`x-${S}`]: 'plain' },
    });
    ids.plain = await w.send(`/f1/n/${OTHER}?page=2`, { headers: { 'x-note': OTHER } });
  });

  it('writes none of it in a redacted HAR, and keeps what nothing names', async () => {
    const { text, entries, result } = await har([ids.secret!, ids.plain!]);
    expect(holds(text, S)).toBe(false);
    expect(text.includes(Buffer.from(S).toString('base64'))).toBe(false);
    const [secret, plain] = entries;
    expect(secret!.request.url).toBe(`${w.base}/f1/u/[redacted]/p?who=[redacted]&page=2`);
    expect(secret!.request.queryString).toEqual([
      { name: 'who', value: '[redacted]' },
      { name: 'page', value: '2' },
    ]);
    expect(secret!.request.headers).toEqual(
      expect.arrayContaining([
        { name: 'authorization', value: 'Bearer [redacted]' },
        { name: 'x-echo', value: '[redacted]' },
        { name: 'x-[redacted]', value: 'plain' },
      ]),
    );
    expect(secret!.response.headers).toEqual(
      expect.arrayContaining([
        { name: 'location', value: '/next/[redacted]' },
        { name: 'x-echo', value: '[redacted]' },
        { name: 'x-[redacted]', value: 'plain' },
      ]),
    );
    expect(secret!.response.redirectURL).toBe('/next/[redacted]');
    expect(secret!._wirescryRedactions).toContainEqual(
      expect.objectContaining({ in: 'request.url', kind: 'known value' }),
    );
    // Nothing names OTHER: written as it was.
    expect(plain!.request.url).toBe(`${w.base}/f1/n/${OTHER}?page=2`);
    expect(plain!.request.headers).toContainEqual({ name: 'x-note', value: OTHER });
    expect(plain!.response.headers).toContainEqual({ name: 'location', value: '/next/42' });
    expect(plain!._wirescryRedactions ?? []).toEqual([]);
    expect(result.redaction).toMatchObject({ dropped: 0, leftOut: 0, full: false });
  });

  it('hides the same values from an agent', async () => {
    const detail = (await w.tool('get_exchange', { id: ids.secret })).json!;
    expect(holds(json(detail), S)).toBe(false);
    expect(detail.url).toBe(`${w.base}/f1/u/[redacted]/p?who=[redacted]&page=2`);
    expect(detail.requestHeaders).toEqual(
      expect.arrayContaining([
        ['authorization', 'Bearer [redacted]'],
        ['x-echo', '[redacted]'],
        ['x-[redacted]', 'plain'],
      ]),
    );
    expect(detail.responseHeaders).toEqual(expect.arrayContaining([['location', '/next/[redacted]']]));
    expect(detail.query).toEqual([
      ['who', '[redacted]'],
      ['page', '2'],
    ]);
    const listed = (await w.tool('list_exchanges', { limit: 200 })).json!.exchanges as Array<
      Record<string, string>
    >;
    expect(listed.find((e) => e.id === ids.secret)).toMatchObject({
      url: `${w.base}/f1/u/[redacted]/p?who=[redacted]&page=2`,
      method: 'GET',
    });
    expect(listed.find((e) => e.id === ids.plain)!.url).toBe(`${w.base}/f1/n/${OTHER}?page=2`);
    const plain = (await w.tool('get_exchange', { id: ids.plain })).json!;
    expect(plain.url).toBe(`${w.base}/f1/n/${OTHER}?page=2`);
    expect(plain.requestHeaders).toEqual(expect.arrayContaining([['x-note', OTHER]]));
  });

  it('hides a method the session knows as a secret in a HAR (imported: no client sends one)', async () => {
    const METHOD = 'Q2XA9FK3' + 'MZ7PL1SW8ER4F1';
    const file = path.join(w.dir, 'method.har');
    await writeFile(
      file,
      json({
        log: {
          entries: [
            {
              startedDateTime: '2026-11-28T12:00:00.000Z',
              request: {
                method: METHOD,
                url: 'https://example.com/f1-method',
                headers: [{ name: 'Authorization', value: `Bearer ${METHOD}` }],
              },
              response: { status: 200, headers: [] },
            },
            {
              startedDateTime: '2026-11-28T12:00:00.000Z',
              request: { method: 'PATCH', url: 'https://example.com/f1-patch', headers: [] },
              response: { status: 200, headers: [] },
            },
          ],
        },
      }),
    );
    await w.backend.importHar(file);
    let imported: string[] = [];
    await expect
      .poll(() => {
        imported = exchangesIn(w.api.messages)
          .filter((e) => e.path === '/f1-method' || e.path === '/f1-patch')
          .map((e) => e.id);
        return imported.length;
      })
      .toBe(2);
    const { text, entries } = await har(imported);
    expect(holds(text, METHOD)).toBe(false);
    expect(entries.map((e) => e.request.method).sort()).toEqual(['PATCH', '[redacted]']);
  });
});

describe('F2: secrets in inline scripts and JavaScript bodies (PRs #216, #225)', () => {
  const cases: Array<{ path: string; type: string; body: (s: string) => string; masked: string }> = [
    {
      path: '/f2/html',
      type: 'text/html',
      body: (s) => `<script>window.__S={"accessToken":"${s}"}</script>`,
      masked: '<script>window.__S={"accessToken":"[redacted]"}</script>',
    },
    {
      path: '/f2/jsonp',
      type: 'application/javascript',
      body: (s) => `cb({"password":"${s}"})`,
      masked: 'cb({"password":"[redacted]"})',
    },
    {
      path: '/f2/var',
      type: 'text/javascript',
      body: (s) => `var password="${s}"; run();`,
      masked: 'var password="[redacted]"; run();',
    },
    {
      path: '/f2/scheme',
      type: 'application/javascript',
      body: (s) => `var auth = 'Token ${s}';`,
      masked: "var auth = 'Token [redacted]';",
    },
    {
      path: '/f2/inline-scheme',
      type: 'text/html',
      body: (s) => `<script>headers = {auth: "ApiKey ${s}"}</script>`,
      masked: '<script>headers = {auth: "ApiKey [redacted]"}</script>',
    },
  ];
  const controls: Array<{ path: string; type: string; body: string }> = [
    {
      path: '/f2/plain-js',
      type: 'text/javascript',
      body:
        'fetch(u,{credentials:"include"});var t={password:"Password",forgotPassword:"Forgot your password?"};' +
        'var color="blue-value-1234";const password = getValueFromStore123;',
    },
    {
      path: '/f2/plain-note',
      type: 'application/javascript',
      body: `var note = "ApiKey ${fakeSecret('Nf2')}";`,
    },
    {
      path: '/f2/plain-html',
      type: 'text/html',
      body: '<script>run()</script><p>color: blue-value-1234</p>',
    },
  ];
  const secrets: Record<string, string> = {};
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    for (const c of cases) {
      secrets[c.path] = fakeSecret('Sf2');
      w.reply(c.path, { headers: { 'content-type': c.type }, body: c.body(secrets[c.path]!) });
      ids[c.path] = await w.send(c.path);
    }
    for (const c of controls) {
      w.reply(c.path, { headers: { 'content-type': c.type }, body: c.body });
      ids[c.path] = await w.send(c.path);
    }
  });

  it('hides each in the window, from an agent and in a HAR', async () => {
    const { entries, text } = await har(cases.map((c) => ids[c.path]!));
    for (const [i, c] of cases.entries()) {
      const s = secrets[c.path]!;
      const out = await shown(ids[c.path]!, 'response');
      expect(out.window, c.path).toBe(c.masked);
      expect(out.agentText, c.path).toBe(c.masked);
      expect(entries[i]!.response.content.text, c.path).toBe(c.masked);
      expect(holds(text, s), c.path).toBe(false);
    }
  });

  it('keeps code and words that aren’t secrets as they are', async () => {
    const { entries } = await har(controls.map((c) => ids[c.path]!));
    for (const [i, c] of controls.entries()) {
      const out = await shown(ids[c.path]!, 'response');
      expect(out.window, c.path).toBe(c.body);
      expect(out.windowBody.masked, c.path).toMatchObject({ ranges: [] });
      expect(out.agentText, c.path).toBe(c.body);
      expect(entries[i]!.response.content.text, c.path).toBe(c.body);
    }
  });
});

describe('F3: bodies that can’t be read as text (PR #218)', () => {
  const S = 'Bx7Kp2Qw9Lm4Zr6Tn3Vy8Hd';
  const ids: Record<string, string> = {};
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]),
    Buffer.from('IHDR plain chunk'),
  ]);
  const utf16Plain = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('hello world, nothing here', 'utf16le'),
  ]);

  beforeAll(async () => {
    const routes: Record<string, { type: string; body: Buffer }> = {
      utf16bom: {
        type: 'application/json',
        body: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`{"password":"${S}"} `)]),
      },
      octet: {
        type: 'application/octet-stream',
        body: Buffer.concat([Buffer.from([0xff]), Buffer.from(`{"password":"${S}"}`)]),
      },
      gzip: { type: 'application/json', body: zlib.gzipSync(`{"password":"${S}"}`) },
      png: { type: 'image/png', body: png },
      utf16plain: { type: 'text/plain; charset=utf-16', body: utf16Plain },
    };
    for (const [name, r] of Object.entries(routes)) {
      w.reply(`/f3/${name}`, { headers: { 'content-type': r.type }, body: r.body });
      ids[name] = await w.send(`/f3/${name}`);
    }
    // A request body of the same kind, sent as bytes.
    w.reply('/f3/upload', { body: 'ok' });
    ids.upload = await w.send('/f3/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.concat([Buffer.from([0xff]), Buffer.from(`{"password":"${S}"}`)]),
    });
  });

  it('leaves a request body out of a HAR the same way', async () => {
    const { text, entries, result } = await har([ids.upload!]);
    expect(entries[0]!.request.postData).toMatchObject({ text: '' });
    expect(entries[0]!.comment).toContain("The request body was left out: it couldn't be redacted.");
    expect(result.redaction).toMatchObject({ leftOut: 1 });
    expect(holds(text, S)).toBe(false);
  });

  it('leaves a body out of a HAR when it still shows a secret, and says so', async () => {
    const { result, text, entries } = await har([ids.utf16bom!, ids.octet!, ids.gzip!]);
    for (const entry of entries) {
      expect(entry.response.content.text).toBeUndefined();
      expect(entry.comment).toContain("The response body was left out: it couldn't be redacted.");
    }
    expect(result.redaction).toMatchObject({ leftOut: 3, dropped: 0 });
    // Not in the file in any form a reader could recover.
    expect(holds(text, S)).toBe(false);
    for (const b64 of text.match(/[A-Za-z0-9+/=]{24,}/g) ?? [])
      expect(Buffer.from(b64, 'base64').toString('latin1').replaceAll('\0', '')).not.toContain(S);
  });

  it('hides such a body in the window and from an agent', async () => {
    for (const name of ['utf16bom', 'octet']) {
      const out = await shown(ids[name]!, 'response');
      expect(out.windowBody.base64, name).toBe('');
      expect(out.windowBody.masked, name).toHaveProperty('hidden');
      expect(out.agent, name).toMatchObject({ kind: 'hidden' });
      expect(holds(json(out.agent), S), name).toBe(false);
    }
  });

  it('writes binary and UTF-16 bodies with nothing secret as they are', async () => {
    const { result, entries } = await har([ids.png!, ids.utf16plain!]);
    expect(entries[0]!.response.content).toMatchObject({ encoding: 'base64', text: png.toString('base64') });
    expect(entries[1]!.response.content.encoding).toBe('base64');
    expect(Buffer.from(entries[1]!.response.content.text as string, 'base64')).toEqual(utf16Plain);
    expect(result.redaction?.leftOut).toBe(0);
    const out = await shown(ids.png!, 'response');
    expect(out.windowBody.masked).toMatchObject({ ranges: [], binary: true });
    expect(out.windowBody.base64).toBe(png.toString('base64'));
    expect(out.agent).toMatchObject({ kind: 'binary' });
  });
});

describe('F5: values past the 4 KB limits (PR #221)', () => {
  const B = (n: number) => 'B'.repeat(n);
  const T = (n: number) => 'Ab1'.repeat(Math.ceil(n / 3)).slice(0, n);
  const cases: Array<{ path: string; type: string; body: (s: string) => string; masked: string }> = [
    {
      path: '/f5/xml',
      type: 'application/xml',
      body: (s) => `<r><SAMLResponse>${s}${B(5000)}${s}</SAMLResponse><after>kept</after></r>`,
      masked: '<r><SAMLResponse>[redacted]</SAMLResponse><after>kept</after></r>',
    },
    {
      path: '/f5/cdata',
      type: 'application/xml',
      body: (s) => `<Password><![CDATA[${B(5000)}${s}]]></Password><n>kept</n>`,
      masked: '<Password><![CDATA[[redacted]]]></Password><n>kept</n>',
    },
    {
      path: '/f5/quoted',
      type: 'text/plain',
      body: (s) => `token: "${B(4200)}${s}", next: kept`,
      masked: 'token: "[redacted]", next: kept',
    },
    {
      path: '/f5/unquoted',
      type: 'text/plain',
      body: (s) => `password=${B(4200)}${s} kept&other=1`,
      masked: 'password=[redacted] kept&other=1',
    },
    {
      path: '/f5/bearer',
      type: 'text/plain',
      body: (s) => `log bearer ${T(4100)}${s} kept`,
      masked: 'log bearer [redacted] kept',
    },
  ];
  const controls = [
    { path: '/f5/plain-xml', type: 'application/xml', body: `<Password>${B(5000)}<b>bold</b></Password>` },
    { path: '/f5/plain-text', type: 'text/plain', body: `a note ${B(5000)} with nothing named` },
  ];
  const secrets: Record<string, string> = {};
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    for (const c of cases) {
      secrets[c.path] = fakeSecret('Sf5');
      w.reply(c.path, { headers: { 'content-type': c.type }, body: c.body(secrets[c.path]!) });
      ids[c.path] = await w.send(c.path);
    }
    for (const c of controls) {
      w.reply(c.path, { headers: { 'content-type': c.type }, body: c.body });
      ids[c.path] = await w.send(c.path);
    }
  });

  it('hides the whole value however long, everywhere', async () => {
    const { entries } = await har(cases.map((c) => ids[c.path]!));
    for (const [i, c] of cases.entries()) {
      const out = await shown(ids[c.path]!, 'response');
      expect(out.window, c.path).toBe(c.masked);
      expect(out.agentText, c.path).toBe(c.masked);
      expect(entries[i]!.response.content.text, c.path).toBe(c.masked);
    }
  });

  it('keeps long text that isn’t a secret', async () => {
    const { entries } = await har(controls.map((c) => ids[c.path]!));
    for (const [i, c] of controls.entries()) {
      const out = await shown(ids[c.path]!, 'response');
      expect(out.window, c.path).toBe(c.body);
      expect(out.agentText, c.path).toBe(c.body);
      expect(entries[i]!.response.content.text, c.path).toBe(c.body);
    }
  });
});

describe('F6: private keys on one line or with escaped line breaks (PR #221)', () => {
  const key = (s: string) => 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC' + s + 'QUJD';
  const ONE_LINE = /^-----BEGIN [A-Z ]*PRIVATE KEY-----\[redacted\]-----END [A-Z ]*PRIVATE KEY-----/;
  const ids: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const bodies: Record<string, { type: string; body: (s: string) => string }> = {
    'one-line': {
      type: 'text/plain',
      body: (s) => `-----BEGIN PRIVATE KEY----- ${key(s)} -----END PRIVATE KEY----- then words`,
    },
    escaped: {
      type: 'text/plain',
      body: (s) => `-----BEGIN PRIVATE KEY-----\\\\n${key(s)}\\\\n-----END PRIVATE KEY-----`,
    },
    json: {
      type: 'application/json',
      body: (s) => `{"note":"-----BEGIN PRIVATE KEY----- ${key(s)} -----END PRIVATE KEY-----","n":"kept"}`,
    },
    public: {
      type: 'text/plain',
      body: (s) => `-----BEGIN PUBLIC KEY----- ${key(s)} -----END PUBLIC KEY-----`,
    },
  };

  beforeAll(async () => {
    for (const [name, b] of Object.entries(bodies)) {
      secrets[name] = fakeSecret('Kf6');
      w.reply(`/f6/${name}`, { headers: { 'content-type': b.type }, body: b.body(secrets[name]!) });
      ids[name] = await w.send(`/f6/${name}`);
    }
  });

  it('hides the key between its BEGIN and END lines, everywhere', async () => {
    const names = ['one-line', 'escaped', 'json'];
    const { entries } = await har(names.map((n) => ids[n]!));
    for (const [i, name] of names.entries()) {
      const out = await shown(ids[name]!, 'response');
      for (const text of [out.window!, out.agentText!, entries[i]!.response.content.text as string]) {
        expect(text.includes(secrets[name]!), name).toBe(false);
        expect(text, name).toContain('[redacted]');
        if (name === 'json') expect(text).toContain('"n":"kept"');
        else expect(text.replaceAll('\\\\n', ''), name).toMatch(ONE_LINE);
      }
    }
    expect((await shown(ids['one-line']!, 'response')).window).toBe(
      '-----BEGIN PRIVATE KEY-----[redacted]-----END PRIVATE KEY----- then words',
    );
  });

  it('keeps a public key', async () => {
    const out = await shown(ids.public!, 'response');
    const body = bodies.public!.body(secrets.public!);
    expect(out.window).toBe(body);
    expect(out.agentText).toBe(body);
    expect((await har([ids.public!])).entries[0]!.response.content.text).toBe(body);
  });
});

describe('F7: common credential forms (PRs #222, #223)', () => {
  const ids: Record<string, string> = {};
  const s: Record<string, string> = {};
  const html = 'text/html; charset=utf-8';

  beforeAll(async () => {
    for (const k of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'n1', 'n2', 'n6', 'n7'])
      s[k] = fakeSecret(`F7${k}`);
    w.reply('/f7/r2', { body: 'ok' });
    ids.r2 = await w.send('/f7/r2', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"credentials":"svc ${s.r2}"}`,
    });
    w.reply('/f7/r3-loc', {
      status: 302,
      headers: { location: `https://${s.r3}@git.example/r.git`, 'content-type': 'text/plain' },
      body: '',
    });
    ids.r3loc = await w.send('/f7/r3-loc');
    w.reply('/f7/r3-body', { body: `[remote "origin"]\n\turl = https://${s.r3}@git.example/r.git\n` });
    ids.r3body = await w.send('/f7/r3-body');
    w.reply('/f7/r9', { body: 'ok' });
    ids.r9 = await w.send('/f7/r9', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=f7b' },
      body:
        '--f7b\r\nContent-Disposition: form-data; name="file"; filename="a.env"\r\n' +
        `Content-Type: application/octet-stream\r\n\r\npassword=${s.r9}\nDEBUG=1\r\n--f7b--\r\n`,
    });
    w.reply('/f7/n2', { body: 'ok' });
    ids.n2 = await w.send('/f7/n2', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"credentials":"svc ${s.n2} extra"}`,
    });
    w.reply('/f7/n3', {
      status: 302,
      headers: { location: 'https://john.smith@h.example/', 'content-type': 'text/plain' },
      body: '',
    });
    ids.n3 = await w.send('/f7/n3');
    w.reply('/f7/r1', { headers: { 'content-type': 'application/json' }, body: '{"ok":true}' });
    ids.r1 = await w.send('/f7/r1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"auth":"ApiKey ${s.r1}"}`,
    });
    const embedded = `/f7/proxy/https://bob:${s.r4}@b.example/`;
    w.reply(embedded, { body: 'ok' });
    ids.r4 = await w.send(embedded);
    const key = `/f7/v1?key=${s.r5}`;
    w.reply(key, { body: 'ok' });
    ids.r5 = await w.send(key);
    w.reply('/f7/r6', {
      headers: { 'content-type': html },
      body: `<form><input name="csrf_token" data-x="a>b" value="${s.r6}"></form>`,
    });
    ids.r6 = await w.send('/f7/r6');
    w.reply('/f7/r7', {
      headers: { 'content-type': 'application/xml' },
      body: `<Password>${s.r7}<!-- c --></Password>`,
    });
    ids.r7 = await w.send('/f7/r7');
    w.reply('/f7/r8', { body: 'ok' });
    ids.r8 = await w.send('/f7/r8', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=f7b' },
      body: `--f7b\r\nContent-Disposition: form-data;\r\n name="password"\r\n\r\n${s.r8}\r\n--f7b--\r\n`,
    });
    // Controls.
    w.reply('/f7/n1', { body: 'ok' });
    ids.n1 = await w.send('/f7/n1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"note":"ApiKey ${s.n1}"}`,
    });
    w.reply('/f7/n4/https://b.example/x', { body: 'ok' });
    ids.n4 = await w.send('/f7/n4/https://b.example/x');
    w.reply('/f7/n5?key=uploads/2026/photo1.jpg', { body: 'ok' });
    ids.n5 = await w.send('/f7/n5?key=uploads/2026/photo1.jpg');
    w.reply('/f7/n6', {
      headers: { 'content-type': html },
      body: `<input name="q" data-x="a>b" value="${s.n6}">`,
    });
    ids.n6 = await w.send('/f7/n6');
    w.reply('/f7/n7', {
      headers: { 'content-type': 'application/xml' },
      body: `<note>${s.n7}<!-- c --></note>`,
    });
    ids.n7 = await w.send('/f7/n7');
  });

  it('hides a scheme’s credential, a URL password inside a path, and a key in a query', async () => {
    const r1 = await shown(ids.r1!, 'request');
    expect(r1.window).toBe('{"auth":"ApiKey [redacted]"}');
    expect(r1.agentText).toBe('{"auth":"ApiKey [redacted]"}');
    const r4 = (await w.tool('get_exchange', { id: ids.r4 })).json!;
    expect(r4.path).toBe('/f7/proxy/https://bob:[redacted]@b.example/');
    const r5 = (await w.tool('get_exchange', { id: ids.r5 })).json!;
    expect(r5.path).toBe('/f7/v1?key=[redacted]');
    expect(r5.query).toEqual([['key', '[redacted]']]);
    const { text, entries } = await har([ids.r1!, ids.r4!, ids.r5!]);
    expect(entries[0]!.request.postData.text).toBe('{"auth":"ApiKey [redacted]"}');
    expect(entries[1]!.request.url).toBe(`${w.base}/f7/proxy/https://bob:[redacted]@b.example/`);
    expect(entries[2]!.request.queryString).toEqual([{ name: 'key', value: '[redacted]' }]);
    for (const k of ['r1', 'r4', 'r5']) expect(holds(text, s[k]!), k).toBe(false);
  });

  it('hides values the parsers used to misread: an attribute after a quoted >, an XML comment, a folded part header', async () => {
    const expected: Record<string, string> = {
      r6: '<form><input name="csrf_token" data-x="a>b" value="[redacted]"></form>',
      r7: '<Password>[redacted]</Password>',
    };
    const { entries } = await har([ids.r6!, ids.r7!, ids.r8!]);
    for (const [i, k] of ['r6', 'r7'].entries()) {
      const out = await shown(ids[k]!, 'response');
      expect(out.window, k).toBe(expected[k]);
      expect(out.agentText, k).toBe(expected[k]);
      expect(entries[i]!.response.content.text, k).toBe(expected[k]);
    }
    const folded = `--f7b\r\nContent-Disposition: form-data;\r\n name="password"\r\n\r\n[redacted]\r\n--f7b--\r\n`;
    const r8 = await shown(ids.r8!, 'request');
    expect(r8.window).toBe(folded);
    expect(r8.agentText).toBe(folded);
    expect(entries[2]!.request.postData.text).toBe(folded);
  });

  it('hides a service credential, a token as a URL’s user name, and a password in a .env file part', async () => {
    expect((await shown(ids.r2!, 'request')).agentText).toBe('{"credentials":"svc [redacted]"}');
    expect((await shown(ids.r2!, 'request')).window).toBe('{"credentials":"svc [redacted]"}');
    const loc = (await w.tool('get_exchange', { id: ids.r3loc })).json!;
    expect(loc.responseHeaders).toEqual(
      expect.arrayContaining([['location', 'https://[redacted]@git.example/r.git']]),
    );
    const gitConfig = '[remote "origin"]\n\turl = https://[redacted]@git.example/r.git\n';
    expect((await shown(ids.r3body!, 'response')).agentText).toBe(gitConfig);
    expect((await shown(ids.r3body!, 'response')).window).toBe(gitConfig);
    const env = await shown(ids.r9!, 'request');
    for (const text of [env.window!, env.agentText!]) {
      expect(text).toContain('password=[redacted]\nDEBUG=1');
      expect(text.includes(s.r9!)).toBe(false);
    }
    const { text, entries, result } = await har([ids.r2!, ids.r3loc!, ids.r3body!, ids.r9!]);
    for (const k of ['r2', 'r3', 'r9']) expect(holds(text, s[k]!), k).toBe(false);
    expect(entries[0]!.request.postData.text).toBe('{"credentials":"svc [redacted]"}');
    expect(entries[1]!.response.redirectURL).toBe('https://[redacted]@git.example/r.git');
    expect(entries[2]!.response.content.text).toBe(gitConfig);
    expect(entries[3]!.request.postData.text).toContain('password=[redacted]\nDEBUG=1');
    expect(result.redaction).toMatchObject({ notScanned: 0, leftOut: 0 });
  });

  it('keeps a credential followed by prose, and a person’s name in a URL', async () => {
    const prose = `{"credentials":"svc ${s.n2} extra"}`;
    expect((await shown(ids.n2!, 'request')).agentText).toBe(prose);
    const loc = (await w.tool('get_exchange', { id: ids.n3 })).json!;
    expect(loc.responseHeaders).toEqual(
      expect.arrayContaining([['location', 'https://john.smith@h.example/']]),
    );
    const { entries } = await har([ids.n2!, ids.n3!]);
    expect(entries[0]!.request.postData.text).toBe(prose);
    expect(entries[1]!.response.redirectURL).toBe('https://john.smith@h.example/');
  });

  it('keeps the same shapes when nothing names a secret', async () => {
    expect((await shown(ids.n1!, 'request')).agentText).toBe(`{"note":"ApiKey ${s.n1}"}`);
    expect((await w.tool('get_exchange', { id: ids.n4 })).json!.path).toBe('/f7/n4/https://b.example/x');
    expect((await w.tool('get_exchange', { id: ids.n5 })).json!.path).toBe(
      '/f7/n5?key=uploads/2026/photo1.jpg',
    );
    expect((await shown(ids.n6!, 'response')).window).toBe(`<input name="q" data-x="a>b" value="${s.n6}">`);
    expect((await shown(ids.n7!, 'response')).agentText).toBe(`<note>${s.n7}<!-- c --></note>`);
    const { entries } = await har([ids.n1!, ids.n4!, ids.n5!, ids.n6!, ids.n7!]);
    expect(entries[0]!.request.postData.text).toBe(`{"note":"ApiKey ${s.n1}"}`);
    expect(entries[1]!.request.url).toBe(`${w.base}/f7/n4/https://b.example/x`);
    expect(entries[2]!.request.queryString).toEqual([{ name: 'key', value: 'uploads/2026/photo1.jpg' }]);
    expect(entries[3]!.response.content.text).toBe(`<input name="q" data-x="a>b" value="${s.n6}">`);
    expect(entries[4]!.response.content.text).toBe(`<note>${s.n7}<!-- c --></note>`);
  });
});

describe('F8: known values written differently (PR #226)', () => {
  const ids: Record<string, string> = {};
  const SL = 'Ab1/' + 'Wm4Tq8' + 'Cd2+Ef3=Gh4Ij5Kl6';
  const S = 'Rk5Vn2Xp8Jw3Ly6Qh';
  const V15 = 'Pe7Ub3Gk9Ds4Mz1';

  beforeAll(async () => {
    w.reply('/f8/escaped', {
      headers: { 'content-type': 'text/html' },
      body: `<script>var k = "${SL.replaceAll('/', '\\/')}";</script>`,
    });
    ids.escaped = await w.send('/f8/escaped', { headers: { 'x-api-key': SL } });
    w.reply('/f8/unicode', {
      headers: { 'content-type': 'application/javascript' },
      body: `var k = "${SL.replace('/', '\\u002f')}";`,
    });
    ids.unicode = await w.send('/f8/unicode', { headers: { 'x-api-key': SL } });
    w.reply('/f8/inner', { body: `see /dl/${S}_thumb.png and id x${S}y` });
    ids.inner = await w.send('/f8/inner', { headers: { authorization: `Bearer ${S}` } });
    w.reply('/f8/short', { body: `id x${V15}y and id ${V15} y` });
    ids.short = await w.send('/f8/short', { headers: { authorization: `Bearer ${V15}` } });
  });

  it('hides a known value escaped, or inside a longer run', async () => {
    const expected: Record<string, string> = {
      escaped: '<script>var k = "[redacted]";</script>',
      unicode: 'var k = "[redacted]";',
      inner: 'see /dl/[redacted]_thumb.png and id x[redacted]y',
    };
    const names = Object.keys(expected);
    const { entries } = await har(names.map((n) => ids[n]!));
    for (const [i, name] of names.entries()) {
      const out = await shown(ids[name]!, 'response');
      expect(out.window, name).toBe(expected[name]);
      expect(out.agentText, name).toBe(expected[name]);
      expect(entries[i]!.response.content.text, name).toBe(expected[name]);
    }
  });

  it('finds a short value only where it stands on its own', async () => {
    const expected = `id x${V15}y and id [redacted] y`;
    const out = await shown(ids.short!, 'response');
    expect(out.window).toBe(expected);
    expect(out.agentText).toBe(expected);
    expect((await har([ids.short!])).entries[0]!.response.content.text).toBe(expected);
  });
});
