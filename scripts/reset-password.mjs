#!/usr/bin/env node
// 人工重置密码（P0-6）：仅 B 机项目目录内受控执行，不暴露 HTTP。
// 用法: node scripts/reset-password.mjs --email <邮箱> --reason "<工单/原因>" --operator <操作人>
// 临时密码只打印一次，不落盘；审计写 admin_audit（不含明文）。
import { parseArgs } from "node:util";
import { openDatabase } from "../src/db.js";
import { resetAccountPassword } from "../src/accountReset.js";

const USAGE = '用法: node scripts/reset-password.mjs --email <邮箱> --reason "<工单/原因>" --operator <操作人>';

let values;
try {
  ({ values } = parseArgs({
    options: {
      email: { type: "string" },
      reason: { type: "string" },
      operator: { type: "string" },
    },
    strict: true,
  }));
} catch (error) {
  console.error(`${error.message}\n${USAGE}`);
  process.exit(2);
}

if (!values.email || !values.reason || !values.operator) {
  console.error(USAGE);
  process.exit(2);
}

const db = openDatabase();
try {
  const { account, tempPassword } = resetAccountPassword(db, {
    email: values.email,
    actor: values.operator,
    reason: values.reason,
  });
  console.log(`已重置账号 ${account.username}（${account.id}）`);
  console.log(`临时密码（仅本次显示，请通过安全渠道转告用户）: ${tempPassword}`);
  console.log("该账号全部已登录会话已失效。");
} catch (error) {
  console.error(`重置失败: ${error.message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
