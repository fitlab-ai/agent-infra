#!/bin/bash -p
mapfile -t directories < <(/usr/bin/env -i AGENT_INFRA_TASK_ID="${AGENT_INFRA_TASK_ID-}" AGENT_INFRA_CONTROL_GENERATION="${AGENT_INFRA_CONTROL_GENERATION-}" /usr/bin/node /usr/local/lib/agent-infra/codex-entry/authorize.cjs "$@")
if [ "${#directories[@]}" -eq 2 ]; then
  exec /home/devuser/.npm-global/bin/codex --add-dir "${directories[0]}" --add-dir "${directories[1]}" "$@"
fi
exec /home/devuser/.npm-global/bin/codex "$@"
