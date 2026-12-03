[← Overview](0-Overview.md) | Credentials [(中文)](1-Credentials-zh.md) | [Endpoint Configuration →](2-Endpoint.md)

---

## Credentials

To ensure secure resource access, the BytePlus Node.js SDK supports both explicit credentials and automatic resolution via `CredentialProvider`.

### CredentialProvider Overview

| Provider                                | Purpose                          | Auto-Refresh              | Typical Scenario                      |
| --------------------------------------- | -------------------------------- | ------------------------- | ------------------------------------- |
| `StaticCredentialProvider`              | Static AK/SK(/Token)             | No                        | Server-side long-term credentials     |
| `StsAssumeRoleProvider`                 | STS AssumeRole                   | Yes                       | Role assumption temporary credentials |
| `OidcCredentialProvider`                | STS AssumeRoleWithOIDC           | Yes                       | OIDC federated identity               |
| `SamlCredentialProvider`                | STS AssumeRoleWithSAML           | Yes                       | SAML federated identity               |
| `EnvironmentVariableCredentialProvider` | Read environment variables       | No                        | CI/CD, container injection            |
| `CLIConfigCredentialProvider`           | Read `~/.byteplus/config.json` | No                        | Reuse CLI configuration               |
| `EcsRoleCredentialProvider`             | Read ECS IMDS                    | Yes                       | ECS instance role                     |
| `DefaultCredentialProvider`             | Default chain wrapper            | Depends on proxy Provider | No AK/SK in business code             |
| `CLIOrDefaultCredentialProvider`        | CLI profile, else default chain  | Depends on selection      | Behave like the CLI                   |

### AK/SK Configuration

AK/SK is a pair of permanent access keys created by BytePlus users in the console. The SDK uses these keys to sign each request for authentication.

> ⚠️ **Important**
>
> 1. Never embed or expose AK/SK in client-side code.
> 2. Use configuration centers or environment variables to store keys.
> 3. Configure least-privilege access policies.

#### 1. Configure in Code (⚠️ Not Recommended)

```typescript
import { ECSClient } from "@byteplus/ecs";

const client = new ECSClient({
  accessKeyId: "YOUR_AK",
  secretAccessKey: "YOUR_SK",
  region: "ap-southeast-1",
});
```

#### 2. Use Environment Variables (Recommended)

The SDK automatically reads the following environment variables:

- **Access Key ID**: `BYTEPLUS_ACCESS_KEY`
- **Secret Access Key**: `BYTEPLUS_SECRET_KEY`

```bash
export BYTEPLUS_ACCESS_KEY="YOUR_AK"
export BYTEPLUS_SECRET_KEY="YOUR_SK"
```

```typescript
const client = new ECSClient({ region: "ap-southeast-1" });
```

### STS Token Configuration

STS (Security Token Service) is a temporary credential mechanism provided by BytePlus. Developers call the STS API on the server side to obtain temporary credentials (temporary AK, SK, and Token) with a configurable expiry, suitable for scenarios with high security requirements.

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required, avoid granting full resource/action access with \* wildcards.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

```typescript
const client = new ECSClient({
  accessKeyId: "YOUR_TEMP_AK",
  secretAccessKey: "YOUR_TEMP_SK",
  sessionToken: "YOUR_SESSION_TOKEN",
  region: "ap-southeast-1",
});

// Or via environment variable:
// export BYTEPLUS_SESSION_TOKEN="YOUR_SESSION_TOKEN"
```

### STS AssumeRole Example

STS AssumeRole is a temporary credential mechanism provided by BytePlus. It uses an IAM sub-account role to perform the AssumeRole operation, then obtains temporary credentials to make API requests.

Reference: https://www.byteplus.com/docs/6257/86374

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

