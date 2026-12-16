module.exports = {
    apps: [
        {
            name: "gtst-backend",
            cwd: "/srv/gtst/app/backend",
            script: "src/server.js",
            instances: 1,
            exec_mode: "fork",
            max_memory_restart: "450M",
            kill_timeout: 15000,
            listen_timeout: 10000,
            wait_ready: false,
            env: {
                NODE_ENV: "production"
            },
            out_file: "/var/log/gtst/backend-out.log",
            error_file: "/var/log/gtst/backend-err.log",
            merge_logs: true,
            log_date_format: "YYYY-MM-DD HH:mm:ss Z"
        }
    ]
};

