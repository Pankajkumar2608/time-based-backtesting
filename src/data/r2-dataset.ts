import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { optionsPrefix, r2GetToFile, r2List } from "./r2";

/** Restores one underlying from R2. Files already on disk with the same size are not downloaded again. */
export async function pullUnderlyingCache(underlying: string, cacheDir: string): Promise<boolean> {
  const prefix = optionsPrefix(underlying);
  const objects = await r2List(`${prefix}/`);
  const manifestKey = `${prefix}/manifest.json`;
  if (!objects.some((object) => object.key === manifestKey)) return false;
  await mkdir(cacheDir, { recursive: true });
  const manifestPath = join(cacheDir, "manifest.json");
  await rm(manifestPath, { force: true });
  let next = 0;
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (next < objects.length) {
      const object = objects[next++]!;
      const relative = object.key.slice(prefix.length + 1);
      if (object.key === manifestKey || !relative || relative.endsWith("/")) continue;
      const target = join(cacheDir, "candles", relative);
      if ((await stat(target).catch(() => undefined))?.size === object.size) continue;
      if (!await r2GetToFile(object.key, `${target}.tmp`)) {
        throw new Error(`R2 object disappeared during download: ${object.key}`);
      }
      await rename(`${target}.tmp`, target);
    }
  }));
  return r2GetToFile(manifestKey, manifestPath);
}
