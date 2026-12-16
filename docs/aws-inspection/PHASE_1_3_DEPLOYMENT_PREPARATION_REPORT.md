# GTST Direct AWS CLI Deployment Preparation Report (Phases 1–3 Read-Only Audit)

> **Strict Read-Only Status**: Zero AWS resources created or modified, zero application code/SQL changed, zero secrets/credentials captured or printed.

---

## PHASE 1 — AWS CLI v2.43.2 Authentication Investigation

### 1. Does AWS CLI v2.43.2 Support `aws login`?
- **Verified YES**: Inspected local `D:\Downloads\aws.exe` (`aws-cli/2.43.2 Python/3.14.10 Windows/11 exe/AMD64`) directly via `login help`.
- **Official Capability Observed**:
  - `aws login [--profile <name>] [--remote] [--redirect-port <port>]`
  - Uses browser-based **AWS Management Console credentials** to generate short-term temporary credentials and an auto-refreshing refresh token locally (`AWS_LOGIN_CACHE_DIRECTORY`), without requiring static `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`.
- **Windows CLI Pager Caveat**: Running `aws <cmd> help` fails in Windows PowerShell with `'cat' is not recognized` unless `$env:PAGER="more"` is set; operational commands should pass `--no-cli-pager` (`$env:AWS_PAGER=""`).

### 2. Current Local Profiles & Credential Sources
- `aws configure list-profiles`: **Empty (`0` configured profiles)**
- `aws configure list`:
  - `profile`: `<not set>`
  - `access_key`: `<not set>`
  - `secret_key`: `<not set>`
  - `region`: `<not set>`
- Local console browser logins do **not** automatically authorize local CLI commands until the user approves `aws login` per profile.

### 3. Confirmed Four-Account Authentication Strategy (`ap-southeast-2`)
Since all four accounts have independent console sign-in domains (`*-jffcwink`, `*-fmjqlp6v`, `*-xooh2we7`, `*-grsfr3uj`), two clean non-secret options work with AWS CLI `2.43.2`:
1. **Option 1 (Immediate — Four `aws login` Console Profiles)**: Configure `gtst-account1..4` in `$env:USERPROFILE\.aws\config` (`region = ap-southeast-2`, `output = json`) and authenticate each in the user's browser via:
   - `D:\Downloads\aws.exe login --profile gtst-account1` → sign into **`438172062455`** (`SHARD_1` + Coordinator)
   - `D:\Downloads\aws.exe login --profile gtst-account2` → sign into **`103316335919`** (`SHARD_2`)
   - `D:\Downloads\aws.exe login --profile gtst-account3` → sign into **`927725693671`** (`SHARD_3`)
   - `D:\Downloads\aws.exe login --profile gtst-account4` → sign into **`440783445214`** (`SHARD_4`)
   *(Use separate browser containers/profiles or sign out between accounts so the correct account is linked to each CLI profile.)*
2. **Option 2 (Long-Term Best Practice — Read-Only Cross-Account Roles)**: Log into Account 1 (`438172062455`) via `aws login`, then have Accounts `103316335919`, `927725693671`, and `440783445214` grant least-privilege cross-account `sts:AssumeRole` trust so a single Account 1 login manages all four accounts seamlessly.

---

## PHASE 2 — Live Verification Readiness (Awaiting Explicit Browser Auth Approval)

Once you approve running `aws login` through your browser, Phase 2 executes read-only checks strictly against:
- `SHARD_1` + Coordinator → Account **`438172062455`** (`3101-ec2-2` / `i-02e0571586d01db62`, `gtst-account2-db`)
- `SHARD_2` → Account **`103316335919`** (`Ranjith-ec2-4` / `i-0943d348b7615dea7`, `gtstexam-4`)
- `SHARD_3` → Account **`927725693671`** (`234M5A3107-ec2-1` / `i-0f48fa955c927be9a`, `gtst-account1-db`)
- `SHARD_4` → Account **`440783445214`** (`Ranjith-Kumar-Vadla-ec2-3` / `i-057fd769593ce0c08`, `gtstexam-3`)

Every account will be verified with `sts get-caller-identity`, followed by [`docs/aws-inspection/READONLY_INSPECT_ALL_ACCOUNTS.ps1`](./READONLY_INSPECT_ALL_ACCOUNTS.ps1) inspecting EC2, RDS, VPC, subnets, SGs, route tables, NACLs, DynamoDB, SQS, DLQs, Lambda, IAM, and CloudWatch.

---

## PHASE 3 — Repository Deployment Readiness Audit (Real Gaps Found)

