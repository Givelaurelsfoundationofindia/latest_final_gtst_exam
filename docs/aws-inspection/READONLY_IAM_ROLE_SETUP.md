# Dedicated Read-Only IAM Role Setup Guide (`GTSTReadOnlyInspectorRole`)

> **Why**: Your four active browser sessions (`gtst-account1..4`) authenticated as `AccountFullAccessRole`. Per security rules, **do not inspect AWS infrastructure using `AccountFullAccessRole`**. Instead, create `GTSTReadOnlyInspectorRole` in each of the four accounts and verify `gtst-account1-ro..gtst-account4-ro` first.

---

## 1. Local Read-Only Profiles Configured (`~/.aws/config`)

| Read-Only Profile | Account ID | Shard | Assumed Role ARN | Source Profile |
|---|---|---|---|---|
| `gtst-account1-ro` | `438172062455` | `SHARD_1` + Coordinator | `arn:aws:iam::438172062455:role/GTSTReadOnlyInspectorRole` | `gtst-account1` |
| `gtst-account2-ro` | `103316335919` | `SHARD_2` | `arn:aws:iam::103316335919:role/GTSTReadOnlyInspectorRole` | `gtst-account2` |
| `gtst-account3-ro` | `927725693671` | `SHARD_3` | `arn:aws:iam::927725693671:role/GTSTReadOnlyInspectorRole` | `gtst-account3` |
| `gtst-account4-ro` | `440783445214` | `SHARD_4` | `arn:aws:iam::440783445214:role/GTSTReadOnlyInspectorRole` | `gtst-account4` |

*(Each profile uses `region = ap-southeast-2`, `output = json`, `role_session_name = gtst-ro-verify`, and relies on your existing short-lived `aws login` sessions — zero static access keys stored.)*

---

## 2. IAM Role Definition to Create in Each AWS Account (`438172062455`, `103316335919`, `927725693671`, `440783445214`)

### A. Trust Policy (Permits ONLY That Account's `AccountFullAccessRole` Principal)
Replace `<ACCOUNT_ID>` with `438172062455`, `103316335919`, `927725693671`, or `440783445214` in its respective account:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowOnlyOwnAccountAuthorizedPrincipal",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::<ACCOUNT_ID>:role/AccountFullAccessRole"
      },
      "Action": "sts:AssumeRole"
    }
  ]
}
```

### B. Permissions Attached to `GTSTReadOnlyInspectorRole`
1. **AWS-Managed Read-Only Policy**: `arn:aws:iam::aws:policy/ReadOnlyAccess`
2. **Explicit Secret-Value Deny Inline Policy (`GTSTDenySecretValues`)**:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "DenyAllSecretAndParameterValues",
         "Effect": "Deny",
         "Action": [
           "secretsmanager:GetSecretValue",
           "secretsmanager:GetRandomPassword",
           "ssm:GetParameter",
           "ssm:GetParameters",
           "ssm:GetParametersByPath"
         ],
         "Resource": "*"
       }
     ]
   }
   ```

---

## 3. Fast AWS CloudShell / Console Creation Commands (Run Yourself Inside Each Account)

Inside **AWS CloudShell** (or IAM Console -> Roles -> Create role) for each of the four accounts:

```bash
ACCT_ID=$(aws sts get-caller-identity --query Account --output text)

cat > /tmp/gtst-ro-trust.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::${ACCT_ID}:role/AccountFullAccessRole" },
      "Action": "sts:AssumeRole"
    }
  ]
}
EOF

aws iam create-role \
  --role-name GTSTReadOnlyInspectorRole \
  --assume-role-policy-document file:///tmp/gtst-ro-trust.json \
  --description "Read-only infrastructure inspection role for GTST audit (no secret values)"

aws iam attach-role-policy \
  --role-name GTSTReadOnlyInspectorRole \
  --policy-arn arn:aws:iam::aws:policy/ReadOnlyAccess

aws iam put-role-policy \
  --role-name GTSTReadOnlyInspectorRole \
  --policy-name GTSTDenySecretValues \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":["secretsmanager:GetSecretValue","secretsmanager:GetRandomPassword","ssm:GetParameter","ssm:GetParameters","ssm:GetParametersByPath"],"Resource":"*"}]}'
```

*(Note: If `sts:AssumeRole` returns `AccessDenied` even after `GTSTReadOnlyInspectorRole` exists, `AccountFullAccessRole`'s IAM permissions or session policy do not allow role-chaining. In that case, either add `sts:AssumeRole` scoped strictly to `arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole` on `AccountFullAccessRole`, **or** sign into a dedicated `ReadOnlyAccess` console IAM principal per account using `aws login --profile gtst-account<N>-ro` directly.)*

---

## 4. Verification After Creating the Four Roles
Once created in all four accounts, run STS verification cleanly on every read-only profile:
```powershell
D:\Downloads\aws.exe sts get-caller-identity --profile gtst-account1-ro --no-cli-pager
D:\Downloads\aws.exe sts get-caller-identity --profile gtst-account2-ro --no-cli-pager
D:\Downloads\aws.exe sts get-caller-identity --profile gtst-account3-ro --no-cli-pager
D:\Downloads\aws.exe sts get-caller-identity --profile gtst-account4-ro --no-cli-pager
```
Each must return its matching Account ID (`438172062455`, `103316335919`, `927725693671`, `440783445214`) and `arn:aws:sts::<ACCOUNT_ID>:assumed-role/GTSTReadOnlyInspectorRole/gtst-ro-verify` before you authorize [`READONLY_INSPECT_ALL_ACCOUNTS.ps1`](./READONLY_INSPECT_ALL_ACCOUNTS.ps1).
