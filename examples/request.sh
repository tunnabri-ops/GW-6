#!/bin/sh
# Point any OpenAI-compatible client at GW-6 instead of a provider.
# The key below is a GW-6 virtual key, not a provider key.
curl -s http://127.0.0.1:4106/v1/chat/completions \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer gw6-demo-key' \
  -d '{
    "model": "smart",
    "messages": [{ "role": "user", "content": "Write a one-line summary of why gateways exist." }]
  }'
echo
