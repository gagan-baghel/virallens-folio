import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import app from "./app.ts";
import { cloud } from "./store.ts";

const worker = cloud
  ? null
  : fork(fileURLToPath(new URL("./worker.ts", import.meta.url)));
const server = app.listen(
  Number(process.env.PORT || 3048),
  process.env.HOST || "127.0.0.1",
  () => console.log("Folio listening on port", process.env.PORT || 3048),
);
let stopping = false;
function stop(code: number) {
  if (stopping) return;
  stopping = true;
  worker?.kill();
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 4000).unref();
}
worker?.on("exit", () => stop(1));
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));
