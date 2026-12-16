# GTST AWS Read-Only Role Troubleshooting Report

> **Strict Boundary Confirmation**:
> - **Zero** infrastructure inspection commands ran under `AccountFullAccessRole`.
> - **Zero** AWS IAM roles, policies, trust relationships, users, access keys, EC2s, or RDS databases were modified or created.
> - **Zero** credentials, tokens, cookies, or secrets were exposed.

---

## 1. Local AWS CLI Profile Inspection (`~/.aws/config`, Sanitized)
- `$env:USERPROFILE\.aws\credentials`: **`False`** (no static keys present).
- **Base Console Profiles** (`aws login`, `region = ap-southeast-2`, `output = json`):
  - `gtst-account1` → `login_session = arn:aws:sts::438172062455:assumed-role/AccountFullAccessRole/...` (`SHARD_1` + Coordinator)
  - `gtst-account2` → `login_session = arn:aws:sts::103316335919:assumed-role/AccountFullAccessRole/...` (`SHARD_2`)
  - `gtst-account3` → `login_session = arn:aws:sts::927725693671:assumed-role/AccountFullAccessRole/...` (`SHARD_3`)
  - `gtst-account4` → `login_session = arn:aws:sts::440783445214:assumed-role/AccountFullAccessRole/...` (`SHARD_4`)
- **Read-Only AssumeRole Profiles**:
  - `gtst-account1-ro` → `role_arn = arn:aws:iam::438172062455:role/GTSTReadOnlyInspectorRole`, `source_profile = gtst-account1`, `role_session_name = gtst-ro-verify`
  - `gtst-account2-ro` → `role_arn = arn:aws:iam::103316335919:role/GTSTReadOnlyInspectorRole`, `source_profile = gtst-account2`, `role_session_name = gtst-ro-verify`
  - `gtst-account3-ro` → `role_arn = arn:aws:iam::927725693671:role/GTSTReadOnlyInspectorRole`, `source_profile = gtst-account3`, `role_session_name = gtst-ro-verify`
  - `gtst-account4-ro` → `role_arn = arn:aws:iam::440783445214:role/GTSTReadOnlyInspectorRole`, `source_profile = gtst-account4`, `role_session_name = gtst-ro-verify`

*(Note: Account 1 failed with `AccessDenied` on `sts:AssumeRole`; Accounts 2, 3, and 4 remain untested per immediate-stop rule.)*

---

## 2. Audit of Existing Setup Guide (`READONLY_IAM_ROLE_SETUP.md`)
Reviewed [`docs/aws-inspection/READONLY_IAM_ROLE_SETUP.md`](./READONLY_IAM_ROLE_SETUP.md) lines `1–113`:

1. **Principal ARN & Role-Path Caveat**:
   - The guide specifies `"Principal": { "AWS": "arn:aws:iam::<ACCOUNT_ID>:role/AccountFullAccessRole" }`.
   - **Important IAM Nuance**: An STS ARN (`arn:aws:sts::438172062455:assumed-role/AccountFullAccessRole/<session>`) strips any IAM role path (e.g., `/aws-reserved/.../` or `/admin/`), whereas an IAM Trust Policy `"Principal"` requires the **exact full IAM Role ARN including any path**. If `AccountFullAccessRole` has a path prefix in IAM, `arn:aws:iam::<ACCOUNT_ID>:role/AccountFullAccessRole` will **not** match!
   - **Verification Fix**: Check the exact **ARN** on the `AccountFullAccessRole` summary page in AWS IAM Console. If it includes a path, either paste that exact Role ARN into `GTSTReadOnlyInspectorRole`'s Trust Policy, OR use an account-scoped conditional trust:
     ```json
     {
       "Version": "2012-10-17",
       "Statement": [
         {
           "Sid": "AllowOnlyOwnAccountFullAccessRole",
           "Effect": "Allow",
           "Principal": { "AWS": "arn:aws:iam::<ACCOUNT_ID>:root" },
           "Action": "sts:AssumeRole",
           "Condition": {
             "ArnLike": {
               "aws:PrincipalArn": "arn:aws:iam::<ACCOUNT_ID>:role/*AccountFullAccessRole"
             }
           }
         }
       ]
     }
     ```
