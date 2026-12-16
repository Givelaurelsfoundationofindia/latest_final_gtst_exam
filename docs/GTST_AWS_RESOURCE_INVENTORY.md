# GTST AWS Resource Inventory (`ap-southeast-2`, Sydney)

> **Policy**: No resource IDs, IPs, endpoints, usernames, or passwords have been guessed or fabricated. Unconfirmed fields use explicit placeholders to be supplied cleanly at deployment time.

## 1. Confirmed vs. Placeholder Compute & Database Inventory

| Internal ID | Account Role | AWS Account ID | Region | EC2 Name / ID / IPs / Type | RDS Identifier / Class / AZ / DB / User / Public | VPC ID | Source Status |
|---|---|---|---|---|---|---|---|
| **`SHARD_1`** | **Central Coordinator + Shard 1** | `381183037687` | `ap-southeast-2` | `3101-ec2-2` (`i-02e0571586d01db62`), Private `172.31.47.246`, `m7i-flex.large` | `gtst-account2-db` (`db.t4g.micro`, `ap-southeast-2b`, DB: `postgres`, User: `gtstadmin`, Port: `5432`, Public: `No`) | `vpc-0bc42038f3379cba3` | **Confirmed from user console screenshots** |
| **`SHARD_2`** | **Shard 2** | `188820299413` | `ap-southeast-2` | `Ranjith-ec2-4` (`i-0943d348b7615dea7`), Public `3.26.232.65`, Private `172.31.47.40`, `m7i-flex.large` | `gtstexam-4` (`db.t4g.micro`, `ap-southeast-2b`, DB: `postgres`, User: `gtstadmin`, Port: `5432`, Public: `No`) | `vpc-0a7298acb600171f2` | **Confirmed from user console screenshots** |
| **`SHARD_3`** | **Shard 3** | `<ACCOUNT_3_AWS_ID>` | `ap-southeast-2` | `<ACCOUNT_3_EC2_NAME>` (`<ACCOUNT_3_EC2_INSTANCE_ID>`) | `<ACCOUNT_3_RDS_IDENTIFIER>` (DB: `<SHARD_3_RDS_DATABASE_NAME>`, User: `<SHARD_3_RDS_USERNAME>`, Port: `5432`, Public: `No`) | `<ACCOUNT_3_VPC_ID>` | **Placeholder — Supply from Account 3 Console** |
| **`SHARD_4`** | **Shard 4** | `<ACCOUNT_4_AWS_ID>` | `ap-southeast-2` | `<ACCOUNT_4_EC2_NAME>` (`<ACCOUNT_4_EC2_INSTANCE_ID>`) | `<ACCOUNT_4_RDS_IDENTIFIER>` (DB: `<SHARD_4_RDS_DATABASE_NAME>`, User: `<SHARD_4_RDS_USERNAME>`, Port: `5432`, Public: `No`) | `<ACCOUNT_4_VPC_ID>` | **Placeholder — Supply from Account 4 Console** |

*(Note: [`docs/ec2-deployment-guide.md`](./ec2-deployment-guide.md) describes an older single-node deployment `i-0166ad5ddfd2426d9` (`GTST+-Mock-2`) in `ap-south-1` and is unrelated to the 4-account `ap-southeast-2` cluster.)*

## 2. Central Coordination AWS Services (Account `381183037687`, `ap-southeast-2`)
Defined in [`deploy/aws/cloudformation-multishard-core.yaml`](../deploy/aws/cloudformation-multishard-core.yaml):
- **DynamoDB Table A**: `GTST_Student_Allocation` (`PK: student_id`, `SK: exam_id`, GSI `session_id-index`, `PAY_PER_REQUEST`, PITR + SSE enabled)
- **DynamoDB Table B**: `GTST_Answer_Journal` (`PK: session_id`, `SK: event_key`, Stream `NEW_AND_OLD_IMAGES`, `PAY_PER_REQUEST`, PITR + SSE enabled)
- **AWS Lambda**: `GTSTAnswerJournalStreamRouter` ([`infra/lambda/answerJournalStreamRouter.js`](../infra/lambda/answerJournalStreamRouter.js)) triggered by `GTST_Answer_Journal` stream (`INSERT` + `record_kind = EVENT`)
- **SQS FIFO Queues & DLQs (14-day retention, redrive `maxReceiveCount=5`)**:
  - `gtst-shard1-sync.fifo` / `gtst-shard1-dlq.fifo`
  - `gtst-shard2-sync.fifo` / `gtst-shard2-dlq.fifo`
  - `gtst-shard3-sync.fifo` / `gtst-shard3-dlq.fifo`
  - `gtst-shard4-sync.fifo` / `gtst-shard4-dlq.fifo`
- **Cross-Account Consumer IAM Role**: `arn:aws:iam::381183037687:role/gtst-shard2-sqs-worker-role` (+ matching roles for Shards 3 & 4 once account IDs are supplied).

## 3. Values Required From Operator Prior to Live Deployment
1. Confirmed AWS Account IDs, EC2 IDs/IPs, VPC IDs, and RDS Identifiers/Master Usernames for **`SHARD_3`** and **`SHARD_4`**.
2. Exact private RDS endpoints (`<RDS_HOST>`) for all 4 RDS instances.
3. Public HTTPS domain names for Coordinator (`SHARD_1` EC2), `SHARD_2` (`3.26.232.65`), `SHARD_3`, and `SHARD_4`.
4. AWS Secrets Manager ARNs / secrets for `STUDENT_JWT_SECRET`, `ADMIN_JWT_SECRET`, `GTST_INTERNAL_SHARD_SECRET`, `RDS_PASSWORD`, and `REGISTRATION_SUPABASE_SERVICE_ROLE_KEY`.
