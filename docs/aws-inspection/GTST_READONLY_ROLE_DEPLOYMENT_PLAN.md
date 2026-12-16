# GTST Four-Account Read-Only IAM Role (`GTSTReadOnlyInspectorRole`) Deployment Plan

> **PHASE 1 — INSPECTION AND PLANNING ONLY**
> - **Zero modifications performed**: No IAM roles, policies, trust relationships, AWS Organizations/account settings, or local `~/.aws/config` entries were created, updated, or deleted.
> - **Existing role untouched**: `arn:aws:iam::<ACCOUNT_ID>:role/managed/AccountFullAccessRole` was **only** read via IAM (`GetRole`, `ListAttachedRolePolicies`, `ListRolePolicies`, `SimulatePrincipalPolicy`) and was **never** used to inspect EC2, RDS, VPC, S3, or other GTST infrastructure.
> - **Free Plan preserved**: No plan upgrades, no Organizations edits, no IAM Identity Center activation, no IAM users or permanent access keys, and no billable resources created.

---

## 1. Account-by-Account Role & IAM Status (Verified Facts vs Assumptions)

| Account / Shard | Account ID | Local Source Profile (`~/.aws/config`) | Active CLI Session (`sts get-caller-identity`) | `AccountFullAccessRole` Live IAM Inspection | Parent Org & Active SCP Observed Live | `GTSTReadOnlyInspectorRole` Status |
|---|---|---|---|---|---|---|
| **SHARD_1 + Coordinator** | `438172062455` | `gtst-account1` / `gtst-account1-ro` | **Expired** (`Your session has expired. Please reauthenticate using 'aws login'.`) | *Not inspected live today* (session expired); prior STS caller was `assumed-role/AccountFullAccessRole/c4a864a8-f081-703c-14ff-d41a5c9d27a1` | *Not inspected live today* (assumed identical Free-plan org pattern; requires live check after re-login) | Reported absent by user (**unverified live today** due to expired session) |
| **SHARD_2** | `103316335919` | `gtst-account2` / `gtst-account2-ro` | **Active** (`AROARQDRCFUXVYSA3CQQW:445824d8-5021-7011-d9fd-203fc27c3368`) | **Verified**: `arn:aws:iam::103316335919:role/managed/AccountFullAccessRole`, `Path: /managed/`, `AdministratorAccess` attached, `0` inline policies, `Policies: 0/1500`, `Roles: 13/1000`, `Users: 0`, `OIDC: []` | Org `o-019pfdndh7` (Mgmt `188820299413`), SCP `p-vtsmsxmr` (explicitly denies `iam:ListSAMLProviders`) | **Does not exist** (`NoSuchEntity` verified live) |
| **SHARD_3** | `927725693671` | `gtst-account3` / `gtst-account3-ro` | **Active** (`AROA5QAGCVLTVWIY6QNW6:34f83498-f0e1-7086-b91d-a95d54bdd2ce`) | **Verified**: `arn:aws:iam::927725693671:role/managed/AccountFullAccessRole`, `Path: /managed/`, `AdministratorAccess` attached, `0` inline policies, `Policies: 0/1500`, `Roles: 13/1000`, `Users: 0`, `OIDC: []` | Org `o-g1roj3846x` (Mgmt `135336844043`), SCP `p-1fblt7lz` (explicitly denies `iam:ListSAMLProviders`) | **Does not exist** (`NoSuchEntity` verified live) |
| **SHARD_4** | `440783445214` | `gtst-account4` / `gtst-account4-ro` | **Active** (`AROAWNIF5TTPO2FVMPG2H:34a894e8-1021-705e-7784-8a7fa271b5b0`) | **Verified**: `arn:aws:iam::440783445214:role/managed/AccountFullAccessRole`, `Path: /managed/`, `AdministratorAccess` attached, `0` inline policies, `Policies: 0/1500`, `Roles: 13/1000`, `Users: 0`, `OIDC: []` | Org `o-n2c0hfteu0` (Mgmt `951187666537`), SCP `p-v0q5ppuk` (explicitly denies `iam:ListSAMLProviders`) | **Does not exist** (`NoSuchEntity` verified live) |

