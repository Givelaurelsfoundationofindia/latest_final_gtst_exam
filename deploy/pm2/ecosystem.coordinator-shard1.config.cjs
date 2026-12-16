// Account 1 (`381183037687`) — Separated Co-Resident PM2 Processes on `3101-ec2-2` (i-02e0571586d01db62)
// Hosts Central Coordinator (port 5000), SHARD_1 Backend (port 5001), and SHARD_1 SQS Worker
// cleanly in isolated processes/environments without creating a fifth EC2 instance.
module.exports = {
    apps: [
        {
            name: "gtst-coordinator",
            cwd: "/srv/gtst/app/backend",
            script: "src/server.js",
            instances: 1,
            exec_mode: "fork",
            max_memory_restart: "1500M",
            kill_timeout: 15000,
            env: {
                NODE_ENV: "production",
                PORT: "5000",
                PROCESS_ROLE: "coordinator",
                ENV_FILE_PATH: "/srv/gtst/config/coordinator.env"
            },
            out_file: "/var/log/gtst/coordinator-out.log",
            error_file: "/var/log/gtst/coordinator-err.log",
            merge_logs: true
        },
        {
            name: "gtst-shard-1",
            cwd: "/srv/gtst/app/backend",
            script: "src/server.js",
            instances: 1,
            exec_mode: "fork",
            max_memory_restart: "1500M",
            kill_timeout: 15000,
            env: {
                NODE_ENV: "production",
                PORT: "5001",
                PROCESS_ROLE: "shard",
                SHARD_ID: "SHARD_1",
                ENV_FILE_PATH: "/srv/gtst/config/shard1.env"
            },
            out_file: "/var/log/gtst/shard1-out.log",
            error_file: "/var/log/gtst/shard1-err.log",
            merge_logs: true
        },
        {
            name: "gtst-worker-shard-1",
            cwd: "/srv/gtst/app/backend",
            script: "src/workers/shardAnswerSyncWorker.js",
            instances: 1,
            exec_mode: "fork",
            max_memory_restart: "512M",
            kill_timeout: 15000,
            env: {
                NODE_ENV: "production",
                SHARD_ID: "SHARD_1",
                ENV_FILE_PATH: "/srv/gtst/config/shard1.env"
            },
            out_file: "/var/log/gtst/worker-shard1-out.log",
            error_file: "/var/log/gtst/worker-shard1-err.log",
            merge_logs: true
        }
    ]
};
