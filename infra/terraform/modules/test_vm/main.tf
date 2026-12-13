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

      export DEBIAN_FRONTEND=noninteractive
      apt-get update -y
      apt-get install -y --no-install-recommends curl jq ca-certificates python3-venv python3-pip

      install -d -m 0755 /etc/antigravity /opt/agy-helper /etc/agy-helper

      if [ -n "${base64encode(var.internal_ca_cert_pem)}" ]; then
        printf '%s' "${base64encode(var.internal_ca_cert_pem)}" | base64 -d > /etc/antigravity/corp-ca.pem
        chmod 0644 /etc/antigravity/corp-ca.pem
        install -m 0644 /etc/antigravity/corp-ca.pem /usr/local/share/ca-certificates/antigravity-corp-ca.crt
        update-ca-certificates || true
      fi

      if ! command -v agy >/dev/null 2>&1; then
        curl -fsSL https://antigravity.google/cli/install.sh | bash || true
      fi
      for candidate in \
        /root/.local/bin/agy \
        /root/.antigravity/bin/agy \
        /root/.agy/bin/agy \
        "$(command -v agy 2>/dev/null || true)"; do
        if [ -n "$${candidate}" ] && [ -f "$${candidate}" ] && [ "$${candidate}" != "/usr/local/bin/agy" ]; then
          install -m 0755 "$${candidate}" /usr/local/bin/agy
          break
        fi
      done

      if [ ! -x /opt/agy-helper/.venv/bin/uvicorn ]; then
        python3 -m venv /opt/agy-helper/.venv
        /opt/agy-helper/.venv/bin/pip install --no-cache-dir --upgrade pip
        /opt/agy-helper/.venv/bin/pip install --no-cache-dir fastapi uvicorn httpx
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
      chmod 0644 /etc/agy-helper/env

      cat <<'UNIT_EOF' > /etc/systemd/system/agy-argolis-proxy.service
      [Unit]
      Description=Antigravity Argolis Loopback IAM Proxy Helper
      After=network-online.target
      Wants=network-online.target

      [Service]
      Type=simple
      WorkingDirectory=/opt/agy-helper
      EnvironmentFile=/etc/agy-helper/env
      ExecStart=/opt/agy-helper/.venv/bin/uvicorn agy_auth_helper:app --host 127.0.0.1 --port 8787
      Restart=on-failure
      RestartSec=3

      [Install]
      WantedBy=multi-user.target
      UNIT_EOF
      chmod 0644 /etc/systemd/system/agy-argolis-proxy.service

      systemctl daemon-reload
      systemctl enable agy-argolis-proxy.service
      if [ -f /opt/agy-helper/agy_auth_helper.py ]; then
        systemctl restart agy-argolis-proxy.service
      fi
    EOF
  }
}