### Key Verified Facts vs Assumptions
- **Verified Fact (`gtst-account2`, `3`, `4`)**: `~/.aws/credentials` does **not** exist (`False`). All four source profiles (`gtst-account1..4`) in `~/.aws/config` store `login_session` ARNs (`aws login`, `MaxSigninSessionDuration: 43200` seconds = 12 hours), and all four `-ro` profiles (`gtst-account1-ro..4-ro`) are already configured with `role_arn = arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole`, `source_profile = gtst-account<N>`, `role_session_name = gtst-ro-verify`, `region = ap-southeast-2`.
- **Verified Fact (`gtst-account2`, `3`, `4`)**: Every inspected `AccountFullAccessRole` has `Path: "/managed/"`, `Tags: [{"Key": "OwnerLocalUserId", "Value": "<uuid>"}]`, `MaxSessionDuration: 43200`, `MaxSigninSessionDuration: 43200`, and trusts **only** `"Service": "account-access.amazonaws.com"` with actions `["sts:AssumeRole", "sts:SetContext"]`.
- **Verified Fact (`gtst-account2`, `3`, `4`)**: `iam simulate-principal-policy` on `arn:aws:iam::<ACCOUNT_ID>:role/managed/AccountFullAccessRole` evaluates **`sts:AssumeRole`**, **`iam:CreateRole`**, **`iam:CreatePolicy`**, **`iam:AttachRolePolicy`**, **`iam:PutRolePolicy`**, and **`iam:UpdateAssumeRolePolicy`** as **`allowed`** with **`AllowedByOrganizations: true`** (matched by `AdministratorAccess`).
- **Assumption / Missing Verification for Account 1 (`438172062455`)**: Because `gtst-account1`'s 12-hour `aws login` session has expired, we cannot confirm Account 1's live `AccountFullAccessRole` `RoleId`, `Path`, `GTSTReadOnlyInspectorRole` absence, or org/SCP details until the user re-runs `D:\Downloads\aws.exe login --profile gtst-account1`. **Before creating the role in Account 1 during Phase 2, run `aws iam get-role --role-name AccountFullAccessRole --profile gtst-account1` to verify its exact ARN matches `arn:aws:iam::438172062455:role/managed/AccountFullAccessRole`.**

---

## 2. IAM Principal & Trust Analysis (Why Previous AssumeRole Failed)

### Root Cause of Earlier Failure & Prior Guide Defect
1. **Role did not exist (`NoSuchEntity`)**: Live `aws iam get-role --role-name GTSTReadOnlyInspectorRole` confirmed the role was never present in `gtst-account2`, `3`, or `4`. When STS receives `AssumeRole` against a nonexistent role ARN, STS returns the generic `"is not authorized to perform: sts:AssumeRole on resource: ..."` message without specifying `"NoSuchEntity"`.
2. **Incorrect Trust Principal Path in Earlier Setup Doc**:
   - When `aws login` runs `sts get-caller-identity`, STS strips IAM role paths and prints `arn:aws:sts::<ACCOUNT_ID>:assumed-role/AccountFullAccessRole/<uuid>`.
   - However, AWS IAM stores the actual role at **`arn:aws:iam::<ACCOUNT_ID>:role/managed/AccountFullAccessRole`** (`Path: /managed/`).
   - Putting `arn:aws:iam::<ACCOUNT_ID>:role/AccountFullAccessRole` (without `/managed/`) in an IAM trust policy **fails validation or never matches the `/managed/` role**.
3. **Why `account-access.amazonaws.com` MUST NOT be used in `GTSTReadOnlyInspectorRole`**:
   - `account-access.amazonaws.com` is the internal **AWS Account Access Manager** service principal used by AWS-managed Free-plan/project sign-in automation to enter `AccountFullAccessRole`.
   - Our local profiles (`gtst-account1-ro..4-ro`) invoke `sts:AssumeRole` **from an already authenticated `AccountFullAccessRole` session** (`source_profile = gtst-account<N>`), **not** from `account-access.amazonaws.com`.
