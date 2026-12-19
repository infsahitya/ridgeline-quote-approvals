import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createApplicationStore } from "./repositories/applicationStore.js";
import { ReferenceRepository } from "./repositories/referenceRepository.js";

const config = loadConfig();
const store = createApplicationStore(config.storeDir);
store.init();
const reference = ReferenceRepository.load(config.referenceDir);

createApp({ ...config, store, reference }).listen(config.port, (error) => {
  if (error) throw error;
  console.log(`Listening on http://localhost:${config.port}`);
});
