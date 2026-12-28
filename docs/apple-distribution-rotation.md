# Apple Distribution Rotation

`apple-distribution-rotate` is a generic local macOS tool for propagating a canonical certificate-only 1Password Secure Note to mapped app `ios-store` items. It reads secrets through Monosecret, uses the configured local desktop `op` CLI only for metadata checks and deliberate JSON-stdin writes, and issues fresh per-app App Store provisioning profiles through the Apple App Store Connect API for the exact distribution certificate and bundle.

The tool never issues or revokes certificates, never writes secrets to disk, never puts secret values in argv or logs, and never installs or loads its launchd template.

## Config Contract

The JSON config is operator-local and must live outside this repository. It contains identifiers and references only, never secret values. The canonical Secure Note has exactly these three signing fields:

- `IOS_TEAM_ID`
- `IOS_DISTRIBUTION_CERTIFICATE_P12` (base64 PKCS#12)
- `IOS_DISTRIBUTION_CERTIFICATE_PASSWORD`

The dedicated App Store Connect Release Signing API item has `ASC_ISSUER_ID`, `ASC_KEY_ID`, and `ASC_PRIVATE_KEY` (raw PEM). Declare those and the three canonical fields in Monosecret through the configured desktop/operator route, then reference the resulting Monosecret names in `monosecret.secrets`.

```json
{
  "config_version": 1,
  "state_dir": "<absolute-operator-state-directory>",
  "binaries": {
    "op": "<absolute-path-to-op>",
    "monosecret": "<absolute-path-to-monosecret>",
    "openssl": "<absolute-path-to-openssl>"
  },
  "op": {
    "account": "<optional-configured-op-account>",
    "config_dir": "<optional-absolute-op-config-directory>"
  },
  "monosecret": {
    "file": "<absolute-path-to-operator-monosecret.toml>",
    "reason": "rotate Apple distribution assets",
    "secrets": {
      "team_id": "<monosecret-name-for-IOS_TEAM_ID>",
      "certificate_p12": "<monosecret-name-for-IOS_DISTRIBUTION_CERTIFICATE_P12>",
      "certificate_password": "<monosecret-name-for-IOS_DISTRIBUTION_CERTIFICATE_PASSWORD>",
      "asc_issuer_id": "<monosecret-name-for-ASC_ISSUER_ID>",
      "asc_key_id": "<monosecret-name-for-ASC_KEY_ID>",
      "asc_private_key": "<monosecret-name-for-ASC_PRIVATE_KEY>"
    }
  },
  "source": {
    "vault": "<canonical-secure-note-vault>",
    "item_id": "<canonical-secure-note-item-id>"
  },
  "apple": {
    "api_base_url": "https://api.appstoreconnect.apple.com",
    "cms_ca_file": "<absolute-path-to-apple-cms-trust-anchor-pem>",
    "profile_name_prefix": "ios-store",
    "certificate_types": ["IOS_DISTRIBUTION", "DISTRIBUTION"],
    "request_timeout_seconds": 30
  },
  "apps": [
    {
      "name": "<unique-app-label>",
      "bundle_id": "<app-bundle-id>",
      "vault": "<ios-store-vault>",
      "item_id": "<ios-store-item-id>",
      "fields": {
        "team_id": "<team-id-field-label>",
        "certificate_p12": "<p12-field-label>",
        "certificate_password": "<password-field-label>",
        "profile": "<profile-field-label>"
      }
    }
  ]
}
```

Config notes:

- `config_version` must be `1`; unknown keys are rejected.
- Every path in `binaries`, `monosecret.file`, `apple.cms_ca_file`, `state_dir`, and optional `op.config_dir` must be absolute. Binary paths must be executable files. This keeps launchd runs independent of interactive shell PATH setup.
- `monosecret.secrets` is a mapping from the six logical roles to Monosecret secret names. The three canonical fields must resolve to the Secure Note values and the three `asc_*` entries to the dedicated Release Signing API item fields. `ASC_PRIVATE_KEY` is the raw `.p8` PEM text.
- `op.account` and `op.config_dir` select the configured local desktop `op` account/config; the `op` object may be omitted to use `op`'s local defaults. The tool strips `OP_SERVICE_ACCOUNT_TOKEN`, `OP_CONNECT_*`, `OP_ACCOUNT`, and `OP_SESSION_*` from every `op` subprocess environment so these calls use the configured desktop authentication rather than an ambient service-account token.
- `apple.api_base_url` defaults to `https://api.appstoreconnect.apple.com`; plain HTTP is allowed only on loopback for local tests. `cms_ca_file` is a PEM trust-anchor bundle used by `openssl cms -verify` for provisioning profile CMS signatures.
- `apps[].fields` maps the four destination field labels: team id, P12, P12 password, and provisioning profile. Labels must be distinct within an app. App names and destination `(vault, item_id)` pairs must be unique.
- Only the App Store Connect API and provider references live in config. No certificate bytes, profile bytes, passwords, API keys, or tokens belong in this file.

## Commands

Run the tool through its deployed path or directly from the checkout:

```sh
apple-distribution-rotate --config "<operator-config.json>" rotate
apple-distribution-rotate --config "<operator-config.json>" tick
apple-distribution-rotate --config "<operator-config.json>" recover
apple-distribution-rotate --config "<operator-config.json>" status
```

- `rotate`: deliberate full rotation entry. It reads the current Secure Note metadata version, then re-propagates every mapped app even when the version is unchanged. It can supersede a partial checkpoint.
- `tick`: periodic launchd entry. After acquiring the lock and checking for a partial checkpoint, it calls only `op item list --vault ... --categories "Secure Note" --format json` to read the canonical note's metadata `version`. If the checkpoint is complete for that item and version, it exits `0` without invoking Monosecret, App Store Connect, or `op item edit`. A changed version (or missing checkpoint) starts a rotation.
- `recover`: explicit recovery entry for a partial checkpoint. It verifies the canonical note version is still the checkpoint version, re-reads secrets through Monosecret, leaves completed apps untouched, and retries only pending or failed apps. If the note changed, it fails closed and requires an explicit `rotate`.
- `status`: prints the non-secret checkpoint JSON without invoking Monosecret or `op`.

## Rotation Flow

1. Acquire `state_dir/lock` with a non-blocking exclusive `flock`. A concurrent `tick` exits `0` with a locked message; explicit commands fail without changing state.
2. Save a new non-secret checkpoint with every app pending before any secret read. If a run stops early, the next `tick` reports the partial checkpoint and exits non-zero instead of retrying in the background.
3. Read all six secrets with `monosecret -f <file> --reason <reason> get <name>` using captured stdin/stdout pipes. Values are held only in process memory.
4. Decode the P12 in memory with `openssl pkcs12` using file descriptors for the P12 and password. Verify:
   - the P12 password unlocks the bundle;
   - exactly one private key is present and its public key matches exactly one leaf certificate;
   - the leaf certificate subject `OU` and `UID` both equal `IOS_TEAM_ID`;
   - the certificate is currently valid, `CA:FALSE`, and carries the Code Signing extended key usage.
5. Build an App Store Connect ES256 JWT in memory from the Monosecret-provided issuer id, key id, and raw PEM key. The key is passed to `openssl` over a file descriptor and the DER signature is converted to raw `R || S`.
6. List App Store Connect certificates and locate the resource whose `certificateContent` equals the exact P12 leaf certificate DER and whose type is allowed and not expired. It never calls certificate create or revoke endpoints. Missing certificates are a hard failure.
7. For each pending app:
   - Resolve its bundle resource by `filter[identifier]` and require the bundle's `seedId` to equal `IOS_TEAM_ID`.
   - Create a fresh `IOS_APP_STORE` profile bound to that exact bundle resource and exact certificate resource, with a unique timestamped name.
   - Decode `profileContent`, verify CMS signature and trust chain with `cms_ca_file`, then verify `TeamIdentifier`, expiry, exact `application-identifier` (`<team>.<bundle>`), team entitlement, `get-task-allow == false`, absence of device provisioning, exact embedded certificate set, and API response UUID/type/state metadata.
   - Write the app's `ios-store` item with `op item edit <item-id> --vault <vault>` and a partial JSON template on stdin containing only the four configured fields, preserving unrelated item fields via the CLI's template merge. Values never appear in argv. New fields use `STRING` for the team id and `CONCEALED` for the P12, password, and profile; existing labels are updated by label.
   - Checkpoint the app as complete atomically (mode `0600`) before moving to the next app. Failures are recorded as safe error codes and the remaining apps are still attempted once.
8. Only if every app is complete, re-check the canonical note metadata version and mark the checkpoint complete. If the note changed mid-run, the run remains partial and requires an explicit `rotate`.

## Verification Before Write

Every generated profile is rejected before any 1Password write unless all of the following hold:

- CMS signature verifies against `apple.cms_ca_file`.
- The signed plist contains `TeamIdentifier` with the canonical team id.
- Profile `ExpirationDate` is in the future and the P12 certificate is currently valid.
- Entitlements contain `application-identifier == <team>.<bundle>`, `com.apple.developer.team-identifier == <team>`, and `get-task-allow == false`.
- `ProvisionedDevices` is absent/empty and `ProvisionsAllDevices` is not true.
- `DeveloperCertificates` contains exactly the P12 leaf certificate DER.
- The profile resource reports `IOS_APP_STORE`/`ACTIVE` when those attributes are present and its UUID matches the plist UUID when supplied.
- The P12 private key matches the P12 leaf certificate, and that leaf certificate matches the App Store Connect certificate resource exactly.

## Checkpoint, Partial Failure, and Recovery

`state_dir/state.json` stores only non-secret metadata: schema version, run id, source item id/version, certificate SHA-256 fingerprint, per-app status/error code, profile UUID/name, and timestamps. It never stores P12 contents, passwords, PEM keys, JWTs, or profile CMS. Atomic temp files are created inside `state_dir` with mode `0600` and replaced into place; the state directory is created with mode `0700`.

There are no blind retries:

- Network requests and `op` calls are single attempts with no retry loop.
- `tick` never retries a partial checkpoint; it reports the partial state and exits non-zero.
- `recover` is explicit and only retries incomplete apps using the same source metadata version and certificate fingerprint.
- A failed app is checkpointed with an error code, completed apps remain checkpointed, and the report lists each app status plus the recovery command.
- If the canonical note version or certificate fingerprint changes during recovery, recovery fails and requires an explicit `rotate`.

## Launchd Template

The template lives at [org.dotfiles.apple-distribution-rotate.plist.template](../Configs/scripts/.local/share/apple-distribution-rotate/org.dotfiles.apple-distribution-rotate.plist.template). It is intentionally not installed or loaded by Tuckr or setup.

To use it manually on macOS:

1. Copy the template outside the repository, for example to an operator work directory.
2. Replace `__TOOL_PATH__` (absolute path to `apple-distribution-rotate`), `__CONFIG_PATH__` (absolute operator-local JSON config path), `__LOG_PATH__` (absolute log file path), and `__PATH__` (absolute directories containing the configured binaries and Python).
3. Validate the rendered file with `plutil -lint <rendered.plist>`.
4. Copy it to `~/Library/LaunchAgents/org.dotfiles.apple-distribution-rotate.plist` and load it manually if desired.

The template runs `tick` every 900 seconds with `RunAtLoad = false`, `KeepAlive = false`, and `ProcessType = Background`. Its stdout/stderr log receives only non-secret status lines from `tick`, such as no-op, partial failure summaries, or completion summaries.

## Tests

The test suite uses synthetic certificates, a loopback fake App Store Connect server, fake `op` and `monosecret` executables, and an `openssl` wrapper that records argv. It never contacts a live API or reads real secrets:

```sh
python3 -m unittest discover -s tests -p test_apple_distribution_rotation.py -v
```

Coverage includes initial propagation, simulated certificate renewal, metadata-only no-op ticks, partial write failure with explicit recovery and no background retry, lock contention, verification rejections, config contract checks, and the launchd template.