```typescript
import { StsAssumeRoleProvider } from "@byteplus/sdk-core";
import { ECSClient } from "@byteplus/ecs";

const credentialProvider = new StsAssumeRoleProvider({
  accessKeyId: "ASSUME_ROLE_CALLER_AK",
  secretAccessKey: "ASSUME_ROLE_CALLER_SK",
  roleTrn: "trn:iam::2110400000:role/role123",
  region: "ap-southeast-1",
  host: "sts.ap-southeast-1.byteplusapi.com",
  protocol: "https",
  durationSeconds: 3600,
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["iam:ListUsers"],"Resource":["*"]}]}',
  tags: [{ Key: "project", Value: "sdk-test" }],
  proxyUrl: "http://127.0.0.1:8080", // Optional: proxy address used for STS requests
  caFile: "/path/to/custom-ca.pem", // Optional: path to a custom CA certificate file
  insecureSkipVerify: false, // Optional: whether to skip TLS certificate verification, default false, for debugging only, do not use in production
});

const client = new ECSClient({
  region: "ap-southeast-1",
  credentialProvider,
});
```

### STS AssumeRoleWithOIDC Example

`OidcCredentialProvider` obtains temporary credentials via STS `AssumeRoleWithOIDC`. Suitable for scenarios where an OIDC identity provider is already integrated. It uses an OIDC Token to perform the AssumeRoleWithOIDC operation to obtain temporary credentials for API requests.

Reference: https://www.byteplus.com/docs/6257/1494877

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required, avoid granting full resource/action access with \* wildcards.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

Supported environment variables:

| Variable                            | Description                  | Required |
| ----------------------------------- | ---------------------------- | :------: |
| `BYTEPLUS_OIDC_ROLE_TRN`          | Role TRN to assume           |    ✅    |
| `BYTEPLUS_OIDC_TOKEN_FILE`        | OIDC token file path         |    ✅    |
| `BYTEPLUS_OIDC_ROLE_SESSION_NAME` | Role session name            |    ❌    |
| `BYTEPLUS_OIDC_ROLE_POLICY`       | Session policy (JSON string) |    ❌    |
| `BYTEPLUS_OIDC_STS_ENDPOINT`      | Custom STS endpoint          |    ❌    |

```typescript
import { OidcCredentialProvider } from "@byteplus/sdk-core";
import { ECSClient } from "@byteplus/ecs";

// Explicit parameters (all options)
const credentialProvider = new OidcCredentialProvider({
  roleTrn: "trn:iam::2110400000:role/oidc-role",
  oidcTokenFile: "/path/to/oidc/token",
  roleSessionName: "my-session",
  host: "sts.ap-southeast-1.byteplusapi.com",
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["ecs:Describe*"],"Resource":["*"]}]}',
  proxyUrl: "http://127.0.0.1:8080", // Optional: proxy address used for STS requests
  caFile: "/path/to/custom-ca.pem", // Optional: path to a custom CA certificate file
  insecureSkipVerify: false, // Optional: whether to skip TLS certificate verification, default false, for debugging only, do not use in production
});

// Or auto-read from environment variables (no-arg constructor)
const credentialProvider2 = new OidcCredentialProvider();

const client = new ECSClient({
  region: "ap-southeast-1",
  credentialProvider,
});
```

### STS AssumeRoleWithSAML Example

`SamlCredentialProvider` obtains temporary credentials via STS `AssumeRoleWithSAML`. Suitable for SAML federated identity scenarios. It uses a SAML assertion to perform the AssumeRoleWithSAML operation to obtain temporary credentials for API requests.

Reference: https://www.byteplus.com/docs/6257/1631607

> ⚠️ **Important**
>
> 1. Least privilege: only grant the minimum permissions required, avoid granting full resource/action access with \* wildcards.
> 2. Set a reasonable expiry: the shorter the safer, recommended no more than 1 hour.

Supported environment variables:

| Variable                       | Description                     | Required |
| ------------------------------ | ------------------------------- | :------: |
| `BYTEPLUS_SAML_ROLE_TRN`     | Role TRN to assume              |    ✅    |
| `BYTEPLUS_SAML_ACCOUNT_ID`   | BytePlus account ID           |    ✅    |
| `BYTEPLUS_SAML_PROVIDER_TRN` | SAML identity provider TRN      |    ✅    |
| `BYTEPLUS_SAML_ASSERTION`    | SAML assertion (Base64 encoded) |    ✅    |
| `BYTEPLUS_SAML_ENDPOINT`     | Custom STS endpoint             |    ❌    |
| `BYTEPLUS_SAML_POLICY`       | Session policy (JSON string)    |    ❌    |

