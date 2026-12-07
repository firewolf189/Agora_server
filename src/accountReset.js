// 人工重置密码（P0-6 账号安全兜底）：受控脚本与 admin API 共用。
// 临时密码只返回一次由调用方展示，审计表不落明文。
import crypto from "node:crypto";
import { hashPassword } from "./auth.js";
import { now } from "./db.js";
import { uuid } from "./ids.js";

// 去混淆字符集（无 i/l/o/I/O/0/1），16 位信息量足够临时登录。
const PASSWORD_CHARSET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateTemporaryPassword(length = 16) {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += PASSWORD_CHARSET[crypto.randomInt(PASSWORD_CHARSET.length)];
  }
  return out;
}

function resetError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

// 按账号 id 或邮箱重置：拒绝 admin 账号，吊销全部会话，写 admin_audit。
export function resetAccountPassword(db, { accountId = null, email = null, actor, reason }) {
  const operator = String(actor ?? "").trim();
  const reasonText = String(reason ?? "").trim();
  if (!operator) throw resetError(400, "operator_required", "缺少操作人（--operator）");
  if (!reasonText) throw resetError(400, "reason_required", "缺少重置原因（--reason）");

  const account = accountId
    ? db.prepare("SELECT * FROM account WHERE id=?").get(accountId)
    : db.prepare("SELECT * FROM account WHERE username=?").get(String(email ?? "").trim().toLowerCase());
  if (!account) throw resetError(404, "account_not_found", "账号不存在");
  if (account.role !== "member") {
    throw resetError(400, "protected_account", "admin 账号不支持脚本重置，请用自助改密");
  }

  const tempPassword = generateTemporaryPassword();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE account SET password_hash=? WHERE id=?")
      .run(hashPassword(tempPassword), account.id);
    db.prepare("DELETE FROM session WHERE account_id=?").run(account.id);
    db.prepare(
      `INSERT INTO admin_audit (id, actor, action, target, target_ref, reason, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(uuid(), operator, "password_reset", account.id, account.username, reasonText, now());
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { account: { id: account.id, username: account.username }, tempPassword };
}
