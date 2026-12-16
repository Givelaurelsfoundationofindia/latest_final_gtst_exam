/**
 * Zero-dependency AWS Signature Version 4 HTTPS Client for DynamoDB, SQS, and CloudWatch.
 *
 * Resolves credentials strictly from environment variables (AWS_ACCESS_KEY_ID /
 * AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN) or EC2 IMDSv2 IAM Instance Profile
 * (169.254.169.254) — never hardcoded secrets, and never logs credentials/tokens.
 */
const crypto = require("node:crypto");

const IMDS_ORIGIN = "http://169.254.169.254";
let cachedImdsCreds = null;

function sha256Hex(data) {
    return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

function hmacSha256(key, data) {
    return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(date = new Date()) {
    const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
    return {
        amzDate: iso,
        dateStamp: iso.slice(0, 8)
    };
}

const assumedRoleCache = new Map();

async function resolveBaseAwsCredentials(env = process.env) {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
        return {
            accessKeyId: env.AWS_ACCESS_KEY_ID,
            secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
            sessionToken: env.AWS_SESSION_TOKEN || null
        };
    }

    if (cachedImdsCreds && cachedImdsCreds.expiresAt - Date.now() > 60_000) {
        return cachedImdsCreds;
    }

    if (env.NODE_ENV === "test" && env.AWS_IMDS_ENABLED !== "true") {
        throw new Error("AWS credentials not configured (set IAM Role or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)");
    }

    // EC2 IMDSv2 temporary role credentials
    const tokenRes = await fetch(`${IMDS_ORIGIN}/latest/api/token`, {
        method: "PUT",
        headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
        signal: AbortSignal.timeout(1500)
    });
    if (!tokenRes.ok) {
        throw new Error("Unable to obtain EC2 IMDSv2 token for IAM role credentials");
    }
    const imdsToken = await tokenRes.text();

    const roleListRes = await fetch(`${IMDS_ORIGIN}/latest/meta-data/iam/security-credentials/`, {
        headers: { "X-aws-ec2-metadata-token": imdsToken },
        signal: AbortSignal.timeout(1500)
    });
    if (!roleListRes.ok) {
        throw new Error("No IAM Instance Profile attached to EC2 instance");
    }
    const roleName = (await roleListRes.text()).trim().split(/\r?\n/)[0];
    if (!roleName) {
        throw new Error("Empty IAM role name from EC2 IMDSv2");
    }

    const credRes = await fetch(
        `${IMDS_ORIGIN}/latest/meta-data/iam/security-credentials/${encodeURIComponent(roleName)}`,
        {
            headers: { "X-aws-ec2-metadata-token": imdsToken },
            signal: AbortSignal.timeout(1500)
        }
    );
    if (!credRes.ok) {
        throw new Error("Unable to read IAM role credentials from IMDSv2");
    }
    const body = await credRes.json();
    cachedImdsCreds = {
        accessKeyId: body.AccessKeyId,
        secretAccessKey: body.SecretAccessKey,
        sessionToken: body.Token || null,
        expiresAt: Date.parse(body.Expiration) || Date.now() + 300_000
    };
    return cachedImdsCreds;
}

async function resolveAssumedRoleCredentials(roleArn, { externalId = null, region = "ap-southeast-2", sessionName = "gtst-shard-worker", env = process.env } = {}) {
    const cacheKey = `${roleArn}::${externalId || ""}`;
    const cached = assumedRoleCache.get(cacheKey);
    if (cached && cached.expiresAt - Date.now() > 60_000) {
        return cached;
    }

    const baseCreds = await resolveBaseAwsCredentials(env);
    const params = new URLSearchParams({
        Action: "AssumeRole",
        Version: "2011-06-15",
        RoleArn: roleArn,
        RoleSessionName: sessionName,
        DurationSeconds: "3600"
    });
    if (externalId) params.set("ExternalId", externalId);

    const bodyStr = params.toString();
    const urlObj = new URL(env.STS_ENDPOINT || `https://sts.${region}.amazonaws.com/`);
    const { amzDate, dateStamp } = formatAmzDate();
    const payloadHash = sha256Hex(bodyStr);

    const canonicalHeadersMap = {
        "content-type": "application/x-www-form-urlencoded",
        host: urlObj.host,
        "x-amz-date": amzDate
    };
    if (baseCreds.sessionToken) canonicalHeadersMap["x-amz-security-token"] = baseCreds.sessionToken;

    const sortedKeys = Object.keys(canonicalHeadersMap).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${canonicalHeadersMap[k]}\n`).join("");
    const signedHeaders = sortedKeys.join(";");
    const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const credentialScope = `${dateStamp}/${region}/sts/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n");

    const kDate = hmacSha256(`AWS4${baseCreds.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, "sts");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    const res = await fetch(urlObj.toString(), {
        method: "POST",
        headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Amz-Date": amzDate,
            ...(baseCreds.sessionToken ? { "X-Amz-Security-Token": baseCreds.sessionToken } : {}),
            Authorization: `AWS4-HMAC-SHA256 Credential=${baseCreds.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
        },
        body: bodyStr,
        signal: AbortSignal.timeout(4000)
    });
    const parsed = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(parsed?.Error?.Message || `STS AssumeRole failed (${res.status})`);
    }
    const creds = parsed?.AssumeRoleResponse?.AssumeRoleResult?.Credentials;
    if (!creds?.AccessKeyId || !creds?.SecretAccessKey) {
        throw new Error("Malformed STS AssumeRole response");
    }
    const entry = {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.SessionToken || null,
        expiresAt: Number(creds.Expiration) ? Number(creds.Expiration) * 1000 : Date.now() + 3000_000
    };
    assumedRoleCache.set(cacheKey, entry);
    return entry;
}

