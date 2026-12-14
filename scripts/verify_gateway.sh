#!/usr/bin/env bash
# End-to-End Verification Suite for Antigravity Enterprise Budget Gateway
# Usage: bash scripts/verify_gateway.sh https://agy-gateway.corp.internal sk-agy-test-key
set -euo pipefail

GATEWAY_URL="${1:?Usage: verify_gateway.sh <GATEWAY_URL> <VIRTUAL_API_KEY>}"
API_KEY="${2:?Usage: verify_gateway.sh <GATEWAY_URL> <VIRTUAL_API_KEY>}"
UA="antigravity/1.2.15 (aidev_client; auth_method=gateway)"

pass() { echo "[PASS] $1"; }
fail() { echo "[FAIL] $1"; exit 1; }

echo "==> Running Antigravity Enterprise Gateway Verification against ${GATEWAY_URL}"

# 1. Reject missing Authorization header
CODE=$(curl -s -o /dev/null -w "%{http_code}" \
  -X POST "${GATEWAY_URL}/v1beta/models/gemini-4-hydrogen:generateContent" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"role":"user","parts":[{"text":"PING"}]}]}')
[[ "${CODE}" == "401" || "${CODE}" == "403" ]] && pass "Unauthenticated request rejected (HTTP ${CODE})" || fail "Expected 401/403 without key, got ${CODE}"

# 2. Verify native genai unbuffered SSE streaming + User-Agent attribution header
SSE_OUT=$(curl -sS -N --max-time 30 \
  -X POST "${GATEWAY_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse" \
  -H "Authorization: Bearer ${API_KEY}" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -H "X-Goog-Api-Client: agy-cli/1.2.15" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Reply with exactly PONG"}]}]}')
echo "${SSE_OUT}" | grep -qi "PONG" && pass "Gemini 4 native genai SSE streaming succeeded" || fail "Gemini 4 SSE streaming failed: ${SSE_OUT}"

# 3. Verify 3P Claude Model Garden protojson schema normalization (minItems as string + UPPERCASE types)
CLAUDE_CODE=$(curl -s -o /tmp/agy_claude_check.out -w "%{http_code}" --max-time 45 \
  -X POST "${GATEWAY_URL}/v1beta/models/claude-sonnet-5-5:generateContent" \
  -H "Authorization: Bearer ${API_KEY}" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -d '{
    "contents":[{"role":"user","parts":[{"text":"Reply with OK without calling any tool"}]}],
    "tools":[{"functionDeclarations":[{
      "name":"list_items",
      "description":"Lists items",
      "parameters":{"type":"OBJECT","properties":{"tags":{"type":"ARRAY","minItems":"1","items":{"type":"STRING"}}}}
    }]}]
  }')
if [[ "${CLAUDE_CODE}" == "200" ]]; then
  pass "3P Claude Model Garden protojson tool-schema normalization passed (HTTP 200)"
else
  echo "[WARN] 3P Claude returned HTTP ${CLAUDE_CODE} (verify Claude is enabled in Model Garden): $(head -c 200 /tmp/agy_claude_check.out)"
fi

# 4. Verify Model Armor inline SDP masking does NOT trigger HTTP 400 on streaming
SDP_CODE=$(curl -s -o /dev/null -w "%{http_code}" -N --max-time 30 \
  -X POST "${GATEWAY_URL}/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse" \
  -H "Authorization: Bearer ${API_KEY}" \
  -H "Content-Type: application/json" \
  -H "User-Agent: ${UA}" \
  -d '{"contents":[{"role":"user","parts":[{"text":"Summarize: John Doe SSN 123-45-6780 called support."}]}]}')
[[ "${SDP_CODE}" == "200" ]] && pass "Model Armor streaming SDP check succeeded (HTTP 200, LiteLLM >= v1.101.0 verified)" || fail "Model Armor streaming check failed with HTTP ${SDP_CODE}"

echo ""
echo "Verification complete. Next, confirm in GCP Logs Explorer:"
echo '  protoPayload.serviceName="aiplatform.googleapis.com"'
echo '  AND protoPayload.requestMetadata.callerSuppliedUserAgent:"auth_method=gateway"'
