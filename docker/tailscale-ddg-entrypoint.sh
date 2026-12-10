#!/bin/sh
# Optional DuckDuckGo-only Tailscale egress sidecar entrypoint.
# The gateway points LLMSWITCH_DDG_PROXY at this container's HTTP proxy;
# no other gateway/VPS traffic uses it. Userspace networking means no
# TUN device, NET_ADMIN, or host route changes are required.
set -eu

if [ -n "${LLMSWITCH_DDG_EXIT_NODE:-}" ]; then
  # containerboot appends TS_EXTRA_ARGS to `tailscale up`. Keep any
  # operator-supplied extra args and add the selected exit node.
  if [ -n "${TS_EXTRA_ARGS:-}" ]; then
    TS_EXTRA_ARGS="${TS_EXTRA_ARGS} --exit-node=${LLMSWITCH_DDG_EXIT_NODE}"
  else
    TS_EXTRA_ARGS="--exit-node=${LLMSWITCH_DDG_EXIT_NODE}"
  fi
  export TS_EXTRA_ARGS
fi

exec /usr/local/bin/containerboot
