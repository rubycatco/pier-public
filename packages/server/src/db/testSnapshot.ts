// Vitest sets this in each isolated test file. Standalone scripts (snap, smoke) start with an empty database.
// Loading this module in every worker should not pull in either database driver.
export const testSnapshot: { pglite?: string; postgres?: string } = {};
