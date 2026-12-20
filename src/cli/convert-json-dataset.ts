import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readManifest, readPackedFile, writeDatasetManifest } from "../data/dataset-store";
import { parquetFileName, writeParquetSeries } from "../data/parquet-candles";

async function main(): Promise<void> {
  const source = resolve(process.argv[2] || "");
  const dest = resolve(process.argv[3] || "");
  if (!source || !dest) throw new Error("Usage: convert-json-dataset <json-dataset-dir> <parquet-dataset-dir>");
  const manifest = await readManifest(source);
  await mkdir(dest, { recursive: true });
  for (const kind of ["underlying", "option", "mark"] as const) {
    const folder = join(source, "candles", kind);
    const names = await readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const symbol = name.replace(/\.json$/, "");
      const series = readPackedFile(join(folder, name));
      await writeParquetSeries(join(dest, "candles", kind, parquetFileName(symbol)), series);
    }
  }
  await writeDatasetManifest(dest, manifest);
  console.log(`Converted ${source} → ${dest}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
