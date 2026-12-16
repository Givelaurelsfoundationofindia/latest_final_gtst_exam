require("dotenv").config({ path: "/srv/gtst/app/backend/.env" });
const { getFailoverManager } = require("../src/database/DatabaseFailoverManager");

async function main() {
    const mgr = getFailoverManager();
    console.log("=== FAILOVER MANAGER STATUS ===");
    console.log(JSON.stringify(mgr.getStatus(), null, 2));

    console.log("\n=== EVALUATING HEALTH (RDS & SUPABASE) ===");
    const evalResult = await mgr.evaluateHealth();
    console.log(JSON.stringify(evalResult, null, 2));
    process.exit(0);
}

main().catch((err) => {
    console.error("Health check error:", err.message);
    process.exit(1);
});