2. **Trust Policy Action**: `sts:AssumeRole` matches standard AWS CLI `AssumeRole` (`role_arn` + `source_profile`) cleanly (no external ID configured in `~/.aws/config`, which matches the guide).
3. **`aws login` Session Policy / Identity Intersection Check**:
   - Notice AWS's exact error on Account 1 (`438172062455`) was an **implicit deny** (`is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::438172062455:role/GTSTReadOnlyInspectorRole`, with no `"explicit deny"` phrase).
   - Because effective STS permissions are the **intersection** of `AccountFullAccessRole`'s identity policy, any **Permissions Boundary**, any **Organization SCP**, **and any `aws login` Session Policy**, all four layers must allow `sts:AssumeRole`.

---

## 3. AWS Console Administrator Verification Checklist (Perform in Each Account: `438172062455`, `103316335919`, `927725693671`, `440783445214`)

Have an administrator inspect these **4 checks** inside AWS IAM Console for each account:

### Check 1 — Verify `GTSTReadOnlyInspectorRole` Exists & Carries Read-Only Policies
1. Open **IAM Console → Roles** and search for `GTSTReadOnlyInspectorRole`.
2. Confirm exact Role Name is `GTSTReadOnlyInspectorRole` (case-sensitive) and ARN matches `arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole` *(no path prefix like `/service-role/`)*.
3. Under **Permissions** tab:
   - Confirm **`ReadOnlyAccess`** (`arn:aws:iam::aws:policy/ReadOnlyAccess`) is attached.
   - Confirm **`GTSTDenySecretValues`** inline deny (`secretsmanager:GetSecretValue`, `secretsmanager:GetRandomPassword`, `ssm:GetParameter*`) is attached.
   - Ensure **no** write/admin policy (`AdministratorAccess`, `PowerUserAccess`) is attached.

### Check 2 — Verify `GTSTReadOnlyInspectorRole` Trust Relationship
1. Open `GTSTReadOnlyInspectorRole` → **Trust relationships** tab.
2. Confirm the Principal matches the exact **IAM Role ARN** of `AccountFullAccessRole` shown in IAM Console (not an `sts:assumed-role` session ARN, and not missing an IAM path).
3. Confirm `"Action"` is `"sts:AssumeRole"` and there is no `"sts:ExternalId"` condition blocking CLI `AssumeRole` (since `external_id` is not set in `gtst-account*-ro`).

### Check 3 — Verify `AccountFullAccessRole` Has `sts:AssumeRole` Permission
1. Open **IAM Console → Roles → `AccountFullAccessRole`**.
2. Record its exact **ARN** (check if there is any `/path/` before `AccountFullAccessRole`).
3. Under **Permissions policies**, expand policies and verify `sts:AssumeRole` is **Allowed** on either `"*"` or `"arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole"` (and `sts:TagSession` is not blocking if tags were passed).

### Check 4 — Check Permissions Boundaries, Session Policies & Organization SCPs
1. On **`AccountFullAccessRole`**, scroll to **Permissions boundary**:
   - If **"Permissions boundary is set"** appears, click it and verify `"sts:AssumeRole"` is explicitly allowed in the boundary policy (or only read/non-STS actions are allowed—if `sts:AssumeRole` is missing from a permissions boundary, same-account `AssumeRole` is implicitly denied!).
2. On **`GTSTReadOnlyInspectorRole`**, confirm no restrictive Permissions Boundary blocks `ReadOnlyAccess`.
3. Check **AWS Organizations → Policies → Service Control Policies (SCPs)** (if the account belongs to an AWS Organization): ensure no SCP restricts `sts:AssumeRole` or denies assuming roles named `GTST*`.
4. **If `aws login` Session Scope / Permissions Boundary Prevents Role Chaining**:
   - Also inspect the IAM policy/sign-in flow attached to `AccountFullAccessRole` (`SignInLocalDevelopmentAccess` or console login session policy). If AWS Console `aws login` strips `sts:AssumeRole` from its OAuth session policy, `source_profile` chaining cannot execute `sts:AssumeRole` regardless of role trust—report what IAM Console shows so we can choose the safest compliant read-only path.

---

## 4. Next Step After Administrator Confirms Fixes
Once you confirm the IAM checks above are verified/corrected across Accounts `1..4`, reply here and I will run **only**:
```powershell
aws sts get-caller-identity --profile gtst-account1-ro --no-cli-pager
aws sts get-caller-identity --profile gtst-account2-ro --no-cli-pager
aws sts get-caller-identity --profile gtst-account3-ro --no-cli-pager
aws sts get-caller-identity --profile gtst-account4-ro --no-cli-pager
```
stopping immediately if any account fails, and requesting explicit approval before running [`READONLY_INSPECT_ALL_ACCOUNTS.ps1`](./READONLY_INSPECT_ALL_ACCOUNTS.ps1).