4. **Why IAM Identity Center & SAML Federation Are Avoided**:
   - All three active accounts already belong to AWS-managed parent Organizations (`o-019pfdndh7`, `o-g1roj3846x`, `o-n2c0hfteu0`) with SCPs (`p-vtsmsxmr`, `p-1fblt7lz`, `p-v0q5ppuk`) that **explicitly deny `iam:ListSAMLProviders`**, and IAM Policy Simulator also returned `implicitDeny` on `iam:CreateOpenIDConnectProvider` for `role/managed/AccountFullAccessRole`.
   - Enabling your own AWS Organization or Org IAM Identity Center is unavailable/unsafe on the Free plan. Direct per-account same-account role assumption from `arn:aws:iam::<ACCOUNT_ID>:role/managed/AccountFullAccessRole` into `arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole` requires **no Organizations change, no Identity Center, no IAM users, and no SAML/OIDC providers**.

---

## 3. Proposed Least-Privilege Permissions Policy (`GTSTReadOnlyInspectorPolicy`)

### Why Custom Least-Privilege Policy Instead of AWS-Managed `ReadOnlyAccess`
- **AWS-managed `ReadOnlyAccess` (`arn:aws:iam::aws:policy/ReadOnlyAccess`) is overly broad**: It includes data-plane read actions such as `s3:Get*` (`s3:GetObject`, which reads application files, backups, or exam documents), `ssm:Get*` (`ssm:GetParameter`, which can read non-KMS parameters), `logs:GetLogEvents` / `logs:FilterLogEvents` (which reads application logs that may include user PII/tokens), `dynamodb:Scan`/`Query`/`GetItem`, and broad `Get*` access across services we do not operate.
- **Custom Customer Managed Policy (`GTSTReadOnlyInspectorPolicy`) is strongly preferable**: It grants **only** the metadata and configuration inspection actions needed for GTST infrastructure auditing across the requested services, and pairs them with an explicit **`Deny`** defense-in-depth statement blocking secrets, S3 object contents, function invocation, DB authentication, SSH/SSM shell sessions, and console passwords.

### Alignment Note for Existing Local Script (`READONLY_INSPECT_ALL_ACCOUNTS.ps1`)
Our inspection of [READONLY_INSPECT_ALL_ACCOUNTS.ps1](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/docs/aws-inspection/READONLY_INSPECT_ALL_ACCOUNTS.ps1) shows three metadata calls beyond Section 3 of the prompt:
1. `lambda:GetFunction` (returns a temporary signed S3 URL to download Lambda deployment ZIP packages) — **recommended change in Phase 2**: switch the script to `aws lambda get-function-configuration` (`lambda:GetFunctionConfiguration`), which is included below.
2. `dynamodb:ListTables` + `dynamodb:DescribeTable` (table schema metadata only, no `GetItem`/`Scan`/`Query`).
3. `secretsmanager:ListSecrets` (secret name/ARN/rotation metadata only — never `GetSecretValue`, which is explicitly denied below).

The JSON below includes `dynamodb:ListTables`, `dynamodb:DescribeTable`, and `secretsmanager:ListSecrets` (metadata-only) so [READONLY_INSPECT_ALL_ACCOUNTS.ps1](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/docs/aws-inspection/READONLY_INSPECT_ALL_ACCOUNTS.ps1) can inspect schemas/rotation status safely, while **explicitly omitting** `logs:GetLogEvents`/`logs:FilterLogEvents`, `s3:GetObject*`, `lambda:GetFunction` ZIP access, `lambda:InvokeFunction`, and **explicitly denying** secret/object/session reads. (If you want `logs:GetLogEvents` / `logs:FilterLogEvents` temporarily during an active incident, see the optional add-on snippet below.)

