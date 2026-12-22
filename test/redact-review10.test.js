/**
 * 第十二轮复审回归（B 第二波复审 High/Medium/Low）：
 * - 流式尾切口不拆裸 scheme / SECRET_RULES / JWT / sk-proj / 已注册密钥；
 * - 长无换行正文 fail-closed，chunk 1/5/7/10/50 direct==stream；
 * - 行首凭据长行有界并有渐进输出，50KB 字符流无二次方退化；
 * - 多行引号凭据持有到闭合/finalize，换行不丢；
 * - 前导标点、Unicode/零宽分隔符、SET/XML/索引赋值、斜杠边界；
 * - safeExternalUrl / safeExternalLink 源码与行为同步。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  StreamRedactor,
  redact,
  registerSecrets,
  clearKnownSecrets,
  longestKnownSecret,
} from '../src/util.js';
import { CITATION_LIMITS, safeExternalUrl } from '../src/citations.js';
import { safeExternalLink } from '../public/evidence-view.js';

function feed(text, size = 3) {
  const redactor = new StreamRedactor();
  let out = '';
  let maxBuffer = 0;
  let firstOutputAt = -1;
  for (let index = 0; index < text.length; index += size) {
    const piece = redactor.push(text.slice(index, index + size));
    if (piece && firstOutputAt === -1) firstOutputAt = index + size;
    out += piece;
    maxBuffer = Math.max(maxBuffer, redactor.buffer.length);
  }
  const tail = redactor.flush();
  if (tail && firstOutputAt === -1) firstOutputAt = text.length;
  return { out: out + tail, maxBuffer, firstOutputAt };
}

function assertNoSecret(text, secrets, label = '') {
  for (const secret of secrets) {
    assert.equal(
      String(text).includes(secret),
      false,
      `${label} 泄漏 ${secret}: ${String(text).slice(0, 220)}`,
    );
  }
}

function assertDirectEqualsStream(label, text, chunks = [1, 5, 7, 10, 50], maxBuffer = 1024) {
  const direct = redact(text);
  for (const size of chunks) {
    const { out, maxBuffer: peak } = feed(text, size);
    assert.equal(out, direct, `${label} chunk=${size} direct/stream 不一致`);
    assert.ok(peak <= maxBuffer, `${label} chunk=${size} buffer=${peak} 越界`);
  }
  return direct;
}

test('W2-High1 流式尾切口不拆 scheme/规则/JWT/sk-proj/注册密钥，direct==stream', () => {
  clearKnownSecrets();
  try {
    const bearer = 'Y'.repeat(200);
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.' + 'a'.repeat(200) + '.' + 'b'.repeat(200);
    const skKey = 'sk-proj-' + 'k'.repeat(160);
    const registered = 'MYSECRETVALUE123';
    registerSecrets([registered]);
    assert.equal(longestKnownSecret(), registered.length);

    const cases = [
      ['bare-bearer', `Bearer ${bearer}\n`, [bearer]],
      ['bearer-with-prefix', `xx ${'p'.repeat(7700)} Bearer ${bearer}\n`, [bearer]],
      ['rule-jwt', `${'x'.repeat(7700)}"${jwt}"${'y'.repeat(300)}\n`, [jwt]],
      ['rule-sk-proj', `${'x'.repeat(7800)} ${skKey} ${'y'.repeat(300)}\n`, ['k'.repeat(100)]],
      ['registered', `${'x'.repeat(7900)}${registered}${'y'.repeat(200)}\n`, [registered]],
      ['registered-alone', `${'x'.repeat(300)}${registered}\n`, [registered]],
    ];
    for (const scheme of ['Bearer', 'Basic', 'Token', 'Digest', 'Negotiate', 'ApiKey', 'Bot']) {
      cases.push([`scheme-${scheme}`, `xx ${scheme} ${registered} tail ${'q'.repeat(120)}\n`, [registered]]);
    }
    for (const [label, text, secrets] of cases) {
      const direct = assertDirectEqualsStream(label, text);
      assertNoSecret(direct, secrets, `${label} direct`);
      for (const size of [1, 5, 7, 10, 50]) {
        const { out } = feed(text, size);
        assertNoSecret(out, secrets, `${label} chunk=${size}`);
      }
    }

    // 长无换行正文 fail-closed：输出有界，后续行仍能恢复。
    const huge = `Bearer ${'A'.repeat(20000)}\nafter huge\n`;
    const directHuge = redact(huge);
    assert.equal(directHuge, '[已隐藏:Bearer 令牌]\nafter huge\n');
    for (const size of [1, 50]) {
      const { out, maxBuffer } = feed(huge, size);
      assert.equal(out, directHuge, `huge chunk=${size}`);
      assert.ok(maxBuffer <= 9000, `huge chunk=${size} buffer=${maxBuffer} 越界`);
    }
  } finally {
    clearKnownSecrets();
  }
});

test('W2-High2 前导标点不 fail-open，direct 与流式 chunk 一致', () => {
  const cases = [
    'password: `hunter2`',
    'password: {hunter2}',
    'password: <hunter2>',
    'password: (hunter2)',
    '--token `hunter2`',
    '--token {hunter2}',
    '--token <hunter2>',
    'token: ]hunter2',
    'token: }hunter2',
    'token: >hunter2',
    'token: )hunter2',
    'token: <hunter2>',
    'token: `hunter2`',
    'password: {SECRET123} tail',
    'token: [SECRET123]',
  ];
  for (const ch of ['|', ',', ';', '&', '#']) {
    for (const gap of ['', ' ']) {
      cases.push(`password: ${ch}${gap}hunter2`);
      cases.push(`--token ${ch}${gap}hunter2`);
      cases.push(`Authorization: ${ch}${gap}Bearer SECRET123`);
    }
  }
  for (const ch of [']', '}', ')', '>']) {
    for (const gap of ['', ' ']) {
      cases.push(`--token ${ch}${gap}hunter2`);
    }
  }
  for (const line of cases) {
    const direct = assertDirectEqualsStream(line, `${line}\n`);
    assert.match(direct, /\[已隐藏:凭据\]/, `${line} 未隐藏`);
    assertNoSecret(direct, ['hunter2', 'SECRET123'], `${line} direct`);
    for (const size of [1, 7, 10, 50]) {
      assertNoSecret(feed(`${line}\n`, size).out, ['hunter2', 'SECRET123'], `${line} chunk=${size}`);
    }
  }
});

test('W2-Medium3 行首凭据长行渐进放行且不丢尾，chunk 1/7/10/50 一致', () => {
  const text = `"password": "TOPSECRET_9f8e7d6c5b4a" ${'y'.repeat(7990)}\nEND_MARKER\n`;
  const direct = redact(text);
  assert.equal(direct.includes('END_MARKER'), true, 'direct 要保留尾部标记');
  assert.equal(direct.includes('TOPSECRET'), false, 'direct 要隐藏凭据');
  for (const size of [1, 7, 10, 50]) {
    const { out, maxBuffer, firstOutputAt } = feed(text, size);
    assert.equal(out, direct, `long-line chunk=${size} direct/stream 不一致`);
    assert.equal(out.includes('END_MARKER'), true, `long-line chunk=${size} 丢了尾部`);
    assert.ok(maxBuffer <= 2048, `long-line chunk=${size} buffer=${maxBuffer} 越界`);
    assert.equal(firstOutputAt > 0, true, `long-line chunk=${size} 整行跑完前没有输出`);
    assert.ok(firstOutputAt < 2000, `long-line chunk=${size} 首输出过晚：${firstOutputAt}`);
  }
});

test('W2-Medium4 50KB 字符流 chunk 1/50 无二次方性能退化', () => {
  const cases = [
    ['A', 'A'.repeat(50000), 1200],
    ['dash', '-'.repeat(50000), 800],
  ];
  for (const [label, text, limitMs] of cases) {
    const direct = redact(text);
    for (const size of [1, 50]) {
      const started = performance.now();
      const { out } = feed(text, size);
      const elapsed = performance.now() - started;
      assert.equal(out, direct, `${label} chunk=${size} 输出不一致`);
      assert.ok(elapsed < limitMs, `${label} chunk=${size} 耗时 ${elapsed.toFixed(1)}ms`);
    }
  }
});

test('W2-Medium5 多行引号凭据持有到闭合/finalize，direct==stream 且保留换行', () => {
  const cases = [
    'token: "abc\nSECRET2"\n',
    'pre\nworld\ntoken: "abc\nSECRET2"\nend\n',
    'token: "abc\nSECRET2\nSTILL_SECRET"\nNEXT\n',
    'token: "abc\nSECRET2',
    `token: "abc\n${'A'.repeat(8500)}\nSECRET2_AFTER\n`,
  ];
  for (const text of cases) {
    const direct = assertDirectEqualsStream('multi-quote', text);
    assertNoSecret(direct, ['SECRET2', 'STILL_SECRET', 'SECRET2_AFTER'], 'multi-quote direct');
    assert.equal(
      (direct.match(/\n/g) || []).length,
      (text.match(/\n/g) || []).length,
      `multi-quote 换行数应保留: ${JSON.stringify(direct.slice(0, 80))}`,
    );
    for (const size of [1, 5, 7, 10, 50]) {
      assertNoSecret(
        feed(text, size).out,
        ['SECRET2', 'STILL_SECRET', 'SECRET2_AFTER'],
        `multi-quote chunk=${size}`,
      );
    }
  }
  assert.equal(redact('token: "abc\nSECRET2"\n'), 'token: "[已隐藏:凭据]\n"\n');
  assert.equal(feed('token: "abc\nSECRET2"\n', 1).out, 'token: "[已隐藏:凭据]\n"\n');
});

test('W2-Low7 Unicode/零宽分隔符、SET/XML/索引赋值与斜杠边界', () => {
  const cases = [
    ['password\u00a0: SECRET123', ['SECRET123']],
    ['Authorization\u3000: Bearer SECRET123', ['SECRET123']],
    ['--password\u00a0SECRET123', ['SECRET123']],
    ['--token\u200bSECRET', ['SECRET']],
    ['password\u200c: SECRET123', ['SECRET123']],
    ['password\u200d: SECRET123', ['SECRET123']],
    ['password\ufeff: SECRET123', ['SECRET123']],
    ['Authorization: Bearer\u200b[SECRET]', ['SECRET']],
    ['Authorization: Bearer\u2060[SECRET]', ['SECRET']],
    ['token=Bearer\u200b[SECRET]', ['SECRET']],
    ['Bearer\u200b[SECRET]', ['SECRET']],
    ['Bearer\u2060[SECRET]', ['SECRET']],
    ["SET password 'SETSECRET'", ['SETSECRET']],
    ['<password>XMLSECRET</password>', ['XMLSECRET']],
    ['secret[0]="INDEXSECRET"', ['INDEXSECRET']],
    ['a/password: SECRET22', ['SECRET22']],
    ['/etc/password=SECRET3', ['SECRET3']],
    ['Cookie: session=COOKIESECRET; theme=dark', ['COOKIESECRET']],
    ['Set-Cookie: sid=SETCOOKIESECRET; HttpOnly', ['SETCOOKIESECRET']],
    ['X-Api-Key: Bearer\u200b[SECRET]', ['SECRET']],
  ];
  for (const u of ['\u180e', '\u200e', '\u200f', '\u00ad', '\u202a', '\u0085']) {
    cases.push([`password${u}: SECRET123`, ['SECRET123']]);
    cases.push([`password:${u}SECRET123`, ['SECRET123']]);
    cases.push([`--token${u}SECRET123`, ['SECRET123']]);
    cases.push([`Bearer${u}SUPERSECRET1234567890`, ['SUPERSECRET1234567890']]);
    cases.push([`Basic${u}[SUPERSECRET]`, ['SUPERSECRET']]);
  }
  for (const [line, secrets] of cases) {
    const direct = assertDirectEqualsStream(line, `${line}\n`);
    assertNoSecret(direct, secrets, `${line} direct`);
    const { out } = feed(`${line}\n`, 1);
    assertNoSecret(out, secrets, `${line} stream`);
  }
});

test('W2-Low9 safeExternalUrl / safeExternalLink 源码与行为同步', () => {
  const server = fs.readFileSync(new URL('../src/citations.js', import.meta.url), 'utf8');
  const client = fs.readFileSync(new URL('../public/evidence-view.js', import.meta.url), 'utf8');
  assert.equal(CITATION_LIMITS.pathChars, 300);
  const serverHeader = /safeExternalUrl\(value, max = ([^)]+)\)/.exec(server)?.[1];
  const clientHeader = /safeExternalLink\(value, max = ([^)]+)\)/.exec(client)?.[1];
  assert.equal(serverHeader, 'CITATION_LIMITS.pathChars');
  assert.equal(clientHeader, '300');

  function extractBody(source, name) {
    const re = new RegExp(`export\\s+function\\s+${name}\\s*\\(`);
    const match = re.exec(source);
    assert.ok(match, `缺少函数 ${name}`);
    let cursor = source.indexOf('{', match.index);
    const start = cursor;
    let depth = 0;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
      cursor += 1;
    }
    return source.slice(start, cursor + 1).replace(/\s+/g, ' ');
  }
  assert.equal(
    extractBody(server, 'safeExternalUrl'),
    extractBody(client, 'safeExternalLink'),
    'safeExternalUrl / safeExternalLink 实现漂移',
  );

  const cases = [
    'https://example.com/a?token=SECRET123&q=1',
    'http://example.com/path',
    'https://user:pass@example.com/x?api_key=TOP&q=2',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>',
    'https://example.com/a b',
    'https://example.com/\u0001',
    'not a url',
    `https://example.com/${'a'.repeat(300)}`,
    '',
  ];
  for (const input of cases) {
    const left = safeExternalUrl(input);
    const right = safeExternalLink(input);
    assert.equal(left, right, `URL 清理不一致: ${JSON.stringify(input)}`);
  }
  assert.equal(safeExternalUrl('javascript:alert(1)'), '');
  assert.equal(safeExternalUrl('file:///etc/passwd'), '');
  assert.equal(safeExternalUrl('data:text/html,<script>'), '');
  assert.equal(safeExternalUrl('https://example.com/a b'), '');
  assert.equal(safeExternalUrl('https://example.com/\u0001'), '');
  assert.equal(safeExternalUrl(`https://example.com/${'a'.repeat(300)}`), '');
  const cleaned = safeExternalUrl('https://user:pass@example.com/x?token=SECRET123&q=1');
  assert.equal(cleaned.includes('user'), false);
  assert.equal(cleaned.includes('pass'), false);
  assert.equal(cleaned.includes('SECRET123'), false);
  assert.match(cleaned, /[?&]q=1/);
});
