#!/bin/bash
# 把构建好的 iColink.app 装进 /Applications（或 ~/Applications），让启动台 /
# Spotlight / 应用程序文件夹能直接找到它。
#
# 用法：
#   bash scripts/install-mac.sh [iColink.app 路径] [--user] [--clear-quarantine] [--skip-verify]
#
# - 默认源：dist/mac/iColink.app；也可传 DMG 里拖出的 .app 或自建路径。
# - 默认装到 /Applications；没有写权限时用 --user 装到 ~/Applications。
# - 精确校验 Bundle ID（plutil）与签名封条（codesign --verify --deep --strict）。
# - 先 ditto -- 到同级临时目录、校验成功后再替换旧版本；失败时旧版本保留/回退。
# - --clear-quarantine 会移除 Gatekeeper 隔离标记；建议先核对 SHA256SUMS.txt。
# - --skip-verify 只用于本地未签名调试包（默认强制校验）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC="$ROOT/dist/mac/iColink.app"
USER_INSTALL=0
CLEAR_QUARANTINE=0
SKIP_VERIFY=0

for arg in "$@"; do
  case "$arg" in
    --user) USER_INSTALL=1 ;;
    --clear-quarantine) CLEAR_QUARANTINE=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    -h|--help)
      sed -n '2,13p' "$0"
      exit 0
      ;;
    *)
      if [[ "$arg" == *.app ]]; then SRC="$arg"; else echo "未知参数：$arg" >&2; exit 2; fi
      ;;
  esac
done

if [[ ! -d "$SRC" || ! -f "$SRC/Contents/Info.plist" ]]; then
  echo "找不到应用包：$SRC" >&2
  echo "先在 macOS 上执行 npm run package:mac 生成 dist/mac/iColink.app。" >&2
  exit 1
fi

if [[ "$(basename "$SRC")" != "iColink.app" ]]; then
  echo "源应用包必须叫 iColink.app，实际是：$(basename "$SRC")" >&2
  exit 1
fi

if [[ ! -x /usr/bin/plutil ]]; then
  echo "系统缺少 /usr/bin/plutil，无法校验应用包（只能在 macOS 上安装）。" >&2
  exit 1
fi
BUNDLE_ID="$(/usr/bin/plutil -extract CFBundleIdentifier raw "$SRC/Contents/Info.plist" 2>/dev/null || true)"
if [[ "$BUNDLE_ID" != "com.icolink.app" ]]; then
  echo "源应用包的 Bundle ID 不是 com.icolink.app（实际：${BUNDLE_ID:-读取失败}），拒绝安装：$SRC" >&2
  exit 1
fi

if [[ "$SKIP_VERIFY" != "1" ]]; then
  if [[ ! -x /usr/bin/codesign ]]; then
    echo "系统缺少 /usr/bin/codesign，无法校验签名；确认来源可信可用 --skip-verify。" >&2
    exit 1
  fi
  if ! /usr/bin/codesign --verify --deep --strict "$SRC" >/dev/null 2>&1; then
    echo "签名校验失败（codesign --verify --deep --strict）：$SRC" >&2
    echo "请重新执行 npm run package:mac；仅本地未签名调试包可用 --skip-verify。" >&2
    exit 1
  fi
fi

if ! command -v ditto >/dev/null 2>&1; then
  echo "系统缺少 ditto（只能在 macOS 上安装）。" >&2
  exit 1
fi

if [[ "$USER_INSTALL" == "1" ]]; then
  DEST_DIR="$HOME/Applications"
else
  DEST_DIR="/Applications"
fi
if [[ ! -d "$DEST_DIR" ]]; then
  mkdir -p "$DEST_DIR" || {
    echo "无法创建目录：$DEST_DIR" >&2
    exit 1
  }
fi
if [[ ! -w "$DEST_DIR" ]]; then
  echo "没有写入权限：$DEST_DIR。请改用 --user 装到 ~/Applications，或用 sudo 运行脚本。" >&2
  exit 1
fi

# 规范化源 / 目标路径：同路径或互相包含时拒绝（旧脚本在 /Applications 里装自己会先删源）。
SRC_REAL="$(cd -P "$(dirname "$SRC")" && pwd -P)/$(basename "$SRC")"
DEST_DIR_REAL="$(cd -P "$DEST_DIR" && pwd -P)"
DEST_REAL="$DEST_DIR_REAL/iColink.app"
case "$SRC_REAL" in
  "$DEST_REAL"|"$DEST_REAL"/*)
    echo "源与目标相同或源位于目标内，拒绝安装：$SRC_REAL" >&2
    exit 1
    ;;
esac
case "$DEST_REAL" in
  "$SRC_REAL"/*)
    echo "目标位于源应用包内，拒绝安装：$DEST_REAL" >&2
    exit 1
    ;;
esac
DEST="$DEST_REAL"
DEST_TMP="${DEST}.new-$$"
DEST_OLD="${DEST}.old-$$"
cleanup() {
  if [[ -n "${DEST_TMP:-}" && -e "$DEST_TMP" ]]; then rm -rf "$DEST_TMP" || true; fi
}
trap cleanup EXIT

echo "复制到临时目录：$DEST_TMP"
rm -rf "$DEST_TMP"
ditto -- "$SRC" "$DEST_TMP"
if [[ "$SKIP_VERIFY" != "1" ]] && ! /usr/bin/codesign --verify --deep --strict "$DEST_TMP" >/dev/null 2>&1; then
  echo "复制后的应用包签名校验失败：$DEST_TMP；旧版本未改动。" >&2
  exit 1
fi

if [[ -e "$DEST" ]]; then
  echo "替换已有应用：$DEST"
  rm -rf "$DEST_OLD"
  mv "$DEST" "$DEST_OLD"
fi
if ! mv "$DEST_TMP" "$DEST"; then
  if [[ -e "$DEST_OLD" ]]; then
    mv "$DEST_OLD" "$DEST" || true
    echo "替换失败，已恢复旧版本：$DEST" >&2
  else
    echo "替换失败：$DEST" >&2
  fi
  exit 1
fi
rm -rf "$DEST_OLD"
trap - EXIT

if [[ "$CLEAR_QUARANTINE" == "1" ]]; then
  xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
fi

echo "已安装：$DEST"
echo "现在可以在「应用程序 / 启动台 / Spotlight」里搜索 iColink 打开。"
if [[ "$CLEAR_QUARANTINE" != "1" ]]; then
  echo "如果首次打开提示「无法验证开发者」或「已损坏」：本构建是 ad-hoc 签名（未公证），"
  echo "可右击应用选「打开」，或执行 xattr -dr com.apple.quarantine \"$DEST\" 后再打开。"
fi
