import { mkdir, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { packCandleObjects, unpackAll, type PackedCandleSeries } from "./packed-candles";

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
  await writeFile(`${path}.tmp`, Buffer.from(buffer));
  await rename(`${path}.tmp`, path);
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

// Columns are copied straight into typed arrays; building one object per candle first was the slow part.
export async function readParquetSeries(path: string): Promise<PackedCandleSeries> {
  const [{ parquetRead, parquetMetadata }, { compressors: comps }] = await Promise.all([reader(), compressors()]);
  const bytes = readFileSync(path);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const metadata = parquetMetadata(buffer);
  const rows = Number(metadata.num_rows);
  const columns = new Map<string, Float64Array>();
  await parquetRead({
    file: buffer,
    metadata,
    compressors: comps,
    onChunk: ({ columnName, columnData, rowStart }) => {
      let column = columns.get(columnName);
      if (!column) columns.set(columnName, column = new Float64Array(rows).fill(Number.NaN));
      for (let index = 0; index < columnData.length; index += 1) {
        const value = columnData[index];
        // INT64 timestamps decode as bigint or Date depending on the column's logical type.
        column[rowStart + index] = value === null || value === undefined ? Number.NaN : Number(value);
      }
    },
  });
  const required = (name: string): Float64Array => {
    const column = columns.get(name) ?? (rows === 0 ? new Float64Array(0) : undefined);
    if (!column) throw new Error(`Parquet series ${path} has no ${name} column`);
    return column;
  };
  const series: PackedCandleSeries = {
    t: required("timestamp"),
    o: required("open"),
    h: required("high"),
    l: required("low"),
    c: required("close"),
    ...(columns.has("volume") ? { v: columns.get("volume")! } : {}),
  };
  const sorted = series.t.every((value, index) => index === 0 || value > series.t[index - 1]!);
  return sorted ? series : packCandleObjects(unpackAll(series));
}
