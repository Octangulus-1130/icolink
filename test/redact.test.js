/* 精确凭据脱敏（S-112）的回归测试。
 *
 * 这一层要守的是一句很硬的话：**已知密钥不能出现在任何落盘文件里**。
 * 所以测试不去断言「redact 的返回值好看」，而是把文件读回来做字面检查——
 * 占位符写成什么样无所谓，原样泄出去才是事故。
 *
 * 覆盖四条落盘路径中的三条：会话记录（store）、黑板（board）、错误/原因句子；
 * 第四条是输出流，由 StreamRedactor 单独守，这里测它的跨分块行为。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  StreamRedactor,
  clearKnownSecrets,
  longestKnownSecret,
  redact,
  registerSecrets,
} from '../src/util.js';
import { redactValue } from '../src/redact-value.js';
import { Store } from '../src/store.js';
import { Board } from '../src/board.js';

/** 一个形状规则认不出来的自定义令牌：这正是「按值抹」存在的理由。 */
const CUSTOM_TOKEN = 'gateway-token-9f3a2b7c';

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'icolink-redact-'));
  try {
    return await fn(dir);
  } finally {
    // 黑板会把 DACL 收紧（Windows 上是一次后台 icacls），那一刻文件正被
    // 另一个进程拿着，立刻删就是 EBUSY。重试几次即可，别把它当测试失败——
    // 这条曾经随机红过，看起来像脱敏有问题，其实只是清理撞车。
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}

/* ── 形状规则 ─────────────────────────────────────────── */

test('S-112 常见凭据形状：JWT、连接串口令、Anthropic key 都要认得', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  assert.doesNotMatch(redact(`Authorization: ${jwt}`), /eyJhbGciOiJIUzI1NiJ9/);

  const dsn = '连接串 postgres://app_user:s3cr3t-p4ssw0rd@db.internal:5432/app';
  const out = redact(dsn);
  assert.doesNotMatch(out, /s3cr3t-p4ssw0rd/, '口令必须被抹掉');
  assert.match(out, /db\.internal:5432/, '主机名要留着，否则「连不上谁」都看不出');

  assert.doesNotMatch(redact('key=sk-ant-api03-abcdefghijklmnopqrstuvwx'), /abcdefghijklmnopqrstuvwx/);
  assert.doesNotMatch(redact('Bearer abcdefghijklmnopqrstuvwxyz012345'), /abcdefghijklmnopqrstuvwxyz012345/);
});

test('S-112 普通文本不被误伤：没有命中规则就一个字都不改', () => {
  const text = '这份报告的结论是：转换率提升了 12.5%。文件在 /data/report.md。';
  assert.equal(redact(text), text);
});

test('S-112 PEM 私钥整块脱敏：多行正文、混排文本与无 END 截断块都不漏', () => {
  const pem = [
    'prefix',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAsecretbodyline1',
    'secretbodyline2+/=',
    '-----END RSA PRIVATE KEY-----',
    'suffix',
  ].join('\n');
  const out = redact(pem);
  assert.equal(out.includes('MIIEowIBAAKCAQEAsecretbodyline1'), false);
  assert.equal(out.includes('secretbodyline2'), false);
  assert.equal(out.includes('-----END RSA PRIVATE KEY-----'), false);
  assert.equal(out.includes('prefix'), true);
  assert.equal(out.includes('suffix'), true);
  assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 1);

  const mixed = redact('A -----BEGIN EC PRIVATE KEY----- x\nbodyB\n-----END EC PRIVATE KEY----- B');
  assert.equal(mixed.includes('bodyB'), false);
  assert.equal(mixed.includes('A '), true);
  assert.equal(mixed.includes(' B'), true);

  const open = redact('before\n-----BEGIN PRIVATE KEY-----\nMIIEopenprivatebody\ntruncatedwithoutend');
  assert.equal(open.includes('MIIEopenprivatebody'), false);
  assert.equal(open.includes('truncatedwithoutend'), false);
  assert.equal(open.includes('before'), true);
  assert.match(open, /\[已隐藏:私钥\]/);

  const value = redactValue({ note: pem, nested: { pem } });
  const serialized = JSON.stringify(value);
  assert.equal(serialized.includes('MIIEowIBAAKCAQEAsecretbodyline1'), false);
  assert.equal(serialized.includes('secretbodyline2'), false);
  assert.equal(serialized.includes('[已隐藏:私钥]'), true);
});

/* ── 精确值：按值抹，不靠形状猜 ─────────────────────────── */

test('S-112 登记过的自定义令牌按值抹掉，形状规则认不出也没关系', () => {
  clearKnownSecrets();
  try {
    assert.match(redact(`${CUSTOM_TOKEN} 在正文里`), /gateway-token-9f3a2b7c/, '登记之前当然认得出来');

    assert.equal(registerSecrets([CUSTOM_TOKEN]), 1);
    const out = redact(`${CUSTOM_TOKEN} 在正文里`);
    assert.doesNotMatch(out, /gateway-token-9f3a2b7c/);
    assert.match(out, /\[已隐藏:注入密钥\]/);
    assert.match(out, /在正文里/, '抹值不能把上下文一起吃掉');

    assert.equal(registerSecrets([CUSTOM_TOKEN]), 0, '重复登记不该再次生效');
    assert.equal(longestKnownSecret(), CUSTOM_TOKEN.length);
  } finally {
    clearKnownSecrets();
  }
});