### Customer Managed Policy JSON: `GTSTReadOnlyInspectorPolicy`

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GTSTEC2AndVPCMetadataReadOnly",
      "Effect": "Allow",
      "Action": [
        "ec2:DescribeInstances",
        "ec2:DescribeInstanceStatus",
        "ec2:DescribeVolumes",
        "ec2:DescribeSnapshots",
        "ec2:DescribeImages",
        "ec2:DescribeSecurityGroups",
        "ec2:DescribeNetworkInterfaces",
        "ec2:DescribeKeyPairs",
        "ec2:DescribeInstanceTypes",
        "ec2:DescribeVpcs",
        "ec2:DescribeSubnets",
        "ec2:DescribeRouteTables",
        "ec2:DescribeInternetGateways",
        "ec2:DescribeNatGateways",
        "ec2:DescribeVpcEndpoints",
        "ec2:DescribeNetworkAcls",
        "ec2:DescribeAvailabilityZones",
        "ec2:DescribeAddresses",
        "ec2:DescribeVpcPeeringConnections",
        "ec2:DescribeLaunchTemplates",
        "ec2:DescribeLaunchTemplateVersions"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GTSTRDSMetadataReadOnly",
      "Effect": "Allow",
      "Action": [
        "rds:DescribeDBInstances",
        "rds:DescribeDBClusters",
        "rds:DescribeDBSubnetGroups",
        "rds:DescribeDBParameterGroups",
        "rds:DescribeDBParameters",
        "rds:DescribeDBSnapshots",
        "rds:ListTagsForResource"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GTSTLoadBalancingAndAutoScalingReadOnly",
      "Effect": "Allow",
      "Action": [
        "elasticloadbalancing:DescribeLoadBalancers",
        "elasticloadbalancing:DescribeListeners",
        "elasticloadbalancing:DescribeRules",
        "elasticloadbalancing:DescribeTargetGroups",
        "elasticloadbalancing:DescribeTargetHealth",
        "autoscaling:DescribeAutoScalingGroups",
        "autoscaling:DescribeLaunchConfigurations"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GTSTCloudWatchMetricsAlarmsAndLogGroupMetadataOnly",
      "Effect": "Allow",
      "Action": [
        "cloudwatch:DescribeAlarms",
        "cloudwatch:DescribeAlarmsForMetric",
        "cloudwatch:DescribeAlarmHistory",
        "cloudwatch:GetMetricData",
        "cloudwatch:GetMetricStatistics",
        "cloudwatch:ListMetrics",
        "logs:DescribeLogGroups",
        "logs:DescribeLogStreams"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GTSTS3BucketConfigurationMetadataOnly",
      "Effect": "Allow",
      "Action": [
        "s3:ListAllMyBuckets",
        "s3:GetBucketLocation",
        "s3:GetBucketVersioning",
        "s3:GetBucketPolicy",
        "s3:GetBucketPolicyStatus",
        "s3:GetBucketPublicAccessBlock",
        "s3:GetAccountPublicAccessBlock",
        "s3:GetEncryptionConfiguration",
        "s3:GetBucketTagging",
        "s3:GetBucketLogging",
        "s3:GetLifecycleConfiguration",
        "s3:GetBucketCORS"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GTSTIAMPolicyAndTrustInspectionOnly",
      "Effect": "Allow",
      "Action": [
        "iam:GetRole",
        "iam:ListRoles",
        "iam:GetRolePolicy",
        "iam:ListRolePolicies",
        "iam:ListAttachedRolePolicies",
        "iam:GetPolicy",
        "iam:GetPolicyVersion",
        "iam:ListPolicies",
        "iam:ListPolicyVersions",
        "iam:GetAccountSummary",
        "iam:ListInstanceProfiles",
        "iam:GetInstanceProfile"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GTSTComputeContainersServerlessEdgeAndMessagingReadOnly",
      "Effect": "Allow",
      "Action": [
        "ecs:ListClusters",
        "ecs:DescribeClusters",
        "ecs:ListServices",
        "ecs:DescribeServices",
        "ecs:ListTasks",
        "ecs:DescribeTasks",
        "ecs:ListTaskDefinitions",
        "ecs:DescribeTaskDefinition",
        "ecr:DescribeRepositories",
        "ecr:ListImages",
        "ecr:DescribeImages",
        "ecr:GetLifecyclePolicy",
        "ecr:GetRepositoryPolicy",
        "lambda:ListFunctions",
        "lambda:GetFunctionConfiguration",
        "lambda:ListEventSourceMappings",
        "lambda:GetEventSourceMapping",
        "lambda:GetPolicy",
        "lambda:ListTags",
        "lambda:ListAliases",
        "lambda:ListVersionsByFunction",
        "route53:ListHostedZones",
        "route53:GetHostedZone",
        "route53:ListResourceRecordSets",
        "route53:ListTagsForResource",
        "cloudfront:ListDistributions",
        "cloudfront:GetDistribution",
        "cloudfront:GetDistributionConfig",
        "sqs:ListQueues",
        "sqs:GetQueueAttributes",
        "sqs:GetQueueUrl",
        "sqs:ListQueueTags",
        "sns:ListTopics",
        "sns:GetTopicAttributes",
        "sns:ListSubscriptions",
        "sns:ListSubscriptionsByTopic",
        "sns:GetSubscriptionAttributes"
      ],
      "Resource": "*"
    },
    {
      "Sid": "GTSTExistingInspectionScriptTableAndSecretMetadataOnly",
      "Effect": "Allow",
      "Action": [
        "dynamodb:ListTables",
        "dynamodb:DescribeTable",
        "secretsmanager:ListSecrets"
      ],
      "Resource": "*"
    },
    {
      "Sid": "ExplicitDenySecretsObjectContentsExecutionAndSessions",
      "Effect": "Deny",
      "Action": [
        "secretsmanager:GetSecretValue",
        "secretsmanager:GetRandomPassword",
        "ssm:GetParameter",
        "ssm:GetParameters",
        "ssm:GetParametersByPath",
        "ssm:GetParameterHistory",
        "kms:Decrypt",
        "s3:GetObject",
        "s3:GetObjectVersion",
        "s3:GetObjectTagging",
        "s3:ListBucket",
        "dynamodb:GetItem",
        "dynamodb:BatchGetItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "sqs:ReceiveMessage",
        "lambda:InvokeFunction",
        "lambda:InvokeAsync",
        "rds-db:connect",
        "ec2-instance-connect:SendSSHPublicKey",
        "ec2-instance-connect:SendSerialConsoleSSHPublicKey",
        "ssm:StartSession",
        "ec2:GetConsoleOutput",
        "ec2:GetPasswordData",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "ecr:GetAuthorizationToken"
      ],
      "Resource": "*"
    }
  ]
}
```

#### Optional Explicit-Need Statement (NOT Included by Default — Attach Only When Actively Debugging Logs)
Because application logs may contain request metadata or user attributes, omit log-event reading by default and attach only temporarily for approved log troubleshooting scoped to specific GTST log groups:
```json
{
  "Sid": "OptionalExplicitCloudWatchLogEventReadOnly",
  "Effect": "Allow",
  "Action": [
    "logs:GetLogEvents",
    "logs:FilterLogEvents"
  ],
  "Resource": "arn:aws:logs:ap-southeast-2:<ACCOUNT_ID>:log-group:/gtst/*:*"
}
```

---

## 4. Proposed Trust Policy JSON (Per Account)

Each account's `GTSTReadOnlyInspectorRole` trusts **only** the verified local CLI / Console identity (`arn:aws:iam::<ACCOUNT_ID>:role/managed/AccountFullAccessRole`) within the same AWS account, pinned via `aws:PrincipalAccount`. When AWS IAM saves the trust policy, AWS translates the role ARN into its immutable `RoleId` (`AROARQDRCFUXVYSA3CQQW`, etc.), preventing deletion/recreation privilege swap.

### Parameterized Template
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAccountFullAccessRoleAssumeSameAccountOnly",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::<ACCOUNT_ID>:role/managed/AccountFullAccessRole"
      },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": {
          "aws:PrincipalAccount": "<ACCOUNT_ID>"
        }
      }
    }
  ]
}
```

### Exact Trust Policy Per Account

#### Account 1 (`SHARD_1 + Coordinator` — `438172062455`) — *Verify `Role/managed/` ARN after re-authenticating `gtst-account1` before creating*
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAccountFullAccessRoleAssumeSameAccountOnly",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::438172062455:role/managed/AccountFullAccessRole"
      },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": {
          "aws:PrincipalAccount": "438172062455"
        }
      }
    }
  ]
}
```

#### Account 2 (`SHARD_2` — `103316335919`) — *Source Principal Verified Live (`AROARQDRCFUXVYSA3CQQW`)*
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAccountFullAccessRoleAssumeSameAccountOnly",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::103316335919:role/managed/AccountFullAccessRole"
      },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": {
          "aws:PrincipalAccount": "103316335919"
        }
      }
    }
  ]
}
```

