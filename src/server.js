import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { DataStore } from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

const store = new DataStore({
  dataDir: path.join(rootDir, "data"),
  actionsLogPath: path.join(rootDir, "actions_log.jsonl"),
});

const app = createApp(store);

app.listen(PORT, HOST, () => {
  console.log(`Alcovia tool service listening on http://${HOST}:${PORT}`);
});