| Area | File(s) Inspected | Current Status | Blocking Issue / Discrepancy Found |
|---|---|---|---|
| **Account ID Inventory** | [`shardConfig.js`](../../backend/src/sharding/shardConfig.js), [`cloudformation-multishard-core.yaml`](../../deploy/aws/cloudformation-multishard-core.yaml), [`deploy/env/*.env.example`](../../deploy/env/central-api.env.example), [`deploy/iam/*.json`](../../deploy/iam/central-dynamodb-sqs-cloudwatch-policy.json) | **NEEDS UPDATE** | Still contains old IDs `381183037687` / `188820299413` and `<ACCOUNT_3_*>`/`<ACCOUNT_4_*>` placeholders instead of confirmed **`438172062455`**, **`103316335919`**, **`927725693671`**, **`440783445214`**, and old `vpc-0a8886891978fc1cd` typo (`vpc-0a888689197f8c1cd`). |
| **CloudFormation Template** | [`deploy/aws/cloudformation-multishard-core.yaml`](../../deploy/aws/cloudformation-multishard-core.yaml) | **INCOMPLETE** | 1) Missing `Shard3SqsWorkerRole` (`927725693671`) & `Shard4SqsWorkerRole` (`440783445214`) + `Shard3DlqAlarm` / `Shard4DlqAlarm`.<br>2) `AnswerJournalStreamRouterLambda` contains inline placeholder `ZipFile` stub instead of packaged `infra/lambda/answerJournalStreamRouter.js`. |
| **Lambda Packaging** | [`infra/lambda/answerJournalStreamRouter.js`](../../infra/lambda/answerJournalStreamRouter.js), [`infra/lambda/package.json`](../../infra/lambda/package.json) | **READY TO ZIP** | Valid CommonJS Lambda handler routing `EVENT` records to `gtst-shard{1..4}-sync.fifo`; needs deployment zip uploaded to Account `438172062455` S3 artifact bucket or inline/SAM package. |
| **DynamoDB & 4 SQS FIFO + DLQs** | [`answerJournalService.js`](../../backend/src/sharding/answerJournalService.js), [`studentAllocationRegistry.js`](../../backend/src/sharding/studentAllocationRegistry.js) | **ALIGNED** | Matches 4 isolated queues (`gtst-shard{1..4}-sync.fifo`) + 4 DLQs, `GTST_Student_Allocation`, and `GTST_Answer_Journal` (`TransactWriteItems`). Leave `ANSWER_SYNC_SQS_URL` unset in prod `.env`. |
| **Co-Resident PM2 Env Loading** | [`backend/src/server.js#L3`](../../backend/src/server.js#L3), [`ecosystem.coordinator-shard1.config.cjs`](../../deploy/pm2/ecosystem.coordinator-shard1.config.cjs) | **CRITICAL CODE BUG FOUND** | `ecosystem.coordinator-shard1.config.cjs` sets `ENV_FILE_PATH=/srv/gtst/config/coordinator.env` & `shard1.env`, and `shardAnswerSyncWorker.js` honors `ENV_FILE_PATH`, **but `backend/src/server.js:3` calls `require("dotenv").config({ quiet: true })` ignoring `ENV_FILE_PATH`**! Both coordinator & shard-1 processes would read the same `.env` until `server.js` honors `process.env.ENV_FILE_PATH`. |
| **Secrets Manager Integration** | `backend/src/**/*` scan | **NOT IN RUNTIME** | Runtime Node.js code reads environment variables only (`awsSigV4Client.js` has DynamoDB/SQS/CloudWatch/STS, no Secrets Manager fetch). Provisioning must sync Secrets Manager -> `chmod 600` env files OR add startup fetch before deploy. |
| **IAM Roles on EC2s** | All 4 Console EC2 summaries | **UNATTACHED** | All 4 EC2s currently have `IAM role: –` with `IMDSv2: Required`. Instance profiles must be attached in Phase 4 before IMDSv2 IAM calls work. |
| **RDS Connectivity & Grants** | [`backend/sql/031_multishard_allocation_and_answer_versioning.sql`](../../backend/sql/031_multishard_allocation_and_answer_versioning.sql), [`backend/sql/rds_app_role.sql`](../../backend/sql/rds_app_role.sql) | **REVIEW NEEDED** | EC2↔RDS VPC SG pairs (`ec2-rds-1`→`rds-ec2-1`) are already wired. Must grant `gtst_app_user` `EXECUTE` on `save_versioned_exam_answer` and DML on Migration `031` tables during migration, and rotate the shared RDS password independently per account. |
| **Public IPs & TLS Domains** | All 4 Console EC2 summaries | **DYNAMIC IPs** | `Elastic IP: –` on all 4 EC2s (`32.236.174.143`, `3.26.232.65`, `13.211.233.123`, `3.107.223.132`). Public HTTPS domains + TLS certs (Nginx/Certbot) and Elastic IPs (optional to keep IPs static across restarts) must be confirmed before prod URLs lock. |
| **Rollback Plan** | [`docs/GTST_ROLLBACK_GUIDE.md`](../GTST_ROLLBACK_GUIDE.md), `031_*_rollback.sql` | **READY** | Verified tested locally (`VITE_MULTI_SHARD_ENABLED=false` instant toggle + additive migration rollback). |

---

## Exact Approvals Needed Next
1. **Approve Phase 2 Browser Authentication (`aws login`)**: Confirm I may initialize `gtst-account1`..`gtst-account4` in `~/.aws/config` (`ap-southeast-2`, `json`) and launch `D:\Downloads\aws.exe login --profile gtst-account1..4` so you can authenticate all four console accounts (`438172062455`, `103316335919`, `927725693671`, `440783445214`) in your browser and allow read-only `sts` + Phase 2 infrastructure inspection.
2. **Confirm Account & Code Fixes Prior to Deployment**: After Phase 2 read-only inspection completes, approve updating the repo config/CloudFormation/PM2 env-loader (`server.js` honoring `ENV_FILE_PATH`, `438172062455`/`103316335919`/`927725693671`/`440783445214`, `Shard3/4` roles & alarms) before any deployment step.
