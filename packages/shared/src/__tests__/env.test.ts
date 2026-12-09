import { describe, expect, it } from "vitest";
import { baseEnv, dbEnv, EnvError, loadEnv, otelEnv } from "../env";

describe("loadEnv", () => {
  it("applies defaults and parses", () => {
    const env = loadEnv(baseEnv.extend(otelEnv.shape), { OTEL_ENABLED: "true" });
    expect(env.NODE_ENV).toBe("development");
    expect(env.OTEL_ENABLED).toBe(true);
  });

  it("lists every invalid key and never echoes values", () => {
    try {
      loadEnv(dbEnv, { DATABASE_URL: "not-a-url-supersecret" });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      expect((e as EnvError).message).toContain("DATABASE_URL");
      expect((e as EnvError).message).not.toContain("supersecret");
    }
  });

  it("treats empty strings as unset", () => {
    const env = loadEnv(baseEnv, { LOG_LEVEL: "" });
    expect(env.LOG_LEVEL).toBe("info");
  });
});
