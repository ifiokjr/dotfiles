# Apple Distribution Rotation

`apple-distribution-rotate` is a generic local macOS tool for propagating a canonical certificate-only 1Password Secure Note to mapped app `ios-store` items. It reads secrets through one scoped Monosecret export, uses the configured local desktop `op` CLI with metadata-only list calls and JSON-stdin writes, and issues fresh per-app App Store provisioning profiles through the Apple App Store Connect API for the exact distribution certificate and bundle.

The tool never issues or revokes certificates, never writes secrets to disk, never puts secret values in argv or logs, and never installs or loads its launchd template.

## Config Contract

The JSON config is operator-local and must live outside this repository. It contains identifiers and references only, never secret values. The canonical Secure Note has exactly these three signing fields:

- `IOS_TEAM_ID`
- `IOS_DISTRIBUTION_CERTIFICATE_P12` (base64 PKCS#12)
- `IOS_DISTRIBUTION_CERTIFICATE_PASSWORD`

The dedicated App Store Connect Release Signing API item has `ASC_ISSUER_ID`, `ASC_KEY_ID`, and `ASC_PRIVATE_KEY` (raw PEM). Declare those and the three canonical fields in Monosecret through the configured desktop/operator route, then reference the resulting Monosecret names in `monosecret.secrets`. `monosecret.provider` must name the non-cached local desktop provider route used for the live export; the tool passes it explicitly so a cached route cannot satisfy a changed source.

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
    "provider": "<non-cached-desktop-provider-alias>",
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
- `monosecret.provider` is required. It must resolve through a live, non-cached desktop route rather than a cached alias. The tool passes it explicitly to `monosecret export --provider` and strips `MONOSECRET_*`/`SECRETSPEC_*` selection overrides from the child environment.
- `monosecret.secrets` maps the six logical roles to distinct Monosecret secret names. The three canonical fields must resolve to the Secure Note values and the three `asc_*` entries to the dedicated Release Signing API item fields. `ASC_PRIVATE_KEY` is the raw `.p8` PEM text.
- `op.account` and `op.config_dir` select the configured local desktop `op` account/config; the `op` object may be omitted to use `op`'s local defaults.
- Both `op` and `monosecret` subprocesses use a desktop-only environment: `OP_SERVICE_ACCOUNT_TOKEN`, `OP_CONNECT_*`, `OP_ACCOUNT`, `OP_SESSION_*`, `OP_CACHE`, `OP_FORMAT`, `OP_DEBUG`, `MONOSECRET_*`, and `SECRETSPEC_*` overrides are removed.
- `apple.api_base_url` defaults to `https://api.appstoreconnect.apple.com`; plain HTTP is allowed only on loopback for local tests. `cms_ca_file` is a PEM trust-anchor bundle used by `openssl cms -verify` for provisioning profile CMS signatures.
- `apps[].fields` maps the four destination field labels: team id, P12, P12 password, and provisioning profile. All four are written as `CONCEALED` fields, including the team id. Labels must be distinct within an app. App names and destination `(vault, item_id)` pairs must be unique.
- Only the App Store Connect API and provider references live in config. No certificate bytes, profile bytes, passwords, API keys, or tokens belong in this file.

## Commands

Run the tool through its deployed path or directly from the checkout:

```sh
apple-distribution-rotate --config "<operator-config.json>" rotate
apple-distribution-rotate --config "<operator-config.json>" tick
apple-distribution-rotate --config "<operator-config.json>" recover
apple-distribution-rotate --config "<operator-config.json>" status
```

- `rotate`: deliberate full rotation entry. It reads the current Secure Note metadata version, then re-propagates every mapped app even when the version is unchanged. It can supersede an incomplete checkpoint.
- `tick`: periodic launchd entry. After acquiring the lock, it checks for an `in_progress` or `partial` checkpoint and will not retry either automatically. For an idle or complete checkpoint it calls only `op --cache=false item list --vault ... --categories "Secure Note" --format json` to read the canonical note's metadata `version`. If the checkpoint is complete for that item and version, it exits `0` without invoking Monosecret, App Store Connect, or `op item edit`. A changed version (or missing checkpoint) starts a rotation.
- `recover`: explicit recovery entry for an `in_progress` or `partial` checkpoint. It verifies the canonical note version is still the checkpoint version, re-reads secrets through Monosecret, leaves completed apps untouched, and retries only incomplete apps. If the note changed, it fails closed and requires an explicit `rotate`.
- `status`: prints the non-secret checkpoint JSON without invoking Monosecret or `op`.

## Rotation Flow

1. Acquire `state_dir/lock` with a non-blocking exclusive `flock`. A concurrent `tick` exits `0` with a locked message; explicit commands fail without changing state.
2. Save a new non-secret checkpoint with status `in_progress` and every app pending before any secret read. A crashed or interrupted run leaves `in_progress`; `tick` reports it and exits non-zero rather than repeating it, and explicit `recover` is required.
3. Read the Secure Note metadata version, then resolve all six secrets with one `monosecret -f <file> --reason <reason> export --format json --include <six-names>` call scoped with `--provider <provider>`. Never issue separate `get` calls. Values are held only in process memory.
4. Re-read the canonical note metadata version immediately after export. If it changed during export, fail closed with `source_changed_during_export` before checkpointing a certificate fingerprint or updating any destination. This plus the non-cached desktop provider ensures a changed source cannot checkpoint stale cached values.
5. Decode the P12 in memory with `openssl pkcs12` using file descriptors for the P12 and password. Verify:
   - the P12 password unlocks the bundle;
   - exactly one private key is present and its public key matches exactly one leaf certificate;
   - the leaf certificate subject `OU` and `UID` both equal `IOS_TEAM_ID`;
   - the certificate is currently valid;
   - the actual `basicConstraints` extension is `CA:FALSE`, the actual `keyUsage` extension allows `Digital Signature`, and the actual `extendedKeyUsage` extension allows `Code Signing` (checks are scoped to extension output, not substring matching in the whole certificate text).
6. Capture pre-write destination item versions (`pre_write_versions`) from `op --cache=false item list --vault <vault> --format json` metadata for every mapped app and save them in the checkpoint before any edits. Existing checkpointed pre-write versions are preserved through failures and recovery.
7. Build an App Store Connect ES256 JWT in memory from the Monosecret-provided issuer id, key id, and raw PEM key. The key is passed to `openssl` over a file descriptor and the DER signature is converted to raw `R || S`.
8. List App Store Connect certificates and locate the resource whose `certificateContent` equals the exact P12 leaf certificate DER and whose type is allowed and not expired. It never calls certificate create or revoke endpoints. Missing certificates are a hard failure. All HTTP redirects are blocked, so Apple credentials are never forwarded to another origin.
9. For each pending app (stopping immediately after the first failure):
   - Capture the destination item's current version and a write-scoped snapshot via `op --cache=false item edit <item-id> --vault <vault> --dry-run --format json` with `{}` on stdin. No `op item get` or `op read` is used.
   - Fail closed on unsafe item shapes: missing/duplicate configured labels, duplicate labels, unsupported field types, or files/attachments. Existing non-target fields are retained in the full replacement template.
   - Resolve its bundle resource by `filter[identifier]` and require the bundle's `seedId` to equal `IOS_TEAM_ID`.
   - Create a fresh `IOS_APP_STORE` profile bound to that exact bundle resource and exact certificate resource, with a unique timestamped name. Record the created profile id in the checkpoint (`profile_id` and `created_profile_ids`) before verification and before any item write so orphans are recoverable.
   - Decode `profileContent`, verify CMS signature and trust chain with `cms_ca_file`, then verify `TeamIdentifier`, expiry, exact `application-identifier` (`<team>.<bundle>`), team entitlement, `get-task-allow == false`, absence of device provisioning, exact embedded certificate set, and API response UUID/type/state metadata.
   - Build a complete replacement JSON template from the snapshot, preserving every existing non-target field and updating all four configured labels with type `CONCEALED` (including the team field). Send it to `op --cache=false item edit <item-id> --vault <vault>` on stdin. Values never appear in argv.
   - Handle write uncertainty with verification before marking success: whether the edit command reports success, failure, or timeout, re-list destination metadata and require the item version to equal the attempt's pre-write version plus one, then capture a fresh write-scoped snapshot and verify the four target values/types and all preserved fields match the intended template. An unverified write is a failure, not a success.
   - Checkpoint the app as complete atomically (mode `0600`) before moving to the next app. On any app/vault or API failure, checkpoint `partial` with that app failed, leave later apps pending, stop attempting further vaults, and exit non-zero.
10. Only if every app is complete, re-check the canonical note metadata version and mark the checkpoint complete. If the note changed mid-run, the run remains partial and requires an explicit `rotate`.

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

## Checkpoint, Partial Failure, Recovery, and Rollback

`state_dir/state.json` stores only non-secret metadata: schema version, run id, source item id/version, certificate SHA-256 fingerprint, `pre_write_versions`, per-app status/error code, pre-write/post-write versions, created profile ids/UUIDs/names, and timestamps. It never stores P12 contents, passwords, PEM keys, JWTs, or profile CMS. Atomic temp files are created inside `state_dir` with mode `0600` and replaced into place; the state directory is created with mode `0700`.

There are no blind retries:

- Network requests and `op` calls are single attempts with no retry loop.
- `tick` never retries an `in_progress` or `partial` checkpoint; it reports the state and exits non-zero.
- `recover` is explicit and only retries incomplete apps using the same source metadata version and certificate fingerprint.
- After the first vault/API failure the run checkpoints `partial`, stops, and leaves later apps pending rather than continuing to other vaults.
- A failed app is checkpointed with an error code, completed apps remain checkpointed, and the report lists each app status plus the recovery command.
- If the canonical note version or certificate fingerprint changes during recovery, recovery fails and requires an explicit `rotate`.

Manual rollback and orphan recovery:

- The checkpoint records each app's original `pre_write_version` (and top-level `pre_write_versions`) before edits and preserves those values through failures and recovery. To roll back an app, use 1Password item history (previous versions) in the desktop app or web vault to restore the item to the recorded pre-write version. The tool never performs automatic rollback and never reads item fields through `op item get` or `op read`.
- Every created profile id is appended to `created_profile_ids` (and the latest to `profile_id`) before writes. If a run fails, crashes, or cannot verify a write, use those ids in App Store Connect to identify and manually remove any unused orphan profile; the tool does not delete profiles or revoke certificates.

## Launchd Template

The template lives at [org.dotfiles.apple-distribution-rotate.plist.template](../Configs/scripts/.local/share/apple-distribution-rotate/org.dotfiles.apple-distribution-rotate.plist.template). It is intentionally not installed or loaded by Tuckr or setup.

To use it manually on macOS:

1. Copy the template outside the repository, for example to an operator work directory.
2. Replace `__TOOL_PATH__` (absolute path to `apple-distribution-rotate`), `__CONFIG_PATH__` (absolute operator-local JSON config path), `__LOG_PATH__` (absolute log file path), and `__PATH__` (absolute directories containing the configured binaries and Python).
3. Validate the rendered file with `plutil -lint <rendered.plist>`.
4. Copy it to `~/Library/LaunchAgents/org.dotfiles.apple-distribution-rotate.plist` and load it manually if desired.

The template runs `tick` every 900 seconds with `RunAtLoad = false`, `KeepAlive = false`, and `ProcessType = Background`. Its stdout/stderr log receives only non-secret status lines from `tick`, such as no-op, in-progress/partial failure summaries, or completion summaries.

## Tests

The test suite uses synthetic certificates, a loopback fake App Store Connect server, fake `op` and `monosecret` executables that enforce batch, environment, cache, and replacement semantics, and an `openssl` wrapper that records argv. It never contacts a live API or reads real secrets:

```sh
python3 -m unittest discover -s tests -p test_apple_distribution_rotation.py -v
```

Coverage includes initial propagation, simulated certificate renewal, metadata-only no-op ticks, partial write failure with explicit recovery and no background retry, API failure stopping before later vaults, interrupted/in-progress crash recovery, write uncertainty verification, unsafe item shapes, cross-origin redirect blocking, stale/source-change export guards, lock contention, scoped extension verification rejections, config contract checks, and the launchd template.
