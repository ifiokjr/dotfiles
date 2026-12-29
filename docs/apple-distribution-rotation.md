# Apple Distribution Rotation

`apple-distribution-rotate` is a generic local macOS tool for propagating a canonical certificate-only 1Password Secure Note to mapped app `ios-store` items. All 1Password reads and deliberate writes go through Monosecret; the tool never invokes `op` directly. It issues fresh per-app App Store provisioning profiles through the Apple App Store Connect API for the exact distribution certificate and bundle.

The tool never issues or revokes certificates, never writes secrets to disk, never puts secret values in argv or logs, and never installs or loads its launchd template.

## Config Contract

The JSON config is operator-local and must live outside this repository. It contains identifiers and references only, never secret values. The canonical Secure Note has exactly these three signing fields:

- `IOS_TEAM_ID`
- `IOS_DISTRIBUTION_CERTIFICATE_P12` (base64 PKCS#12)
- `IOS_DISTRIBUTION_CERTIFICATE_PASSWORD`

The dedicated App Store Connect Release Signing API item has `ASC_ISSUER_ID`, `ASC_KEY_ID`, and `ASC_PRIVATE_KEY` (raw PEM). Declare those and the three canonical fields in Monosecret through the configured desktop/operator route, then reference the resulting Monosecret names in `monosecret.secrets`.

`monosecret.account` is required: it is the explicit local desktop 1Password account passed to the MonoSecret `onepassword` item/version interface. `monosecret.provider` is also required and must name the non-cached local desktop provider route used for the live source export; the tool verifies this alias with the value-free `monosecret config show --provider <alias> --json` before export, rejects aliases whose descriptor mentions a cache or fallback, and requires the descriptor to use a direct `onepassword://` scheme (for example `onepassword://Signing`), not an arbitrary backend.

```json
{
  "config_version": 1,
  "state_dir": "<absolute-operator-state-directory>",
  "binaries": {
    "monosecret": "<absolute-path-to-monosecret>",
    "openssl": "<absolute-path-to-openssl>"
  },
  "monosecret": {
    "file": "<absolute-path-to-operator-monosecret.toml>",
    "account": "<explicit-desktop-account>",
    "provider": "<non-cached-direct-onepassword-provider-alias>",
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

- `config_version` must be `1`; unknown keys are rejected. The obsolete direct `op` object and `binaries.op` are rejected.
- Every path in `binaries`, `monosecret.file`, `apple.cms_ca_file`, and `state_dir` must be absolute. Binary paths must be executable files.
- `monosecret.account` is required and must be explicit; there is no ambient account fallback.
- `monosecret.provider` is required and must be a provider alias defined in `monosecret.file`. Precise enforceable preconditions: `monosecret config show --provider <alias> --json` must succeed with empty `errors`, expose that alias under `provider_aliases` with a non-empty descriptor, the descriptor must not contain `cache` or `fallback`, and the descriptor must begin with the direct `onepassword://` scheme with a non-empty target (for example `onepassword://Signing`). The tool passes `--provider <alias>` explicitly to `monosecret export`, refuses cached aliases with `monosecret_provider_cached`, and refuses non-`onepassword://` backends with `monosecret_provider_not_desktop`.
- `monosecret.secrets` maps the six logical roles to distinct Monosecret secret names. The three canonical fields must resolve to the Secure Note values and the three `asc_*` entries to the dedicated Release Signing API item fields. `ASC_PRIVATE_KEY` is the raw `.p8` PEM text.
- All Monosecret subprocesses use a desktop-only environment: every variable beginning with `OP_`, `MONOSECRET_`, `SECRETSPEC_`, or `RUST_LOG` (including `RUST_LOG` debug/style overrides) is removed. Required desktop context such as `HOME`, `PATH`, and `XDG_CONFIG_HOME` is preserved, and the configured paths/selectors are passed explicitly so the configured local desktop integration continues to work.
- `apple.api_base_url` defaults to `https://api.appstoreconnect.apple.com`; plain HTTP is allowed only on loopback for local tests. `cms_ca_file` is a PEM trust-anchor bundle used by `openssl cms -verify` for provisioning profile CMS signatures.
- `apps[].fields` maps the four destination field labels: team id, P12, P12 password, and provisioning profile. Labels must be distinct within an app. App names and destination `(vault, item_id)` pairs must be unique.
- Only the App Store Connect API and provider references live in config. No certificate bytes, profile bytes, passwords, API keys, or tokens belong in this file.

## MonoSecret Interface Contract

Every 1Password metadata read, secret read, and field update goes through the configured Monosecret binary:

- Source metadata: `monosecret onepassword item-version --account <account> --vault <vault> --item-id <id> --reason <reason>` returns only the canonical Secure Note's decimal metadata version via a metadata list. It never reads secret fields.
- Destination metadata: the same `onepassword item-version` command returns the mapped app item's decimal metadata version for pre-write checkpoints, recovery checks, and version verification.
- Source secret batch: one `monosecret -f <file> --reason <reason> export --format json --include <six-names>` call scoped with `--provider <provider>` resolves all six secrets. Never issue separate `get` calls.
- Destination update: `monosecret onepassword update-fields --account <account> --vault <vault> --item-id <id> --expected-version <N> --reason <reason>` accepts a JSON object mapping existing field labels to string values via stdin only. Monosecret verifies the exact expected version and Secure Note identity, preserves all other fields and sections, sets every updated field type to `CONCEALED` (including the team id), performs a single edit and read-back internally, and prints only the new decimal version.
- A nonzero exit or any output that is not a single decimal version equal to `expected-version + 1` is rejected as an uncertain write. The tool records `write_uncertain: true` with reason/observed-version evidence, stops, never retries blindly, and preserves recovery.
- If the Monosecret CLI does not support the `onepassword` commands, or if the required explicit account is missing, the tool fails before any Apple App Store Connect side effects (including profile creation).

The tool never invokes `op` directly or uses partial JSON templates, item snapshots, or replacement-template merging.

## Commands

Run the tool through its deployed path or directly from the checkout:

```sh
apple-distribution-rotate --config "<operator-config.json>" rotate
apple-distribution-rotate --config "<operator-config.json>" tick
apple-distribution-rotate --config "<operator-config.json>" recover
apple-distribution-rotate --config "<operator-config.json>" status
```

- `rotate`: deliberate full rotation entry. It reads the current Secure Note metadata version, then re-propagates every mapped app even when the version is unchanged. It can supersede an incomplete checkpoint after archiving it.
- `tick`: periodic launchd entry. After acquiring the lock, it checks for an `in_progress` or `partial` checkpoint and will not retry either automatically. For an idle or complete checkpoint it calls only Monosecret `onepassword item-version` for the canonical note's metadata version; if the checkpoint is complete for that item and version, it exits `0` without invoking the export batch, App Store Connect, or `onepassword update-fields`. A changed version (or missing checkpoint) starts a rotation.
- `recover`: explicit recovery entry for an `in_progress` or `partial` checkpoint. It verifies the canonical note version is still the checkpoint version, then checks destination metadata versions via Monosecret before creating another profile for any `writing` app, any app carrying the `write_uncertain` marker, or any prior `failed` checkpoint with recorded write evidence (`last_attempt_pre_write_version`). It clears an uncertain marker and retries only when the destination version still equals `last_attempt_pre_write_version`; if the destination version advanced or differs, recovery fails closed with `recovery_reconciliation_required`, preserves the marker and all profile/pre-write evidence, and issues no profile or edit. If the note changed, it fails closed and requires an explicit `rotate`.
- `status`: prints the non-secret checkpoint JSON without invoking Monosecret.

## Rotation Flow

1. Acquire `state_dir/lock` with a non-blocking exclusive `flock`. A concurrent `tick` exits `0` with a locked message; explicit commands fail without changing state.
2. Save a new non-secret checkpoint with status `in_progress` and every app pending before any secret read. A crashed or interrupted run leaves `in_progress`; `tick` reports it and exits non-zero rather than repeating it, and explicit `recover` is required.
   - When an explicit `rotate` must replace an `in_progress` or `partial` checkpoint, the old checkpoint is first atomically archived to a unique mode-`0600` file `state.incomplete.<timestamp>.<random>.json` under `state_dir` (temp write, fsync, link); if archiving fails, `rotate` fails with `state_archive_failed` and leaves the old state untouched.
   - On recovery, every `writing` app, every app with `write_uncertain: true`, and every prior `failed` checkpoint with recorded `last_attempt_pre_write_version` write evidence is checked via Monosecret `onepassword item-version` before any profile is created. If the destination version still equals `last_attempt_pre_write_version`, no write was applied, the uncertain marker is cleared, and reissuing is safe. If it advanced or otherwise differs, recovery sets/preserves `write_uncertain: true` plus `recovery_observed_version`/`recovery_error`, preserves status and all profile/pre-write evidence, issues no profile or edit, and requires manual reconciliation before an explicit `rotate` can archive and restart.
3. Read the canonical Secure Note metadata version through Monosecret `onepassword item-version`, verify `monosecret.provider` with value-free `monosecret config show --provider <provider> --json` (defined, direct `onepassword://`, non-cached), then resolve all six secrets with one `monosecret export --format json --include <six-names>` call scoped with `--provider`. Never issue separate `get` calls. Values are held only in process memory.
4. Re-read the canonical note metadata version immediately after export via Monosecret `onepassword item-version`. If it changed during export, fail closed with `source_changed_during_export` before checkpointing a certificate fingerprint or updating any destination. This plus the non-cached desktop provider ensures a changed source cannot checkpoint stale cached values.
5. Decode the P12 in memory with `openssl pkcs12` using file descriptors for the P12 and password. Verify:
   - the P12 password unlocks the bundle;
   - exactly one private key is present and its public key matches exactly one leaf certificate;
   - the leaf certificate subject `OU` and `UID` both equal `IOS_TEAM_ID`;
   - the certificate is currently valid;
   - the actual `basicConstraints` extension is `CA:FALSE`, the actual `keyUsage` extension allows `Digital Signature`, and the actual `extendedKeyUsage` extension allows `Code Signing` (checks are scoped to extension output, not substring matching in the whole certificate text).
6. Capture pre-write destination item versions (`pre_write_versions`) via Monosecret `onepassword item-version` for every mapped app and save them in the checkpoint before any edits. Existing checkpointed pre-write versions are preserved through failures and recovery.
7. Build an App Store Connect ES256 JWT in memory from the Monosecret-provided issuer id, key id, and raw PEM key. The key is passed to `openssl` over a file descriptor and the DER signature is converted to raw `R || S`.
8. List App Store Connect certificates and locate the resource whose `certificateContent` equals the exact P12 leaf certificate DER and whose type is allowed and not expired. It never calls certificate create or revoke endpoints. Missing certificates are a hard failure. All HTTP redirects are blocked, so Apple credentials are never forwarded to another origin.
9. For each pending app (stopping immediately after the first failure):
   - Read the destination item's current metadata version via Monosecret `onepassword item-version`.
   - Resolve its bundle resource by `filter[identifier]` and require the bundle's `seedId` to equal `IOS_TEAM_ID`.
   - Create a fresh `IOS_APP_STORE` profile bound to that exact bundle resource and exact certificate resource, with a unique timestamped name. Record the created profile id in the checkpoint (`profile_id` and `created_profile_ids`) before verification and before any item write so orphans are recoverable.
   - Decode `profileContent`, verify CMS signature and trust chain with `cms_ca_file`, then verify `TeamIdentifier`, expiry, exact `application-identifier` (`<team>.<bundle>`), team entitlement, `get-task-allow == false`, absence of device provisioning, exact embedded certificate set, and API response UUID/type/state metadata.
   - Send the four configured destination field labels and string values (team id, P12, password, profile) as a JSON object on stdin to Monosecret `onepassword update-fields` with `--expected-version` equal to the captured version. Monosecret performs the single edit/read-back, sets the target fields `CONCEALED` (including team id), and preserves other fields/sections. Values never appear in argv, logs, or the checkpoint.
   - Reject nonzero exit or invalid/mismatched version output as an uncertain write: preserve `write_uncertain: true` with reason/observed-version evidence, checkpoint the app failed, leave later apps pending, stop attempting further vaults, and exit non-zero. No retry is performed.
   - On valid new decimal version equal to the attempt's pre-write version plus one, checkpoint the app complete (mode `0600`) before moving to the next app.
10. Only if every app is complete, re-check the canonical note metadata version via Monosecret `onepassword item-version` and mark the checkpoint complete. If the note changed mid-run, the run remains partial and requires an explicit `rotate`.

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
- Monosecret `onepassword update-fields` verifies the expected item version and Secure Note identity and rejects missing/duplicate field labels; any rejection is treated as an uncertain failed write, never as success.

## Checkpoint, Partial Failure, Recovery, and Rollback

`state_dir/state.json` stores only non-secret metadata: schema version, run id, source item id/version, certificate SHA-256 fingerprint, `pre_write_versions`, per-app status/error code, pre-write/post-write versions, uncertain-write markers, created profile ids/UUIDs/names, and timestamps. It never stores P12 contents, passwords, PEM keys, JWTs, or profile content. Atomic temp files are created inside `state_dir` with mode `0600` and replaced into place; the state directory is created with mode `0700`.

There are no blind retries:

- Network requests and Monosecret calls are single attempts with no retry loop.
- `tick` never retries an `in_progress` or `partial` checkpoint; it reports the state and exits non-zero.
- `recover` is explicit and only retries incomplete apps after checking destination versions through Monosecret.
- After the first vault/API failure the run checkpoints `partial`, stops, and leaves later apps pending rather than continuing to other vaults.
- A failed app is checkpointed with an error code, completed apps remain checkpointed, and the report lists each app status plus the recovery command.
- If the canonical note version or certificate fingerprint changes during recovery, recovery fails and requires an explicit `rotate`.

Manual rollback and orphan recovery:

- The checkpoint records each app's original `pre_write_version` (and top-level `pre_write_versions`) before edits and preserves those values through failures and recovery. To roll back an app, use 1Password item history (previous versions) in the desktop app or web vault to restore the item to the recorded pre-write version. The tool never performs automatic rollback and never invokes `op` directly.
- Every created profile id is appended to `created_profile_ids` (and the latest to `profile_id`) before writes. If a run fails, crashes, or cannot verify a write, use those ids in App Store Connect to identify and manually remove any unused orphan profile; the tool does not delete profiles or revoke certificates.
- Incomplete checkpoints replaced by an explicit `rotate` are never discarded: inspect the unique `state.incomplete.*.json` archive under `state_dir` for the original `pre_write_versions`, `created_profile_ids`, `writing`/`failed` status, `write_uncertain` markers, and reconciliation observations. If recovery returns `recovery_reconciliation_required`, reconcile the destination item using 1Password item history and the recorded profile evidence before running an explicit `rotate` to archive and restart.
- Archives are created with mode `0600` under the mode-`0700` state directory and contain only the same non-secret checkpoint metadata as `state.json`.

## Launchd Template

The template lives at [org.dotfiles.apple-distribution-rotate.plist.template](../Configs/scripts/.local/share/apple-distribution-rotate/org.dotfiles.apple-distribution-rotate.plist.template). It is intentionally not installed or loaded by Tuckr or setup.

To use it manually on macOS:

1. Copy the template outside the repository, for example to an operator work directory.
2. Replace `__TOOL_PATH__` (absolute path to `apple-distribution-rotate`), `__CONFIG_PATH__` (absolute operator-local JSON config path), `__LOG_PATH__` (absolute log file path), and `__PATH__` (absolute directories containing the configured binaries and Python).
3. Validate the rendered file with `plutil -lint <rendered.plist>`.
4. Copy it to `~/Library/LaunchAgents/org.dotfiles.apple-distribution-rotate.plist` and load it manually if desired.

The template runs `tick` every 900 seconds with `RunAtLoad = false`, `KeepAlive = false`, and `ProcessType = Background`. Its stdout/stderr log receives only non-secret status lines from `tick`, such as no-op, in-progress/partial failure summaries, or completion summaries.

## Tests

The test suite uses synthetic certificates, a loopback fake App Store Connect server, a fake Monosecret executable that implements the `config show`, scoped `export`, `onepassword item-version`, and `onepassword update-fields` interfaces, and an `openssl` wrapper that records argv. A forbidden `op` sentinel in `PATH` fails any test if the tool ever invokes `op` directly. It never contacts a live API, uses a real vault, or reads real secrets:

```sh
python3 -m unittest discover -s tests -p test_apple_distribution_rotation.py -v
```

Coverage includes initial propagation, simulated certificate renewal, metadata-only no-op ticks, partial update failure with explicit recovery and no background retry, API failure stopping before later vaults, interrupted/in-progress crash recovery, `writing` reconciliation before reissue, nonzero and invalid-output uncertain-write reconciliation (including prior failed checkpoints without the marker), unchanged-version uncertain-marker recovery, atomic incomplete-state archiving and archive-failure fail-closed behavior, cached/non-desktop-provider rejection, unsupported Monosecret CLI failing before Apple side effects, desktop subprocess environment isolation, unsafe item shape rejection, cross-origin redirect blocking, stale/source-change export guards, lock contention, scoped extension verification rejections, config contract checks, launchd template checks, and assertions that no direct `op` invocation occurs.
