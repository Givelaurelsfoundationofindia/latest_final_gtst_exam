# Phase B — Read-Only AWS CLI Installation & Four-Profile Setup (`ap-southeast-2`)

> **Strictly Read-Only Setup**: Configure IAM Identity Center (AWS SSO) or read-only IAM roles (`ReadOnlyAccess` / `SecurityAudit`). Never enter, store, or print long-lived root credentials, secrets, or database passwords.

---

## 1. Install AWS CLI v2 on Windows PowerShell

Local tool check confirmed `aws` is **not** currently installed, while `winget.exe`, `choco.exe`, and `msiexec.exe` are available. Run **one** of these commands in Windows PowerShell:

```powershell
# Option 1: Windows Package Manager (Recommended — winget detected locally)
winget install -e --id Amazon.AWSCLI

# Option 2: Official AWS CLI v2 MSI Installer
msiexec.exe /i https://awscli.amazonaws.com/AWSCLIV2.msi /qn
```

Open a **new** PowerShell window and confirm installation:
```powershell
aws --version
```

---

## 2. Configure Four Named Read-Only Profiles

Add non-secret profile blocks to `$env:USERPROFILE\.aws\config` (replace `<YOUR_SSO_START_URL>`, `<SSO_REGION>`, `<READONLY_ROLE_NAME>`, `<ACCOUNT_3_ID>`, and `<ACCOUNT_4_ID>` with your authorized organization values):

```ini
[profile gtst-account1]
sso_session = gtst-sso
sso_account_id = 381183037687
sso_role_name = <READONLY_ROLE_NAME>
region = ap-southeast-2
output = json

[profile gtst-account2]
sso_session = gtst-sso
sso_account_id = 188820299413
sso_role_name = <READONLY_ROLE_NAME>
region = ap-southeast-2
output = json

[profile gtst-account3]
sso_session = gtst-sso
sso_account_id = <ACCOUNT_3_AWS_ID>
sso_role_name = <READONLY_ROLE_NAME>
region = ap-southeast-2
output = json

[profile gtst-account4]
sso_session = gtst-sso
sso_account_id = <ACCOUNT_4_AWS_ID>
sso_role_name = <READONLY_ROLE_NAME>
region = ap-southeast-2
output = json

[sso-session gtst-sso]
sso_start_url = <YOUR_SSO_START_URL>
sso_region = <SSO_REGION>
sso_registration_scopes = sso:account:access
```

*(Alternative without IAM Identity Center SSO: configure EC2/assumable read-only cross-account IAM roles using `role_arn = arn:aws:iam::<ACCOUNT_ID>:role/<READONLY_ROLE_NAME>` and `source_profile = <BASE_AUTHORIZED_PROFILE>` — still without committing secrets.)*

---

## 3. Authenticate & Verify Account Identity Mapping (No Secrets Printed)

```powershell
aws sso login --sso-session gtst-sso

aws sts get-caller-identity --profile gtst-account1   # Expected Account: 381183037687 (SHARD_1 + Coordinator)
aws sts get-caller-identity --profile gtst-account2   # Expected Account: 188820299413 (SHARD_2)
aws sts get-caller-identity --profile gtst-account3   # Verify matches Account 3 (SHARD_3)
aws sts get-caller-identity --profile gtst-account4   # Verify matches Account 4 (SHARD_4)
```

Once all four `sts get-caller-identity` calls return the expected AWS Account IDs, execute Phase C read-only inspection via [`READONLY_INSPECT_ALL_ACCOUNTS.ps1`](./READONLY_INSPECT_ALL_ACCOUNTS.ps1).
