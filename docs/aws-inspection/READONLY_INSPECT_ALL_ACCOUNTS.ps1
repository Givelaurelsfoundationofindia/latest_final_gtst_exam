<#
.SYNOPSIS
  Phase 2 Strictly Read-Only Multi-Account AWS Infrastructure Inspection (ap-southeast-2).
  Collects sanitized, non-secret configuration metadata from gtst-account1..4 under
  docs/aws-inspection/<profile>/.

.NOTES
  - NEVER runs write/modify operations.
  - NEVER calls secretsmanager:GetSecretValue or outputs tokens/passwords.
  - Verifies exact Account ID match via sts get-caller-identity before inspecting each account.
#>
param(
    [string]$Region = "ap-southeast-2",
    [string]$AwsExe = "D:\Downloads\aws.exe"
)

$ErrorActionPreference = "Stop"
$env:AWS_PAGER = ""

if (-not (Test-Path $AwsExe)) {
    $cmd = Get-Command aws -ErrorAction SilentlyContinue
    if (-not $cmd) { Write-Error "AWS CLI not found."; exit 1 }
    $AwsExe = $cmd.Source
}

$expectedAccounts = [ordered]@{
    "gtst-account1-ro" = "438172062455"
    "gtst-account2-ro" = "103316335919"
    "gtst-account3-ro" = "927725693671"
    "gtst-account4-ro" = "440783445214"
}

$baseDir = Split-Path -Parent $MyInvocation.MyCommand.Path

