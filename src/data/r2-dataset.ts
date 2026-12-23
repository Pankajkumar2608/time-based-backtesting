import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { optionsPrefix, r2GetToFile, r2List } from "./r2";

export async function pullUnderlyingCache(underlying: string, cacheDir: string): Promise<boolean> {
  const prefix = optionsPrefix(underlying);
  const objects = await r2List(`${prefix}/`);
  if (!objects.length) return false;
  await mkdir(cacheDir, { recursive: true });
  const manifestPath = join(cacheDir, "manifest.json");
  await rm(manifestPath, { force: true });
  const manifestKey = `${prefix}/manifest.json`;
  const manifest = objects.find((object) => object.key === manifestKey);
  if (!manifest) return false;
  for (const object of objects) {
    const relative = object.key.slice(prefix.length + 1);
    if (object.key === manifestKey || !relative || relative.endsWith("/")) continue;
    if (!await r2GetToFile(object.key, join(cacheDir, "candles", relative))) {
      throw new Error(`R2 object disappeared during download: ${object.key}`);
    }
  }
  return r2GetToFile(manifestKey, manifestPath);
}