```typescript
import { SamlCredentialProvider } from "@byteplus/sdk-core";
import { ECSClient } from "@byteplus/ecs";

// Explicit parameters (all options)
const credentialProvider = new SamlCredentialProvider({
  roleTrn: "trn:iam::2110400000:role/saml-role",
  accountId: "2110400000",
  samlProviderTrn: "trn:iam::2110400000:saml-provider/my-provider",
  samlAssertion: "BASE64_ENCODED_SAML_ASSERTION",
  host: "sts.ap-southeast-1.byteplusapi.com",
  policy:
    '{"Statement":[{"Effect":"Allow","Action":["ecs:Describe*"],"Resource":["*"]}]}',
  proxyUrl: "http://127.0.0.1:8080", // Optional: proxy address used for STS requests
  caFile: "/path/to/custom-ca.pem", // Optional: path to a custom CA certificate file
  insecureSkipVerify: false, // Optional: whether to skip TLS certificate verification, default false, for debugging only, do not use in production
});

// Or auto-read from environment variables (no-arg constructor)
const credentialProvider2 = new SamlCredentialProvider();

const client = new ECSClient({
  region: "ap-southeast-1",
  credentialProvider,
});
```

### Environment Variable Credential Provider

`EnvironmentVariableCredentialProvider` reads the following environment variables:

- `BYTEPLUS_ACCESS_KEY_ID` / `BYTEPLUS_ACCESS_KEY`
- `BYTEPLUS_SECRET_ACCESS_KEY` / `BYTEPLUS_SECRET_KEY`
- `BYTEPLUS_SESSION_TOKEN` (optional)

```typescript
import { ECSClient } from "@byteplus/ecs";
import { EnvironmentVariableCredentialProvider } from "@byteplus/sdk-core";

const credentialProvider = new EnvironmentVariableCredentialProvider();
const client = new ECSClient({
  region: "ap-southeast-1",
  credentialProvider,
});
```

### CLI Config Credential Provider

`CLIConfigCredentialProvider` reads from `~/.byteplus/config.json` by default.

- Config file priority: constructor option `configPath` > `BYTEPLUS_CLI_CONFIG_FILE` env var > default path `~/.byteplus/config.json`
- Profile priority: constructor option `profile` > `BYTEPLUS_PROFILE` / `BYTEPLUS_CLI_PROFILE` > `current` in the config file > `default`

```typescript
import { ECSClient } from "@byteplus/ecs";
import { CLIConfigCredentialProvider } from "@byteplus/sdk-core";

const credentialProvider = new CLIConfigCredentialProvider();
const client = new ECSClient({
  region: "ap-southeast-1",
  credentialProvider,
});
```

#### Runtime refresh behavior (sso / console-login)

For `sso` and `console-login` profiles the SDK offers two refresh modes:

- **Default (`CLIConfigCredentialProvider` / `DefaultCredentialProvider`): refresh in memory only.**
  Every time credentials need renewal, the SDK re-reads `~/.byteplus/login/cache/*.json`
  (console-login, or `BYTEPLUS_LOGIN_CACHE_DIRECTORY`) or `~/.byteplus/sso/cache/*.json`
  (SSO). If the cached `access_token` is not within its 60-second expiry window it is used
  directly; otherwise the cached `refresh_token` is used to call OAuth `/token`, and the
  result is kept in memory only — no file is written. In SSO mode the SDK then calls
  Portal `GetRoleCredentials` to obtain the STS credentials.
- **Explicit refresh (`refreshCliCredentials`): refresh and write back to the cache.**
  Intended for `bp` and other command-line tools that consume CLI credentials: call it at
  the start of each command; when the `access_token` has expired it is refreshed and
  written back, so later processes (including the default mode) reuse it instead of
  refreshing again. The result contains `credentials`, `refreshed`, `persisted` and
  `persistError`. Other modes (such as `ak`) return the credentials directly with
  `refreshed` set to `false`.

Explicit refresh follows the shared cache protocol used by `bp` and all language SDKs
(implementation: [`CLITokenCacheStore.ts`](../packages/sdk-core/src/credentials/CLITokenCacheStore.ts),
[`CLIConfigCredentialProvider.ts`](../packages/sdk-core/src/credentials/CLIConfigCredentialProvider.ts)):

