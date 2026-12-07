// t6 patcher part 1: runtime display label + AddAgentDialog cloud defaults
// and real-lifecycle creation feedback (design decisions 5/8).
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

patch(`${WEB}/runtimes.js`, [
  ["  pi: 'Pi',\n}", "  pi: 'Pi',\n  cloudagent: 'Devix 云沙箱',\n}"],
]);

const DIALOG = `${WEB}/components/AddAgentDialog.jsx`;

const RESULT_OLD = `          <div className="creation-result">
            <span className={\`status-dot \${created.agent.started ? 'active' : created.agent.lifecycleState === 'starting' ? 'connecting' : 'offline'}\`}></span>
            <h3>@{agentDisplayName(created.agent)} {t('was created')}</h3>
            <p>{created.agent.started
              ? t('The daemon acknowledged the start and the Agent is running.')
              : startSent
                ? t('The start command was sent. The Agent is starting and is not considered running until the daemon acknowledges it.')
                : created.startResult
                  ? t('The agent was saved, but startup failed or the machine was unavailable. Use Start on this existing agent after resolving the cause. Do not create it again.')
                  : t('The agent was saved without starting. Use Start when its machine is ready.')}</p>
            <dl className="agent-facts">
              <div><dt>{t('Machine')}</dt><dd>{created.agent.computerName}</dd></div>
              <div><dt>{t('Runtime')}</dt><dd>{runtimeLabel(created.agent.runtime)}</dd></div>
              <div><dt>{t('Model')}</dt><dd>{created.agent.model}</dd></div>
              <div><dt>{t('Status')}</dt><dd>{created.agent.lifecycleState || created.agent.status}</dd></div>
            </dl>
            {created.agent.lifecycleError && <div className="form-error" role="alert">{created.agent.lifecycleError}</div>}`;

const RESULT_NEW = `          <div className="creation-result">
            <span className={\`status-dot \${resultAgent.started ? 'active' : resultAgent.lifecycleState === 'starting' ? 'connecting' : 'offline'}\`}></span>
            <h3>@{agentDisplayName(resultAgent)} {t('was created')}</h3>
            <p>{resultAgent.started
              ? t('The daemon acknowledged the start and the Agent is running.')
              : cloudStarting
                ? t('Creating the Devix cloud session… The agent is running once the cloud session acknowledges startup.')
                : cloudFailed
                  ? t('The Devix cloud session failed to start. Resolve the cause below, then use Start on this agent.')
                  : startSent
                    ? t('The start command was sent. The Agent is starting and is not considered running until the daemon acknowledges it.')
                    : created.startResult
                      ? t('The agent was saved, but startup failed or the machine was unavailable. Use Start on this existing agent after resolving the cause. Do not create it again.')
                      : t('The agent was saved without starting. Use Start when its machine is ready.')}</p>
            <dl className="agent-facts">
              <div><dt>{t('Machine')}</dt><dd>{resultAgent.computerName}</dd></div>
              <div><dt>{t('Runtime')}</dt><dd>{runtimeLabel(resultAgent.runtime)}</dd></div>
              <div><dt>{t('Model')}</dt><dd>{resultAgent.model}</dd></div>
              <div><dt>{t('Status')}</dt><dd>{resultAgent.lifecycleState || resultAgent.status}</dd></div>
            </dl>
            {resultAgent.lifecycleError && <div className="form-error" role="alert">{resultAgent.lifecycleError}</div>}`;

const POLL_EFFECT = `  }, [draft.computerId, draft.runtime, detectionAttempt, runtimeAvailable])

  // Devix start is an async long operation: poll the live agent view so the
  // result panel shows the real lifecycle (creating -> running / start_failed).
  useEffect(() => {
    if (!created || created.agent?.runtime !== 'cloudagent' || created.agent?.started) return undefined
    let cancelled = false
    const timer = setInterval(async () => {
      try {
        const result = await api('/api/agents')
        if (cancelled) return
        const fresh = result.agents?.find((item) => item.id === created.agent.id)
        if (!fresh) return
        setCloudProgress(fresh)
        if (fresh.started || ['start_failed', 'stopped'].includes(fresh.lifecycleState)) clearInterval(timer)
      } catch { /* keep polling */ }
    }, 2000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [created])`;

patch(DIALOG, [
  [
    "  const firstComputer = computers.find((computer) => computer.id === (agent?.computerId || initialComputerId)) || computers[0] || null",
    "  const cloudComputer = computers.find((computer) => computer.isCloud && computer.online)\n  const firstComputer = computers.find((computer) => computer.id === (agent?.computerId || initialComputerId)) || (!editing && cloudComputer) || computers[0] || null",
  ],
  [
    "  const [created, setCreated] = useState(null)",
    "  const [created, setCreated] = useState(null)\n  const [cloudProgress, setCloudProgress] = useState(null)",
  ],
  [
    "  }, [draft.computerId, draft.runtime, detectionAttempt, runtimeAvailable])",
    POLL_EFFECT,
  ],
  [
    "  const startSent = created?.startResult?.sent === 1 || created?.startResult?.sent === true",
    "  const startSent = created?.startResult?.sent === 1 || created?.startResult?.sent === true\n  const resultAgent = cloudProgress || created?.agent\n  const cloudStarting = resultAgent?.runtime === 'cloudagent' && !resultAgent?.started && resultAgent?.lifecycleState === 'starting'\n  const cloudFailed = resultAgent?.runtime === 'cloudagent' && resultAgent?.lifecycleState === 'start_failed'",
  ],
  [RESULT_OLD, RESULT_NEW],
]);

console.log("T6_PATCH1_OK");