import { StorageClient } from "@supabase/storage-js";
import { attachmentSchema, type PrivateStorage } from "./history.server.ts";

// Only the server knows the bucket credentials. All paths are generated UUIDs.
export function privateStorage(
  env: NodeJS.ProcessEnv = process.env,
  transport?: typeof fetch,
): PrivateStorage | undefined {
  const url = env.SUPABASE_URL?.trim(),
    key = env.SUPABASE_SECRET_KEY?.trim(),
    bucket = env.SUPABASE_ADVISOR_BUCKET?.trim();
  if (!url && !key && !bucket && !env.VERCEL) return undefined;
  if (!url || !key || !bucket || !url.startsWith("https://"))
    throw new Error("Incomplete private storage configuration");
  const headers: Record<string, string> = { apikey: key };
  if (!key.startsWith("sb_secret_")) headers.Authorization = "Bearer " + key;
  const storage = new StorageClient(
    new URL("/storage/v1", url).href,
    headers,
    transport,
  );
  async function files() {
    const { data, error } = await storage.getBucket(bucket!);
    if (error || data?.public !== false)
      throw new Error("A private bucket is required");
    return storage.from(bucket!);
  }
  return {
    async put(id, file) {
      const { error } = await (
        await files()
      ).upload(id, JSON.stringify(file), {
        contentType: "application/json",
        upsert: false,
      });
      if (error) throw error;
    },
    async get(id) {
      const { data, error } = await (await files()).download(id);
      if (error) throw error;
      return attachmentSchema.parse(JSON.parse(await data.text()));
    },
    async remove(ids) {
      const { error } = await (await files()).remove(ids);
      if (error) throw error;
    },
  };
}
