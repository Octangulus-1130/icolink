/**
 * 分支的独立工作区（C02 / P-303）。
 *
 * 分支的用处是「换个说法/换个执行者再跑一遍，原来的成果别动」。之前的实现
 * 在没有指定新目录时直接沿用父运行的 cwd——两条运行写同一个可写目录，分支
 * 随手一改就把原运行的成果覆盖了，功能的意义也就没了。
 *
 * 这里的做法：在父工作区里开一个 `.icolink/branches/<id>/` 当新 cwd。
 * 三个约束决定了这个形状：
 *
 * 1. **必须留在授权根内**。编排层的 assertCwd 只认工作区白名单里的目录，
 *    放到 `%TEMP%` 或用户家目录会被直接拒绝，分支根本起不来。
 * 2. **不能嵌套成父目录的子目录语义**。`.icolink` 本来就是运行期数据的落点
 *    （上传副本也在这里），放进它下面，用户的源码树不会被分支产物污染。
 * 3. **要带得走材料**。空目录里的 Agent 读不到任何输入，所以按父运行记录的
 *    成果清单复制一份——只复制清单里的文件，不做整树拷贝（node_modules 那种
 *    拷贝一次几百 MB，且与「分支」这件事无关）。
 *
 * 复制有硬预算：超了就跳过并记在 `skipped` 里，由调用方在运行说明里讲清楚。
 * 静默少复制几个文件，比不复制更危险——用户会以为材料齐全。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const BRANCH_WORKSPACE_LIMITS = Object.freeze({
  /** 最多复制这么多个文件。真实的一次运行产出一二十个文件已经不少。 */
  maxFiles: 500,
  /** 累计字节上限。分支是为了继续工作，不是为了搬仓库。 */
  maxBytes: 64 * 1024 * 1024,
});

/**
 * 为一次分支准备独立工作区。
 *
 * @param {string} parentCwd 父运行的工作目录（必须是已授权的真实目录）
 * @param {{artifacts?: string[], limits?: object}} options
 * @returns {Promise<{dir: string, copied: string[], skipped: Array<{path: string, reason: string}>}>}
 */
export async function prepareBranchWorkspace(parentCwd, { artifacts = [], limits = {} } = {}) {
  const caps = { ...BRANCH_WORKSPACE_LIMITS, ...limits };
  const root = path.resolve(String(parentCwd || '.'));
  const dir = path.join(root, '.icolink', 'branches', `branch-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(dir, { recursive: true });

  const copied = [];
  const skipped = [];
  let bytes = 0;

  for (const file of Array.isArray(artifacts) ? artifacts : []) {
    if (typeof file !== 'string' || !file) continue;
    const full = path.resolve(root, file);
    // 清单里可能出现绝对路径（引用了工作区外的材料）。分支不搬外部数据：
    // 复制进来等于把一份不在授权范围内的文件变相塞进了可写目录。
    if (full !== root && !full.startsWith(root + path.sep)) {
      skipped.push({ path: file, reason: 'outside' });
      continue;
    }
    let info;
    try {
      // lstat 而不是 stat：符号链接要单独判。跟着链接复制，等于把工作区外的
      // 内容搬进一个可写目录——和黑板、上传那边的口径保持一致。
      info = await fs.lstat(full);
    } catch {
      skipped.push({ path: file, reason: 'missing' });
      continue;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path: file, reason: 'symlink' });
      continue;
    }
    if (!info.isFile()) {
      skipped.push({ path: file, reason: 'not_file' });
      continue;
    }
    if (copied.length >= caps.maxFiles || bytes + info.size > caps.maxBytes) {
      skipped.push({ path: file, reason: 'budget' });
      continue;
    }
    const target = path.join(dir, path.relative(root, full));
    try {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.copyFile(full, target);
    } catch {
      skipped.push({ path: file, reason: 'copy_failed' });
      continue;
    }
    bytes += info.size;
    copied.push(file);
  }

  return { dir, copied, skipped };
}
