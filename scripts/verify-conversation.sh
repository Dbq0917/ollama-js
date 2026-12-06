#!/usr/bin/env bash
# 对话保存层验证组：重答分支、双标签同步、断流原子性、旧格式迁移、长度压缩。
# 用法：scripts/verify-conversation.sh [额外 vitest 参数...]
set -euo pipefail

cd "$(dirname "$0")/.."

echo "== 对话存储测试组（test/conversation.test.ts） =="
npx vitest --run test/conversation.test.ts "$@"

echo "== 全量测试（含仓库原有 vitest 用例） =="
npx vitest --run

echo "== TypeScript 类型检查 =="
npx tsc --noEmit

echo "== ESLint（src） =="
npm run lint

echo "conversation verification passed"