test('S-112 太短的值不登记：抹掉 "1" 会把整篇正文打成马赛克', () => {
  clearKnownSecrets();
  try {
    assert.equal(registerSecrets(['1', 'test', '  ', '']), 0);
    assert.equal(redact('第 1 条结论：test 通过'), '第 1 条结论：test 通过');
    assert.equal(longestKnownSecret(), 0);
  } finally {
    clearKnownSecrets();
  }
});

test('S-112 长值先抹：短值恰好是长值子串时不能先切碎长值', () => {
  clearKnownSecrets();
  try {
    registerSecrets(['abcdef123456']);
    registerSecrets(['abcdef1234567890xyz']);
    const out = redact('前缀 abcdef1234567890xyz 后缀');
    assert.doesNotMatch(out, /7890xyz/, '长值被短值切碎后，剩下的碎片会漏出去');
  } finally {
    clearKnownSecrets();
  }
});

/* ── 输出流：跨分块 ───────────────────────────────────── */

test('S-112 跨分块：令牌被切成 5 段推进，输出里不能出现任何一段', () => {
  clearKnownSecrets();
  try {
    registerSecrets([CUSTOM_TOKEN]);
    const redactor = new StreamRedactor();
    const text = `命令回显：${CUSTOM_TOKEN} 结束`;
    let out = '';
    for (let at = 0; at < text.length; at += 5) out += redactor.push(text.slice(at, at + 5));
    out += redactor.flush();

    assert.doesNotMatch(out, /gateway-token/, '任何一截残段都算泄露');
    assert.doesNotMatch(out, /9f3a2b7c/);
    assert.match(out, /命令回显/);
    assert.match(out, /结束/);
  } finally {
    clearKnownSecrets();
  }
});

test('S-112 长正文里的令牌：跨越多次尾巴放行之后仍然抹得干净', () => {
  clearKnownSecrets();
  try {
    registerSecrets([CUSTOM_TOKEN]);
    const redactor = new StreamRedactor();
    // 前 300 个字符会把「留尾巴」的逻辑跑好几轮，令牌在中间被切开。
    const text = `${'前'.repeat(300)}${CUSTOM_TOKEN}${'后'.repeat(300)}`;
    let out = '';
    for (let at = 0; at < text.length; at += 7) out += redactor.push(text.slice(at, at + 7));
    out += redactor.flush();
    assert.doesNotMatch(out, /gateway-token/);
    assert.ok(out.length > 400, '正文本身要照常吐出来，不能因为登记了密钥就整体扣住');
  } finally {
    clearKnownSecrets();
  }
});

test('S-112 没登记密钥时流式行为不变：逐字推进也要逐字吐出来', () => {
  clearKnownSecrets();
  const redactor = new StreamRedactor();
  let out = '';
  const text = '普通输出一行，然后是另一行普通输出。';
  for (const ch of text) out += redactor.push(ch);
  out += redactor.flush();
  assert.equal(out, text);
});

/* ── 会话记录 ─────────────────────────────────────────── */

test('S-112 会话记录落盘：prompt、错误、原因里的已知密钥都要被抹掉', async () => {
  clearKnownSecrets();
  try {
    registerSecrets([CUSTOM_TOKEN]);
    await withTempDir(async (dir) => {
      const file = path.join(dir, 'sessions.json');
      const store = new Store(file);
      const run = store.createRun({
        prompt: `请用这个令牌调用网关：${CUSTOM_TOKEN}`,
        mode: 'broadcast',
        harnessIds: ['a'],
        cwd: dir,
      });
      const step = store.addStep(run.id, { harnessId: 'a', name: '甲' });
      store.updateStep(run.id, step.id, {
        error: `spawn 失败：AUTH_TOKEN=${CUSTOM_TOKEN}`,
        reason: 'failed',
      });
      store.persist();

      // 记录已按运行分文件（P-301），脱敏要在真正落盘的那份里查。
      const raw = await readFile(store.recordPath(run.id), 'utf8');
      assert.doesNotMatch(raw, /gateway-token-9f3a2b7c/, '会话记录里出现了明文密钥');
      assert.match(raw, /已隐藏/, '应当留下占位符，让人知道这里被抹过');
    });
  } finally {
    clearKnownSecrets();
  }
});

/* ── 黑板 ─────────────────────────────────────────────── */

test('S-112 黑板落盘：Agent 回显的令牌与指令原文都要被抹掉', async () => {
  clearKnownSecrets();
  try {
    registerSecrets([CUSTOM_TOKEN]);
    await withTempDir(async (dir) => {
      const board = new Board({ root: dir });
      board.open('run_secret', { prompt: `令牌是 ${CUSTOM_TOKEN}`, cwd: dir });
      const declared = board.declare('run_secret', { id: 'step_abcdef', name: '甲', harnessId: 'a' });
      board.append('run_secret', 'step_abcdef', `agent 回显：${CUSTOM_TOKEN}\n`);
      board.close('run_secret');

      const entry = await readFile(path.join(dir, 'run_secret', declared.file), 'utf8');
      assert.doesNotMatch(entry, /gateway-token-9f3a2b7c/, '黑板正文里出现了明文密钥');

      const names = await readdir(path.join(dir, 'run_secret'));
      const index = await readFile(
        path.join(
          dir,
          'run_secret',
          names.find((name) => name.endsWith('.json')),
        ),
        'utf8',
      );
      assert.doesNotMatch(index, /gateway-token-9f3a2b7c/, '黑板索引里出现了明文密钥');
    });
  } finally {
    clearKnownSecrets();
  }
});
