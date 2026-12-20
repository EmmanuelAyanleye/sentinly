// Reset the demo database: `npm run reset`.
import { basename } from "node:path";
import { DB_PATH, SEED_ADMIN, reset } from "./db.js";

reset();
console.log(`Reset ${basename(DB_PATH)}. Seed admin: ${SEED_ADMIN.email}`);
