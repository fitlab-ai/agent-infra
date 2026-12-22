import { defineAgentClientAdapter } from '../adapter.ts';
import { hostJoin } from '../../sandbox/engines/wsl2-paths.ts';
import {
  codexBeforeContainerCreateHook,
  codexRecoveryChecks
} from './codex-sandbox.ts';

const codexAdapter = defineAgentClientAdapter({
  id: 'codex',
  displayName: 'Codex',
  invocation: '$${skillName}',
  capabilities: {
    instructions: { level: 'compatible' },
    skills: { level: 'compatible' },
    commands: { level: 'integrated' },
    hooks: { level: 'integrated' },
    subagents: { level: 'experimental' },
    sandbox: { level: 'integrated' },
    verification: { level: 'compatible' }
  },
  modelSelection: {
    kind: 'interactive-only',
    command: '/model',
    guidance: 'Use the host model picker for the complete model and reasoning-effort catalog.'
  },
  project: {
    ownedPathPrefixes: ['.codex/'],
    managed: ['.codex/hooks.json', '.codex/agents/'],
    merged: [],
    ejected: [],
    seedCommands: []
  },
  sandbox: {
    createTool: ({ home }) => ({
      id: 'codex',
      name: 'Codex',
      install: { type: 'npm', cmd: '@openai/codex' },
      sandboxBase: hostJoin(home, '.agent-infra', 'sandboxes', 'codex'),
      containerMount: '/home/devuser/.codex',
      versionCmd: 'codex --version',
      setupHint: 'Run codex once inside the container and choose Device Code login if needed.',
      tmpfs: { size: '512m', seed: ['config.toml', 'model-catalogs'], exec: true },
      hostStateMounts: [{
        hostSubdir: 'packages/app-server-daemon',
        containerSubpath: 'packages/app-server-daemon'
      }],
      hostLiveMounts: [
        {
          hostPath: hostJoin(home, '.codex', 'auth.json'),
          containerSubpath: 'auth.json'
        }
      ],
      postSetupCmds: [
        'test -d /workspace/.codex/commands && ln -sfn /workspace/.codex/commands /home/devuser/.codex/prompts || true'
      ]
    }),
    aliases: [
      { name: 'codex-new', command: '_agent_infra_codex_new() { if [[ ${AGENT_INFRA_SANDBOX-} == 1 && ${AGENT_INFRA_TASK_ID-} =~ ^TASK-[0-9]{8}-[0-9]{6}$ ]]; then command codex --add-dir "/task-workspace/active/$AGENT_INFRA_TASK_ID" --add-dir "/task-workspace/completed/$AGENT_INFRA_TASK_ID" "$@"; else command codex "$@"; fi; }; _agent_infra_codex_new' },
      { name: 'codex-yolo', command: 'codex --yolo; tput ed' },
      { name: 'xy', command: 'codex --yolo; tput ed' }
    ],
    hooks: [codexBeforeContainerCreateHook],
    recoveryChecks: codexRecoveryChecks
  }
});

export { codexAdapter };
