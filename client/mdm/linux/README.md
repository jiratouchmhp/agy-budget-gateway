# Linux Fleet Deployment Kit (systemd + Ansible)

Roll out Antigravity Enterprise Budget Gateway across managed Linux workstations (Ubuntu, Debian, RHEL, Fedora, Cloudtop/VDI) using either the bash installer or Ansible.

## Files in this kit

| File | Purpose |
| :--- | :--- |
| `install_antigravity_linux.sh` | Root-level installer supporting `--mode broker` (ES256 + DPoP, no static keys), `--mode mtls` (X.509 client certs), and `--uninstall`. |
| `agy-connect.service` | Hardened `systemd --user` unit template installed under `/etc/systemd/user/agy-connect.service`. |
| `ansible/antigravity_playbook.yml` | Idempotent Ansible playbook for fleet rollouts with SHA-256 verified binary downloads. |

## Option 1: Direct shell installer (single host or image baking)

### Broker mode (recommended — no static keys)

```bash
sudo bash client/mdm/linux/install_antigravity_linux.sh \
  --mode broker \
  --gateway-url "https://agy-gateway.company.com"
```

This installs three files:

1. `/usr/local/bin/agy-connect` (`0755`, SHA-256 verified against `<gateway>/agy-broker/setup/checksums.txt`)
2. `/etc/systemd/user/agy-connect.service` (`0644`, globally enabled for user sessions)
3. `/etc/antigravity/admin_settings.json` (`0644`, pins `gateway.url` to `http://127.0.0.1:8787` and disables consumer login)

Each developer then completes a one-time non-root login:

```bash
agy-connect login --gateway-url "https://agy-gateway.company.com"
```

On desktop Linux with `secret-tool` (GNOME Keyring or KWallet), `agy-connect` stores the P-256 device key and rotating refresh token in `libsecret`. On headless SSH or VDI hosts without D-Bus, it falls back to an AES-256-GCM encrypted file (`~/.config/antigravity/credentials.enc`, mode `0600`).

### Corporate mTLS mode

```bash
sudo bash client/mdm/linux/install_antigravity_linux.sh \
  --mode mtls \
  --gateway-url "https://agy-gateway.company.com" \
  --cert /path/to/client.pem \
  --key /path/to/client.key \
  --key-owner alice \
  --ca-cert /path/to/corp-root-ca.pem
```

## Option 2: Ansible fleet rollout

```bash
# Broker mode across inventory group `dev_workstations`:
ansible-playbook -i inventory.ini client/mdm/linux/ansible/antigravity_playbook.yml \
  -e agy_mode=broker \
  -e agy_gateway_url="https://agy-gateway.company.com"

# mTLS mode with corporate Root CA:
ansible-playbook -i inventory.ini client/mdm/linux/ansible/antigravity_playbook.yml \
  -e agy_mode=mtls \
  -e agy_gateway_url="https://agy-gateway.company.com" \
  -e agy_ca_cert_src="./certs/corp-root-ca.pem"
```

## Verification & troubleshooting

```bash
# Check user daemon status and logs:
systemctl --user status agy-connect.service
journalctl --user -u agy-connect.service -n 50 --no-pager

# Check device enrollment, local proxy health, and backup status:
agy-connect status
```

## Clean rollback / uninstall

```bash
# Fleet-level removal (as root):
sudo bash client/mdm/linux/install_antigravity_linux.sh --uninstall

# User-level config restoration (restores ~/.config/antigravity/backups/original-config.json):
agy-connect revert --yes
# or: bash client/setup/setup_laptop_unix.sh --reset
```

See [Admin & Developer Onboarding](../../../docs/onboarding.md) for fleet prerequisites and identity setup.
