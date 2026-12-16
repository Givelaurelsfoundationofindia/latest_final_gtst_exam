# GTST Sanitized Four-Account Console Inventory Snapshot (`ap-southeast-2`)

> **Security Note**: Strictly sanitized metadata only. **No RDS passwords, access keys, session tokens, or private keys appear in this file.**  
> Notice: Re-used or chat-shared RDS master passwords MUST be rotated independently in AWS Secrets Manager / RDS Console before production cutover, and application queries should use scoped `gtst_app_user` (`backend/sql/rds_app_role.sql`).

---

## 1. Verified Four-Account EC2 & RDS Inventory (From Operator AWS Console Pages)

| Owner AWS Account ID | Console Subdomain | EC2 Name / ID / IPs (Dynamic) | RDS Identifier / Class / AZ | RDS Private Endpoint (`:5432`) | DB Name / Master User | VPC ID | EC2↔RDS SG Pair | Extra RDS SG Inbound Rule |
|---|---|---|---|---|---|---|---|---|
| **`927725693671`** | `927725693671-xooh2we7` | `234M5A3107-ec2-1` (`i-0f48fa955c927be9a`)<br>Pub: `13.211.233.123`<br>Priv: `172.31.47.253` | `gtst-account1-db` (`db.t4g.micro`, `ap-southeast-2b`, Public: `No`, CA: `rds-ca-rsa2048-g1`) | `gtst-account1-db.cpss0ysi2gj5.ap-southeast-2.rds.amazonaws.com` | `postgres` / `gtstadmin` | `vpc-0a888689197f8c1cd` | EC2 `ec2-rds-1` (`sg-0d4d13f51bacaea9a`) → RDS `rds-ec2-1` (`sg-0bd58323d2b3ad0db`) | `gtst-account1-rds-sg` (`sg-0fbaf4e82f8c09ee6`): `157.50.125.36/32` |
| **`438172062455`** | `438172062455-jffcwink` | `3101-ec2-2` (`i-02e0571586d01db62`)<br>Pub: `32.236.174.143`<br>Priv: `172.31.47.246` | `gtst-account2-db` (`db.t4g.micro`, `ap-southeast-2b`, Public: `No`, CA: `rds-ca-rsa2048-g1`) | `gtst-account2-db.cpsem24gyhxz.ap-southeast-2.rds.amazonaws.com` | `postgres` / `gtstadmin` | `vpc-0bc42038f3379cba3` | EC2 `ec2-rds-1` (`sg-0db7f316a34ef39f2`) → RDS `rds-ec2-1` (`sg-0492fbddedfdf9f51`) | `gtst_exam` (`sg-03c0ca90bf1b55a80`): `157.50.125.36/32` |
| **`440783445214`** | `440783445214-grsfr3uj` | `Ranjith-Kumar-Vadla-ec2-3` (`i-057fd769593ce0c08`)<br>Pub: `3.107.223.132`<br>Priv: `172.31.42.222` | `gtstexam-3` (`db.t4g.micro`, `ap-southeast-2b`, Public: `No`, CA: `rds-ca-rsa2048-g1`) | `gtstexam-3.c9uk62k0i93w.ap-southeast-2.rds.amazonaws.com` | `postgres` / **`postgres`** | `vpc-0bf6f60516c74ddff` | EC2 `ec2-rds-1` (`sg-00702bb77103b3b58`) → RDS `rds-ec2-1` (`sg-01e9531c7e69cf1cc`) | `gtstexam-3` (`sg-0091984847a238ab2`): `157.50.122.160/32` |
| **`103316335919`** | `103316335919-fmjqlp6v` | `Ranjith-ec2-4` (`i-0943d348b7615dea7`)<br>Pub: `3.26.232.65`<br>Priv: `172.31.47.40` | `gtstexam-4` (`db.t4g.micro`, `ap-southeast-2b`, Public: `No`, CA: `rds-ca-rsa2048-g1`) | `gtstexam-4.cxaqk0qok7yu.ap-southeast-2.rds.amazonaws.com` | `postgres` / `gtstadmin` | `vpc-0a7298acb600171f2` | EC2 `ec2-rds-1` (`sg-09f3c0c7f35fc417b`) → RDS `rds-ec2-1` (`sg-02b86a4c8999d880d`) | `gtstexam-4` (`sg-0ac69154a4b184548`): `157.50.120.227/32` |

---

## 2. Subnets Observed Per Account
- **`927725693671`**: EC2 subnet `subnet-0472e8b4c886a5a02`; RDS subnet group (`rds-ec2-db-subnet-group-1`): `subnet-0393c92a96125cf45`, `subnet-04187e2da64d0cf77`, `subnet-00de07ff6724c0975`
- **`438172062455`**: EC2 subnet `subnet-0f76bb71d7db2af2f`; RDS subnet group (`rds-ec2-db-subnet-group-1`): `subnet-01f37d4ca9f97619a`, `subnet-0169919f9dbfa1b92`, `subnet-0da97b142de1e929e`
- **`440783445214`**: EC2 subnet `subnet-00aeb91816eb25bca`; RDS subnet group (`rds-ec2-db-subnet-group-1`): `subnet-028f3c709404acc02`, `subnet-07655f53296630e9e`, `subnet-0ac4c2ec92b26c88b`
- **`103316335919`**: EC2 subnet `subnet-0713982eb76a3fcb9`; RDS subnet group (`rds-ec2-db-subnet-group-1`): `subnet-0af63a7b335ddec08`, `subnet-05c615c519c0c2a6d`, `subnet-05f6a957a56b5eedf`

---

## 3. Verified Architectural & Security Findings
1. **Option A Confirmed**: All 4 EC2 private IPs (`172.31.47.253`, `172.31.47.246`, `172.31.42.222`, `172.31.47.40`) share `172.31.0.0/16`; all 4 RDS instances have `Publicly accessible: No`. Option A HTTPS coordinator-to-shard networking is validated.
2. **Same-Account EC2↔RDS Wiring Already Exists**: AWS RDS "Connected compute resources" already linked `ec2-rds-1` ↔ `rds-ec2-1` on all four accounts.
3. **IAM Roles Currently Unattached**: Every EC2 shows `IAM role: –` and `IMDSv2: Required`; every RDS shows `Current IAM roles: (0)`.
4. **Dynamic Public IPs**: All 4 EC2s use auto-assigned public IPs (`Elastic IP: –`) — attach Elastic IPs or update DNS carefully if instances stop/start.
5. **Master User Difference**: **`440783445214`** (`gtstexam-3`) uses master user **`postgres`** (others use `gtstadmin`).
6. **Master Password Hygiene**: Rotate shared RDS master passwords independently across all 4 accounts before cutover (`Secrets Manager`).

---

## 4. Remaining Read-Only Items Pending Live Account Auth (`AWS CLI` or `CloudShell`)
- Exact `SHARD_1..4` assignment mapping across Account IDs `438172062455`, `103316335919`, `927725693671`, `440783445214`.
- Confirming whether IAM Identity Center (`gtst-sso`) exists vs standalone CloudShell/CLI inspection.
- Inspecting remaining live state in `ap-southeast-2`:
  - EC2 Security Group inbound rules (`80`, `443`, `22`), VPC Route Tables & NACLs, RDS PostgreSQL minor/major engine versions & backup retention windows, and checking whether any DynamoDB / SQS / Lambda / CloudWatch alarms already exist.
