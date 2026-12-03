import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import type { AddressInfo } from "net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  CLIConfigCredentialProvider,
  PersistentCLIConfigCredentialProvider,
  refreshCliCredentials,
} from "../../src/credentials/CLIConfigCredentialProvider";
import {
  loginTokenCachePath,
  ssoTokenCachePath,
  removeTokenCacheFile,
  saveTokenCacheFile,
} from "../../src/credentials/CLITokenCacheStore";

const LOGIN_SESSION = "trn:iam::1:user/unit";
const BIG_INT_TEXT = '{"n": 12345678901234567890}';

type OAuthHandler = (body: URLSearchParams) => Record<string, unknown>;

function stsAccessToken(ak: string): string {
  return JSON.stringify({
    access_key_id: ak,
    secret_access_key: "SK",
    session_token: "ST",
  });
}

describe("CLI token cache shared protocol", () => {
  const originalEnv = process.env;
  let server: http.Server;
  let endpoint: string;
  let oauthCalls = 0;
  let oauthHandler: OAuthHandler;
  let oauthStatus = 200;
  let dir: string;
  let configPath: string;
  let cachePath: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        oauthCalls++;
        const body = new URLSearchParams(Buffer.concat(chunks).toString());
        res.statusCode = oauthStatus;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(oauthHandler(body)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    process.env = originalEnv;
    await new Promise((resolve) => server.close(resolve));
  });

  function cacheText(overrides: Record<string, string> = {}): string {
    const fields: Record<string, string> = {
      login_session: JSON.stringify(LOGIN_SESSION),
      access_token: JSON.stringify(stsAccessToken("AK0")),
      refresh_token: '"RT0"',
      id_token: '"IDT"',
      scope: '"s"',
      client_id: '"c"',
      endpoint_url: JSON.stringify(endpoint),
      issued_at: JSON.stringify(
        new Date(Date.now() - 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      ),
      expires_in: "900",
      token_type: '"Bearer"',
      x_unknown: BIG_INT_TEXT,
      ...overrides,
    };
    return `{\n${Object.entries(fields)
      .map(([k, v]) => `  "${k}": ${v}`)
      .join(",\n")}\n}`;
  }

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.BYTEPLUS_LOGIN_CACHE_DIRECTORY;
    delete process.env.BYTEPLUS_PROFILE;
    delete process.env.BYTEPLUS_CLI_PROFILE;
    oauthCalls = 0;
    oauthStatus = 200;
    oauthHandler = () => ({
      access_token: stsAccessToken(`AK${oauthCalls}`),
      expires_in: 900,
      token_type: "Bearer",
    });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-cli-cache-"));
    configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        current: "p",
        profiles: {
          p: { mode: "console-login", "login-session": LOGIN_SESSION },
          ak: { mode: "ak", "access-key": "AKX", "secret-key": "SKX" },
        },
      }),
    );
    const cacheDir = path.join(dir, "login", "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    cachePath = loginTokenCachePath(cacheDir, LOGIN_SESSION);
    fs.writeFileSync(cachePath, cacheText(), { mode: 0o600 });
  });

  afterEach(() => {
    fs.chmodSync(path.dirname(cachePath), 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const read = () => fs.readFileSync(cachePath, "utf-8");
  const lockPath = () => `${cachePath}.lock`;

  it("default provider refreshes in memory only: no write, no lock", async () => {
    const before = read();
    const entriesBefore = fs.readdirSync(path.dirname(cachePath));
    for (let i = 0; i < 2; i++) {
      const creds = await new CLIConfigCredentialProvider({
        configPath: configPath,
      }).resolveCredentials();
      expect(creds.accessKeyId).toBe(`AK${i + 1}`);
    }
    expect(oauthCalls).toBe(2);
    expect(read()).toBe(before);
    expect(fs.readdirSync(path.dirname(cachePath))).toEqual(entriesBefore);
  });

  it("default provider does not reuse in-memory refresh_token after logout", async () => {
    const provider = new CLIConfigCredentialProvider({
      configPath: configPath,
    });
    await provider.resolveCredentials();
    fs.unlinkSync(cachePath);
    (provider as any).delegate = undefined;
    await expect(provider.resolveCredentials()).rejects.toThrow("bp login");
    expect(oauthCalls).toBe(1);
  });

  it("refreshCliCredentials writes back and is reused by later providers", async () => {
    const result = await refreshCliCredentials({ configPath: configPath });
    expect(result).toMatchObject({
      refreshed: true,
      persisted: true,
      persistError: undefined,
    });
    expect(result.credentials.accessKeyId).toBe("AK1");

    const again = await refreshCliCredentials({ configPath: configPath });
    expect(again).toMatchObject({ refreshed: false, persisted: false });
    const viaDefault = await new CLIConfigCredentialProvider({
      configPath: configPath,
    }).resolveCredentials();
    expect(viaDefault.accessKeyId).toBe("AK1");
    expect(oauthCalls).toBe(1);

    const text = read();
    const data = JSON.parse(text);
    // access_token 本身是 JSON 时原样写入为 JSON 对象（与 bp 一致）。
    expect(data.access_token.access_key_id).toBe("AK1");
    expect(data.id_token).toBe("IDT");
    expect(data.refresh_token).toBe("RT0");
    expect(data.expires_in).toBe(900);
    expect(data.issued_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    // 大整数等未知字段保留原始文本，不经过浮点转换。
    expect(text).toContain(`"x_unknown": ${BIG_INT_TEXT}`);
    expect(fs.existsSync(lockPath())).toBe(false);
    if (process.platform !== "win32") {
      expect(fs.statSync(cachePath).mode & 0o777).toBe(0o600);
    }
    expect(
      fs.readdirSync(path.dirname(cachePath)).filter((f) => f.includes(".tmp-")),
    ).toEqual([]);
  });

  it("updates refresh_token and other optional fields when returned", async () => {
    oauthHandler = () => ({
      access_token: "opaque-not-json",
      expires_in: 900,
      refresh_token: "RT1",
      id_token: "IDT1",
    });
    // 非 JSON 的 access_token 无法解析为 STS，刷新失败且不写回。
    await expect(
      refreshCliCredentials({ configPath: configPath }),
    ).rejects.toThrow("could not be parsed");
    expect(JSON.parse(read()).refresh_token).toBe("RT0");

    oauthHandler = () => ({
      access_token: stsAccessToken("AKR"),
      expires_in: 600,
      refresh_token: "RT1",
      id_token: "IDT1",
    });
    const result = await refreshCliCredentials({ configPath: configPath });
    expect(result.persisted).toBe(true);
    const data = JSON.parse(read());
    expect(data.refresh_token).toBe("RT1");
    expect(data.id_token).toBe("IDT1");
    expect(data.expires_in).toBe(600);
    expect(data.scope).toBe("s");
  });

  it("does not resurrect the cache when logout happens during refresh", async () => {
    oauthHandler = () => {
      removeTokenCacheFile(cachePath);
      return { access_token: stsAccessToken("AK1"), expires_in: 900 };
    };
    const result = await refreshCliCredentials({ configPath: configPath });
    expect(result).toMatchObject({
      refreshed: true,
      persisted: false,
      persistError: undefined,
    });
    expect(result.credentials.accessKeyId).toBe("AK1");
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(fs.existsSync(lockPath())).toBe(false);
    await expect(
      new CLIConfigCredentialProvider({
        configPath: configPath,
      }).resolveCredentials(),
    ).rejects.toThrow("bp login");
  });

  it("does not overwrite a cache updated by another process", async () => {
    const other = cacheText({
      access_token: JSON.stringify(stsAccessToken("AK-OTHER")),
      issued_at: JSON.stringify(new Date().toISOString()),
      refresh_token: '"RT-OTHER"',
    });
    oauthHandler = () => {
      fs.writeFileSync(cachePath, other);
      return { access_token: stsAccessToken("AK1"), expires_in: 900 };
    };
    const result = await refreshCliCredentials({ configPath: configPath });
    expect(result).toMatchObject({ persisted: false, persistError: undefined });
    expect(read()).toBe(other);
  });

  it("compares baseline fields by JSON semantics, ignoring formatting", async () => {
    oauthHandler = () => {
      // 同一内容的紧凑格式（只去掉字符串外的空白）。
      fs.writeFileSync(cachePath, read().replace(/\n\s*/g, "").replace(/": /g, '":'));
      return { access_token: stsAccessToken("AK1"), expires_in: 900 };
    };
    const result = await refreshCliCredentials({ configPath: configPath });
    expect(result.persisted).toBe(true);
    expect(JSON.parse(read()).access_token.access_key_id).toBe("AK1");
  });

  it("skips write-back on a fresh lock and leaves the lock untouched", async () => {
    const lockContent = '{"token":"someone-else"}';
    fs.writeFileSync(lockPath(), lockContent);
    const before = read();
    const result = await refreshCliCredentials({ configPath: configPath });
    expect(result).toMatchObject({
      refreshed: true,
      persisted: false,
      persistError: undefined,
    });
    expect(read()).toBe(before);
    expect(fs.readFileSync(lockPath(), "utf-8")).toBe(lockContent);
  });

  it("removes a stale lock (mtime > 10s) and writes back", async () => {
    fs.writeFileSync(lockPath(), '{"token":"dead"}');
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(lockPath(), old, old);
    const result = await refreshCliCredentials({ configPath: configPath });
    expect(result.persisted).toBe(true);
    expect(fs.existsSync(lockPath())).toBe(false);
    expect(JSON.parse(read()).access_token.access_key_id).toBe("AK1");
  });

  const canTestReadOnly =
    process.platform !== "win32" && process.getuid?.() !== 0;
  (canTestReadOnly ? it : it.skip)(
    "reports persistError when the cache directory is not writable",
    async () => {
      const before = read();
      fs.chmodSync(path.dirname(cachePath), 0o500);
      const provider = new PersistentCLIConfigCredentialProvider({
        configPath: configPath,
      });
      const creds = await provider.resolveCredentials();
      expect(creds.accessKeyId).toBe("AK1");
      expect(provider.lastPersistError()?.message).toContain(
        "refreshed token could not be saved",
      );
      const result = await refreshCliCredentials({
        configPath: configPath,
      });
      expect(result.persisted).toBe(false);
      expect(result.persistError).toBeInstanceOf(Error);
      expect(result.credentials.accessKeyId).toBe("AK2");
      expect(read()).toBe(before);
    },
  );

  describe("login / logout between re-read and rename", () => {
    // 在写回的临时文件 fsync 之后、rename 之前模拟另一个进程（bp）执行 login / logout。
    const beforeRename = (action: () => void) => {
      const realFsync = fs.fsyncSync;
      let fired = false;
      jest.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
        realFsync(fd);
        if (!fired) {
          fired = true;
          action();
        }
      });
    };
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("does not resurrect a cache removed by logout", async () => {
      beforeRename(() => removeTokenCacheFile(cachePath));
      const result = await refreshCliCredentials({ configPath });
      expect(result).toMatchObject({ refreshed: true, persisted: false });
      expect(result.persistError).toBeUndefined();
      expect(result.credentials.accessKeyId).toBe("AK1");
      expect(fs.readdirSync(path.dirname(cachePath))).toEqual([]);
    });

    it("does not overwrite a cache written by login", async () => {
      const loginText = '{"login_session": "new-login", "x": 1}';
      beforeRename(() => saveTokenCacheFile(cachePath, loginText));
      const result = await refreshCliCredentials({ configPath });
      expect(result).toMatchObject({ refreshed: true, persisted: false });
      expect(result.persistError).toBeUndefined();
      expect(read()).toBe(loginText);
      expect(fs.readdirSync(path.dirname(cachePath))).toEqual([
        path.basename(cachePath),
      ]);
    });

    it("does not write back when the lock was taken over", async () => {
      const otherLock = '{"token":"other"}';
      const before = read();
      beforeRename(() => fs.writeFileSync(lockPath(), otherLock));
      const result = await refreshCliCredentials({ configPath });
      expect(result).toMatchObject({ refreshed: true, persisted: false });
      expect(result.persistError).toBeUndefined();
      expect(read()).toBe(before);
      expect(fs.readFileSync(lockPath(), "utf-8")).toBe(otherLock);
    });
  });

  it("persistent provider writes back on every renewal", async () => {
    const provider = new PersistentCLIConfigCredentialProvider({
      configPath: configPath,
    });
    expect((await provider.resolveCredentials()).accessKeyId).toBe("AK1");
    expect(provider.lastPersistError()).toBeUndefined();
    expect(JSON.parse(read()).access_token.access_key_id).toBe("AK1");

    // 模拟到期：把 cache 改回过期状态并清空内存 delegate。
    fs.writeFileSync(cachePath, cacheText());
    (provider as any).delegate = undefined;
    expect((await provider.resolveCredentials()).accessKeyId).toBe("AK2");
    expect(JSON.parse(read()).access_token.access_key_id).toBe("AK2");
    expect(oauthCalls).toBe(2);
  });

  it("preserves null, high-precision decimals and 1e400 verbatim on write-back", async () => {
    const special =
      '{"a": null, "b": 1.10000000000000000001, "c": 1e400, "d": [null, -1E-400, 0.30000000000000000004]}';
    fs.writeFileSync(
      cachePath,
      cacheText({
        x_null: "null",
        x_decimal: "1.10000000000000000001",
        x_huge: "1e400",
        x_nested: special,
      }),
    );
    const result = await refreshCliCredentials({ configPath });
    expect(result.persisted).toBe(true);
    const text = read();
    expect(text).toContain('"x_null": null');
    expect(text).toContain('"x_decimal": 1.10000000000000000001');
    expect(text).toContain('"x_huge": 1e400');
    expect(text).toContain(`"x_nested": ${special}`);
    expect(text).toContain(`"x_unknown": ${BIG_INT_TEXT}`);
    expect(JSON.parse(text).access_token.access_key_id).toBe("AK1");
  });

  it("shares one resolve/refresh across concurrent calls on the same provider", async () => {
    for (const Provider of [
      CLIConfigCredentialProvider,
      PersistentCLIConfigCredentialProvider,
    ]) {
      fs.writeFileSync(cachePath, cacheText());
      oauthCalls = 0;
      const provider = new Provider({ configPath });
      const results = await Promise.all(
        Array.from({ length: 10 }, () => provider.resolveCredentials()),
      );
      expect(oauthCalls).toBe(1);
      expect(new Set(results.map((c) => c.accessKeyId))).toEqual(
        new Set(["AK1"]),
      );
    }
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it("does not cache a failed shared resolve", async () => {
    oauthStatus = 500;
    const provider = new CLIConfigCredentialProvider({ configPath });
    const failures = await Promise.allSettled(
      Array.from({ length: 5 }, () => provider.resolveCredentials()),
    );
    expect(failures.every((r) => r.status === "rejected")).toBe(true);
    expect(oauthCalls).toBe(1);
    oauthStatus = 200;
    expect((await provider.resolveCredentials()).accessKeyId).toBe("AK2");
  });

  it("asks to run 'bp login' when the refresh_token is rejected", async () => {
    oauthStatus = 400;
    oauthHandler = () => ({ error: "invalid_grant" });
    const before = read();
    await expect(
      refreshCliCredentials({ configPath: configPath }),
    ).rejects.toThrow("please run 'bp login'");
    expect(read()).toBe(before);
    expect(fs.existsSync(lockPath())).toBe(false);
  });

  it("returns credentials without refresh for non token-cache modes", async () => {
    const result = await refreshCliCredentials({
      configPath: configPath,
      profile: "ak",
    });
    expect(result).toMatchObject({ refreshed: false, persisted: false });
    expect(result.credentials.accessKeyId).toBe("AKX");
  });

  it("saveTokenCacheFile / removeTokenCacheFile delete the lock first", () => {
    fs.writeFileSync(lockPath(), '{"token":"busy"}');
    saveTokenCacheFile(cachePath, '{"access_token":"x","n":12345678901234567890}');
    expect(read()).toBe('{"access_token":"x","n":12345678901234567890}');
    expect(fs.existsSync(lockPath())).toBe(false);

    const nested = path.join(dir, "new", "cache", "a.json");
    saveTokenCacheFile(nested, "{}");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.dirname(nested)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(nested).mode & 0o777).toBe(0o600);
    }
    expect(() => saveTokenCacheFile(nested, "[1]")).toThrow(
      "not a valid JSON object",
    );

    fs.writeFileSync(lockPath(), '{"token":"busy"}');
    removeTokenCacheFile(cachePath);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(fs.existsSync(lockPath())).toBe(false);
    expect(() => removeTokenCacheFile(cachePath)).not.toThrow();
  });

  describe("SSO", () => {
    const startUrl = "https://example.byteplus.com/start";
    const sessionName = "my-sso";
    let ssoCachePath: string;

    beforeEach(() => {
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          current: "sso",
          profiles: {
            sso: {
              mode: "sso",
              "sso-session-name": sessionName,
              "account-id": "2000012345",
              "role-name": "demo-role",
            },
          },
          "sso-session": {
            [sessionName]: { "start-url": startUrl, region: "ap-southeast-1" },
          },
        }),
      );
      const ssoDir = path.join(dir, "sso", "cache");
      fs.mkdirSync(ssoDir, { recursive: true });
      ssoCachePath = ssoTokenCachePath(ssoDir, startUrl, sessionName);
      fs.writeFileSync(
        ssoCachePath,
        JSON.stringify({
          start_url: startUrl,
          session_name: sessionName,
          access_token: "old-at",
          refresh_token: "sso-rt",
          client_id: "cid",
          client_secret: "csecret",
          expires_at: new Date(Date.now() - 3600_000).toISOString(),
        }).replace(/}$/, `,"x_unknown":${BIG_INT_TEXT}}`),
      );
    });

    function mockSsoRequests(provider: CLIConfigCredentialProvider) {
      const calls: string[] = [];
      (provider as any).requestJson = async (
        method: string,
        url: string,
        _body: unknown,
        headers: Record<string, string> = {},
      ) => {
        if (method === "POST") {
          calls.push("oauth");
          return { access_token: "new-at", expires_in: 3600 };
        }
        // Portal 调用时 OAuth token 应已写回（persist 模式）。
        const onDisk = JSON.parse(fs.readFileSync(ssoCachePath, "utf-8"));
        calls.push(`portal:${headers["x-bd-cloudidentity-bearer-token"]}:${onDisk.access_token}`);
        return {
          Result: {
            RoleCredentials: {
              AccessKeyId: "sso-ak",
              SecretAccessKey: "sso-sk",
              SessionToken: "sso-st",
              Expiration: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        };
      };
      return calls;
    }

    it("asks to run 'bp sso login' when the SSO refresh_token is rejected", async () => {
      const provider = new CLIConfigCredentialProvider({
        configPath: configPath,
      });
      (provider as any).requestJson = async () => {
        const err: any = new Error('HTTP 400: {"error":"invalid_grant"}');
        err.statusCode = 400;
        err.rawBody = '{"error":"invalid_grant"}';
        throw err;
      };
      await expect(provider.resolveCredentials()).rejects.toThrow(
        "please run 'bp sso login'",
      );
    });

    it("default provider does not write the SSO cache", async () => {
      const before = fs.readFileSync(ssoCachePath, "utf-8");
      const provider = new CLIConfigCredentialProvider({
        configPath: configPath,
      });
      const calls = mockSsoRequests(provider);
      await provider.resolveCredentials();
      expect(calls).toEqual(["oauth", "portal:new-at:old-at"]);
      expect(fs.readFileSync(ssoCachePath, "utf-8")).toBe(before);
      expect(fs.existsSync(`${ssoCachePath}.lock`)).toBe(false);
    });

    it("persists the OAuth token before calling Portal and is reused", async () => {
      const provider = new PersistentCLIConfigCredentialProvider({
        configPath: configPath,
      });
      const calls = mockSsoRequests(provider);
      const creds = await provider.resolveCredentials();
      expect(creds.accessKeyId).toBe("sso-ak");
      expect(calls).toEqual(["oauth", "portal:new-at:new-at"]);
      expect(provider.lastPersistError()).toBeUndefined();

      const text = fs.readFileSync(ssoCachePath, "utf-8");
      const data = JSON.parse(text);
      expect(data.refresh_token).toBe("sso-rt");
      expect(data.client_secret).toBe("csecret");
      expect(data.expires_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      expect(text).toContain(`"x_unknown": ${BIG_INT_TEXT}`);
      // SDK 不把角色 STS 写入 cache。
      expect(text).not.toContain("sso-ak");

      const next = new CLIConfigCredentialProvider({
        configPath: configPath,
      });
      const nextCalls = mockSsoRequests(next);
      await next.resolveCredentials();
      expect(nextCalls).toEqual(["portal:new-at:new-at"]);
    });
  });
});
