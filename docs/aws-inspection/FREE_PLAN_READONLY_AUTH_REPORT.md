# GTST AWS — Free Plan Read-Only Authentication Investigation Report

> **Strict Compliance Verification**:
> - **Plan Protection**: Zero AWS plan upgrades, zero AWS Organizations created/joined (`$120` credits and `183` trial days remain untouched).
> - **Credential Hygiene**: Zero IAM users created, zero permanent access keys created, zero secrets/tokens printed.
> - **Non-Modification**: Zero changes made to AWS resources, IAM roles, trust policies, or local AWS CLI profiles during this investigation.
> - **Read-Only Guardrail**: Zero EC2, RDS, VPC, IAM, or other infrastructure inspection calls executed under `AccountFullAccessRole`.

---

## 1. Current Verified State Across All Four Accounts (`ap-southeast-2`)

| Profile | Account ID | Shard Role in GTST | Base `aws login` Identity (Verified) | `-ro` Profile (`GTSTReadOnlyInspectorRole`) Status |
|---|---|---|---|---|
| `gtst-account1` / `-ro` | `438172062455` | `SHARD_1` + Coordinator | `assumed-role/AccountFullAccessRole/...` | `AccessDenied` on `sts:AssumeRole` (stopped immediately) |
| `gtst-account2` / `-ro` | `103316335919` | `SHARD_2` | `assumed-role/AccountFullAccessRole/...` | Untested (halted per immediate-stop rule) |
| `gtst-account3` / `-ro` | `927725693671` | `SHARD_3` | `assumed-role/AccountFullAccessRole/...` | Untested (halted per immediate-stop rule) |
| `gtst-account4` / `-ro` | `440783445214` | `SHARD_4` | `assumed-role/AccountFullAccessRole/...` | Untested (halted per immediate-stop rule) |

### Confirmed Environment Facts
- **Local AWS CLI**: `D:\Downloads\aws.exe` (`aws-cli/2.43.2 Python/3.14.10 Windows/11 exe/AMD64`), zero static credentials in `~/.aws/credentials`.
- **Account Billing Plan**: AWS **Free account plan** (`$120` credits remaining, `183` days remaining in trial).
- **IAM Identity Center**: Advanced / multi-account features unavailable on the Free plan. Joining or creating an **AWS Organization** (required for multi-account IAM Identity Center permission sets) **automatically converts a Free account plan to a Paid plan and immediately expires remaining Free Tier credits**. Therefore, **do not enable AWS Organizations or Org-level IAM Identity Center**.

---

## 2. Findings for Tasks 4, 5, and 6 (Verified Against Official AWS Documentation)

### Task 4 — Can `aws login` Directly Authenticate to `GTSTReadOnlyInspectorRole` Without IAM Identity Center?
**Yes — with an explicit condition.** Based on official AWS CLI / Sign-In documentation (`Sign in through the AWS Command Line Interface`):
1. `aws login` (`aws-cli` v2.32.0+, supported on your installed `2.43.2`) uses an OAuth 2.0 PKCE browser flow to issue auto-refreshing short-term credentials (15-minute temporary creds / up to 12-hour session) from an **active AWS Management Console session** (Root user, IAM user, federated identity, or active Console IAM role session).
2. During the browser step, if multi-session support is enabled, you can choose an **active IAM role session** in the browser — meaning `aws login` **can** bind directly to `GTSTReadOnlyInspectorRole` **if** two requirements are met:
   - You can enter an active browser Console session as `GTSTReadOnlyInspectorRole` (via Console **Switch role** or direct SAML/OIDC federation).
   - `GTSTReadOnlyInspectorRole` has the AWS-managed policy **`SignInLocalDevelopmentAccess`** attached (`signin:AuthorizeOAuth2Access` and `signin:CreateOAuth2Token` on `arn:aws:signin:*:*:oauth2/public-client/*`). AWS-managed `ReadOnlyAccess` alone does **not** include those OAuth2 sign-in actions for an IAM role.
3. **Why chaining from `gtst-account1` (`AccountFullAccessRole`) currently fails**:
   - Your four base profiles signed in as **`AccountFullAccessRole`**, which AWS provisions as an AWS-managed federated role (trusting `account-access.amazonaws.com` and governed by AWS-managed controls).
   - Calling `sts:AssumeRole` from `gtst-account1` returned an implicit deny (`not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::438172062455:role/GTSTReadOnlyInspectorRole`), meaning your active `AccountFullAccessRole` OAuth session either lacks `sts:AssumeRole` permission or is blocked by `GTSTReadOnlyInspectorRole`'s trust/permissions evaluation.

