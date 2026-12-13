/**
 * `icolink backup` / `icolink restore`：数据目录的备份与恢复。
 *
 * 备份是给「用起来之后」准备的动作，不是开发工具：运行记录、工作流、触发器
 * 与配置都在同一个目录里，任何一类丢了都不是重装能补回来的。
 */

import path from 'node:path';
import { APP_VERSION } from '../../src/appinfo.js';
import { createBackup, defaultBackupRoot, restoreBackup, stampOf } from '../../src/backup.js';
import { HOME_DATA_DIR } from '../../src/util.js';

function printBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export async function commandBackup(argv, { parseArgs }) {
  const { flags } = parseArgs(argv);
  const outDir =
    typeof flags.out === 'string' && flags.out
      ? path.resolve(flags.out)
      : path.join(defaultBackupRoot(HOME_DATA_DIR), `icolink-${stampOf()}`);

  try {
    const { manifest } = await createBackup({
      dataDir: HOME_DATA_DIR,
      outDir,
      version: APP_VERSION,
    });
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dataDir: HOME_DATA_DIR,
            outDir,
            files: manifest.totals.files,
            bytes: manifest.totals.bytes,
            version: APP_VERSION,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(`已备份 ${manifest.totals.files} 个文件（${printBytes(manifest.totals.bytes)}）`);
    console.log(`位置：${outDir}`);
    console.log('注意：备份里包含配置与凭据，请按密钥文件保管，不要放进公开仓库。');
  } catch (error) {
    console.error(`备份失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}

export async function commandRestore(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const backupDir = rest.find((item) => !item.startsWith('--'));
  if (!backupDir) {
    console.error('用法：icolink restore <备份目录> --yes');
    console.error('先用 `icolink backup` 生成备份；恢复会覆盖当前数据。');
    process.exitCode = 1;
    return;
  }
  if (flags.yes !== true) {
    console.error('恢复会覆盖当前数据目录，必须加 --yes 明确确认。');
    console.error('建议先退出 icolink（包括桌面应用与后台触发器），再执行恢复。');
    process.exitCode = 1;
    return;
  }

  try {
    const result = await restoreBackup({
      backupDir: path.resolve(backupDir),
      dataDir: HOME_DATA_DIR,
    });
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            restored: result.restored,
            dataDir: HOME_DATA_DIR,
            safetyBackup: result.safetyBackup,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(`已恢复 ${result.restored} 个文件到 ${HOME_DATA_DIR}`);
    if (result.safetyBackup) {
      console.log(`恢复前的数据已备份到：${result.safetyBackup}`);
    }
    console.log('重新启动 icolink 后生效。');
  } catch (error) {
    console.error(`恢复失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}
