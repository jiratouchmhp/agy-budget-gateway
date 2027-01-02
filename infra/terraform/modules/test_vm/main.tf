terraform {
  required_version = ">= 1.11.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 7.20.0, < 9.0.0"
    }
  }
}

# ------------------------------------------------------------------------------
# Private IAP-Accessible Antigravity CLI Test VM (Zero Public IP, Shielded)
# ------------------------------------------------------------------------------
resource "google_compute_instance" "agy_test_vm" {
  project                   = var.project_id
  name                      = "agy-cli-test-vm-${var.environment}"
  machine_type              = var.machine_type
  zone                      = var.zone
  tags                      = ["agy-iap-ssh"]
  allow_stopping_for_update = true

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 30
      type  = "pd-balanced"
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  network_interface {
    network    = var.vpc_id
    subnetwork = var.subnet_id
    # Intentionally NO access_config block: zero public IP (IAP SSH + Cloud NAT egress only).
  }

  service_account {
    email  = var.service_account_email
    scopes = ["cloud-platform"]
  }

  metadata = {
    enable-oslogin = "TRUE"
    startup-script = <<-EOF
      #!/usr/bin/env bash
      set -euo pipefail

      # GCE systemd google-startup-scripts.service often omits HOME, which causes
      # antigravity.google/cli/install.sh (`set -u`, `TARGET_DIR="$HOME/.local/bin"`) to fail.
      export HOME=/root
      export DEBIAN_FRONTEND=noninteractive

      apt-get update -y
      apt-get install -y --no-install-recommends curl jq ca-certificates python3-venv python3-pip

      if ! id -u agy-proxy >/dev/null 2>&1; then
        useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin agy-proxy
      fi

      install -d -m 0755 /etc/antigravity /opt/agy-helper
      install -d -m 0750 -o root -g agy-proxy /etc/agy-helper

      if [ -n "${base64encode(var.internal_ca_cert_pem)}" ]; then
        printf '%s' "${base64encode(var.internal_ca_cert_pem)}" | base64 -d > /etc/antigravity/corp-ca.pem
        chmod 0644 /etc/antigravity/corp-ca.pem
        install -m 0644 /etc/antigravity/corp-ca.pem /usr/local/share/ca-certificates/antigravity-corp-ca.crt
        update-ca-certificates
      fi

      # Stage a root-owned 0644 MDM admin_settings template using /etc/antigravity/corp-ca.pem
      # and live verified Vertex AI models (omits gateway.apiKey so AGY_LLM_GATEWAY_API_KEY works).
      cat <<'MDM_EOF' > /etc/antigravity/admin_settings.json.template
      {
        "caCertPath": "/etc/antigravity/corp-ca.pem",
        "gateway": {
          "enabled": true,
          "url": "http://127.0.0.1:8787",
          "wireProtocol": "genai",
          "routeWebFetch": false,
          "customHeaders": {
            "X-Enterprise-Deployment": "enterprise-mdm-loopback"
          }
        },
        "models": {
          "defaultModelId": "gemini-4-hydrogen",
          "list": [
            {
              "modelId": "gemini-4-hydrogen",
              "displayName": "Gemini 4 Hydrogen (Workhorse)",
              "provider": "google",
              "supportsThinking": true
            },
            {
              "modelId": "gemini-4-neon",
              "displayName": "Gemini 4 Neon (Balanced Pro)",
              "provider": "google",
              "supportsThinking": true
            },
            {
              "modelId": "gemini-4-carbon",
              "displayName": "Gemini 4 Carbon (Frontier Reasoning)",
              "provider": "google",
              "supportsThinking": true
            },
            {
              "modelId": "gemini-4-argon",
              "displayName": "Gemini 4 Argon (Frontier Reasoning)",
              "provider": "google",
              "supportsThinking": true
            }
          ],
          "tiers": {
            "flashLite": ["gemini-4-hydrogen"],
            "flash": ["gemini-4-hydrogen"],
            "pro": ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"]
          }
        },
        "authControls": {
          "disableConsumerLogin": true
        }
      }
      MDM_EOF
      chmod 0644 /etc/antigravity/admin_settings.json.template

      # Install agy CLI only when an explicit installer SHA-256 checksum is pinned
      # (never pipe an unverified remote script directly into bash as root).
      if [ ! -x /usr/local/bin/agy ]; then
        if [ -n "${var.agy_installer_sha256}" ]; then
          AGY_INSTALLER="$(mktemp /tmp/agy-install-XXXXXX.sh)"
          trap 'rm -f "$AGY_INSTALLER"' EXIT
          curl -fsSL https://antigravity.google/cli/install.sh -o "$AGY_INSTALLER"
          printf '%s  %s\n' "${var.agy_installer_sha256}" "$AGY_INSTALLER" | sha256sum -c -
          HOME=/root bash "$AGY_INSTALLER" --dir /usr/local/bin
          rm -f "$AGY_INSTALLER"
          trap - EXIT
          chmod 0755 /usr/local/bin/agy
          test -x /usr/local/bin/agy
        else
          echo "[INFO] Skipping automatic agy CLI install: set agy_installer_sha256 to a verified SHA-256 digest before enabling unattended install." >&2
        fi
      fi

      if [ ! -x /opt/agy-helper/.venv/bin/uvicorn ]; then
        python3 -m venv /opt/agy-helper/.venv
        /opt/agy-helper/.venv/bin/pip install --no-cache-dir \
          "fastapi==0.115.6" \
          "uvicorn==0.34.0" \
          "httpx==0.28.1"
      fi

      cat <<'ENV_EOF' > /etc/agy-helper/env
      AGY_REMOTE_GATEWAY_URL=${var.gateway_public_url}
      AGY_CONTROL_PLANE_URL=${var.control_plane_public_url}
      AGY_CORP_CA_BUNDLE=/etc/antigravity/corp-ca.pem
      AGY_PASSTHROUGH_KEY_MODE=true
      AGY_PROXY_CONTROL_PLANE=true
      AGY_CLOUD_RUN_INVOKER_AUDIENCE=${var.gateway_service_uri}
      AGY_CONTROL_PLANE_INVOKER_AUDIENCE=${var.control_plane_service_uri}
      ENV_EOF
      chown root:agy-proxy /etc/agy-helper/env
      chmod 0640 /etc/agy-helper/env

      cat <<'UNIT_EOF' > /etc/systemd/system/agy-loopback-proxy.service
      [Unit]
      Description=Antigravity Enterprise Loopback IAM Proxy Helper
      After=network-online.target
      Wants=network-online.target

      [Service]
      Type=simple
      User=agy-proxy
      Group=agy-proxy
      WorkingDirectory=/opt/agy-helper
      Environment=PYTHONDONTWRITEBYTECODE=1
      EnvironmentFile=/etc/agy-helper/env
      ExecStart=/opt/agy-helper/.venv/bin/uvicorn agy_auth_helper:app --host 127.0.0.1 --port 8787
      Restart=on-failure
      RestartSec=3
      NoNewPrivileges=true
      PrivateTmp=true
      ProtectSystem=strict
      ProtectHome=true
      ReadOnlyPaths=/etc/antigravity /etc/agy-helper /opt/agy-helper

      [Install]
      WantedBy=multi-user.target
      UNIT_EOF
      chmod 0644 /etc/systemd/system/agy-loopback-proxy.service

      systemctl daemon-reload
      systemctl enable agy-loopback-proxy.service
      if [ -f /opt/agy-helper/agy_auth_helper.py ]; then
        systemctl restart agy-loopback-proxy.service
      fi
    EOF
  }
}
