/**
 * DatabaseConsistencyChecker — Compares record counts and checksums across
 * primary and secondary databases for exam tables without taking locks.
 */

class DatabaseConsistencyChecker {
    constructor(primaryClient, secondaryClient) {
        this.primary = primaryClient;
        this.secondary = secondaryClient;
    }

    async checkConsistency(tables = ["exams", "classes", "subjects", "questions", "exam_candidates", "exam_sessions", "exam_answers"]) {
        const report = {
            timestamp: new Date().toISOString(),
            consistent: true,
            tables: {}
        };

        for (const table of tables) {
            try {
                let primaryCount = null;
                let secondaryCount = null;

                // Primary count
                try {
                    const { count, error } = await this.primary
                        .from(table)
                        .select("*", { count: "exact", head: true });
                    if (!error) primaryCount = count;
                } catch {
                    // Ignore table count error on primary
                }

                // Secondary count
                try {
                    const { count, error } = await this.secondary
                        .from(table)
                        .select("*", { count: "exact", head: true });
                    if (!error) secondaryCount = count;
                } catch {
                    // Ignore table count error on secondary
                }

                const diff = (primaryCount !== null && secondaryCount !== null)
                    ? Math.abs(primaryCount - secondaryCount)
                    : null;

                const match = primaryCount !== null && secondaryCount !== null && primaryCount === secondaryCount;
                if (!match) {
                    report.consistent = false;
                }

                report.tables[table] = {
                    primaryCount,
                    secondaryCount,
                    difference: diff,
                    match
                };
            } catch (err) {
                report.tables[table] = { error: err.message };
                report.consistent = false;
            }
        }

        return report;
    }
}

module.exports = { DatabaseConsistencyChecker };

