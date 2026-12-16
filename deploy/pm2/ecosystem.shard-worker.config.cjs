// Remote Shard EC2 PM2 Config (Accounts 2, 3, 4: backend + shard-specific SQS sync worker)
module.exports = {
    apps: [
        {
            name: "gtst-shard-backend",
            cwd: "/srv/gtst/app/backend",
            script: "src/server.js",
            instances: 1,
            exec_mode: "fork",
            max_memory_restart: "1500M",
            kill_timeout: 15000,
            env: {
                NODE_ENV: "production",
                PROCESS_ROLE: "shard"
            },
            out_file: "/var/log/gtst/shard-backend-out.log",
            error_file: "/var/log/gtst/shard-backend-err.log",
            merge_logs: true
        },
        {
            name: "gtst-shard-worker",
            cwd: "/srv/gtst/app/backend",
            script: "src/workers/shardAnswerSyncWorker.js",
            instances: 1,
            exec_mode: "fork",
            max_memory_restart: "512M",
            kill_timeout: 15000,
            env: {
                NODE_ENV: "production"
            },
            out_file: "/var/log/gtst/shard-worker-out.log",
            error_file: "/var/log/gtst/shard-worker-err.log",
            merge_logs: true
        }
    ]
};