- The OAuth refresh itself is not locked; the write-back holds `<cache file>.lock`
  (created atomically with O_EXCL). If the lock already exists, the write-back is skipped;
  a lock file older than 10 seconds (by modification time) is treated as stale, removed,
  and acquisition is retried once. The cache is re-read after acquiring the lock; right
  before the rename the SDK re-checks that the lock is still its own and the cache is
  byte-identical to the copy re-read under the lock, and abandons the write-back if a
  login / logout happened in between (credentials are still returned). This narrows,
  but cannot fully close, the window against a concurrent login / logout: in rare
  timing, a cache may reappear once after logout, or one new login may be overwritten;
  simply run `bp logout` / `bp login` again.
- If the cache has been deleted (`bp logout` / `bp sso logout`) it is not recreated; if it
  has been updated by another process, the write-back is abandoned. In both cases
  `persisted` is `false` and `persistError` is `undefined`.
- The write-back uses the latest on-disk content as the base, overwrites only the
  refreshed top-level fields, keeps all other fields verbatim (including large integers),
  and atomically replaces the file via a temporary file + rename.
- When the write-back fails (directory not writable, disk full, ...), `persistError`
  carries the reason; the returned credentials are still valid, the cache file is left
  unchanged, and the next process will refresh again.
- `bp login` / `bp logout` take precedence: they remove the lock file first and then write
  or delete the cache. CLI tools built on this SDK can use `saveTokenCacheFile` /
  `removeTokenCacheFile` (cache paths via `loginTokenCachePath` /
  `ssoTokenCachePath`) for the same behavior.
- For long-lived credential objects (e.g. long-running processes), use
  `PersistentCLIConfigCredentialProvider`; later renewals are written back as well, and
  `lastPersistError()` returns the most recent write-back failure.
- The SDK never writes `config.json`; SSO role STS credentials are kept in memory only.

Common behavior of both modes:

- **Logout**: once the cache is deleted, the SDK no longer renews with the in-memory
  `refresh_token`; STS credentials already obtained remain usable until they expire.
- **Rejected refresh_token**: when the server rejects the `refresh_token`, the SDK raises
  an error asking you to run `bp login` (console-login) or `bp sso login` (SSO).
- **Concurrency**: concurrent calls on the same provider instance share a single
  resolution / refresh.

```typescript
import { refreshCliCredentials } from "@byteplus/sdk-core";

// Default config file; profile chosen by BYTEPLUS_PROFILE / BYTEPLUS_CLI_PROFILE > current > default; pass { configPath, profile } to override.
const result = await refreshCliCredentials();
if (result.persistError) {
  // Credentials are usable; they just could not be written back to the cache.
}
console.log(result.credentials.accessKeyId);
```

### CLI Profile or Default Chain Provider

`CLIOrDefaultCredentialProvider` selects credentials the same way the `bp` CLI does:
it uses a CLI profile when one is selected and falls back to `DefaultCredentialProvider`
otherwise. It is intended for tools that should behave like `bp` (implementation:
[`CLIOrDefaultCredentialProvider.ts`](../packages/sdk-core/src/credentials/CLIOrDefaultCredentialProvider.ts)).

Selection happens once, in the constructor (options: `profile`, `configPath`):

1. Load the config file: `configPath` > `BYTEPLUS_CLI_CONFIG_FILE` > `~/.byteplus/config.json`. A missing, unreadable
   or malformed (non-JSON-object) config file is treated as "no config", like `bp`.
2. `profile` (trimmed, non-empty) is an explicit selection: the profile must exist, otherwise
   the constructor throws `profile '<name>' not found in config file.` (also when there is no
   config file). Source: `explicit`.
3. Otherwise the first non-empty value of `current` in the config file, `BYTEPLUS_PROFILE`,
   `BYTEPLUS_CLI_PROFILE` is used (**`current` takes precedence over the environment variables**,
   unlike `CLIConfigCredentialProvider` used on its own). If that profile exists it is
   selected (source `current` / `env:BYTEPLUS_PROFILE` / `env:BYTEPLUS_CLI_PROFILE`); if it does not exist the
   default chain is used, without trying the next candidate.