### Task 5 — Does AWS Console Role Switching (`Switch role`) or Federated IdP Support This?
1. **AWS Console Role Switching (`Switch role`) + Multi-Session Support**:
   - Your four accounts already use **AWS Console multi-session subdomains** (`440783445214-grsfr3uj...`, `438172062455-jffcwink...`, etc.).
   - In AWS Console, **Switch role** executes `sts:AssumeRole` under the hood from your current browser session:
     - **If you signed into Console as `AccountFullAccessRole`**: Whether browser **Switch role** succeeds depends on whether the `sts:AssumeRole` denial comes only from `aws login`'s CLI session scoping or from `AccountFullAccessRole`'s own policy/AWS-managed controls. One zero-change browser test confirms this immediately (see Section 3).
     - **If browser Switch role into `GTSTReadOnlyInspectorRole` succeeds**, you obtain a dedicated read-only browser session tab (`assumed-role/GTSTReadOnlyInspectorRole`), which (once `SignInLocalDevelopmentAccess` is approved on that role) `aws login --profile gtst-account<N>-ro` can bind to directly without CLI role chaining.
2. **Existing / External Federated Identity Provider (OIDC or SAML 2.0)**:
   - Core **AWS IAM** and **AWS STS** (`AssumeRoleWithWebIdentity` / `AssumeRoleWithSAML`) are included on the **Free plan at \$0 cost** and do **not** trigger a Paid plan upgrade.
   - An administrator-approved OIDC/SAML IdP lets you authenticate **directly into `GTSTReadOnlyInspectorRole`** from both the browser Console and `D:\Downloads\aws.exe` (`web_identity_token_file` / SAML assertion), bypassing `AccountFullAccessRole` completely without IAM users or permanent access keys.

### Task 6 — Can AWS CloudShell Use a Genuinely Read-Only Identity Once Account Verification Completes?
**Yes — provided two exact AWS CloudShell IAM rules are respected.**
1. **Free Plan & Account Verification**:
   - AWS CloudShell is available at no extra service cost (1 GB persistent storage per Region) and does not require a Paid plan.
   - New accounts often show *"Unable to start the environment. You must verify your account before accessing CloudShell."* Clearing verification automatically (24–72 hours) or via an AWS Support ticket under **Account and billing** (which is free even on the **Basic Free Support plan**) unblocks CloudShell.
2. **Critical Role-Switching Rule (`How AWS CloudShell works with IAM`)**:
   - AWS documentation states explicitly:
     > *"When you switch roles you will be using a different environment. You can't switch roles within the same AWS CloudShell environment."*
   - **Therefore**:
     - You **must NOT** open CloudShell while logged in as `AccountFullAccessRole` and expect Console Switch Role to turn that shell read-only.
     - Instead, you must **first switch roles in the Console to `GTSTReadOnlyInspectorRole`** (so the active browser tab is `GTSTReadOnlyInspectorRole`), **and only then launch CloudShell inside that switched-role tab**, immediately confirming `aws sts get-caller-identity` returns `:assumed-role/GTSTReadOnlyInspectorRole/...`.
3. **Required Minimal CloudShell Permissions on `GTSTReadOnlyInspectorRole`**:
   - AWS-managed **`ReadOnlyAccess`** alone grants resource read APIs (`ec2:Describe*`, `rds:Describe*`, etc.) **but does NOT include CloudShell lifecycle write actions**.
   - Attempting to launch CloudShell with only `ReadOnlyAccess` fails on `cloudshell:CreateEnvironment`.
   - To keep the role strictly read-only across infrastructure while allowing CloudShell to start, the administrator attaches only these 4 minimal launch permissions (instead of `AWSCloudShellFullAccess`):
     - `cloudshell:CreateEnvironment`
     - `cloudshell:CreateSession`
     - `cloudshell:GetEnvironmentStatus`
     - `cloudshell:StartEnvironment`

---

## 3. Safest Supported Strategy Across All Four Accounts (Zero Plan Upgrade, Zero IAM Users, Zero Static Keys)

### Step 0 — Zero-Change Diagnostic in the Browser Console (Safe, Non-Modifying)
Before asking an administrator to make any IAM edits:
1. Open the AWS Console for Account 1 (`438172062455`).
2. Click the top-right account menu → **Switch role** (or **Add session → Switch role** if prompted by multi-session).
3. Enter Account ID **`438172062455`** and Role **`GTSTReadOnlyInspectorRole`**.
4. Observe whether the browser tab switches cleanly into `GTSTReadOnlyInspectorRole`:
   - **Outcome 1 (Switch Role Succeeds in Browser)**: `AccountFullAccessRole` *can* assume `GTSTReadOnlyInspectorRole` in the Console, and only the `aws login` local CLI session was blocked from chaining. Proceed to **Option A** or **Option B**.
   - **Outcome 2 (Switch Role Also Denied in Browser)**: `AccountFullAccessRole` is barred from `sts:AssumeRole` across both CLI and Console. Proceed to **Option C (Direct OIDC / SAML Federation)**, or sign into Console via **Root user** *only* to perform the one-click **Switch role → `GTSTReadOnlyInspectorRole`** check/CloudShell session (never running inspection commands as Root).