#### Account 3 (`SHARD_3` — `927725693671`) — *Source Principal Verified Live (`AROA5QAGCVLTVWIY6QNW6`)*
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAccountFullAccessRoleAssumeSameAccountOnly",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::927725693671:role/managed/AccountFullAccessRole"
      },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": {
          "aws:PrincipalAccount": "927725693671"
        }
      }
    }
  ]
}
```

#### Account 4 (`SHARD_4` — `440783445214`) — *Source Principal Verified Live (`AROAWNIF5TTPO2FVMPG2H`)*
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAccountFullAccessRoleAssumeSameAccountOnly",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::440783445214:role/managed/AccountFullAccessRole"
      },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": {
          "aws:PrincipalAccount": "440783445214"
        }
      }
    }
  ]
}
```

---

## 5. Required Caller-Side Permissions

1. **Deployment-time caller permissions (`gtst-account1..4`)**:
   - `iam:CreatePolicy`, `iam:CreateRole`, `iam:AttachRolePolicy`, `iam:TagRole`, `iam:GetRole`
   - Verified via `AdministratorAccess` + `iam simulate-principal-policy`: `allowed` (`AllowedByOrganizations: true`) on `gtst-account2`, `gtst-account3`, `gtst-account4`.
   - Note: `gtst-account1` requires refreshing the expired `aws login` session before Phase 2.
