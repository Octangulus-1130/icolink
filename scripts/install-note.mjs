/**
 * 便携版/已装目录共用的版本化 `安装说明.txt`。
 *
 * 版本号来自调用方（打包脚本读取 package.json），不在这里硬编码；重建已装成品时
 * 自动把旧版脚本生成的过时说明同步为当前版本，但不会覆盖用户自己写的说明。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const INSTALL_NOTE_FILE = '安装说明.txt';

export function installNoteText(version) {
  const label = String(version || '0.0.0');
  return `icolink ${label} · 便携版（Windows x64）

1. 把整个目录解压到一个你有写权限的位置，不要在压缩包里直接双击。
2. 双击 icolink.exe 启动界面。
3. 数据保存在 %USERPROFILE%\\.icolink，升级、换目录、删除本目录都不会动它。
4. 备份与恢复：在本目录打开命令提示符，执行
     icolink.cmd backup
     icolink.cmd restore <备份目录> --yes
   （icolink.cmd 用自带的 Electron 跑 CLI，不需要安装 Node。）
5. 卸载：先退出应用，再删除本目录。数据目录要单独删：
     %USERPROFILE%\\.icolink
     %USERPROFILE%\\icolink-backups
6. 体检：icolink.cmd doctor
7. 更新提示：应用只提示新版本，不会自动下载或安装；请从发布页核对 SHA256SUMS 后手动替换。
8. macOS 版使用 iColink.app / zip / dmg，不适用本说明的 Windows 目录与 icolink.cmd 步骤；
   详见仓库 docs/macos.md。
9. 签名与公证现状（如实说明）：Windows 安装包仍为自签名测试证书，部分已装 exe 为 NotSigned；
   macOS 为 ad-hoc 签名，尚无 Developer ID 签名与公证。详见仓库 docs/operations.md。
`;
}

/**
 * 仅在缺失、或现有文件是旧版脚本生成的（首行符合 `icolink <版本> · 便携版`）时写入。
 * 返回 true 表示发生了写入。
 */
export function syncInstallNote(dir, version) {
  const target = path.join(dir, INSTALL_NOTE_FILE);
  let existing = null;
  try {
    existing = readFileSync(target, 'utf8');
  } catch {
    existing = null;
  }
  if (typeof existing === 'string') {
    if (existing.startsWith(`icolink ${version} · 便携版`)) return false;
    if (!/^icolink\s+\S+\s+·\s*便携版/m.test(existing)) return false;
  }
  writeFileSync(target, installNoteText(version), 'utf8');
  return true;
}
