import { isHostedMachine, machineLabel, machineRows } from '../machines.js'
import { useI18n } from '../i18n.jsx'
import SidebarSection from './SidebarSection.jsx'
import Avatar from './Avatar.jsx'
import { machineAvatarSrc } from '../avatars.js'

export default function MachineStatusList({ agents, computers = [], onCreateMachine }) {
  const { t } = useI18n()
  const machines = machineRows(agents, computers).filter((machine) => !isHostedMachine(machine))
  const online = machines.filter((machine) => machine.online).length
  return (
    <SidebarSection className="machine-status-section" bodyId="sidebar-machines" storageKey="agora-sidebar-machines"
      title={t('Machines')} count={`${online}/${machines.length}`}
      action={onCreateMachine ? { label: t('Add machine'), onClick: onCreateMachine } : undefined}>
      <div className="machine-status-list">
        {machines.map((machine) => (
          <div className="machine-status" key={machine.id}>
            <span className={`status-dot ${machine.online ? 'active' : machine.status === 'connecting' ? 'connecting' : 'offline'}`}></span>
            <Avatar as="span" className="avatar" src={machineAvatarSrc(machine)} name={machine.displayName || machine.name} />
            <div><strong>{machine.displayName || machine.name}</strong><small>{machine.agents.length} {t('agents')}</small></div>
            <span>{t(machineLabel(machine, t))}</span>
          </div>
        ))}
        {!machines.length && <p className="empty-nav">{t('No machines connected.')}</p>}
      </div>
    </SidebarSection>
  )
}
