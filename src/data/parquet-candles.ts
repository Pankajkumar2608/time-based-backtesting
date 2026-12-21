import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { packCandleObjects, type PackedCandleSeries } from "./packed-candles";

type ColumnData = { name: string; data: Array<number | bigint>; type: "INT64" | "DOUBLE" };

let writerMod: Promise<typeof import("hyparquet-writer")> | undefined;
let readerMod: Promise<typeof import("hyparquet")> | undefined;
let compressMod: Promise<typeof import("hyparquet-compressors")> | undefined;

function writer() {
  writerMod ??= import("hyparquet-writer");
  return writerMod;
}

function reader() {
  readerMod ??= import("hyparquet");
  return readerMod;
}

function compressors() {
  compressMod ??= import("hyparquet-compressors");
  return compressMod;
}

export function parquetFileName(symbol: string): string {
  return `${symbol.replace(/[^A-Za-z0-9._-]+/g, "_")}.parquet`;
}

export async function writeParquetSeries(path: string, series: PackedCandleSeries): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const { parquetWriteBuffer } = await writer();
  const columnData: ColumnData[] = [
    { name: "timestamp", data: Array.from(series.t, (value) => BigInt(Math.round(value))), type: "INT64" },
    { name: "open", data: Array.from(series.o), type: "DOUBLE" },
    { name: "high", data: Array.from(series.h), type: "DOUBLE" },
    { name: "low", data: Array.from(series.l), type: "DOUBLE" },
    { name: "close", data: Array.from(series.c), type: "DOUBLE" },
  ];
  if (series.v) columnData.push({ name: "volume", data: Array.from(series.v), type: "DOUBLE" });
  const buffer = parquetWriteBuffer({ columnData, codec: "SNAPPY" });
  await writeFile(path, Buffer.from(buffer));
}

let parquetWorker: Worker | undefined;

function worker(): Worker {
  if (!parquetWorker) {
    parquetWorker = new Worker(join(__dirname, "parquet-read-worker.js"));
    parquetWorker.on("error", () => {
      parquetWorker = undefined;
    });
    parquetWorker.unref();
  }
  return parquetWorker;
}

export function readParquetSeriesSync(path: string): PackedCandleSeries {
  const sab = new SharedArrayBuffer(4);
  const lock = new Int32Array(sab);
  const { port1, port2 } = new MessageChannel();
  worker().postMessage({ path, sab, port: port2 }, [port2]);
  const wait = Atomics.wait(lock, 0, 0, 60_000);
  if (wait === "timed-out") {
    port1.close();
    throw new Error(`Parquet read timed out: ${path}`);
  }
  const received = receiveMessageOnPort(port1);
  port1.close();
  if (!received) throw new Error(`Parquet read returned no data: ${path}`);
  const msg = received.message as { error?: string; series?: PackedCandleSeries };
  if (msg.error) throw new Error(msg.error);
  if (!msg.series) throw new Error(`Parquet read returned no series: ${path}`);
  return msg.series;
}

export async function readParquetSeries(path: string): Promise<PackedCandleSeries> {
  const [{ parquetReadObjects }, { compressors: comps }] = await Promise.all([reader(), compressors()]);
  const bytes = readFileSync(path);
  const file = {
    byteLength: bytes.byteLength,
    slice: (start: number, end?: number) => bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + (end ?? bytes.byteLength)),
  };
  const rows = await parquetReadObjects({ file, compressors: comps });
  return packCandleObjects(rows.map((row) => ({
    timestamp: Number(row.timestamp),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    ...(row.volume === undefined ? {} : { volume: Number(row.volume) }),
  })));
}
