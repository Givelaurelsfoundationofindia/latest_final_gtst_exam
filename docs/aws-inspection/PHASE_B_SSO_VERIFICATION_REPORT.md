# GTST Read-Only Role Verification Report (`gtst-account1-ro..4-ro`)

> **Stopped Safely**: Per verification rule, execution stopped immediately on the first `AccessDenied` failure (`gtst-account1-ro`, Account `438172062455`). Zero infrastructure inspection, AWS changes, or deployments were performed, and zero credentials/tokens were exposed.

---

## 1. Verification Results (`aws sts get-caller-identity`)

| Profile | Expected Account | Expected Role | Outcome |
|---|---|---|---|
| `gtst-account1-ro` | `438172062455` | `GTSTReadOnlyInspectorRole` | **STOPPED (`AccessDenied`)** — `assumed-role/AccountFullAccessRole` is not authorized to perform `sts:AssumeRole` on `arn:aws:iam::438172062455:role/GTSTReadOnlyInspectorRole` |
| `gtst-account2-ro` | `103316335919` | `GTSTReadOnlyInspectorRole` | **Not tested** (execution stopped immediately on first `AccessDenied`) |
| `gtst-account3-ro` | `927725693671` | `GTSTReadOnlyInspectorRole` | **Not tested** (execution stopped immediately on first `AccessDenied`) |
| `gtst-account4-ro` | `440783445214` | `GTSTReadOnlyInspectorRole` | **Not tested** (execution stopped immediately on first `AccessDenied`) |

---

## 2. Why This Error Occurred & How to Fix It Cleanly
The error `User: arn:aws:sts::438172062455:assumed-role/AccountFullAccessRole/... is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::438172062455:role/GTSTReadOnlyInspectorRole` happens for one of two reasons:
1. **IAM / Permissions Boundary / Session Policy on `AccountFullAccessRole` (Most Likely)**:
   - Sessions obtained via `aws login` (`AccountFullAccessRole` created for console/dev sign-in) often either lack `sts:AssumeRole` permission, carry a Permissions Boundary / Session Policy blocking role-chaining (`sts:AssumeRole`), or `GTSTReadOnlyInspectorRole`'s Trust Policy does not include `"AWS": "arn:aws:iam::<ACCOUNT_ID>:role/AccountFullAccessRole"`.

### Two Clean Ways to Establish Verified Read-Only Access
- **Option A — Fix `AssumeRole` Chain (Per Account)**:
  1. Confirm `GTSTReadOnlyInspectorRole` trust policy has `"AWS": "arn:aws:iam::<ACCOUNT_ID>:role/AccountFullAccessRole"`.
  2. Confirm `AccountFullAccessRole`'s IAM policy and any Permissions Boundary permit `"Action": "sts:AssumeRole"` on `"Resource": "arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole"`.
- **Option B — Direct Read-Only Console Sign-In (Zero Role-Chaining Required)**:
  1. In each AWS account (`438172062455`, `103316335919`, `927725693671`, `440783445214`), create a read-only IAM user (e.g. `gtst-ro-auditor` with `ReadOnlyAccess` + `GTSTDenySecretValues` and console access enabled — **no** write/admin policies), **or** switch to `GTSTReadOnlyInspectorRole` inside the browser.
  2. Run `aws login --profile gtst-account<1..4>-ro` directly as that read-only identity so `gtst-account*-ro` has no dependency on `AccountFullAccessRole` or `sts:AssumeRole`.
