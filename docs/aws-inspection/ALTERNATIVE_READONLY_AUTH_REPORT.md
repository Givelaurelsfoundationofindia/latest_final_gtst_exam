# GTST Alternative Read-Only AWS Authentication Investigation Report

> **Strict Read-Only & Non-Modification Compliance**:
> - **Zero** repeated failed `AssumeRole` attempts, **zero** infrastructure inspection (`ec2`, `rds`, `vpc`, `iam`, `dynamodb`, `sqs`), **zero** AWS changes, **zero** IAM users/access keys created, and **zero** credentials or secrets displayed.

---

## 1. AWS CLI v2.43.2 Authentication Capabilities (`D:\Downloads\aws.exe`)
Verified locally via `login help` and `configure sso help` (`aws-cli/2.43.2 Windows/11 AMD64`):
1. **`aws login --profile <name>`**: Browser OAuth sign-in using AWS Management Console session credentials (`SignInSessionArn`). Stores short-lived auto-refreshing session tokens without static `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`.
2. **`aws configure sso` / `aws sso login --sso-session <name>`**: Browser IAM Identity Center (SSO) portal authentication assigning a scoped Permission Set (`ReadOnlyAccess`) directly per AWS account without `AccountFullAccessRole` role-chaining.
3. **Web Identity / SAML Federation (`web_identity_token_file` / `AssumeRoleWithSAML`)**: Direct temporary credential exchange into `GTSTReadOnlyInspectorRole` with zero IAM users or static keys.

---

## 2. IAM Identity Center Assessment & Root Cause of `AccountFullAccessRole` Block
- **Observed Evidence (Without Querying Live AWS APIs)**:
  - All 4 resource accounts (`438172062455`, `103316335919`, `927725693671`, `440783445214`) authenticated via `aws login` under **`AccountFullAccessRole`** (`arn:aws:sts::<ID>:assumed-role/AccountFullAccessRole/<uuid>`), while earlier project notes referenced portal/management accounts (`381183037687`, `188820299413`).
  - Per official AWS documentation, **`AccountFullAccessRole`** is an AWS-managed federated role created in multi-account/organization-managed environments (often paired with AWS-managed Service Control Policies and `aws login` session policies).
  - Calling `sts:AssumeRole` from `gtst-account1` (`AccountFullAccessRole`) fails with an implicit deny because **`AccountFullAccessRole` is already a federated assumed-role session** and either its AWS-managed SCP, Permissions Boundary, or `aws login` session policy does not permit `sts:AssumeRole` chaining.
- **Identity Center Status**: Cannot be queried automatically right now because `AccountFullAccessRole` is barred from inspection. Your Organization/Portal administrator must confirm whether IAM Identity Center is already active (likely on the management account) or needs to be enabled.

---

## 3. Recommended Alternative 1 (Preferred): AWS IAM Identity Center (`GTSTReadOnlyAccess`)

If your four accounts belong to an **AWS Organization** (or standalone Identity Center instance per account), IAM Identity Center is the safest zero-key method:

### Administrator Setup Steps (AWS Console)
1. Sign into the **AWS Organizations Management Account** (or Delegated IAM Identity Center Admin) and open **IAM Identity Center** (confirm the SSO Region).
2. Under **Multi-account permissions → Permission sets → Create permission set**:
   - Name: `GTSTReadOnlyAccess`
   - Select **Custom permission set** (or Predefined `ReadOnlyAccess`):
     - Attach AWS-managed policy: **`ReadOnlyAccess`** (`arn:aws:iam::aws:policy/ReadOnlyAccess`)
     - Attach **Inline policy (`GTSTDenySecretValues`)** explicitly denying:
       `secretsmanager:GetSecretValue`, `secretsmanager:GetRandomPassword`, `ssm:GetParameter`, `ssm:GetParameters`, `ssm:GetParametersByPath`
3. Under **Multi-account permissions → AWS accounts**:
   - Select all four accounts: **`438172062455`**, **`103316335919`**, **`927725693671`**, **`440783445214`**.
   - Click **Assign users or groups** → select your operator SSO user → assign **`GTSTReadOnlyAccess`**.
