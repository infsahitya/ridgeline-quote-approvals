import { loadConfig } from "../src/config.js";
import { seed } from "../src/repositories/seed.js";

console.log("Seed complete", seed(loadConfig()));