2. **Runtime assume-role caller permissions (`gtst-account1..4` -> `gtst-account1-ro..4-ro`)**:
   - Calling identity (`role/managed/AccountFullAccessRole`) needs `sts:AssumeRole` on `arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole`.
   - Verified via `iam simulate-principal-policy` on `gtst-account2..4`: **`allowed`** (`AllowedByOrganizations: true`).
3. **Local Windows AWS CLI profile configuration (`~/.aws/config`)**:
   - Existing `gtst-account1-ro..4-ro` profiles already match `role_arn = arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole` + `source_profile = gtst-account<N>` + `role_session_name = gtst-ro-verify` + `region = ap-southeast-2` + `output = json`. No local profile edits are needed unless `gtst-account1` is missing/re-created.

---

## 6. AWS Free Plan Compatibility Findings

- **Customer Managed IAM Policies & IAM Roles Cost \$0**: Verified against AWS IAM pricing & Free account plan documentation — IAM users, roles, customer-managed policies, and STS `AssumeRole` calls are core AWS IAM features available at no cost on Free account plans.
- **No Plan Upgrade Required**: Creating `GTSTReadOnlyInspectorPolicy` and `GTSTReadOnlyInspectorRole` (current usage: `Roles: 13/1000`, `Policies: 0/1500` in accounts `2`, `3`, `4`) does **not** touch AWS Billing, does **not** create/join an AWS Organization, and does **not** activate IAM Identity Center.
- **No Billable Resources Created**: Only IAM JSON definitions exist; zero EC2, RDS, NAT gateways, EIPs, or CloudWatch logs storage are provisioned.
- **Important Preserved Boundary**: Your accounts are already enrolled in AWS-managed Free-plan Organizations (`o-019pfdndh7`, `o-g1roj3846x`, `o-n2c0hfteu0`) with SCPs (`p-vtsmsxmr`, `p-1fblt7lz`, `p-v0q5ppuk`). **Do not attempt to leave those organizations, create new organizations, or activate Org IAM Identity Center**, as AWS documentation warns organization/plan changes can convert Free plans and forfeit credits.

---

## 7. Security Risks, Limitations & Honest Gaps

