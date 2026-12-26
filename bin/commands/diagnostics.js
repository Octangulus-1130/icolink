/**
 * D4 `icolink diagnostics`：本机生成脱敏诊断包（只读，不上传、不访问网络）。
 * 复用 /api/diagnostics 同源 buildDiagnosticsBundle。
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { APP_VERSION } from '../../src/appinfo.js';
import { HOME_DATA_DIR } from '../../src/util.js';
import { buildDiagnosticsBundle } from '../../src/diagnostics.js';

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function dataDirOf(core) {
  const indexFile = core?.store?.storage?.indexFile;
  if (typeof indexFile === 'string' && indexFile) return path.dirname(indexFile);
  const sessionFile = core?.store?.file;
  if (typeof sessionFile === 'string' && sessionFile) return path.dirname(sessionFile);
  return HOME_DATA_DIR;
}

export async function commandDiagnostics(argv, { parseArgs }) {
  const { flags } = parseArgs(argv);
  const core = createCore({ autoPruneAudit: false });
  const bundle = buildDiagnosticsBundle({
    core,
    appRuntime: { version: APP_VERSION, packaged: false },
    logger: core.appLog || null,
    dataDir: dataDirOf(core),
  });
  const body = JSON.stringify(bundle, null, 2);
  if (typeof flags.out === 'string' && flags.out) {
    try {
      fs.writeFileSync(flags.out, body, 'utf8');
    } catch (error) {
      fail(`写入失败：${error?.message || error}`);
      return;
    }
    if (flags.json) {
      console.log(
        JSON.stringify({ written: true, path: flags.out, bytes: Buffer.byteLength(body, 'utf8') }, null, 2),
      );
    } else {
      console.log(`已生成诊断包：${flags.out}`);
    }
    return;
  }
  console.log(body);
}