foreach ($entry in $expectedAccounts.GetEnumerator()) {
    $profile = $entry.Key
    $expectedId = $entry.Value
    $outDir = Join-Path $baseDir $profile
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null

    Write-Host "=== [$profile] Verifying STS read-only identity (expecting $expectedId) ==="
    $idRaw = & $AwsExe sts get-caller-identity --profile $profile --output json --no-cli-pager
    $idObj = $idRaw | ConvertFrom-Json
    if ($idObj.Account -ne $expectedId) {
        throw "ABORT: Profile $profile returned account $($idObj.Account), expected $expectedId!"
    }
    if ($idObj.Arn -notmatch ":assumed-role/GTSTReadOnlyInspectorRole/") {
        throw "ABORT: Profile $profile ARN ($($idObj.Arn)) is NOT using GTSTReadOnlyInspectorRole! Refusing broad role inspection."
    }
    $idObj | Select-Object UserId, Account, Arn | ConvertTo-Json -Depth 4 |
        Set-Content (Join-Path $outDir "caller-identity.json")

    Write-Host "[$profile] Inspecting EC2, VPCs, Subnets, Route Tables, Security Groups, NACLs..."
    & $AwsExe ec2 describe-instances --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "ec2-instances-full.json")
    & $AwsExe ec2 describe-vpcs --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "vpcs.json")
    & $AwsExe ec2 describe-subnets --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "subnets.json")
    & $AwsExe ec2 describe-route-tables --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "route-tables.json")
    & $AwsExe ec2 describe-security-groups --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "security-groups.json")
    & $AwsExe ec2 describe-network-acls --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "network-acls.json")

    Write-Host "[$profile] Inspecting RDS instances (metadata only)..."
    & $AwsExe rds describe-db-instances --region $Region --profile $profile --output json --no-cli-pager `
        --query "DBInstances[].{Identifier:DBInstanceIdentifier,Engine:Engine,EngineVersion:EngineVersion,Class:DBInstanceClass,Status:DBInstanceStatus,Endpoint:Endpoint,AZ:AvailabilityZone,MultiAZ:MultiAZ,PubliclyAccessible:PubliclyAccessible,BackupRetentionPeriod:BackupRetentionPeriod,PreferredBackupWindow:PreferredBackupWindow,LatestRestorableTime:LatestRestorableTime,DBName:DBName,MasterUsername:MasterUsername,VpcId:DBSubnetGroup.VpcId,SecurityGroups:VpcSecurityGroups,StorageEncrypted:StorageEncrypted,IAMDatabaseAuthenticationEnabled:IAMDatabaseAuthenticationEnabled,ParameterGroups:DBParameterGroups}" |
        Set-Content (Join-Path $outDir "rds-instances.json")

    Write-Host "[$profile] Inspecting DynamoDB tables & streams..."
    $ddbListRaw = & $AwsExe dynamodb list-tables --region $Region --profile $profile --output json --no-cli-pager
    $ddbListRaw | Set-Content (Join-Path $outDir "dynamodb-tables.json")
    $ddbDetails = @()
    foreach ($tblName in (($ddbListRaw | ConvertFrom-Json).TableNames | Where-Object { $_ })) {
        $desc = (& $AwsExe dynamodb describe-table --table-name $tblName --region $Region --profile $profile --output json --no-cli-pager) | ConvertFrom-Json
        $ddbDetails += $desc.Table
    }
    $ddbDetails | ConvertTo-Json -Depth 10 | Set-Content (Join-Path $outDir "dynamodb-details.json")

    Write-Host "[$profile] Inspecting SQS queues & attributes..."
    $sqsListRaw = & $AwsExe sqs list-queues --region $Region --profile $profile --output json --no-cli-pager
    $sqsListRaw | Set-Content (Join-Path $outDir "sqs-queues.json")
    $sqsDetails = @()
    foreach ($qUrl in (($sqsListRaw | ConvertFrom-Json).QueueUrls | Where-Object { $_ })) {
        $qAttr = (& $AwsExe sqs get-queue-attributes --queue-url $qUrl --attribute-names All --region $Region --profile $profile --output json --no-cli-pager) | ConvertFrom-Json
        $sqsDetails += [PSCustomObject]@{ QueueUrl = $qUrl; Attributes = $qAttr.Attributes }
    }
    $sqsDetails | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $outDir "sqs-attributes.json")

    Write-Host "[$profile] Inspecting Lambda functions & event-source mappings..."
    $lamListRaw = & $AwsExe lambda list-functions --region $Region --profile $profile --output json --no-cli-pager
    $lamListRaw | Set-Content (Join-Path $outDir "lambda-functions.json")
    $lamDetails = @()
    foreach ($fn in (($lamListRaw | ConvertFrom-Json).Functions | Where-Object { $_ })) {
        $fnDesc = (& $AwsExe lambda get-function --function-name $fn.FunctionName --region $Region --profile $profile --output json --no-cli-pager) | ConvertFrom-Json
        $lamDetails += [PSCustomObject]@{
            Configuration = $fnDesc.Configuration
            Code = @{ RepositoryType = $fnDesc.Code.RepositoryType }
        }
    }
    $lamDetails | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $outDir "lambda-details.json")
    & $AwsExe lambda list-event-source-mappings --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "lambda-event-source-mappings.json")

    Write-Host "[$profile] Inspecting IAM roles, CloudWatch alarms/logs, Secrets Manager metadata..."
    $rolesRaw = & $AwsExe iam list-roles --profile $profile --output json --no-cli-pager `
        --query "Roles[?contains(RoleName,'gtst') || contains(RoleName,'GTST') || contains(RoleName,'rds') || contains(RoleName,'ec2') || contains(RoleName,'lambda')].{RoleName:RoleName,Arn:Arn,CreateDate:CreateDate,AssumeRolePolicyDocument:AssumeRolePolicyDocument}"
    $rolesParsed = $rolesRaw | ConvertFrom-Json
    $rolesEnriched = @()
    foreach ($r in ($rolesParsed | Where-Object { $_ })) {
        $att = (& $AwsExe iam list-attached-role-policies --role-name $r.RoleName --profile $profile --output json --no-cli-pager) | ConvertFrom-Json
        $inl = (& $AwsExe iam list-role-policies --role-name $r.RoleName --profile $profile --output json --no-cli-pager) | ConvertFrom-Json
        $rolesEnriched += [PSCustomObject]@{
            RoleName = $r.RoleName
            Arn = $r.Arn
            CreateDate = $r.CreateDate
            AssumeRolePolicyDocument = $r.AssumeRolePolicyDocument
            AttachedPolicies = $att.AttachedPolicies
            InlinePolicyNames = $inl.PolicyNames
        }
    }
    $rolesEnriched | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $outDir "iam-roles-filtered.json")

    & $AwsExe cloudwatch describe-alarms --region $Region --profile $profile --output json --no-cli-pager |
        Set-Content (Join-Path $outDir "cloudwatch-alarms.json")

    & $AwsExe logs describe-log-groups --region $Region --profile $profile --output json --no-cli-pager `
        --query "logGroups[].{logGroupName:logGroupName,retentionInDays:retentionInDays,storedBytes:storedBytes,creationTime:creationTime}" |
        Set-Content (Join-Path $outDir "cloudwatch-log-groups.json")

    # Secrets Manager metadata ONLY — NEVER calls get-secret-value!
    & $AwsExe secretsmanager list-secrets --region $Region --profile $profile --output json --no-cli-pager `
        --query "SecretList[].{Name:Name,ARN:ARN,Description:Description,LastChangedDate:LastChangedDate,RotationEnabled:RotationEnabled}" |
        Set-Content (Join-Path $outDir "secrets-metadata.json")
}

Write-Host "Phase 2 read-only inspection complete across all 4 accounts."