async function resolveAwsCredentials(env = process.env, options = {}) {
    if (options.assumeRoleArn) {
        return await resolveAssumedRoleCredentials(options.assumeRoleArn, {
            externalId: options.externalId || env.SHARD_SQS_EXTERNAL_ID || null,
            region: options.region || env.AWS_REGION || "ap-southeast-2",
            sessionName: options.sessionName || `gtst-${env.SHARD_ID || "shard"}-worker`,
            env
        });
    }
    return await resolveBaseAwsCredentials(env);
}

async function signedAwsJsonRpc({
    service,
    region = process.env.AWS_REGION || "ap-southeast-2",
    endpoint,
    target,
    contentType = "application/x-amz-json-1.0",
    payload,
    timeoutMs = 4000,
    env = process.env,
    assumeRoleArn = null,
    externalId = null
}) {
    const creds = await resolveAwsCredentials(env, { assumeRoleArn, externalId, region });
    const urlObj = new URL(endpoint || `https://${service}.${region}.amazonaws.com/`);
    const bodyStr = JSON.stringify(payload ?? {});
    const { amzDate, dateStamp } = formatAmzDate();
    const payloadHash = sha256Hex(bodyStr);

    const canonicalHeadersMap = {
        "content-type": contentType,
        host: urlObj.host,
        "x-amz-date": amzDate,
        "x-amz-target": target
    };
    if (creds.sessionToken) {
        canonicalHeadersMap["x-amz-security-token"] = creds.sessionToken;
    }

    const sortedHeaderKeys = Object.keys(canonicalHeadersMap).sort();
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${canonicalHeadersMap[k]}\n`).join("");
    const signedHeaders = sortedHeaderKeys.join(";");

    const canonicalRequest = [
        "POST",
        urlObj.pathname || "/",
        urlObj.search ? urlObj.search.slice(1) : "",
        canonicalHeaders,
        signedHeaders,
        payloadHash
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credentialScope,
        sha256Hex(canonicalRequest)
    ].join("\n");

    const kDate = hmacSha256(`AWS4${creds.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, service);
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

    const authHeader =
        `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${credentialScope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const reqHeaders = {
        "Content-Type": contentType,
        "X-Amz-Date": amzDate,
        "X-Amz-Target": target,
        Authorization: authHeader
    };
    if (creds.sessionToken) {
        reqHeaders["X-Amz-Security-Token"] = creds.sessionToken;
    }

    const res = await fetch(urlObj.toString(), {
        method: "POST",
        headers: reqHeaders,
        body: bodyStr,
        signal: AbortSignal.timeout(timeoutMs)
    });

    const text = await res.text();
    let parsed = {};
    try {
        parsed = text ? JSON.parse(text) : {};
    } catch {
        parsed = { message: text };
    }

    if (!res.ok) {
        const rawType = String(parsed.__type || parsed.code || "AwsError");
        const shortCode = rawType.includes("#") ? rawType.split("#").pop() : rawType;
        const err = new Error(parsed.message || parsed.Message || `AWS ${service} error (${res.status})`);
        err.code = shortCode;
        err.status = res.status;
        throw err;
    }

    return parsed;
}

// DynamoDB AttributeValue marshalling helpers
function toAttr(value) {
    if (value === null || value === undefined) return { NULL: true };
    if (typeof value === "boolean") return { BOOL: value };
    if (typeof value === "number") return { N: String(value) };
    if (typeof value === "string") return { S: value };
    if (Array.isArray(value)) return { L: value.map(toAttr) };
    if (typeof value === "object") {
        const m = {};
        for (const [k, v] of Object.entries(value)) {
            if (v !== undefined) m[k] = toAttr(v);
        }
        return { M: m };
    }
    return { S: String(value) };
}

function fromAttr(attr) {
    if (!attr || typeof attr !== "object") return null;
    if ("NULL" in attr) return null;
    if ("BOOL" in attr) return Boolean(attr.BOOL);
    if ("N" in attr) return Number(attr.N);
    if ("S" in attr) return attr.S;
    if ("L" in attr) return Array.isArray(attr.L) ? attr.L.map(fromAttr) : [];
    if ("M" in attr) return fromItem(attr.M);
    return null;
}

function toItem(obj = {}) {
    const item = {};
    for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) item[k] = toAttr(v);
    }
    return item;
}

function fromItem(item) {
    if (!item || typeof item !== "object") return null;
    const out = {};
    for (const [k, v] of Object.entries(item)) {
        out[k] = fromAttr(v);
    }
    return out;
}

function createDynamoDbRpcClient(options = {}) {
    const env = options.env || process.env;
    const region = options.region || env.AWS_REGION || "ap-southeast-2";
    const endpoint = options.endpoint || env.DYNAMODB_ENDPOINT || null;

    return {
        region,
        async call(operation, payload) {
            return await signedAwsJsonRpc({
                service: "dynamodb",
                region,
                endpoint,
                target: `DynamoDB_20120810.${operation}`,
                contentType: "application/x-amz-json-1.0",
                payload,
                timeoutMs: options.timeoutMs || 4000,
                env
            });
        }
    };
}

function createSqsRpcClient(options = {}) {
    const env = options.env || process.env;
    const region = options.region || env.AWS_REGION || "ap-southeast-2";
    const endpoint = options.endpoint || env.SQS_ENDPOINT || null;
    const assumeRoleArn = options.assumeRoleArn || env.SHARD_SQS_ASSUME_ROLE_ARN || null;
    const externalId = options.externalId || env.SHARD_SQS_EXTERNAL_ID || null;

    return {
        region,
        async sendMessage(queueUrl, bodyObj, { messageGroupId, deduplicationId } = {}) {
            const payload = {
                QueueUrl: queueUrl,
                MessageBody: JSON.stringify(bodyObj)
            };
            if (queueUrl.endsWith(".fifo")) {
                payload.MessageGroupId = messageGroupId || "gtst-default";
                payload.MessageDeduplicationId = deduplicationId || crypto.randomUUID();
            }
            return await signedAwsJsonRpc({
                service: "sqs",
                region,
                endpoint,
                target: "AmazonSQS.SendMessage",
                contentType: "application/x-amz-json-1.0",
                payload,
                timeoutMs: options.timeoutMs || 4000,
                env,
                assumeRoleArn,
                externalId
            });
        },
        async receiveMessages(queueUrl, maxOrOpts = 10) {
            const opts = typeof maxOrOpts === "number" ? { maxMessages: maxOrOpts } : (maxOrOpts || {});
            const waitTimeSeconds = Math.max(0, Math.min(20, Number(opts.waitTimeSeconds ?? 0)));
            const res = await signedAwsJsonRpc({
                service: "sqs",
                region,
                endpoint,
                target: "AmazonSQS.ReceiveMessage",
                contentType: "application/x-amz-json-1.0",
                payload: {
                    QueueUrl: queueUrl,
                    MaxNumberOfMessages: opts.maxMessages || 10,
                    WaitTimeSeconds: waitTimeSeconds,
                    VisibilityTimeout: opts.visibilityTimeout || 30
                },
                timeoutMs: Math.max(options.timeoutMs || 4000, (waitTimeSeconds + 5) * 1000),
                env,
                assumeRoleArn,
                externalId
            });
            return res.Messages || [];
        },
        async deleteMessage(queueUrl, receiptHandle) {
            return await signedAwsJsonRpc({
                service: "sqs",
                region,
                endpoint,
                target: "AmazonSQS.DeleteMessage",
                contentType: "application/x-amz-json-1.0",
                payload: {
                    QueueUrl: queueUrl,
                    ReceiptHandle: receiptHandle
                },
                timeoutMs: options.timeoutMs || 4000,
                env,
                assumeRoleArn,
                externalId
            });
        }
    };
}

function createCloudWatchRpcClient(options = {}) {
    const env = options.env || process.env;
    const region = options.region || env.AWS_REGION || "ap-southeast-2";
    const endpoint = options.endpoint || env.CLOUDWATCH_ENDPOINT || null;

    return {
        region,
        async putMetricData(namespace, metricData) {
            return await signedAwsJsonRpc({
                service: "monitoring",
                region,
                endpoint,
                target: "GraniteServiceVersion20100801.PutMetricData",
                contentType: "application/x-amz-json-1.0",
                payload: {
                    Namespace: namespace,
                    MetricData: metricData
                },
                timeoutMs: options.timeoutMs || 3000,
                env
            });
        }
    };
}

module.exports = {
    signedAwsJsonRpc,
    toAttr,
    fromAttr,
    toItem,
    fromItem,
    createDynamoDbRpcClient,
    createSqsRpcClient,
    createCloudWatchRpcClient
};
