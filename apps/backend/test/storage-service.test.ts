import { describe, expect, it } from "vitest";

import { loadEnv } from "../src/config/env.js";
import { StorageService } from "../src/services/storage-service.js";

function createStorageService(r2: Record<string, string> = {}) {
  const env = loadEnv({
    DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:5432/points_accelerator_test",
    GUILD_ID: "guild-test",
    ADMIN_TOKEN: "test-admin-token",
    PORT: 1,
    MESSAGE_REWARD_COOLDOWN_SECONDS: 1,
    ...r2,
  });
  return new StorageService(env);
}

const R2_CREDENTIALS = {
  R2_ENDPOINT: "https://account.r2.cloudflarestorage.com",
  R2_ACCESS_KEY_ID: "key",
  R2_SECRET_ACCESS_KEY: "secret",
  R2_BUCKET_NAME: "submissions",
};

describe("storage service", () => {
  it("stays unconfigured without R2_PUBLIC_URL, since the public r2.dev host cannot be derived", () => {
    expect(createStorageService(R2_CREDENTIALS).isConfigured).toBe(false);
    expect(
      createStorageService({ ...R2_CREDENTIALS, R2_PUBLIC_URL: "https://pub-0123456789abcdef.r2.dev" }).isConfigured,
    ).toBe(true);
  });

  it("serves mp4 uploads with video/mp4 even when Discord reports QuickTime", () => {
    const service = createStorageService() as unknown as {
      normaliseUploadMetadata(params: { contentType: string; originalFilename?: string }): { contentType: string };
    };

    expect(
      service.normaliseUploadMetadata({
        contentType: "video/quicktime",
        originalFilename: "sample submission video.mp4",
      }),
    ).toEqual({ contentType: "video/mp4" });
  });

  it("keeps macOS mov screen recordings as QuickTime", () => {
    const service = createStorageService() as unknown as {
      normaliseUploadMetadata(params: { contentType: string; originalFilename?: string }): { contentType: string };
    };

    expect(
      service.normaliseUploadMetadata({
        contentType: "video/quicktime",
        originalFilename: "Screen Recording 2026-05-09 at 08.42.45.mov",
      }),
    ).toEqual({ contentType: "video/quicktime" });
  });
});
