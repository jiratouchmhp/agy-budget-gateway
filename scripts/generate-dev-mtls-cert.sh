#!/usr/bin/env bash
# ==============================================================================
# AI Enterprise Gateway — Pilot / Demo mTLS Certificate Generator
# ==============================================================================
# Generates a self-contained test Root CA (ca.pem / ca.key) and a workstation
# client certificate (client.pem / client.key) containing the user's corporate
# email in SAN rfc822Name (`email:<email>`) for rapid mTLS testing before wiring
# your enterprise PKI (ADCS / Jamf / Intune / SCEP / Google CAS).
#
# Usage:
#   bash scripts/generate-dev-mtls-cert.sh \
#     --email "alice@company.com" \
#     --out-dir "./certs/pilot-mtls"
#
# Output files (in --out-dir):
#   - ca.pem       : Upload this Root CA to Terraform (`mtls_trust_anchor_pem_file`)
#   - client.pem   : Workstation client certificate (SAN email: alice@company.com)
#   - client.key   : Workstation private key (chmod 600)
#   - ca.key       : Pilot CA private key (chmod 600 — keep offline, never commit!)
# ==============================================================================
set -euo pipefail

EMAIL=""
OUT_DIR="./certs/pilot-mtls"
DAYS="365"
CA_DAYS="1825"
ORG_NAME="AI Enterprise Gateway Pilot PKI"

usage() {
  cat <<'EOF'
Usage: bash scripts/generate-dev-mtls-cert.sh --email <user@corp.com> [OPTIONS]

Required:
  --email <email>       Corporate email embedded in SAN rfc822Name (must match Control Plane user)

Options:
  --out-dir <dir>       Output directory (default: ./certs/pilot-mtls; never commit to git)
  --days <int>          Client certificate validity in days (default: 365)
  --org <name>          Certificate Organization name (default: "AI Enterprise Gateway Pilot PKI")
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --email)
      EMAIL="${2:?Missing value for --email}"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="${2:?Missing value for --out-dir}"
      shift 2
      ;;
    --days)
      DAYS="${2:?Missing value for --days}"
      shift 2
      ;;
    --org)
      ORG_NAME="${2:?Missing value for --org}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

EMAIL="$(printf '%s' "${EMAIL}" | tr '[:upper:]' '[:lower:]' | xargs)"
if [[ -z "${EMAIL}" || ! "${EMAIL}" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; then
  echo "ERROR: A valid corporate --email (e.g. alice@company.com) is required." >&2
  usage >&2
  exit 1
fi

command -v openssl >/dev/null 2>&1 || { echo "ERROR: openssl is required." >&2; exit 1; }

mkdir -p -m 0700 "${OUT_DIR}"
chmod 0700 "${OUT_DIR}"

CA_KEY="${OUT_DIR}/ca.key"
CA_PEM="${OUT_DIR}/ca.pem"
SAFE_SLUG="$(printf '%s' "${EMAIL}" | sed 's/[^a-z0-9._-]/_/g')"
CLIENT_KEY="${OUT_DIR}/client.key"
CLIENT_CSR="${OUT_DIR}/client.csr"
CLIENT_PEM="${OUT_DIR}/client.pem"
EXT_FILE="${OUT_DIR}/client.ext"

# 1. Create Pilot Root CA once (reused across multiple test workstation certs in the same out-dir)
if [[ ! -f "${CA_KEY}" || ! -f "${CA_PEM}" ]]; then
  echo "==> Generating Pilot Root CA in ${OUT_DIR}..."
  (
    umask 077
    openssl genrsa -out "${CA_KEY}" 4096 >/dev/null 2>&1
  )
  openssl req -x509 -new -nodes \
    -key "${CA_KEY}" \
    -sha256 \
    -days "${CA_DAYS}" \
    -subj "/O=${ORG_NAME}/CN=Antigravity Pilot Root CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:1" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -out "${CA_PEM}"
  chmod 0644 "${CA_PEM}"
  echo "[OK] Created Root CA: ${CA_PEM}"
else
  echo "[OK] Reusing existing Root CA: ${CA_PEM}"
fi

# 2. Issue Workstation Client Certificate with SAN rfc822Name = ${EMAIL}
echo "==> Issuing workstation client certificate for ${EMAIL}..."
(
  umask 077
  openssl genrsa -out "${CLIENT_KEY}" 2048 >/dev/null 2>&1
)

openssl req -new \
  -key "${CLIENT_KEY}" \
  -subj "/O=${ORG_NAME}/CN=${EMAIL}" \
  -out "${CLIENT_CSR}"

cat <<EOF >"${EXT_FILE}"
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = clientAuth
subjectAltName = email:${EMAIL}, URI:mailto:${EMAIL}
EOF

openssl x509 -req \
  -in "${CLIENT_CSR}" \
  -CA "${CA_PEM}" \
  -CAkey "${CA_KEY}" \
  -CAcreateserial \
  -out "${CLIENT_PEM}" \
  -days "${DAYS}" \
  -sha256 \
  -extfile "${EXT_FILE}" >/dev/null 2>&1

chmod 0600 "${CLIENT_KEY}"
chmod 0644 "${CLIENT_PEM}"
rm -f "${CLIENT_CSR}" "${EXT_FILE}"

# Copy named backup alongside default client.pem/client.key for multi-user pilot testing
cp "${CLIENT_PEM}" "${OUT_DIR}/${SAFE_SLUG}.pem"
(
  umask 077
  cp "${CLIENT_KEY}" "${OUT_DIR}/${SAFE_SLUG}.key"
)
chmod 0644 "${OUT_DIR}/${SAFE_SLUG}.pem"
chmod 0600 "${OUT_DIR}/${SAFE_SLUG}.key"

echo ""
echo "[OK] Workstation mTLS certificate ready:"
echo "  Root CA (upload to Terraform mtls_trust_anchor_pem_file): ${CA_PEM}"
echo "  Client Cert (SAN email:${EMAIL}):                         ${CLIENT_PEM}"
echo "  Client Key (chmod 600):                                   ${CLIENT_KEY}"
echo ""
echo "Next — install on a Linux workstation via the supported MDM installer (or download a managed rollout kit from Settings -> Workstations):"
echo "  sudo bash client/mdm/linux/install_antigravity_linux.sh --mode mtls \\"
echo "    --gateway-url \"https://agy-gateway.company.com\" \\"
echo "    --cert \"${CLIENT_PEM}\" --key \"${CLIENT_KEY}\" \\"
echo "    --ca-cert \"${CA_PEM}\""
