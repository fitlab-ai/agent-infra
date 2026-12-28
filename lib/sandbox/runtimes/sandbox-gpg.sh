#!/bin/sh
set -eu

if [ "$#" -eq 3 ] && [ "$1" = '--status-fd=2' ] && [ "$2" = '-bsau' ]; then
  exec agent-infra-internal sandbox-control client git-sign "$3"
fi
if [ "$#" -eq 5 ] && [ "$1" = '--keyid-format=long' ] && [ "$2" = '--status-fd=1' ] && [ "$3" = '--verify' ] && [ "$5" = '-' ]; then
  exec gpg "$@"
fi
printf '%s\n' 'Unsupported OpenPGP operation.' >&2
exit 1
