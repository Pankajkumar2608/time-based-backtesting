import { parentPort } from "node:worker_threads";
import { readParquetSeries } from "./parquet-candles";

parentPort?.on("message", async (msg: { path: string; sab: SharedArrayBuffer; port: MessagePort }) => {
  const lock = new Int32Array(msg.sab);
  try {
    const series = await readParquetSeries(msg.path);
    msg.port.postMessage({ series });
  } catch (error) {
    msg.port.postMessage({ error: error instanceof Error ? error.message : String(error) });
  } finally {
    Atomics.store(lock, 0, 1);
    Atomics.notify(lock, 0);
  }
});