4. A selected profile is resolved by `CLIConfigCredentialProvider` with the profile name and
   config path passed explicitly, so environment AK/SK or profile variables never override it.
5. With no selected profile: if `BYTEPLUS_DISABLE_DEFAULT_CREDENTIALS=true` the constructor throws; otherwise
   `DefaultCredentialProvider` is used (source `default-chain`).

The instance exposes read-only `profileName` (`null` for the default chain), `source` and
`usesDefaultChain`. Like the other providers it refreshes in memory only and writes no files;
use `refreshCliCredentials` to write the CLI token cache back.

```typescript
import { ECSClient } from "@byteplus/ecs";
import { CLIOrDefaultCredentialProvider } from "@byteplus/sdk-core";

const credentialProvider = new CLIOrDefaultCredentialProvider({ profile: process.env.MY_TOOL_PROFILE });
console.log(credentialProvider.profileName, credentialProvider.source);
const client = new ECSClient({ region: "ap-southeast-1", credentialProvider });
```

### ECS Role Credential Provider

`EcsRoleCredentialProvider` obtains temporary credentials from the ECS Instance Metadata Service (IMDSv2):

- `roleName` priority: constructor parameter > `BYTEPLUS_ECS_METADATA` > auto-detect from IMDS
- Disable switch: `BYTEPLUS_ECS_METADATA_DISABLED=true`
- IMDS endpoint: `http://100.96.0.96` (IMDSv2 token-based authentication)
- Credentials are automatically refreshed before expiration (5-minute buffer by default)

> ⚠️ **Notes**
>
> 1. Only works on ECS instances with an IAM role attached.
> 2. Pass `roleName` explicitly or set `BYTEPLUS_ECS_METADATA` to avoid ambiguity; otherwise the SDK auto-detects the role name from IMDS.

| Variable                           | Description                                                             |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `BYTEPLUS_ECS_METADATA`          | Specify ECS instance role name; if unset, auto-detected from IMDS       |
| `BYTEPLUS_ECS_METADATA_DISABLED` | Set to `true` to disable IMDS credential retrieval                      |

```typescript
import { EcsRoleCredentialProvider } from "@byteplus/sdk-core";
import { ECSClient } from "@byteplus/ecs";

// Explicit role name; omit roleName to read BYTEPLUS_ECS_METADATA or auto-detect from IMDS.
const credentialProvider = new EcsRoleCredentialProvider({
  roleName: "your-ecs-role-name",
});

// Custom timeout and retry
const credentialProvider2 = new EcsRoleCredentialProvider({
  roleName: "your-ecs-role-name",
  connectTimeout: 2, // Connect timeout (seconds), default 1
  readTimeout: 2, // Read timeout (seconds), default 1
  maxRetries: 5, // Max retry attempts, default 3
  retryInterval: 2, // Retry interval (seconds), default 1
  expiredBufferSeconds: 600, // Early refresh window (seconds), default 300
});

const client = new ECSClient({
  region: "ap-southeast-1",
  credentialProvider,
});
```

### DefaultCredentialProvider (Default Credential Chain)

`DefaultCredentialProvider` attempts to obtain credentials in the following order, returning the first successful result:

1. **EnvironmentVariableCredentialProvider** — read from environment variables
2. **OidcCredentialProvider** — obtain temporary credentials via OIDC
3. **CLIConfigCredentialProvider** — read from CLI config file
4. **EcsRoleCredentialProvider** — obtain temporary credentials via ECS IMDS (skipped when `BYTEPLUS_ECS_METADATA_DISABLED=true`)

```typescript
import { ECSClient } from "@byteplus/ecs";
import { DefaultCredentialProvider } from "@byteplus/sdk-core";

// Basic usage
const credentialProvider = new DefaultCredentialProvider();

const client = new ECSClient({
  region: "ap-southeast-1",
  credentialProvider,
});
```

With `DefaultCredentialProvider`, the SDK automatically traverses the credential chain without manually specifying AK/SK.

---

[← Overview](0-Overview.md) | Credentials [(中文)](1-Credentials-zh.md) | [Endpoint Configuration →](2-Endpoint.md)
