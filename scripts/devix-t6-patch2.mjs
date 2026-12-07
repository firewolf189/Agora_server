// t6 patcher part 2: Machines read-only cloud dialog + humanApi deletable
// guard + zhCN i18n entries (design decisions 5/8).
import { readFileSync, writeFileSync } from "node:fs";

function patch(path, reps) {
  let src = readFileSync(path, "utf8");
  for (const [from, to] of reps) {
    const first = src.indexOf(from);
    if (first === -1) throw new Error(`anchor missing in ${path}: ${from.slice(0, 70)}`);
    if (src.indexOf(from, first + 1) !== -1) throw new Error(`anchor ambiguous in ${path}: ${from.slice(0, 70)}`);
    src = src.replace(from, to);
  }
  writeFileSync(path, src);
  console.log("patched", path);
}

const WEB = "/Users/chencheng/Documents/MAP/server/web/src";
const SRC = "/Users/chencheng/Documents/MAP/server/src";

const CLOUD_DIALOG = `  if (machine.isCloud) return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose()
  }}>
    <section className="resource-dialog machine-modal" role="dialog" aria-modal="true" aria-labelledby="machine-dialog-title">
      <header className="dialog-header">
        <div><p className="eyebrow">{t('Machine management')}</p><h2 id="machine-dialog-title">{machine.displayName || machine.name}</h2></div>
        <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close')}>×</button>
      </header>
      <div className="resource-form agent-form">
        <p><span className={\`machine-state \${machine.status}\`}>{t(machineLabel(machine, t))}</span></p>
        <p className="form-hint">{t('This is the server-managed Devix cloud sandbox. It is provisioned automatically, cannot be edited, rebound, or deleted, and comes back after a server restart.')}</p>
        <dl className="machine-details">
          <div><dt>{t('Machine ID')}</dt><dd className="machine-id-value">{machine.id}</dd></div>
          <div><dt>{t('OS')}</dt><dd>{machine.os || t('Not reported')}</dd></div>
          <div><dt>{t('Runtime drivers detected')}</dt><dd>{machine.runtimes?.map(runtimeLabel).join(', ') || t('None reported')}</dd></div>
          <div><dt>{t('Agents')}</dt><dd>{machine.agentCount || 0}</dd></div>
        </dl>
        <footer className="dialog-actions">
          <button type="button" className="secondary-action" onClick={onClose}>{t('Close')}</button>
        </footer>
      </div>
    </section>
  </div>

  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {`;

patch(`${WEB}/components/MachinesView.jsx`, [
  [
    "  return <div className=\"dialog-backdrop\" role=\"presentation\" onMouseDown={(event) => {",
    CLOUD_DIALOG,
  ],
  [
    "{machine.status === 'waiting_attach' ? t('Continue binding') : machine.status === 'offline' ? t('Details / Rebind') : t('View details')}",
    "{machine.isCloud ? t('View details') : machine.status === 'waiting_attach' ? t('Continue binding') : machine.status === 'offline' ? t('Details / Rebind') : t('View details')}",
  ],
]);

patch(`${SRC}/humanApi.js`, [
  [
    "  installScriptUrl,\n  listComputers,",
    "  installScriptUrl,\n  isCloudComputer,\n  listComputers,",
  ],
  [
    "    deletable: computer.id !== config.machineId && agentCount === 0,",
    "    deletable: computer.id !== config.machineId && !isCloudComputer(computer) && agentCount === 0,",
  ],
]);

patch(`${WEB}/i18n.jsx`, [
  [
    "'View details': '查看详情',",
    `'View details': '查看详情',
  'Creating the Devix cloud session… The agent is running once the cloud session acknowledges startup.': '正在创建 Devix 云会话…云会话确认启动后，Agent 才视为运行中。',
  'The Devix cloud session failed to start. Resolve the cause below, then use Start on this agent.': 'Devix 云会话启动失败。请处理下方原因后，再对该 Agent 点击启动。',
  'This is the server-managed Devix cloud sandbox. It is provisioned automatically, cannot be edited, rebound, or deleted, and comes back after a server restart.': '这是服务器托管的 Devix 云沙箱：自动创建，不可编辑、重新绑定或删除；服务器重启后会自动恢复。',
  'OS': '操作系统',`,
  ],
]);

console.log("T6_PATCH2_OK");