1. **SCP Runtime Risk (Caveat)**: Live inspection showed SCPs explicitly deny `iam:ListSAMLProviders` in accounts `2`, `3`, and `4`, even while `iam simulate-principal-policy` returned `AllowedByOrganizations: true` for `sts:AssumeRole`, `iam:CreateRole`, `iam:CreatePolicy`, and `iam:AttachRolePolicy`. Until Phase 2 executes live `CreatePolicy`/`CreateRole` in one test account (with your approval), we cannot rule out 100% an unsimulated SCP condition blocking `sts:AssumeRole` or `iam:CreateRole`.
   - *Mitigation*: If `sts:AssumeRole` fails in CLI *after* role creation, test browser **Switch role** or **CloudShell inside switched role**, avoiding IAM users/static keys.
2. **Account 1 (`438172062455`) Unverified Live Today**: Its 12-hour `aws login` token expired (`gtst-account1`), so its exact `/managed/AccountFullAccessRole` path and Org/SCP IDs were not live-verified in this pass. Must verify `iam get-role --role-name AccountFullAccessRole` right after re-login before deploying.
3. **1-Hour Default Session Limit vs 12-Hour Source Session**: IAM role `MaxSessionDuration` defaults to `3600` seconds (1 hour) cleanly for `AssumeRole`; keep it at `3600` seconds (do not raise to `12h`) to limit exposure of read-only inspection tokens.
4. **Script Misalignment (`READONLY_INSPECT_ALL_ACCOUNTS.ps1`)**:
   - Line 97 of [READONLY_INSPECT_ALL_ACCOUNTS.ps1](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/docs/aws-inspection/READONLY_INSPECT_ALL_ACCOUNTS.ps1#L97) calls `aws lambda get-function` (which requires `lambda:GetFunction` and returns pre-signed code ZIP URLs). Under strict least privilege (`lambda:GetFunctionConfiguration`), update line 97 to `aws lambda get-function-configuration` during Phase 2 before running the script.
5. **`AccountFullAccessRole` Remains Admin for Break-Glass / Deployment**: Leaving `AccountFullAccessRole` unmodified preserves management access, so `sts get-caller-identity` enforcement (`:assumed-role/GTSTReadOnlyInspectorRole/`) in the inspection script remains essential.

---

## 8. Phase 2 Deployment Instructions (DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL)

### Option 1 — AWS CLI Steps (After User Approval & Refreshing `gtst-account1`)
Repeat cleanly per profile (`gtst-account1`, `gtst-account2`, `gtst-account3`, `gtst-account4`):

1. **Refresh expired Account 1 session only if needed**:
   ```powershell
   D:\Downloads\aws.exe login --profile gtst-account1
   D:\Downloads\aws.exe iam get-role --role-name AccountFullAccessRole --profile gtst-account1 --query "Role.Arn" --no-cli-pager
   ```
   *(Confirm output is `"arn:aws:iam::438172062455:role/managed/AccountFullAccessRole"` before continuing.)*

2. **Create Customer Managed Policy (`GTSTReadOnlyInspectorPolicy`) and Role (`GTSTReadOnlyInspectorRole`)**:
   Save Section 3 JSON to `gtst-readonly-policy.json` and the account-specific Section 4 JSON to `gtst-readonly-trust-<ACCOUNT_ID>.json`, then run for each `<PROFILE>` / `<ACCOUNT_ID>`:
   ```powershell
   D:\Downloads\aws.exe iam create-policy `
     --policy-name GTSTReadOnlyInspectorPolicy `
     --policy-document file://gtst-readonly-policy.json `
     --description "Least-privilege read-only inspection policy for GTST infrastructure" `
     --profile <PROFILE> --no-cli-pager

   D:\Downloads\aws.exe iam create-role `
     --role-name GTSTReadOnlyInspectorRole `
     --assume-role-policy-document file://gtst-readonly-trust-<ACCOUNT_ID>.json `
     --max-session-duration 3600 `
     --description "Dedicated read-only role for GTST four-account CLI inspection" `
     --profile <PROFILE> --no-cli-pager

   D:\Downloads\aws.exe iam attach-role-policy `
     --role-name GTSTReadOnlyInspectorRole `
     --policy-arn "arn:aws:iam::<ACCOUNT_ID>:policy/GTSTReadOnlyInspectorPolicy" `
     --profile <PROFILE> --no-cli-pager
   ```

### Option 2 — AWS Console Steps (Per Account `438172062455`, `103316335919`, `927725693671`, `440783445214`)
1. Open **IAM → Policies → Create policy → JSON**, paste the `GTSTReadOnlyInspectorPolicy` JSON from Section 3, name it `GTSTReadOnlyInspectorPolicy`, and create it.
2. Open **IAM → Roles → Create role → Custom trust policy**, paste the exact Section 4 trust policy JSON matching that account's ID (`arn:aws:iam::<ACCOUNT_ID>:role/managed/AccountFullAccessRole`).
3. On **Add permissions**, select and attach `GTSTReadOnlyInspectorPolicy` (do **not** attach `AdministratorAccess` or `ReadOnlyAccess`).
4. Set Role name to `GTSTReadOnlyInspectorRole`, Maximum session duration to `1 hour`, and create the role.

---

## 9. Phase 2 Verification Commands (Run After Role Creation, Before Any Inspection)

1. **Verify `sts get-caller-identity` on every `-ro` profile**:
   ```powershell
   foreach ($p in @('gtst-account1-ro','gtst-account2-ro','gtst-account3-ro','gtst-account4-ro')) {
     Write-Output "=== $p ==="
     D:\Downloads\aws.exe sts get-caller-identity --profile $p --no-cli-pager
   }
   ```
   **Success criteria**: Each returns the exact expected `Account` ID and an `Arn` matching `arn:aws:sts::<ACCOUNT_ID>:assumed-role/GTSTReadOnlyInspectorRole/gtst-ro-verify`.

2. **Verify explicit Deny blocks secret/object reads (`AccessDenied` expected)**:
   ```powershell
   D:\Downloads\aws.exe iam simulate-principal-policy `
     --policy-source-arn arn:aws:iam::<ACCOUNT_ID>:role/GTSTReadOnlyInspectorRole `
     --action-names ec2:DescribeInstances rds:DescribeDBInstances secretsmanager:GetSecretValue s3:GetObject lambda:InvokeFunction `
     --profile gtst-account<N>-ro --no-cli-pager
   ```
   **Success criteria**: `ec2:DescribeInstances` and `rds:DescribeDBInstances` = `allowed`; `secretsmanager:GetSecretValue`, `s3:GetObject`, and `lambda:InvokeFunction` = `explicitDeny`.

3. **Before executing [READONLY_INSPECT_ALL_ACCOUNTS.ps1](file:///d:/Downloads/GTST-EXAM-TEST-Aadhaar-DOB%20%282%29/GTST-EXAM-TEST-Aadhaar-DOB/GTST-EXAM-TEST-main/docs/aws-inspection/READONLY_INSPECT_ALL_ACCOUNTS.ps1)**: Update `aws lambda get-function` on line 97 to `aws lambda get-function-configuration` (to avoid requiring code ZIP retrieval permissions), then run the inspection script only after all four `-ro` profiles pass STS verification.

---

## 10. Rollback Instructions (Per Account)

If `GTSTReadOnlyInspectorRole` or `GTSTReadOnlyInspectorPolicy` needs to be removed cleanly (zero impact to `AccountFullAccessRole` or existing GTST infrastructure):
```powershell
D:\Downloads\aws.exe iam detach-role-policy `
  --role-name GTSTReadOnlyInspectorRole `
  --policy-arn "arn:aws:iam::<ACCOUNT_ID>:policy/GTSTReadOnlyInspectorPolicy" `
  --profile <PROFILE> --no-cli-pager

D:\Downloads\aws.exe iam delete-role `
  --role-name GTSTReadOnlyInspectorRole `
  --profile <PROFILE> --no-cli-pager

D:\Downloads\aws.exe iam delete-policy `
  --policy-arn "arn:aws:iam::<ACCOUNT_ID>:policy/GTSTReadOnlyInspectorPolicy" `
  --profile <PROFILE> --no-cli-pager
```

---

## 11. Approval Gate — Stopped in Phase 1

All Phase 1 inspection and planning deliverables are complete. **Nothing has been created or modified in AWS or local config.** Please confirm whether you approve proceeding to **Phase 2** to deploy `GTSTReadOnlyInspectorPolicy` and `GTSTReadOnlyInspectorRole` using this plan (and refresh `gtst-account1` via `aws login` when ready).
