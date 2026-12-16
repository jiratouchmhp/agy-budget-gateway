# Linux Fleet Deployment Kit (systemd + Ansible)

Deploy Antigravity Enterprise Budget Gateway across managed Linux developer workstations (Ubuntu, Debian, RHEL, Fedora, Cloudtop/VDI) using either the standalone bash installer or Ansible.

## Files in this kit

- `install_antigravity_linux.sh`: Root-level installer supporting `--mode broker` (Zero-Key-Exposure ES256 + DPoP), `--mode mtls` (workstation X.509 client certs), and `--uninstall`.
- `agy-connect.service`: Hardened `systemd --user` service template installed globally under `/etc/systemd/user/agy-connect.service`.
- `ansible/antigravity_playbook.yml`: Idempotent Ansible playbook for fleet-wide rollouts with SHA-256 verified binary downloads.

## Option 1: Direct shell installer (single host or image baking)

### Zero-Key-Exposure Broker mode (recommended)

```bash
sudo bash client/mdm/linux/install_antigravity_linux.sh \
  --mode broker \
  --gateway-url "https://agy-gateway.company.com"
```

What this installs:
1. `/usr/local/bin/agy-connect` (`0755`, SHA-256 verified against `<gateway>/agy-broker/setup/checksums.txt`)
2. `/etc/systemd/user/agy-connect.service` (`0644`, globally enabled for all user sessions)
3. `/etc/antigravity/admin_settings.json` (`0644`, pinning `gateway.url` to `http://127.0.0.1:8787` and disabling consumer login)

Each developer then runs a one-time non-root enrollment:

```bash
agy-connect login --gateway-url "https://agy-gateway.company.com"
```

On desktop Linux with `secret-tool` (GNOME Keyring / KWallet), `agy-connect` stores the device P-256 key and rotating refresh token in `libsecret`. On headless SSH/VDI workstations without D-Bus, it automatically falls back to an AES-256-GCM encrypted file (`~/.config/antigravity/credentials.enc`, mode `0600`).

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

# Check device enrollment, local loopback proxy health, and backup status:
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
