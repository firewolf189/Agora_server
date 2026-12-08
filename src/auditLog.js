import { now } from "./db.js";
import { uuid } from "./ids.js";

export function writeAudit(db, { actor, action, targetRef, reason }) {
  db.prepare(
    `INSERT INTO admin_audit (id, actor, action, target, target_ref, reason, created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(uuid(), actor, action, "channel", targetRef, reason, now());
}