---

### Option A (Safest In-Browser Approach Once CloudShell Verification Clears): Console Switch Role → CloudShell as `GTSTReadOnlyInspectorRole`
Best if you want **zero local credential files** and only need to run our read-only inspection queries once across all 4 accounts (`438172062455`, `103316335919`, `927725693671`, `440783445214`).
1. Wait for AWS CloudShell account verification to complete (or open a free **Account and billing** AWS Support ticket).
2. With your approval, administrator ensures `GTSTReadOnlyInspectorRole` in each of the 4 accounts keeps `ReadOnlyAccess` + `GTSTDenySecretValues` and adds only the 4 CloudShell launch actions (`cloudshell:CreateEnvironment`, `cloudshell:CreateSession`, `cloudshell:GetEnvironmentStatus`, `cloudshell:StartEnvironment`).
3. For each account tab, **Switch role → `GTSTReadOnlyInspectorRole` first**, **then** launch CloudShell in that tab.
4. Run `aws sts get-caller-identity` inside CloudShell and confirm the ARN contains `:assumed-role/GTSTReadOnlyInspectorRole/` before running any read-only `describe-*` checks.

### Option B (Safest Local Windows CLI Approach Using `aws login` — Zero IAM Users / Keys): Direct `aws login` on a Switched `GTSTReadOnlyInspectorRole` Session
Works only if **Outcome 1** succeeds (or you switch into `GTSTReadOnlyInspectorRole` in the browser first):
1. With your approval, administrator attaches **`SignInLocalDevelopmentAccess`** to `GTSTReadOnlyInspectorRole` in all 4 accounts (`438172062455`, `103316335919`, `927725693671`, `440783445214`) — this adds **no** EC2/RDS/S3/IAM read or write permissions beyond OAuth2 CLI sign-in (`signin:AuthorizeOAuth2Access`, `signin:CreateOAuth2Token`).
2. Switch into `GTSTReadOnlyInspectorRole` in your browser tab for Account *N*.
3. Run `D:\Downloads\aws.exe login --profile gtst-account<N>-ro` and select the active `GTSTReadOnlyInspectorRole` session in the browser prompt, removing `source_profile` chaining.
4. Verify with `aws sts get-caller-identity --profile gtst-account<N>-ro` that the CLI identity is directly `:assumed-role/GTSTReadOnlyInspectorRole/...`.

### Option C (Most Durable Local CLI Approach if `AccountFullAccessRole` Blocks All `Switch role`): OIDC / SAML 2.0 Web Identity Federation Into `GTSTReadOnlyInspectorRole`
Works on the **Free plan** with zero Organizations upgrade, zero IAM users, zero permanent keys, and zero dependency on `AccountFullAccessRole`:
1. With your approval, administrator creates/uses an IAM OIDC (or SAML 2.0) Identity Provider in each of the 4 accounts (`438172062455`, `103316335919`, `927725693671`, `440783445214`) and updates `GTSTReadOnlyInspectorRole`'s trust policy to permit `sts:AssumeRoleWithWebIdentity` (or `AssumeRoleWithSAML`) scoped to your operator identity (`sub` / `aud`).
2. Configure `gtst-account1-ro..4-ro` using `role_arn` + `web_identity_token_file` (`sts:AssumeRoleWithWebIdentity`).
3. Verify each `-ro` profile via `aws sts get-caller-identity`, then run `docs/aws-inspection/READONLY_INSPECT_ALL_ACCOUNTS.ps1`.

---

## 4. Approval Gate — Awaiting Your Decision

No AWS resources, IAM policies, billing plans, or local CLI profiles have been changed, and no infrastructure inspection has been run under `AccountFullAccessRole`.

Please reply with how you would like to proceed:
1. Report the result of the **zero-change browser test** (`Switch role` to `GTSTReadOnlyInspectorRole` in Account `438172062455`), and confirm whether you want to proceed with **Option A** (CloudShell inside switched `GTSTReadOnlyInspectorRole` after verification + 4 CloudShell launch permissions), **Option B** (direct `aws login` into `GTSTReadOnlyInspectorRole` with `SignInLocalDevelopmentAccess`), or **Option C** (OIDC/SAML Web Identity federation).