4. Provide ONLY these non-secret values for CLI `aws configure sso` setup:
   - **SSO Start URL** (`https://d-xxxxxxxxxx.awsapps.com/start`)
   - **SSO Region**
   - **Permission Set Name** (`GTSTReadOnlyAccess`)

### Required Administrator Permissions (Identity Center)
- Management account / delegated administrator permissions: `sso:*`, `organizations:ListAccounts`, `organizations:DescribeOrganization`, and `iam:CreateServiceLinkedRole` (for AWSServiceRoleForSSO).

---

## 4. Recommended Alternative 2 (If IAM Identity Center Is Unavailable — Zero IAM Users, Zero Static Keys)

Do **not** create IAM users or long-lived access keys. Choose either administrator-approved direct authentication path for **`GTSTReadOnlyInspectorRole`**:

### Option 2A — Direct Federated Login / OIDC / SAML Into `GTSTReadOnlyInspectorRole`
1. In each of the four accounts (`438172062455`, `103316335919`, `927725693671`, `440783445214`), an IAM Administrator opens **IAM Console → Identity providers** and registers your trusted SAML 2.0 or OIDC Identity Provider (e.g. Microsoft Entra ID, Google Workspace, Okta).
2. Update `GTSTReadOnlyInspectorRole`'s **Trust relationship** to trust ONLY your federated IdP and specific operator subject (`sub` / `aud` / email) via `sts:AssumeRoleWithWebIdentity` or `sts:AssumeRoleWithSAML` (with `ReadOnlyAccess` + `GTSTDenySecretValues` attached).
3. Local Windows AWS CLI assumes `GTSTReadOnlyInspectorRole` directly using short-lived IdP OIDC/SAML assertions (`role_arn` + `web_identity_token_file` or federated portal sign-in) — bypassing `AccountFullAccessRole` completely.

### Option 2B — Direct Console Role Switch (`Switch role`) + Account Access Portal Check
1. Open each account's AWS Console in the browser, verify whether your upstream Access Portal allows signing directly into `GTSTReadOnlyInspectorRole` instead of `AccountFullAccessRole` *(in which case `D:\Downloads\aws.exe login --profile gtst-account<N>-ro` binds directly to `GTSTReadOnlyInspectorRole`!)*.
2. **If your portal only offers `AccountFullAccessRole` initially**:
   - In the AWS Management Console top-right menu, click **Switch role**, enter Account ID (`438172062455` / `103316335919` / `927725693671` / `440783445214`) and Role **`GTSTReadOnlyInspectorRole`**.
   - Wait: confirm in **IAM Console → `AccountFullAccessRole`** whether an SCP or `aws login` session policy blocks `sts:AssumeRole`. If Console Switch Role itself works inside the browser, you can open **AWS CloudShell** directly while switched to `GTSTReadOnlyInspectorRole` (`aws sts get-caller-identity` confirms `GTSTReadOnlyInspectorRole`) and run read-only `describe-*`/`list-*` export cleanly without local CLI chaining or IAM users!

### Required Administrator Permissions (Direct Role / Federation Setup)
- Per-account IAM administrator access (`iam:CreateOpenIDConnectProvider` / `iam:CreateSAMLProvider`, `iam:CreateRole`, `iam:UpdateAssumeRolePolicy`, `iam:AttachRolePolicy`, `iam:PutRolePolicy`), and Organization SCP read access (`organizations:ListPolicies`) if an AWS-managed SCP governs `AccountFullAccessRole`.

---

## 5. Next Required Decision Before Any Further Action
Reply to let me know which read-only path your administrator approves/provides across `438172062455`, `103316335919`, `927725693671`, and `440783445214`:
1. **IAM Identity Center (`GTSTReadOnlyAccess`)** — share SSO Start URL & SSO Region so we run `aws configure sso` + `aws sso login` + `sts get-caller-identity`.
2. **Direct Portal / OIDC Federation into `GTSTReadOnlyInspectorRole`** — notify once configured so we bind `gtst-account1-ro..4-ro` directly and verify with `sts get-caller-identity`.
3. **Browser Console Switch-Role + CloudShell Read-Only Export** (if upstream SCP permanently blocks `AccountFullAccessRole` from `sts:AssumeRole` in local CLI).
