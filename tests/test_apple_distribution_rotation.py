"""Simulated end-to-end tests for apple-distribution-rotate.

No live APIs, real 1Password accounts, or real Apple identifiers are used.
Every provider is a local fake executable and App Store Connect is a loopback
HTTP server that signs synthetic provisioning profiles with a test CA.
"""

import base64
import dataclasses
import datetime
import fcntl
import hashlib
import http.server
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import uuid


REPO_ROOT = Path(__file__).resolve().parents[1]
TOOL_PATH = REPO_ROOT / "Configs/scripts/.local/bin/apple-distribution-rotate"
TEMPLATE_PATH = (
  REPO_ROOT
  / "Configs/scripts/.local/share/apple-distribution-rotate/org.dotfiles.apple-distribution-rotate.plist.template"
)
DOCS_PATH = REPO_ROOT / "docs/apple-distribution-rotation.md"
OPENSSL = os.environ.get("OPENSSL_BIN") or shutil.which("openssl")

TEAM_ID = "TEAMTEST01"
ALPHA_BUNDLE = "com.example.alpha"
BETA_BUNDLE = "com.example.beta"
GAMMA_BUNDLE = "com.example.gamma"
SOURCE_ITEM_ID = "source-cert-note"
ALPHA_ITEM_ID = "alpha-ios-store"
BETA_ITEM_ID = "beta-ios-store"
GAMMA_ITEM_ID = "gamma-ios-store"
ALPHA_LABELS = {
  "team_id": "Team Identifier",
  "certificate_p12": "Distribution P12",
  "certificate_password": "Certificate Password",
  "profile": "App Store Profile",
}
BETA_LABELS = {
  "team_id": "TEAM_ID",
  "certificate_p12": "CERT_P12",
  "certificate_password": "CERT_PASSWORD",
  "profile": "PROFILE",
}
GAMMA_LABELS = {
  "team_id": "Gamma Team ID",
  "certificate_p12": "Gamma P12",
  "certificate_password": "Gamma Password",
  "profile": "Gamma Profile",
}
PROVIDER = "synthetic-desktop-provider"
SECRET_NAMES = {
  "team_id": "TEST_IOS_TEAM_ID",
  "certificate_p12": "TEST_IOS_DISTRIBUTION_CERTIFICATE_P12",
  "certificate_password": "TEST_IOS_DISTRIBUTION_CERTIFICATE_PASSWORD",
  "asc_issuer_id": "TEST_ASC_ISSUER_ID",
  "asc_key_id": "TEST_ASC_KEY_ID",
  "asc_private_key": "TEST_ASC_PRIVATE_KEY",
}


def load_tool_module():
  loader = importlib.machinery.SourceFileLoader(
    "apple_distribution_rotate", str(TOOL_PATH)
  )
  spec = importlib.util.spec_from_loader(loader.name, loader)
  module = importlib.util.module_from_spec(spec)
  sys.modules[loader.name] = module
  loader.exec_module(module)
  return module


def utc_now_naive():
  return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


def run_checked(args, **kwargs):
  result = subprocess.run(args, capture_output=True, **kwargs)
  if result.returncode != 0:
    raise AssertionError(
      f"command failed: {args[0]} rc={result.returncode} stderr={result.stderr[:400]!r}"
    )
  return result


def generate_ec_key(path):
  run_checked(
    [
      OPENSSL,
      "genpkey",
      "-algorithm",
      "EC",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-out",
      str(path),
    ]
  )


class CryptoFixtures:
  def __init__(self, root):
    if not OPENSSL or not Path(OPENSSL).is_file():
      raise unittest.SkipTest("openssl executable is not available")
    self.root = Path(root)
    self.root.mkdir(parents=True, exist_ok=True)
    self.root_key = self.root / "root.key"
    self.root_ca = self.root / "root.pem"
    self.other_root_key = self.root / "other-root.key"
    self.other_root_ca = self.root / "other-root.pem"
    generate_ec_key(self.root_key)
    run_checked(
      [
        OPENSSL,
        "req",
        "-x509",
        "-new",
        "-key",
        str(self.root_key),
        "-sha256",
        "-days",
        "3650",
        "-subj",
        "/CN=Synthetic Test Root CA",
        "-out",
        str(self.root_ca),
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ]
    )
    generate_ec_key(self.other_root_key)
    run_checked(
      [
        OPENSSL,
        "req",
        "-x509",
        "-new",
        "-key",
        str(self.other_root_key),
        "-sha256",
        "-days",
        "3650",
        "-subj",
        "/CN=Synthetic Other Root CA",
        "-out",
        str(self.other_root_ca),
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ]
    )

    self.signer_key = self.root / "signer.key"
    self.signer_cert = self.root / "signer.pem"
    generate_ec_key(self.signer_key)
    self._make_signed_cert(
      self.signer_key,
      "signer.csr",
      self.signer_cert,
      "signer.ext",
      "/CN=Synthetic Profile Signer/O=Synthetic Test Org/C=US",
      "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n",
    )

    self.asc_key = self.root / "asc.key"
    self.asc_pub = self.root / "asc.pub"
    run_checked(
      [
        OPENSSL,
        "genpkey",
        "-algorithm",
        "EC",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-out",
        str(self.asc_key),
      ]
    )
    run_checked(
      [OPENSSL, "pkey", "-in", str(self.asc_key), "-pubout", "-out", str(self.asc_pub)]
    )
    self.asc_key_pem = self.asc_key.read_text()

    self.distributions = [
      self._make_distribution("one", "synthetic-pass-one"),
      self._make_distribution("two", "synthetic-pass-two"),
      self._make_distribution("three", "synthetic-pass-three"),
    ]
    self.invalid_extension = self._make_distribution(
      "invalid-ext",
      "synthetic-pass-invalid-ext",
      subject_cn="CA:FALSE Code Signing Synthetic Invalid",
      ext_text=(
        "basicConstraints=critical,CA:TRUE\n"
        "keyUsage=critical,digitalSignature\n"
        "extendedKeyUsage=critical,serverAuth\n"
      ),
    )

  def _make_signed_cert(self, key_path, csr_name, cert_path, ext_name, subject, ext_text):
    csr = self.root / csr_name
    ext = self.root / ext_name
    ext.write_text(ext_text)
    run_checked([OPENSSL, "req", "-new", "-key", str(key_path), "-subj", subject, "-out", str(csr)])
    run_checked(
      [
        OPENSSL,
        "x509",
        "-req",
        "-in",
        str(csr),
        "-CA",
        str(self.root_ca),
        "-CAkey",
        str(self.root_key),
        "-CAcreateserial",
        "-days",
        "365",
        "-sha256",
        "-extfile",
        str(ext),
        "-out",
        str(cert_path),
      ]
    )

  def _make_distribution(self, suffix, password, *, subject_cn=None, ext_text=None):
    key = self.root / f"dist-{suffix}.key"
    csr = self.root / f"dist-{suffix}.csr"
    cert = self.root / f"dist-{suffix}.pem"
    ext = self.root / f"dist-{suffix}.ext"
    p12 = self.root / f"dist-{suffix}.p12"
    generate_ec_key(key)
    common_name = subject_cn or f"Apple Distribution: Synthetic {suffix}"
    run_checked(
      [
        OPENSSL,
        "req",
        "-new",
        "-key",
        str(key),
        "-subj",
        f"/UID={TEAM_ID}/CN={common_name}/OU={TEAM_ID}/O=Synthetic Test Org/C=US",
        "-out",
        str(csr),
      ]
    )
    ext.write_text(
      ext_text
      or (
        "basicConstraints=critical,CA:FALSE\n"
        "keyUsage=critical,digitalSignature\n"
        "extendedKeyUsage=critical,codeSigning\n"
      )
    )
    run_checked(
      [
        OPENSSL,
        "x509",
        "-req",
        "-in",
        str(csr),
        "-CA",
        str(self.root_ca),
        "-CAkey",
        str(self.root_key),
        "-CAcreateserial",
        "-days",
        "365",
        "-sha256",
        "-extfile",
        str(ext),
        "-out",
        str(cert),
      ]
    )
    run_checked(
      [
        OPENSSL,
        "pkcs12",
        "-export",
        "-in",
        str(cert),
        "-inkey",
        str(key),
        "-certfile",
        str(self.root_ca),
        "-out",
        str(p12),
        "-passout",
        f"pass:{password}",
        "-name",
        f"Synthetic Distribution {suffix}",
      ]
    )
    der = run_checked(
      [OPENSSL, "x509", "-in", str(cert), "-outform", "DER"]
    ).stdout
    return {
      "cert_pem": cert.read_text(),
      "der": der,
      "sha256": hashlib.sha256(der).hexdigest(),
      "p12_b64": base64.b64encode(p12.read_bytes()).decode("ascii"),
      "password": password,
    }

  def make_profile_plist(
    self,
    profile_name,
    team_id,
    bundle_id,
    certificate_der,
    *,
    uuid_value=None,
    expiration_days=180,
    creation_days_ago=1,
    entitlements=None,
    extra=None,
  ):
    now = utc_now_naive()
    profile = {
      "AppIDName": "Synthetic App",
      "ApplicationIdentifierPrefix": [team_id],
      "CreationDate": now - datetime.timedelta(days=creation_days_ago),
      "DeveloperCertificates": [certificate_der],
      "Entitlements": entitlements
      if entitlements is not None
      else {
        "application-identifier": f"{team_id}.{bundle_id}",
        "com.apple.developer.team-identifier": team_id,
        "get-task-allow": False,
        "beta-reports-active": True,
      },
      "ExpirationDate": now + datetime.timedelta(days=expiration_days),
      "Name": profile_name,
      "TeamIdentifier": [team_id],
      "TeamName": "Synthetic Test Org",
      "TimeToLive": 365,
      "UUID": uuid_value or str(uuid.uuid4()),
      "Version": 1,
    }
    if extra:
      profile.update(extra)
    return plistlib.dumps(profile, fmt=plistlib.FMT_XML, sort_keys=False)

  def sign_profile(self, plist_bytes):
    unique = uuid.uuid4().hex
    plist_path = self.root / f"profile-{unique}.plist"
    cms_path = self.root / f"profile-{unique}.mobileprovision"
    plist_path.write_bytes(plist_bytes)
    try:
      run_checked(
        [
          OPENSSL,
          "cms",
          "-sign",
          "-binary",
          "-in",
          str(plist_path),
          "-signer",
          str(self.signer_cert),
          "-inkey",
          str(self.signer_key),
          "-outform",
          "DER",
          "-out",
          str(cms_path),
          "-nodetach",
          "-md",
          "sha256",
        ]
      )
      return cms_path.read_bytes()
    finally:
      plist_path.unlink(missing_ok=True)
      cms_path.unlink(missing_ok=True)


def write_executable(path, content):
  path.write_text(content)
  path.chmod(0o755)


def make_fake_monosecret(path, state_path):
  script = f"""#!{sys.executable}
import json
import os
from pathlib import Path
import signal
import sys

STATE = Path({str(state_path)!r})
args = list(sys.argv[1:])
state = json.loads(STATE.read_text())

def load():
  return json.loads(STATE.read_text())

def save(current):
  STATE.write_text(json.dumps(current, sort_keys=True))

def finish(code):
  save(state)
  sys.exit(code)

def flag_value(flag):
  if flag not in args:
    return None
  index = args.index(flag)
  if index + 1 >= len(args):
    return None
  return args[index + 1]

if "onepassword" in args:
  sub_index = args.index("onepassword") + 1
  subcommand = args[sub_index] if sub_index < len(args) else None
  if subcommand in ("item-version", "update-fields"):
    if subcommand == "update-fields" and "--help" in args:
      kind = "onepassword_update_fields_help"
    else:
      kind = f"onepassword_{{subcommand}}"
  else:
    kind = "invalid"
elif "config" in args and "show" in args:
  kind = "config_show"
elif "export" in args and "get" not in args:
  kind = "export"
else:
  kind = "invalid"

entry = {{
  "argv": args,
  "kind": kind,
  "op_env_override": any(key.startswith("OP_") for key in os.environ),
  "monosecret_env_override": any(key.startswith("MONOSECRET_") for key in os.environ),
  "secretspec_env_override": any(key.startswith("SECRETSPEC_") for key in os.environ),
  "rust_log_env": "RUST_LOG" in os.environ or any(key.startswith("RUST_LOG_") for key in os.environ),
  "home_present": bool(os.environ.get("HOME")),
  "path_present": bool(os.environ.get("PATH")),
}}
state.setdefault("calls", []).append(entry)
save(state)

def find_item(vault, item_id, destinations_only=False):
  if not destinations_only:
    source = state.get("source", {{}})
    if source.get("id") == item_id and source.get("vault") == vault:
      return source
  for destination_id, destination in state.get("destinations", {{}}).items():
    if destination_id == item_id and destination.get("vault") == vault:
      return destination
  return None

def parse_pairs(rest, allowed):
  parsed = {{}}
  index = 0
  while index < len(rest):
    token = rest[index]
    if token not in allowed or index + 1 >= len(rest):
      finish(96)
    parsed[token] = rest[index + 1]
    index += 2
  return parsed

if kind == "config_show":
  provider = flag_value("--provider")
  if flag_value("-f") is None or provider is None or "--json" not in args:
    finish(96)
  entry["provider"] = provider
  aliases = state.get("provider_aliases", {{}})
  payload = {{
    "provider": {{"value": provider, "source": "--provider"}},
    "provider_aliases": {{
      name: {{"value": value, "source": "synthetic"}}
      for name, value in aliases.items()
    }},
    "errors": [] if provider in aliases else ["provider alias not found"],
  }}
  save(state)
  print(json.dumps(payload))
  sys.exit(0)

if kind == "export":
  if flag_value("-f") is None or flag_value("--reason") is None:
    finish(96)
  if flag_value("--format") != "json":
    finish(95)
  provider = flag_value("--provider")
  entry["provider"] = provider
  include_values = []
  index = 0
  while index < len(args):
    if args[index] == "--include":
      if index + 1 >= len(args):
        finish(94)
      include_values.extend(
        item.strip() for item in args[index + 1].split(",") if item.strip()
      )
      index += 2
    else:
      index += 1
  if not include_values:
    finish(93)
  values = state.get("values", {{}})
  if provider != state.get("expected_provider"):
    stale = state.get("stale_values")
    if stale:
      output = {{name: stale[name] for name in include_values if name in stale}}
      save(state)
      sys.stdout.write(json.dumps(output))
      sys.exit(0)
    finish(2)
  output = {{name: values[name] for name in include_values if name in values}}
  sys.stdout.write(json.dumps(output))
  if state.get("bump_source_version_on_export"):
    state["source"]["version"] = int(state["source"]["version"]) + 1
    state["bump_source_version_on_export"] = False
  save(state)
  sys.exit(0)

if kind == "onepassword_update_fields_help":
  mode = state.get("update_fields_help_mode")
  if mode == "unsupported":
    sys.stderr.write("unknown onepassword subcommand update-fields\\n")
    sys.exit(2)
  if mode == "missing_flag":
    sys.stdout.write(
      "Usage: monosecret onepassword update-fields "
      "--account ACCOUNT --vault VAULT --item-id ID --reason REASON\\n"
    )
    sys.exit(0)
  sys.stdout.write(
    "Usage: monosecret onepassword update-fields "
    "--account ACCOUNT --vault VAULT --item-id ID "
    "--expected-version N --reason REASON\\n"
  )
  sys.exit(0)

if kind == "onepassword_item-version":
  if args[0] != "onepassword" or args[1] != "item-version":
    finish(96)
  parsed = parse_pairs(
    args[2:], {{"--account", "--vault", "--item-id", "--reason"}}
  )
  account = parsed.get("--account")
  vault = parsed.get("--vault")
  item_id = parsed.get("--item-id")
  reason = parsed.get("--reason")
  entry["account"] = account
  entry["vault"] = vault
  entry["item_id"] = item_id
  entry["reason"] = reason
  save(state)
  if state.get("unsupported_onepassword"):
    sys.stderr.write("unknown onepassword command\\n")
    sys.exit(2)
  if not account or not vault or not item_id or not reason:
    finish(96)
  if account != state.get("expected_account"):
    finish(3)
  if reason != state.get("expected_reason"):
    finish(4)
  item = find_item(vault, item_id)
  if item is None:
    finish(5)
  version = item.get("version")
  if not isinstance(version, int) or isinstance(version, bool) or version < 0:
    finish(6)
  # Metadata-only read: print only the decimal version.
  sys.stdout.write(str(version) + "\\n")
  sys.exit(0)

if kind == "onepassword_update-fields":
  if args[0] != "onepassword" or args[1] != "update-fields":
    finish(96)
  parsed = parse_pairs(
    args[2:],
    {{"--account", "--vault", "--item-id", "--expected-version", "--reason"}},
  )
  account = parsed.get("--account")
  vault = parsed.get("--vault")
  item_id = parsed.get("--item-id")
  expected_raw = parsed.get("--expected-version")
  reason = parsed.get("--reason")
  payload_text = sys.stdin.read()
  entry["account"] = account
  entry["vault"] = vault
  entry["item_id"] = item_id
  entry["expected_version"] = expected_raw
  entry["reason"] = reason
  entry["stdin"] = payload_text
  save(state)
  if state.get("unsupported_onepassword"):
    sys.stderr.write("unknown onepassword command\\n")
    sys.exit(2)
  if not account or not vault or not item_id or not reason or expected_raw is None:
    finish(96)
  if account != state.get("expected_account"):
    finish(3)
  if reason != state.get("expected_reason"):
    finish(4)
  try:
    expected_version = int(expected_raw)
  except ValueError:
    finish(96)
  try:
    field_values = json.loads(payload_text)
  except Exception:
    finish(95)
  if (
    not isinstance(field_values, dict)
    or not field_values
    or any(not isinstance(key, str) or not isinstance(value, str) for key, value in field_values.items())
  ):
    finish(95)
  destination = find_item(vault, item_id, destinations_only=True)
  if destination is None:
    finish(5)
  if str(destination.get("category", "")).replace(" ", "_").upper() != "SECURE_NOTE":
    finish(7)
  if destination.get("version") != expected_version:
    finish(8)
  fields = destination.get("fields")
  if not isinstance(fields, list) or not fields:
    finish(7)
  labels = []
  for field in fields:
    if (
      not isinstance(field, dict)
      or not isinstance(field.get("label"), str)
      or not isinstance(field.get("type"), str)
    ):
      finish(7)
    labels.append(field["label"])
  if len(labels) != len(set(labels)):
    finish(7)
  for label in field_values:
    if labels.count(label) != 1:
      finish(7)

  fail_before = state.setdefault("update_fail_before_once", [])
  if item_id in fail_before:
    fail_before.remove(item_id)
    save(state)
    sys.stderr.write("synthetic update-fields failure before apply\\n")
    sys.exit(1)
  invalid_before = state.setdefault("update_invalid_before_once", [])
  if item_id in invalid_before:
    invalid_before.remove(item_id)
    save(state)
    sys.stdout.write("not-a-version\\n")
    sys.exit(0)
  fail_after = state.setdefault("update_fail_after_once", [])
  flag_fail_after = item_id in fail_after
  if flag_fail_after:
    fail_after.remove(item_id)
  invalid_after = state.setdefault("update_invalid_after_once", [])
  flag_invalid_after = item_id in invalid_after
  if flag_invalid_after:
    invalid_after.remove(item_id)
  wrong_version_after = state.setdefault("update_wrong_version_after_once", [])
  flag_wrong_version_after = item_id in wrong_version_after
  if flag_wrong_version_after:
    wrong_version_after.remove(item_id)
  kill_before = state.setdefault("kill_before_apply_once", [])
  flag_kill_before = item_id in kill_before
  if flag_kill_before:
    kill_before.remove(item_id)
  kill_after = state.setdefault("kill_after_apply_once", [])
  flag_kill_after = item_id in kill_after
  if flag_kill_after:
    kill_after.remove(item_id)
  if flag_kill_before:
    save(state)
    os.kill(os.getppid(), signal.SIGKILL)
    sys.exit(0)

  # Single edit: update only provided labels, set them CONCEALED, preserve the
  # rest of the fields, sections, title, category, and item identity.
  updated_fields = []
  for field in fields:
    label = field["label"]
    if label in field_values:
      updated = dict(field)
      updated["type"] = "CONCEALED"
      updated["value"] = field_values[label]
      updated_fields.append(updated)
    else:
      updated_fields.append(field)
  destination["fields"] = updated_fields
  destination["version"] = expected_version + 1
  new_version = destination["version"]
  # Mock of Monosecret's internal read-back verification.
  readback = {{field["label"]: field for field in destination["fields"]}}
  for label, value in field_values.items():
    if readback[label].get("type") != "CONCEALED" or readback[label].get("value") != value:
      finish(9)
  save(state)
  if flag_kill_after:
    os.kill(os.getppid(), signal.SIGKILL)
    sys.exit(0)
  if flag_fail_after:
    sys.stderr.write("synthetic update-fields failure after apply\\n")
    sys.exit(1)
  if flag_invalid_after:
    sys.stdout.write("not-a-version\\n")
    sys.exit(0)
  if flag_wrong_version_after:
    sys.stdout.write(str(new_version + 1) + "\\n")
    sys.exit(0)
  sys.stdout.write(str(new_version) + "\\n")
  sys.exit(0)

finish(97)
"""
  write_executable(path, script)


def make_fake_openssl(path, state_path, real_openssl):
  script = f"""#!{sys.executable}
import json
import os
from pathlib import Path
import sys

STATE = Path({str(state_path)!r})
REAL = {str(real_openssl)!r}
args = list(sys.argv[1:])
state = json.loads(STATE.read_text())
state.setdefault("calls", []).append(args)
STATE.write_text(json.dumps(state, sort_keys=True))
os.execv(REAL, [REAL, *args])
"""
  write_executable(path, script)


def make_forbidden_op(path, sentinel_path):
  script = f"""#!{sys.executable}
from pathlib import Path
import sys

Path({str(sentinel_path)!r}).write_text("direct op invocation is forbidden\\n")
sys.stderr.write("direct op invocation is forbidden\\n")
sys.exit(99)
"""
  write_executable(path, script)


def b64url_decode(value):
  padding = "=" * ((4 - len(value) % 4) % 4)
  return base64.urlsafe_b64decode(value + padding)


def raw_signature_to_der(raw):
  if len(raw) != 64:
    raise ValueError("raw signature must be 64 bytes")

  def encode_integer(value):
    value = value.lstrip(b"\x00") or b"\x00"
    if value[0] & 0x80:
      value = b"\x00" + value
    return b"\x02" + bytes([len(value)]) + value

  body = encode_integer(raw[:32]) + encode_integer(raw[32:])
  if len(body) < 0x80:
    return b"\x30" + bytes([len(body)]) + body
  return b"\x30\x81" + bytes([len(body)]) + body


class RecordingTarget:
  """Loopback server that records any request (including leaked headers)."""

  def __init__(self):
    self.requests = []
    target = self

    class Handler(http.server.BaseHTTPRequestHandler):
      def log_message(self, format_string, *args):
        return

      def do_GET(self):
        target.requests.append(
          {"method": "GET", "path": self.path, "headers": dict(self.headers)}
        )
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

      def do_POST(self):
        target.requests.append(
          {"method": "POST", "path": self.path, "headers": dict(self.headers)}
        )
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
    self.thread.start()

  @property
  def url(self):
    return f"http://127.0.0.1:{self.server.server_address[1]}"

  def stop(self):
    self.server.shutdown()
    self.server.server_close()
    self.thread.join(timeout=5)


class FakeASC:
  def __init__(self, fixtures, certificates, bundles, issuer_id, key_id):
    self.fixtures = fixtures
    self.certificates = dict(certificates)
    self.bundles = dict(bundles)
    self.issuer_id = issuer_id
    self.key_id = key_id
    self.requests = []
    self.profiles = []
    self.auth_failures = []
    self.redirect_location = None
    self.fail_profile_once = []
    self.lock = threading.Lock()
    fake = self

    class Handler(http.server.BaseHTTPRequestHandler):
      def log_message(self, format_string, *args):
        return

      def do_GET(self):
        fake.handle(self, "GET")

      def do_POST(self):
        fake.handle(self, "POST")

      def do_DELETE(self):
        fake.handle(self, "DELETE")

    self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
    self.thread.start()

  @property
  def base_url(self):
    return f"http://127.0.0.1:{self.server.server_address[1]}"

  def stop(self):
    self.server.shutdown()
    self.server.server_close()
    self.thread.join(timeout=5)

  def add_certificate(self, cert_id, der):
    self.certificates[cert_id] = {
      "der": der,
      "certificateType": "IOS_DISTRIBUTION",
      "expirationDate": "2030-01-01T00:00:00Z",
    }

  def _authorized(self, handler):
    header = handler.headers.get("Authorization", "")
    failure = None
    if not header.startswith("Bearer "):
      failure = "missing bearer"
    else:
      token = header[len("Bearer ") :]
      try:
        parts = token.split(".")
        if len(parts) != 3:
          raise ValueError("jwt parts")
        header_json = json.loads(b64url_decode(parts[0]))
        payload_json = json.loads(b64url_decode(parts[1]))
        signature = b64url_decode(parts[2])
        if header_json.get("alg") != "ES256" or header_json.get("kid") != self.key_id:
          raise ValueError("jwt header")
        if payload_json.get("iss") != self.issuer_id:
          raise ValueError("issuer")
        if payload_json.get("aud") != "appstoreconnect-v1":
          raise ValueError("audience")
        issued_at = payload_json.get("iat")
        expires_at = payload_json.get("exp")
        now = time.time()
        if not isinstance(issued_at, (int, float)) or not isinstance(expires_at, (int, float)):
          raise ValueError("times")
        if issued_at > now + 5 or expires_at <= now or expires_at - issued_at > 1200:
          raise ValueError("expiry")
        der = raw_signature_to_der(signature)
        signature_path = self.fixtures.root / f"jwt-{uuid.uuid4().hex}.sig"
        signature_path.write_bytes(der)
        try:
          result = subprocess.run(
            [
              OPENSSL,
              "dgst",
              "-sha256",
              "-verify",
              str(self.fixtures.asc_pub),
              "-signature",
              str(signature_path),
            ],
            input=(parts[0] + "." + parts[1]).encode("ascii"),
            capture_output=True,
          )
          if result.returncode != 0:
            raise ValueError("signature")
        finally:
          signature_path.unlink(missing_ok=True)
      except Exception as exc:
        failure = str(exc)
    if failure is not None:
      self.auth_failures.append(failure)
      self._send_json(handler, 401, {"errors": [{"code": "UNAUTHORIZED"}]})
      return False
    return True

  def _send_json(self, handler, status, payload):
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)

  def handle(self, handler, method):
    if not self._authorized(handler):
      return
    parsed = urllib.parse.urlparse(handler.path)
    body = None
    if method == "POST":
      length = int(handler.headers.get("Content-Length", "0"))
      raw = handler.rfile.read(length) if length else b""
      try:
        body = json.loads(raw.decode("utf-8")) if raw else {}
      except Exception:
        body = {"invalid": True}
    with self.lock:
      self.requests.append(
        {"method": method, "path": parsed.path, "query": parsed.query, "body": body}
      )
      redirect = self.redirect_location if method == "GET" and parsed.path == "/v1/certificates" else None
    if redirect:
      handler.send_response(302)
      handler.send_header("Location", redirect)
      handler.send_header("Content-Length", "0")
      handler.end_headers()
      return

    if method == "GET" and parsed.path == "/v1/certificates":
      data = [
        {
          "type": "certificates",
          "id": cert_id,
          "attributes": {
            "certificateContent": base64.b64encode(info["der"]).decode("ascii"),
            "certificateType": info["certificateType"],
            "expirationDate": info["expirationDate"],
            "serialNumber": hashlib.sha256(info["der"]).hexdigest()[:16],
          },
        }
        for cert_id, info in sorted(self.certificates.items())
      ]
      self._send_json(handler, 200, {"data": data, "links": {}})
      return

    if method == "GET" and parsed.path == "/v1/bundleIds":
      query = urllib.parse.parse_qs(parsed.query)
      wanted = (query.get("filter[identifier]") or [None])[0]
      data = []
      for bundle_id, resource in self.bundles.items():
        if wanted is not None and bundle_id != wanted:
          continue
        data.append(
          {
            "type": "bundleIds",
            "id": resource["id"],
            "attributes": {
              "identifier": bundle_id,
              "seedId": resource["seedId"],
              "name": f"Synthetic {bundle_id}",
            },
          }
        )
      self._send_json(handler, 200, {"data": data, "links": {}})
      return

    if method == "POST" and parsed.path == "/v1/profiles":
      try:
        assert isinstance(body, dict)
        data = body["data"]
        assert data["type"] == "profiles"
        attributes = data["attributes"]
        assert attributes["profileType"] == "IOS_APP_STORE"
        relationships = data["relationships"]
        bundle_resource_id = relationships["bundleId"]["data"]["id"]
        cert_resources = relationships["certificates"]["data"]
        assert isinstance(cert_resources, list) and len(cert_resources) == 1
        cert_resource_id = cert_resources[0]["id"]
        bundle_id, bundle_info = next(
          (key, value) for key, value in self.bundles.items() if value["id"] == bundle_resource_id
        )
        cert_der = self.certificates[cert_resource_id]["der"]
      except Exception:
        self._send_json(handler, 400, {"errors": [{"code": "INVALID"}]})
        return
      with self.lock:
        should_fail = bundle_id in self.fail_profile_once
        if should_fail:
          self.fail_profile_once.remove(bundle_id)
      if should_fail:
        self._send_json(handler, 500, {"errors": [{"code": "SYNTHETIC_FAILURE"}]})
        return
      profile_uuid = str(uuid.uuid4())
      profile_name = attributes["name"]
      plist = self.fixtures.make_profile_plist(
        profile_name,
        bundle_info["seedId"],
        bundle_id,
        cert_der,
        uuid_value=profile_uuid,
      )
      cms = self.fixtures.sign_profile(plist)
      profile_id = f"asc-profile-{len(self.profiles) + 1}"
      profile = {
        "id": profile_id,
        "name": profile_name,
        "uuid": profile_uuid,
        "bundle_id": bundle_id,
        "bundle_resource_id": bundle_resource_id,
        "certificate_resource_ids": [cert_resource_id],
        "certificate_der": cert_der,
        "cms": cms,
      }
      self.profiles.append(profile)
      self._send_json(
        handler,
        201,
        {
          "data": {
            "type": "profiles",
            "id": profile_id,
            "attributes": {
              "name": profile_name,
              "profileType": "IOS_APP_STORE",
              "profileState": "ACTIVE",
              "uuid": profile_uuid,
              "profileContent": base64.b64encode(cms).decode("ascii"),
            },
          }
        },
      )
      return

    if method == "GET" and parsed.path.startswith("/v1/profiles/"):
      profile_id = parsed.path.rsplit("/", 1)[-1]
      profile = next((item for item in self.profiles if item["id"] == profile_id), None)
      if profile is None:
        self._send_json(handler, 404, {"errors": [{"code": "NOT_FOUND"}]})
        return
      self._send_json(
        handler,
        200,
        {
          "data": {
            "type": "profiles",
            "id": profile["id"],
            "attributes": {
              "name": profile["name"],
              "profileType": "IOS_APP_STORE",
              "profileState": "ACTIVE",
              "uuid": profile["uuid"],
              "profileContent": base64.b64encode(profile["cms"]).decode("ascii"),
            },
          }
        },
      )
      return

    self._send_json(handler, 405, {"errors": [{"code": "METHOD_NOT_ALLOWED"}]})


class RotationHarness:
  def __init__(self, test_case, fixtures):
    self.test_case = test_case
    self.fixtures = fixtures
    self.root = Path(test_case.temp_dir.name)
    self.bin_dir = self.root / "bin"
    self.bin_dir.mkdir()
    self.state_path = self.root / "monosecret-state.json"
    self.openssl_state_path = self.root / "openssl-state.json"
    self.op_sentinel = self.root / "op-called.txt"
    self.monosecret_bin = self.bin_dir / "monosecret"
    self.openssl_bin = self.bin_dir / "openssl"
    make_fake_monosecret(self.monosecret_bin, self.state_path)
    make_fake_openssl(self.openssl_bin, self.openssl_state_path, OPENSSL)
    make_forbidden_op(self.bin_dir / "op", self.op_sentinel)

    self.monosecret_file = self.root / "monosecret.toml"
    self.monosecret_file.write_text("# synthetic test placeholder\n")
    self.state_dir = self.root / "state"
    self.account = "synthetic-desktop-account"
    self.reason = "rotate synthetic Apple distribution assets"

    initial = fixtures.distributions[0]
    initial_values = {
      SECRET_NAMES["team_id"]: TEAM_ID,
      SECRET_NAMES["certificate_p12"]: initial["p12_b64"],
      SECRET_NAMES["certificate_password"]: initial["password"],
      SECRET_NAMES["asc_issuer_id"]: "synthetic-issuer-id",
      SECRET_NAMES["asc_key_id"]: "SYNTHETICKEYID",
      SECRET_NAMES["asc_private_key"]: fixtures.asc_key_pem,
    }
    self.monosecret_state = {
      "expected_account": self.account,
      "expected_reason": self.reason,
      "expected_provider": PROVIDER,
      "provider_aliases": {
        PROVIDER: "onepassword://Signing",
        "synthetic-cached-provider": (
          "fallback [onepassword://Signing], "
          "cached in synthetic-cache for 24h"
        ),
        "synthetic-other-provider": "dotenv:.env.synthetic",
      },
      "unsupported_onepassword": False,
      "update_fields_help_mode": None,
      "source": {
        "id": SOURCE_ITEM_ID,
        "vault": "Synthetic Source Vault",
        "title": "Synthetic Distribution Certificate Note",
        "version": 1,
        "category": "SECURE_NOTE",
      },
      "destinations": {
        ALPHA_ITEM_ID: {
          "vault": "Synthetic Apps Vault",
          "title": "Synthetic Alpha ios-store",
          "category": "SECURE_NOTE",
          "sections": [{"id": "synthetic-section", "label": "Synthetic Section"}],
          "version": 1,
          "fields": [
            {"id": "notes", "label": "Notes", "type": "STRING", "value": "preserve-alpha-field"},
            *[
              {
                "id": f"old-alpha-{key}",
                "label": label,
                "type": "STRING" if key == "team_id" else "CONCEALED",
                "value": "old-alpha-value",
              }
              for key, label in ALPHA_LABELS.items()
            ],
          ],
        },
        BETA_ITEM_ID: {
          "vault": "Synthetic Apps Vault",
          "title": "Synthetic Beta ios-store",
          "category": "SECURE_NOTE",
          "sections": [],
          "version": 1,
          "fields": [
            {"id": "notes", "label": "Notes", "type": "STRING", "value": "preserve-beta-field"},
            *[
              {
                "id": f"old-beta-{key}",
                "label": label,
                "type": "STRING" if key == "team_id" else "CONCEALED",
                "value": "old-beta-value",
              }
              for key, label in BETA_LABELS.items()
            ],
          ],
        },
        GAMMA_ITEM_ID: {
          "vault": "Synthetic Other Vault",
          "title": "Synthetic Gamma ios-store",
          "category": "SECURE_NOTE",
          "sections": [],
          "version": 1,
          "fields": [
            {"id": "notes", "label": "Notes", "type": "STRING", "value": "preserve-gamma-field"},
            *[
              {
                "id": f"old-gamma-{key}",
                "label": label,
                "type": "STRING" if key == "team_id" else "CONCEALED",
                "value": "old-gamma-value",
              }
              for key, label in GAMMA_LABELS.items()
            ],
          ],
        },
      },
      "values": dict(initial_values),
      "stale_values": dict(initial_values),
      "bump_source_version_on_export": False,
      "update_fail_before_once": [],
      "update_fail_after_once": [],
      "update_invalid_before_once": [],
      "update_invalid_after_once": [],
      "update_wrong_version_after_once": [],
      "kill_after_apply_once": [],
      "kill_before_apply_once": [],
      "calls": [],
    }
    self.openssl_state = {"calls": []}
    self.save_state()
    self.save_openssl_state()

    self.asc = FakeASC(
      fixtures,
      certificates={
        "asc-cert-1": {
          "der": initial["der"],
          "certificateType": "IOS_DISTRIBUTION",
          "expirationDate": "2030-01-01T00:00:00Z",
        },
        "asc-decoy": {
          "der": fixtures.distributions[2]["der"],
          "certificateType": "IOS_DISTRIBUTION",
          "expirationDate": "2030-01-01T00:00:00Z",
        },
      },
      bundles={
        ALPHA_BUNDLE: {"id": "bundle-alpha", "seedId": TEAM_ID},
        BETA_BUNDLE: {"id": "bundle-beta", "seedId": TEAM_ID},
        GAMMA_BUNDLE: {"id": "bundle-gamma", "seedId": TEAM_ID},
      },
      issuer_id="synthetic-issuer-id",
      key_id="SYNTHETICKEYID",
    )
    test_case.addCleanup(self.asc.stop)

    self.config_path = self.root / "operator-config.json"
    self.config = {
      "config_version": 1,
      "state_dir": str(self.state_dir),
      "binaries": {
        "monosecret": str(self.monosecret_bin),
        "openssl": str(self.openssl_bin),
      },
      "monosecret": {
        "file": str(self.monosecret_file),
        "account": self.account,
        "provider": PROVIDER,
        "reason": self.reason,
        "secrets": dict(SECRET_NAMES),
      },
      "source": {"vault": "Synthetic Source Vault", "item_id": SOURCE_ITEM_ID},
      "apple": {
        "api_base_url": self.asc.base_url,
        "cms_ca_file": str(fixtures.root_ca),
        "profile_name_prefix": "synthetic-ios-store",
        "certificate_types": ["IOS_DISTRIBUTION"],
        "request_timeout_seconds": 10,
      },
      "apps": [
        {
          "name": "alpha",
          "bundle_id": ALPHA_BUNDLE,
          "vault": "Synthetic Apps Vault",
          "item_id": ALPHA_ITEM_ID,
          "fields": dict(ALPHA_LABELS),
        },
        {
          "name": "beta",
          "bundle_id": BETA_BUNDLE,
          "vault": "Synthetic Apps Vault",
          "item_id": BETA_ITEM_ID,
          "fields": dict(BETA_LABELS),
        },
        {
          "name": "gamma",
          "bundle_id": GAMMA_BUNDLE,
          "vault": "Synthetic Other Vault",
          "item_id": GAMMA_ITEM_ID,
          "fields": dict(GAMMA_LABELS),
        },
      ],
    }
    self.config_path.write_text(json.dumps(self.config, indent=2))

  def save_state(self):
    self.state_path.write_text(json.dumps(self.monosecret_state, sort_keys=True))

  def save_openssl_state(self):
    self.openssl_state_path.write_text(json.dumps(self.openssl_state, sort_keys=True))

  def load_state(self):
    return json.loads(self.state_path.read_text())

  def load_openssl_state(self):
    return json.loads(self.openssl_state_path.read_text())

  def update_state(self, mutator):
    state = self.load_state()
    mutator(state)
    self.state_path.write_text(json.dumps(state, sort_keys=True))
    self.monosecret_state = state

  def rotation_state(self):
    path = self.state_dir / "state.json"
    return json.loads(path.read_text()) if path.exists() else None

  def run_tool(self, command):
    env = os.environ.copy()
    env.update(
      {
        "OP_SERVICE_ACCOUNT_TOKEN": "synthetic-ambient-service-account",
        "OP_CONNECT_HOST": "https://ambient.invalid",
        "OP_CONNECT_TOKEN": "synthetic-ambient-connect-token",
        "OP_SESSION_SYNTHETIC": "synthetic-ambient-session",
        "OP_ACCOUNT": "synthetic-ambient-account",
        "OP_CACHE": "true",
        "OP_FORMAT": "human-readable",
        "OP_ANYTHING": "synthetic-ambient-op-override",
        "OP_CONFIG": "/synthetic/ambient-op-config",
        "MONOSECRET_FILE": "/synthetic/ambient-monosecret.toml",
        "MONOSECRET_PROVIDER": "ambient-cached-provider",
        "MONOSECRET_PROFILE": "ambient-profile",
        "MONOSECRET_SCOPE": "ambient-scope",
        "MONOSECRET_REASON": "ambient-reason",
        "MONOSECRET_ANYTHING": "synthetic-ambient-monosecret-override",
        "SECRETSPEC_FILE": "/synthetic/ambient-secretspec.toml",
        "SECRETSPEC_ANYTHING": "synthetic-ambient-secretspec-override",
        "RUST_LOG": "debug",
        "RUST_LOG_STYLE": "always",
        "PATH": f"{self.bin_dir}:{env.get('PATH', '')}",
      }
    )
    result = subprocess.run(
      [sys.executable, str(TOOL_PATH), "--config", str(self.config_path), command],
      env=env,
      capture_output=True,
      text=True,
    )
    if self.op_sentinel.exists():
      raise AssertionError("direct op invocation is forbidden")
    return result

  def set_source_distribution(self, index, version):
    distribution = self.fixtures.distributions[index]

    def mutate(state):
      state["source"]["version"] = version
      state["values"][SECRET_NAMES["certificate_p12"]] = distribution["p12_b64"]
      state["values"][SECRET_NAMES["certificate_password"]] = distribution["password"]

    self.update_state(mutate)
    self.asc.add_certificate(f"asc-cert-{index + 1}", distribution["der"])
    return distribution

  def destination_entry(self, item_id):
    return self.load_state()["destinations"][item_id]

  def destination_fields(self, item_id):
    return {
      field["label"]: field["value"]
      for field in self.destination_entry(item_id)["fields"]
    }

  def destination_field_entries(self, item_id):
    return {
      field["label"]: field
      for field in self.destination_entry(item_id)["fields"]
    }

  def monosecret_calls(self):
    return self.load_state()["calls"]

  def calls_of_kind(self, kind):
    return [call for call in self.monosecret_calls() if call.get("kind") == kind]

  def export_calls(self):
    return self.calls_of_kind("export")

  def config_calls(self):
    return self.calls_of_kind("config_show")

  def item_version_calls(self):
    return self.calls_of_kind("onepassword_item-version")

  def update_fields_calls(self):
    return self.calls_of_kind("onepassword_update-fields")

  def update_fields_help_calls(self):
    return self.calls_of_kind("onepassword_update_fields_help")

  def incomplete_archives(self):
    if not self.state_dir.exists():
      return []
    return sorted(self.state_dir.glob("state.incomplete.*.json"))

  def counts(self):
    return {
      "monosecret": len(self.monosecret_calls()),
      "config_show": len(self.config_calls()),
      "exports": len(self.export_calls()),
      "item_versions": len(self.item_version_calls()),
      "updates": len(self.update_fields_calls()),
      "asc_requests": len(self.asc.requests),
      "asc_profiles": len(self.asc.profiles),
    }

  def assert_no_direct_op(self):
    self.test_case.assertFalse(
      self.op_sentinel.exists(), "direct op invocation is forbidden"
    )

  def assert_no_secret_leaks(self, results, extra_values=()):
    secret_values = [
      self.load_state()["values"][SECRET_NAMES["certificate_p12"]],
      self.load_state()["values"][SECRET_NAMES["certificate_password"]],
      self.load_state()["values"][SECRET_NAMES["asc_private_key"]],
      *extra_values,
    ]
    state_path = self.state_dir / "state.json"
    surfaces = []
    if state_path.exists():
      surfaces.append(("state", state_path.read_text()))
    for result in results:
      surfaces.append(("stdout", result.stdout or ""))
      surfaces.append(("stderr", result.stderr or ""))
    for label, text in surfaces:
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, text, f"secret leaked in {label}")
    for call in self.monosecret_calls():
      argv_text = " ".join(call["argv"])
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, argv_text, "secret leaked in monosecret argv")
    for call in self.load_openssl_state()["calls"]:
      argv_text = " ".join(call)
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, argv_text, "secret leaked in openssl argv")
    self.assert_no_direct_op()

  def assert_no_secret_leaks_anywhere(self, results, extra_values=(), extra_paths=()):
    self.assert_no_secret_leaks(results, extra_values=extra_values)
    secret_values = [
      self.load_state()["values"][SECRET_NAMES["certificate_p12"]],
      self.load_state()["values"][SECRET_NAMES["certificate_password"]],
      self.load_state()["values"][SECRET_NAMES["asc_private_key"]],
      *extra_values,
    ]
    for path in extra_paths:
      text = Path(path).read_text()
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, text, f"secret leaked in {path}")

  def assert_monosecret_env(self, call):
    for flag in (
      "op_env_override",
      "monosecret_env_override",
      "secretspec_env_override",
      "rust_log_env",
    ):
      self.test_case.assertFalse(call[flag], f"ambient env not stripped: {flag}")
    self.test_case.assertTrue(call["home_present"])
    self.test_case.assertTrue(call["path_present"])

  def assert_monosecret_provider_check(self, call):
    argv = call["argv"]
    self.test_case.assertEqual(call.get("kind"), "config_show")
    self.test_case.assertEqual(
      argv,
      [
        "-f",
        str(self.monosecret_file),
        "config",
        "show",
        "--provider",
        PROVIDER,
        "--json",
      ],
    )
    self.assert_monosecret_env(call)

  def assert_monosecret_export(self, call, expected_count=6):
    argv = call["argv"]
    self.test_case.assertEqual(call.get("kind"), "export")
    self.test_case.assertEqual(
      argv[:5],
      [
        "-f",
        str(self.monosecret_file),
        "--reason",
        self.reason,
        "export",
      ],
    )
    self.test_case.assertNotIn("get", argv)
    self.test_case.assertEqual(
      argv[argv.index("--provider") + 1], PROVIDER
    )
    self.test_case.assertEqual(argv[argv.index("--format") + 1], "json")
    include = argv[argv.index("--include") + 1].split(",")
    self.test_case.assertEqual(set(include), set(SECRET_NAMES.values()))
    self.test_case.assertEqual(len(include), expected_count)
    self.assert_monosecret_env(call)

  def assert_monosecret_batch(self, expected_exports):
    exports = self.export_calls()
    self.test_case.assertEqual(len(exports), expected_exports)
    configs = self.config_calls()
    self.test_case.assertEqual(len(configs), expected_exports)
    for call in exports:
      self.assert_monosecret_export(call)
    for call in configs:
      self.assert_monosecret_provider_check(call)

  def assert_item_version_call(self, call):
    argv = call["argv"]
    self.test_case.assertEqual(call.get("kind"), "onepassword_item-version")
    self.test_case.assertEqual(
      argv[:4],
      ["onepassword", "item-version", "--account", self.account],
    )
    self.test_case.assertEqual(argv[argv.index("--vault") + 1], call["vault"])
    self.test_case.assertEqual(argv[argv.index("--item-id") + 1], call["item_id"])
    self.test_case.assertEqual(argv[argv.index("--reason") + 1], self.reason)
    self.test_case.assertEqual(len(argv), 10)
    self.assert_monosecret_env(call)

  def assert_update_fields_help_call(self, call):
    self.test_case.assertEqual(call.get("kind"), "onepassword_update_fields_help")
    self.test_case.assertEqual(call["argv"], ["onepassword", "update-fields", "--help"])
    self.assert_monosecret_env(call)

  def assert_update_fields_call(self, call):
    argv = call["argv"]
    self.test_case.assertEqual(call.get("kind"), "onepassword_update-fields")
    self.test_case.assertEqual(
      argv[:4],
      ["onepassword", "update-fields", "--account", self.account],
    )
    self.test_case.assertEqual(argv[argv.index("--vault") + 1], call["vault"])
    self.test_case.assertEqual(argv[argv.index("--item-id") + 1], call["item_id"])
    self.test_case.assertEqual(
      argv[argv.index("--expected-version") + 1], call["expected_version"]
    )
    self.test_case.assertEqual(argv[argv.index("--reason") + 1], self.reason)
    self.test_case.assertNotIn("=", " ".join(argv))
    self.test_case.assertIsInstance(json.loads(call["stdin"]), dict)
    self.assert_monosecret_env(call)

  def assert_no_cert_mutations(self):
    for request in self.asc.requests:
      if request["method"] == "POST":
        self.test_case.assertEqual(request["path"], "/v1/profiles")
      self.test_case.assertNotEqual(request["method"], "DELETE")
      self.test_case.assertNotIn("/certificates/", request["path"])

  def assert_target_fields(self, item_id, labels, distribution, profile_cms):
    entries = self.destination_field_entries(item_id)
    self.test_case.assertEqual(entries[labels["team_id"]]["value"], TEAM_ID)
    self.test_case.assertEqual(
      entries[labels["certificate_p12"]]["value"], distribution["p12_b64"]
    )
    self.test_case.assertEqual(
      entries[labels["certificate_password"]]["value"], distribution["password"]
    )
    self.test_case.assertEqual(
      base64.b64decode(entries[labels["profile"]]["value"]), profile_cms
    )
    for key in ("team_id", "certificate_p12", "certificate_password", "profile"):
      self.test_case.assertEqual(entries[labels[key]]["type"], "CONCEALED")
    self.test_case.assertEqual(entries["Notes"]["type"], "STRING")

  def assert_notes(self, item_id, value):
    entries = self.destination_field_entries(item_id)
    self.test_case.assertEqual(entries["Notes"]["value"], value)
    self.test_case.assertEqual(entries["Notes"]["type"], "STRING")

  def assert_notes_correctly_preserved(self):
    self.assert_notes(ALPHA_ITEM_ID, "preserve-alpha-field")
    self.assert_notes(BETA_ITEM_ID, "preserve-beta-field")
    self.assert_notes(GAMMA_ITEM_ID, "preserve-gamma-field")


class AppleDistributionRotationTests(unittest.TestCase):
  @classmethod
  def setUpClass(cls):
    cls.crypto_tmp = tempfile.TemporaryDirectory()
    cls.fixtures = CryptoFixtures(cls.crypto_tmp.name)
    cls.module = load_tool_module()

  @classmethod
  def tearDownClass(cls):
    cls.crypto_tmp.cleanup()

  def setUp(self):
    self.temp_dir = tempfile.TemporaryDirectory()
    self.addCleanup(self.temp_dir.cleanup)
    self.harness = RotationHarness(self, self.fixtures)

  def test_rotate_renew_and_noop_preserves_fields_and_batches_secrets(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    second = self.fixtures.distributions[1]
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=1", result.stdout)
    harness.assert_no_direct_op()
    harness.assert_monosecret_batch(1)
    for call in harness.item_version_calls():
      harness.assert_item_version_call(call)
    self.assertEqual(len(harness.asc.profiles), 3)
    self.assertEqual(harness.asc.auth_failures, [])
    self.assertEqual(
      {profile["bundle_id"] for profile in harness.asc.profiles},
      {ALPHA_BUNDLE, BETA_BUNDLE, GAMMA_BUNDLE},
    )
    self.assertTrue(
      all(profile["certificate_resource_ids"] == ["asc-cert-1"] for profile in harness.asc.profiles)
    )
    self.assertTrue(
      all(profile["certificate_der"] == first["der"] for profile in harness.asc.profiles)
    )
    profiles_by_bundle = {profile["bundle_id"]: profile for profile in harness.asc.profiles}
    for item_id, labels, bundle_id, note in (
      (ALPHA_ITEM_ID, ALPHA_LABELS, ALPHA_BUNDLE, "preserve-alpha-field"),
      (BETA_ITEM_ID, BETA_LABELS, BETA_BUNDLE, "preserve-beta-field"),
      (GAMMA_ITEM_ID, GAMMA_LABELS, GAMMA_BUNDLE, "preserve-gamma-field"),
    ):
      harness.assert_target_fields(item_id, labels, first, profiles_by_bundle[bundle_id]["cms"])
      harness.assert_notes(item_id, note)
      self.assertEqual(harness.destination_entry(item_id)["version"], 2)
    self.assertEqual(
      harness.destination_entry(ALPHA_ITEM_ID)["sections"],
      [{"id": "synthetic-section", "label": "Synthetic Section"}],
    )
    updates = harness.update_fields_calls()
    self.assertEqual(len(updates), 3)
    label_map = {
      ALPHA_ITEM_ID: ALPHA_LABELS,
      BETA_ITEM_ID: BETA_LABELS,
      GAMMA_ITEM_ID: GAMMA_LABELS,
    }
    for call in updates:
      harness.assert_update_fields_call(call)
      payload = json.loads(call["stdin"])
      self.assertEqual(set(payload), set(label_map[call["item_id"]].values()))
    alpha_update = next(call for call in updates if call["item_id"] == ALPHA_ITEM_ID)
    self.assertEqual(json.loads(alpha_update["stdin"]), {
      ALPHA_LABELS["team_id"]: TEAM_ID,
      ALPHA_LABELS["certificate_p12"]: first["p12_b64"],
      ALPHA_LABELS["certificate_password"]: first["password"],
      ALPHA_LABELS["profile"]: base64.b64encode(profiles_by_bundle[ALPHA_BUNDLE]["cms"]).decode("ascii"),
    })
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["source"]["version"], 1)
    self.assertEqual(state["source"]["certificate_sha256"], first["sha256"])
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    for app_name in ("alpha", "beta", "gamma"):
      entry = state["apps"][app_name]
      self.assertEqual(entry["status"], "complete")
      self.assertEqual(entry["pre_write_version"], 1)
      self.assertEqual(entry["last_attempt_pre_write_version"], 1)
      self.assertEqual(entry["post_write_version"], 2)
      self.assertEqual(len(entry["created_profile_ids"]), 1)
      self.assertEqual(entry["profile_id"], entry["created_profile_ids"][0])
    self.assertEqual((harness.state_dir / "state.json").stat().st_mode & 0o777, 0o600)
    self.assertEqual(harness.state_dir.stat().st_mode & 0o777, 0o700)
    harness.assert_no_secret_leaks([result])

    counts_before = harness.counts()
    tick = harness.run_tool("tick")
    self.assertEqual(tick.returncode, 0, tick.stdout + tick.stderr)
    self.assertIn("noop: source_version=1 already applied", tick.stdout)
    counts_after = harness.counts()
    for key in ("config_show", "exports", "updates", "asc_requests", "asc_profiles"):
      self.assertEqual(counts_after[key], counts_before[key], key)
    self.assertEqual(counts_after["item_versions"], counts_before["item_versions"] + 1)
    self.assertEqual(harness.rotation_state(), state)
    harness.assert_no_secret_leaks([result, tick])

    harness.set_source_distribution(1, 2)
    renewal = harness.run_tool("tick")
    self.assertEqual(renewal.returncode, 0, renewal.stdout + renewal.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=2", renewal.stdout)
    harness.assert_monosecret_batch(2)
    self.assertEqual(len(harness.asc.profiles), 6)
    new_profiles = harness.asc.profiles[3:]
    self.assertEqual(
      {profile["bundle_id"] for profile in new_profiles},
      {ALPHA_BUNDLE, BETA_BUNDLE, GAMMA_BUNDLE},
    )
    self.assertTrue(
      all(profile["certificate_resource_ids"] == ["asc-cert-2"] for profile in new_profiles)
    )
    self.assertTrue(
      all(profile["certificate_der"] == second["der"] for profile in new_profiles)
    )
    profiles_by_bundle = {profile["bundle_id"]: profile for profile in new_profiles}
    for item_id, labels, bundle_id, note in (
      (ALPHA_ITEM_ID, ALPHA_LABELS, ALPHA_BUNDLE, "preserve-alpha-field"),
      (BETA_ITEM_ID, BETA_LABELS, BETA_BUNDLE, "preserve-beta-field"),
      (GAMMA_ITEM_ID, GAMMA_LABELS, GAMMA_BUNDLE, "preserve-gamma-field"),
    ):
      harness.assert_target_fields(item_id, labels, second, profiles_by_bundle[bundle_id]["cms"])
      harness.assert_notes(item_id, note)
      self.assertEqual(harness.destination_entry(item_id)["version"], 3)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["source"]["version"], 2)
    self.assertEqual(state["source"]["certificate_sha256"], second["sha256"])
    self.assertEqual(state["pre_write_versions"], {"alpha": 2, "beta": 2, "gamma": 2})
    self.assertNotIn(first["p12_b64"], (harness.state_dir / "state.json").read_text())
    harness.assert_no_cert_mutations()
    harness.assert_no_secret_leaks([result, tick, renewal])

    noop_two = harness.run_tool("tick")
    self.assertEqual(noop_two.returncode, 0, noop_two.stdout + noop_two.stderr)
    self.assertIn("noop: source_version=2 already applied", noop_two.stdout)
    self.assertEqual(len(harness.asc.profiles), 6)
    harness.assert_no_secret_leaks([result, tick, renewal, noop_two])

  def test_partial_update_failure_stops_and_recovery(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    second = self.fixtures.distributions[1]
    first_run = harness.run_tool("rotate")
    self.assertEqual(first_run.returncode, 0, first_run.stdout + first_run.stderr)
    alpha_v1 = harness.destination_fields(ALPHA_ITEM_ID)
    beta_v1 = harness.destination_fields(BETA_ITEM_ID)
    gamma_v1 = harness.destination_fields(GAMMA_ITEM_ID)
    self.assertEqual(len(harness.asc.profiles), 3)

    harness.set_source_distribution(1, 2)
    harness.update_state(lambda state: state.update({"update_fail_before_once": [BETA_ITEM_ID]}))
    partial = harness.run_tool("tick")
    self.assertEqual(partial.returncode, 1, partial.stdout + partial.stderr)
    self.assertIn("partial: 1/3 apps updated; source_version=2", partial.stdout)
    self.assertIn("alpha: complete", partial.stdout)
    self.assertIn("beta: failed (monosecret_update_failed)", partial.stdout)
    self.assertIn("gamma: pending", partial.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "monosecret_update_failed")
    self.assertEqual(state["source"]["version"], 2)
    self.assertEqual(state["source"]["certificate_sha256"], second["sha256"])
    self.assertEqual(state["pre_write_versions"], {"alpha": 2, "beta": 2, "gamma": 2})
    self.assertEqual(state["apps"]["alpha"]["status"], "complete")
    beta_entry = state["apps"]["beta"]
    self.assertEqual(beta_entry["status"], "failed")
    self.assertEqual(beta_entry["error"], "monosecret_update_failed")
    self.assertTrue(beta_entry["write_uncertain"])
    self.assertEqual(beta_entry["write_uncertain_reason"], "monosecret_update_failed")
    self.assertIsNone(beta_entry["write_uncertain_observed_version"])
    self.assertEqual(beta_entry["pre_write_version"], 2)
    self.assertEqual(beta_entry["last_attempt_pre_write_version"], 2)
    beta_orphan_id = beta_entry["profile_id"]
    self.assertEqual(beta_entry["created_profile_ids"], [beta_orphan_id])
    self.assertEqual(state["apps"]["gamma"]["status"], "pending")
    self.assertNotIn("profile_id", state["apps"]["gamma"])
    alpha_v2 = harness.destination_fields(ALPHA_ITEM_ID)
    self.assertEqual(alpha_v2[ALPHA_LABELS["certificate_p12"]], second["p12_b64"])
    self.assertEqual(harness.destination_fields(BETA_ITEM_ID), beta_v1)
    self.assertEqual(harness.destination_fields(GAMMA_ITEM_ID), gamma_v1)
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 3)
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 2)
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 2)
    self.assertEqual(len(harness.asc.profiles), 5)
    self.assertEqual(harness.asc.auth_failures, [])
    self.assertEqual(
      [call["item_id"] for call in harness.update_fields_calls()[-2:]],
      [ALPHA_ITEM_ID, BETA_ITEM_ID],
    )
    harness.assert_no_secret_leaks([first_run, partial])

    counts = harness.counts()
    no_retry = harness.run_tool("tick")
    self.assertEqual(no_retry.returncode, 1, no_retry.stdout + no_retry.stderr)
    self.assertIn("beta: failed (monosecret_update_failed)", no_retry.stdout)
    self.assertIn("gamma: pending", no_retry.stdout)
    self.assertEqual(harness.counts(), counts)
    harness.assert_no_secret_leaks([first_run, partial, no_retry])

    recovery = harness.run_tool("recover")
    self.assertEqual(recovery.returncode, 0, recovery.stdout + recovery.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=2", recovery.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["pre_write_versions"], {"alpha": 2, "beta": 2, "gamma": 2})
    self.assertEqual(state["apps"]["alpha"]["created_profile_ids"], [state["apps"]["alpha"]["profile_id"]])
    beta_entry = state["apps"]["beta"]
    self.assertNotIn("write_uncertain", beta_entry)
    self.assertNotIn("error", beta_entry)
    self.assertEqual(len(beta_entry["created_profile_ids"]), 2)
    self.assertEqual(beta_entry["created_profile_ids"][0], beta_orphan_id)
    self.assertNotEqual(beta_entry["profile_id"], beta_orphan_id)
    self.assertEqual(len(state["apps"]["gamma"]["created_profile_ids"]), 1)
    self.assertEqual(len(harness.asc.profiles), 7)
    recovery_profiles = harness.asc.profiles[counts["asc_profiles"] :]
    self.assertEqual(
      [profile["bundle_id"] for profile in recovery_profiles],
      [BETA_BUNDLE, GAMMA_BUNDLE],
    )
    self.assertTrue(
      all(profile["certificate_resource_ids"] == ["asc-cert-2"] for profile in recovery_profiles)
    )
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID), alpha_v2)
    beta_final = harness.destination_fields(BETA_ITEM_ID)
    gamma_final = harness.destination_fields(GAMMA_ITEM_ID)
    self.assertEqual(beta_final[BETA_LABELS["certificate_p12"]], second["p12_b64"])
    self.assertEqual(gamma_final[GAMMA_LABELS["certificate_p12"]], second["p12_b64"])
    self.assertEqual(
      base64.b64decode(beta_final[BETA_LABELS["profile"]]), recovery_profiles[0]["cms"]
    )
    self.assertEqual(
      base64.b64decode(gamma_final[GAMMA_LABELS["profile"]]), recovery_profiles[1]["cms"]
    )
    harness.assert_notes_correctly_preserved()
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 3)
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 3)
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 3)
    self.assertEqual(
      [call["item_id"] for call in harness.update_fields_calls()[counts["updates"] :]],
      [BETA_ITEM_ID, GAMMA_ITEM_ID],
    )
    self.assertNotEqual(
      alpha_v1[ALPHA_LABELS["certificate_p12"]], alpha_v2[ALPHA_LABELS["certificate_p12"]]
    )
    self.assertEqual(first["p12_b64"], alpha_v1[ALPHA_LABELS["certificate_p12"]])
    harness.assert_no_secret_leaks([first_run, partial, no_retry, recovery])
    harness.assert_monosecret_batch(3)

    final_noop = harness.run_tool("tick")
    self.assertEqual(final_noop.returncode, 0, final_noop.stdout + final_noop.stderr)
    self.assertIn("noop: source_version=2 already applied", final_noop.stdout)
    self.assertEqual(len(harness.asc.profiles), 7)
    harness.assert_no_secret_leaks([first_run, partial, no_retry, recovery, final_noop])

  def test_api_failure_stops_before_later_vaults(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    harness.asc.fail_profile_once = [BETA_BUNDLE]
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 1/3 apps updated; source_version=1", result.stdout)
    self.assertIn("alpha: complete", result.stdout)
    self.assertIn("beta: failed (asc_http_500)", result.stdout)
    self.assertIn("gamma: pending", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    self.assertEqual(state["apps"]["alpha"]["status"], "complete")
    self.assertEqual(state["apps"]["beta"]["status"], "failed")
    self.assertEqual(state["apps"]["beta"]["error"], "asc_http_500")
    self.assertNotIn("last_attempt_pre_write_version", state["apps"]["beta"])
    self.assertEqual(state["apps"]["gamma"]["status"], "pending")
    self.assertEqual(len(harness.asc.profiles), 1)
    self.assertEqual(harness.asc.profiles[0]["bundle_id"], ALPHA_BUNDLE)
    self.assertEqual(
      [call["item_id"] for call in harness.update_fields_calls()], [ALPHA_ITEM_ID]
    )
    harness.assert_target_fields(ALPHA_ITEM_ID, ALPHA_LABELS, first, harness.asc.profiles[0]["cms"])
    self.assertEqual(harness.destination_fields(BETA_ITEM_ID)[BETA_LABELS["certificate_p12"]], "old-beta-value")
    self.assertEqual(harness.destination_fields(GAMMA_ITEM_ID)[GAMMA_LABELS["certificate_p12"]], "old-gamma-value")
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 1)
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 1)
    harness.assert_no_secret_leaks([result])

    counts = harness.counts()
    no_retry = harness.run_tool("tick")
    self.assertEqual(no_retry.returncode, 1)
    self.assertIn("beta: failed (asc_http_500)", no_retry.stdout)
    self.assertEqual(harness.counts(), counts)

    recovery = harness.run_tool("recover")
    self.assertEqual(recovery.returncode, 0, recovery.stdout + recovery.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=1", recovery.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    self.assertEqual(len(harness.asc.profiles), 3)
    self.assertEqual(
      [call["item_id"] for call in harness.update_fields_calls()[counts["updates"] :]],
      [BETA_ITEM_ID, GAMMA_ITEM_ID],
    )
    for app_name in ("alpha", "beta", "gamma"):
      self.assertEqual(len(state["apps"][app_name]["created_profile_ids"]), 1)
    harness.assert_notes_correctly_preserved()
    harness.assert_no_secret_leaks([result, no_retry, recovery])

  def test_interrupted_after_apply_requires_reconciliation_and_archives_on_rotate(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    harness.update_state(
      lambda state: state.update({"kill_after_apply_once": [ALPHA_ITEM_ID]})
    )
    killed = harness.run_tool("rotate")
    self.assertNotEqual(killed.returncode, 0)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "in_progress")
    self.assertEqual(state["source"]["version"], 1)
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    alpha_entry = state["apps"]["alpha"]
    self.assertEqual(alpha_entry["status"], "writing")
    self.assertEqual(alpha_entry["pre_write_version"], 1)
    self.assertEqual(alpha_entry["last_attempt_pre_write_version"], 1)
    self.assertEqual(len(alpha_entry["created_profile_ids"]), 1)
    alpha_profile_id = alpha_entry["profile_id"]
    self.assertEqual(alpha_profile_id, alpha_entry["created_profile_ids"][0])
    self.assertEqual(alpha_entry["profile_uuid"], harness.asc.profiles[0]["uuid"])
    self.assertEqual(state["apps"]["beta"]["status"], "pending")
    self.assertEqual(state["apps"]["gamma"]["status"], "pending")
    self.assertEqual(len(harness.asc.profiles), 1)
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 2)
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 1)
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 1)
    harness.assert_target_fields(ALPHA_ITEM_ID, ALPHA_LABELS, first, harness.asc.profiles[0]["cms"])
    harness.assert_notes(ALPHA_ITEM_ID, "preserve-alpha-field")
    self.assertEqual(harness.destination_fields(BETA_ITEM_ID)[BETA_LABELS["certificate_p12"]], "old-beta-value")
    harness.assert_no_secret_leaks([killed])

    counts = harness.counts()
    tick = harness.run_tool("tick")
    self.assertEqual(tick.returncode, 1, tick.stdout + tick.stderr)
    self.assertIn("in_progress: 0/3 apps updated; source_version=1", tick.stdout)
    self.assertIn("alpha: writing", tick.stdout)
    self.assertIn("recovery", tick.stdout)
    self.assertEqual(harness.counts(), counts)

    recover = harness.run_tool("recover")
    self.assertEqual(recover.returncode, 1, recover.stdout + recover.stderr)
    self.assertIn("partial: 0/3 apps updated; source_version=1", recover.stdout)
    self.assertIn("reason: recovery_reconciliation_required", recover.stdout)
    self.assertIn("alpha: writing", recover.stdout)
    self.assertIn("reconciliation required", recover.stdout)
    after_recover = harness.counts()
    self.assertEqual(after_recover["item_versions"], counts["item_versions"] + 2)
    self.assertEqual(after_recover["monosecret"], counts["monosecret"] + 2)
    for key in ("config_show", "exports", "updates", "asc_requests", "asc_profiles"):
      self.assertEqual(after_recover[key], counts[key], key)
    self.assertEqual(len(harness.asc.profiles), 1)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "recovery_reconciliation_required")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    alpha_entry = state["apps"]["alpha"]
    self.assertEqual(alpha_entry["status"], "writing")
    self.assertEqual(alpha_entry["profile_id"], alpha_profile_id)
    self.assertEqual(alpha_entry["created_profile_ids"], [alpha_profile_id])
    self.assertEqual(alpha_entry["pre_write_version"], 1)
    self.assertEqual(alpha_entry["last_attempt_pre_write_version"], 1)
    self.assertTrue(alpha_entry["write_uncertain"])
    self.assertEqual(alpha_entry["write_uncertain_observed_version"], 2)
    self.assertEqual(alpha_entry["recovery_observed_version"], 2)
    self.assertEqual(alpha_entry["recovery_error"], "recovery_reconciliation_required")
    self.assertEqual(state["apps"]["beta"]["status"], "pending")
    self.assertEqual(state["apps"]["gamma"]["status"], "pending")
    harness.assert_notes(ALPHA_ITEM_ID, "preserve-alpha-field")
    harness.assert_no_secret_leaks([killed, tick, recover])

    repeated = harness.run_tool("recover")
    self.assertEqual(repeated.returncode, 1, repeated.stdout + repeated.stderr)
    self.assertIn("reason: recovery_reconciliation_required", repeated.stdout)
    self.assertEqual(len(harness.asc.profiles), 1)
    self.assertEqual(len(harness.update_fields_calls()), 1)
    self.assertEqual(len(harness.export_calls()), 1)
    self.assertEqual(harness.incomplete_archives(), [])
    state = harness.rotation_state()
    self.assertEqual(state["apps"]["alpha"]["created_profile_ids"], [alpha_profile_id])
    self.assertEqual(state["apps"]["alpha"]["recovery_observed_version"], 2)
    harness.assert_no_secret_leaks_anywhere([killed, tick, recover, repeated])

    archived_state = harness.rotation_state()
    explicit = harness.run_tool("rotate")
    self.assertEqual(explicit.returncode, 0, explicit.stdout + explicit.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=1", explicit.stdout)
    archives = harness.incomplete_archives()
    self.assertEqual(len(archives), 1)
    archive = archives[0]
    self.assertEqual(archive.parent, harness.state_dir)
    self.assertEqual(archive.stat().st_mode & 0o777, 0o600)
    archived_payload = json.loads(archive.read_text())
    self.assertEqual(archived_payload, archived_state)
    self.assertEqual(archived_payload["apps"]["alpha"]["status"], "writing")
    self.assertTrue(archived_payload["apps"]["alpha"]["write_uncertain"])
    self.assertEqual(archived_payload["apps"]["alpha"]["created_profile_ids"], [alpha_profile_id])
    self.assertEqual(archived_payload["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["pre_write_versions"], {"alpha": 2, "beta": 1, "gamma": 1})
    self.assertEqual(len(state["apps"]["alpha"]["created_profile_ids"]), 1)
    self.assertNotEqual(state["apps"]["alpha"]["created_profile_ids"][0], alpha_profile_id)
    self.assertEqual(len(harness.asc.profiles), 4)
    harness.assert_notes_correctly_preserved()
    harness.assert_no_secret_leaks_anywhere(
      [killed, tick, recover, repeated, explicit], extra_paths=[archive]
    )

    noop = harness.run_tool("tick")
    self.assertEqual(noop.returncode, 0, noop.stdout + noop.stderr)
    self.assertIn("noop: source_version=1 already applied", noop.stdout)
    harness.assert_no_secret_leaks_anywhere(
      [killed, tick, recover, repeated, explicit, noop], extra_paths=[archive]
    )

  def test_interrupted_before_apply_recovery_reissues_safely(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    harness.update_state(
      lambda state: state.update({"kill_before_apply_once": [ALPHA_ITEM_ID]})
    )
    killed = harness.run_tool("rotate")
    self.assertNotEqual(killed.returncode, 0)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "in_progress")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    alpha_entry = state["apps"]["alpha"]
    self.assertEqual(alpha_entry["status"], "writing")
    old_profile_id = alpha_entry["profile_id"]
    self.assertEqual(alpha_entry["created_profile_ids"], [old_profile_id])
    self.assertEqual(alpha_entry["last_attempt_pre_write_version"], 1)
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 1)
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 1)
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 1)
    self.assertEqual(len(harness.asc.profiles), 1)
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]], "old-alpha-value")
    harness.assert_no_secret_leaks([killed])

    counts = harness.counts()
    tick = harness.run_tool("tick")
    self.assertEqual(tick.returncode, 1)
    self.assertIn("alpha: writing", tick.stdout)
    self.assertEqual(harness.counts(), counts)

    recovery = harness.run_tool("recover")
    self.assertEqual(recovery.returncode, 0, recovery.stdout + recovery.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=1", recovery.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    alpha_entry = state["apps"]["alpha"]
    self.assertEqual(alpha_entry["pre_write_version"], 1)
    self.assertEqual(alpha_entry["last_attempt_pre_write_version"], 1)
    self.assertEqual(alpha_entry["post_write_version"], 2)
    self.assertEqual(len(alpha_entry["created_profile_ids"]), 2)
    self.assertEqual(alpha_entry["created_profile_ids"][0], old_profile_id)
    self.assertEqual(alpha_entry["profile_id"], alpha_entry["created_profile_ids"][1])
    self.assertEqual(len(harness.asc.profiles), 4)
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 2)
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 2)
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 2)
    harness.assert_target_fields(ALPHA_ITEM_ID, ALPHA_LABELS, first, harness.asc.profiles[1]["cms"])
    harness.assert_notes_correctly_preserved()
    self.assertEqual(harness.incomplete_archives(), [])
    harness.assert_monosecret_batch(2)
    harness.assert_no_secret_leaks([killed, tick, recovery])

    noop = harness.run_tool("tick")
    self.assertEqual(noop.returncode, 0, noop.stdout + noop.stderr)
    self.assertIn("noop: source_version=1 already applied", noop.stdout)
    harness.assert_no_secret_leaks([killed, tick, recovery, noop])

  def test_rotate_archive_failure_fails_closed_without_replacing_state(self):
    harness = self.harness
    harness.state_dir.mkdir(mode=0o700)
    lock_fd = os.open(harness.state_dir / "lock", os.O_CREAT | os.O_RDWR, 0o600)
    os.close(lock_fd)
    old_state = {
      "schema_version": 1,
      "run_id": "synthetic-partial-run",
      "source": {
        "item_id": SOURCE_ITEM_ID,
        "version": 1,
        "certificate_sha256": None,
      },
      "status": "partial",
      "started_at": "2026-01-01T00:00:00Z",
      "updated_at": "2026-01-01T00:00:00Z",
      "last_error": "synthetic_partial",
      "pre_write_versions": {"alpha": 1, "beta": 1, "gamma": 1},
      "apps": {
        "alpha": {
          "status": "failed",
          "error": "monosecret_update_failed",
          "pre_write_version": 1,
          "created_profile_ids": ["synthetic-profile-old"],
        },
        "beta": {"status": "pending", "pre_write_version": 1},
        "gamma": {"status": "pending", "pre_write_version": 1},
      },
    }
    state_path = harness.state_dir / "state.json"
    state_path.write_text(json.dumps(old_state, indent=2, sort_keys=True) + "\n")
    state_path.chmod(0o600)
    original_bytes = state_path.read_bytes()
    harness.state_dir.chmod(0o500)
    try:
      result = harness.run_tool("rotate")
    finally:
      harness.state_dir.chmod(0o700)
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("state_archive_failed", result.stderr)
    self.assertEqual(state_path.read_bytes(), original_bytes)
    self.assertEqual(harness.incomplete_archives(), [])
    self.assertEqual(len(harness.asc.profiles), 0)
    self.assertEqual(harness.update_fields_calls(), [])
    self.assertEqual(harness.export_calls(), [])
    self.assertEqual(len(harness.item_version_calls()), 1)
    harness.assert_no_secret_leaks([result])

    counts = harness.counts()
    tick = harness.run_tool("tick")
    self.assertEqual(tick.returncode, 1, tick.stdout + tick.stderr)
    self.assertIn("synthetic_partial", tick.stdout)
    self.assertEqual(harness.counts(), counts)
    self.assertEqual(state_path.read_bytes(), original_bytes)
    self.assertEqual(harness.incomplete_archives(), [])

  def test_cached_monosecret_provider_rejected_before_export(self):
    harness = self.harness
    config = json.loads(harness.config_path.read_text())
    config["monosecret"]["provider"] = "synthetic-cached-provider"
    harness.config_path.write_text(json.dumps(config))
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 0/3 apps updated; source_version=1", result.stdout)
    self.assertIn("reason: monosecret_provider_cached", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "monosecret_provider_cached")
    self.assertIsNone(state["source"]["certificate_sha256"])
    self.assertEqual(state["pre_write_versions"], {})
    self.assertEqual(harness.export_calls(), [])
    config_calls = harness.config_calls()
    self.assertEqual(len(config_calls), 1)
    self.assertIn("synthetic-cached-provider", config_calls[0]["argv"])
    harness.assert_monosecret_env(config_calls[0])
    self.assertEqual(harness.asc.requests, [])
    self.assertEqual(len(harness.asc.profiles), 0)
    self.assertEqual(harness.update_fields_calls(), [])
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]], "old-alpha-value")
    harness.assert_no_secret_leaks([result])

    counts = harness.counts()
    tick = harness.run_tool("tick")
    self.assertEqual(tick.returncode, 1)
    self.assertIn("monosecret_provider_cached", tick.stdout)
    self.assertEqual(harness.counts(), counts)

  def test_non_desktop_monosecret_provider_rejected_before_export(self):
    harness = self.harness
    config = json.loads(harness.config_path.read_text())
    config["monosecret"]["provider"] = "synthetic-other-provider"
    harness.config_path.write_text(json.dumps(config))
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 0/3 apps updated; source_version=1", result.stdout)
    self.assertIn("reason: monosecret_provider_not_desktop", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "monosecret_provider_not_desktop")
    self.assertEqual(state["pre_write_versions"], {})
    self.assertEqual(harness.export_calls(), [])
    config_calls = harness.config_calls()
    self.assertEqual(len(config_calls), 1)
    self.assertIn("synthetic-other-provider", config_calls[0]["argv"])
    harness.assert_monosecret_env(config_calls[0])
    self.assertEqual(harness.asc.requests, [])
    self.assertEqual(harness.update_fields_calls(), [])
    harness.assert_no_secret_leaks([result])

  def test_unsupported_monosecret_onepassword_cli_fails_before_apple_side_effects(self):
    harness = self.harness
    harness.update_state(lambda state: state.update({"unsupported_onepassword": True}))
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("monosecret_item_version_failed", result.stderr)
    self.assertIsNone(harness.rotation_state())
    self.assertEqual(harness.config_calls(), [])
    self.assertEqual(harness.export_calls(), [])
    self.assertEqual(harness.update_fields_calls(), [])
    self.assertEqual(len(harness.item_version_calls()), 1)
    self.assertEqual(harness.asc.requests, [])
    self.assertEqual(len(harness.asc.profiles), 0)
    self.assertEqual(harness.incomplete_archives(), [])
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]], "old-alpha-value")
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 1)
    harness.assert_no_secret_leaks([result])

  def test_partial_monosecret_install_without_update_fields_fails_before_asc(self):
    harness = self.harness
    harness.update_state(
      lambda state: state.update({"update_fields_help_mode": "unsupported"})
    )
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 0/3 apps updated; source_version=1", result.stdout)
    self.assertIn("reason: monosecret_update_fields_unsupported", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "monosecret_update_fields_unsupported")
    self.assertIsNone(state["source"]["certificate_sha256"])
    self.assertEqual(state["pre_write_versions"], {})
    self.assertEqual(state["apps"]["alpha"]["status"], "pending")
    help_calls = harness.update_fields_help_calls()
    self.assertEqual(len(help_calls), 1)
    harness.assert_update_fields_help_call(help_calls[0])
    item_calls = harness.item_version_calls()
    self.assertEqual(len(item_calls), 1)
    harness.assert_item_version_call(item_calls[0])
    self.assertEqual(harness.config_calls(), [])
    self.assertEqual(harness.export_calls(), [])
    self.assertEqual(harness.update_fields_calls(), [])
    self.assertEqual(harness.asc.requests, [])
    self.assertEqual(harness.asc.profiles, [])
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 1)
    self.assertEqual(
      harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]],
      "old-alpha-value",
    )
    harness.assert_no_secret_leaks([result])

    harness.update_state(
      lambda state: state.update({"update_fields_help_mode": "missing_flag"})
    )
    missing_flag = harness.run_tool("rotate")
    self.assertEqual(
      missing_flag.returncode, 1, missing_flag.stdout + missing_flag.stderr
    )
    self.assertIn("partial: 0/3 apps updated; source_version=1", missing_flag.stdout)
    self.assertIn(
      "reason: monosecret_update_fields_unsupported", missing_flag.stdout
    )
    self.assertEqual(len(harness.update_fields_help_calls()), 2)
    for call in harness.update_fields_help_calls():
      harness.assert_update_fields_help_call(call)
    self.assertEqual(len(harness.item_version_calls()), 2)
    self.assertEqual(harness.config_calls(), [])
    self.assertEqual(harness.export_calls(), [])
    self.assertEqual(harness.update_fields_calls(), [])
    self.assertEqual(harness.asc.requests, [])
    self.assertEqual(harness.asc.profiles, [])
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 1)
    self.assertEqual(
      harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]],
      "old-alpha-value",
    )
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "monosecret_update_fields_unsupported")
    harness.assert_no_secret_leaks([result, missing_flag])

  def test_update_nonzero_after_apply_requires_reconciliation_for_prior_failed_checkpoint(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    harness.update_state(
      lambda state: state.update({"update_fail_after_once": [BETA_ITEM_ID]})
    )
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 1/3 apps updated; source_version=1", result.stdout)
    self.assertIn("alpha: complete", result.stdout)
    self.assertIn("beta: failed (monosecret_update_failed)", result.stdout)
    self.assertIn("gamma: pending", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "monosecret_update_failed")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    beta_entry = state["apps"]["beta"]
    self.assertEqual(beta_entry["status"], "failed")
    self.assertEqual(beta_entry["error"], "monosecret_update_failed")
    self.assertTrue(beta_entry["write_uncertain"])
    self.assertEqual(beta_entry["write_uncertain_reason"], "monosecret_update_failed")
    self.assertIsNone(beta_entry["write_uncertain_observed_version"])
    self.assertEqual(beta_entry["pre_write_version"], 1)
    self.assertEqual(beta_entry["last_attempt_pre_write_version"], 1)
    beta_profile_id = beta_entry["profile_id"]
    self.assertEqual(beta_entry["created_profile_ids"], [beta_profile_id])
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 2)
    harness.assert_target_fields(BETA_ITEM_ID, BETA_LABELS, first, harness.asc.profiles[1]["cms"])
    self.assertEqual(len(harness.asc.profiles), 2)
    self.assertEqual(harness.update_fields_calls()[-1]["item_id"], BETA_ITEM_ID)
    harness.assert_no_secret_leaks([result])

    # Simulate a prior failed checkpoint without the explicit marker, retaining
    # only the recorded write evidence that older runs persisted.
    state_path = harness.state_dir / "state.json"
    prior_state = harness.rotation_state()
    for key in ("write_uncertain", "write_uncertain_reason", "write_uncertain_observed_version"):
      prior_state["apps"]["beta"].pop(key, None)
    state_path.write_text(json.dumps(prior_state, indent=2, sort_keys=True) + "\n")
    state_path.chmod(0o600)
    self.assertNotIn("write_uncertain", harness.rotation_state()["apps"]["beta"])

    counts = harness.counts()
    recover = harness.run_tool("recover")
    self.assertEqual(recover.returncode, 1, recover.stdout + recover.stderr)
    self.assertIn("partial: 1/3 apps updated; source_version=1", recover.stdout)
    self.assertIn("reason: recovery_reconciliation_required", recover.stdout)
    self.assertIn("beta: failed (monosecret_update_failed)", recover.stdout)
    self.assertIn("reconciliation required", recover.stdout)
    after_recover = harness.counts()
    self.assertEqual(after_recover["item_versions"], counts["item_versions"] + 2)
    self.assertEqual(after_recover["monosecret"], counts["monosecret"] + 2)
    for key in ("config_show", "exports", "updates", "asc_requests", "asc_profiles"):
      self.assertEqual(after_recover[key], counts[key], key)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "recovery_reconciliation_required")
    beta_entry = state["apps"]["beta"]
    self.assertEqual(beta_entry["status"], "failed")
    self.assertEqual(beta_entry["error"], "monosecret_update_failed")
    self.assertTrue(beta_entry["write_uncertain"])
    self.assertEqual(beta_entry["write_uncertain_reason"], "monosecret_update_failed")
    self.assertEqual(beta_entry["write_uncertain_observed_version"], 2)
    self.assertEqual(beta_entry["recovery_observed_version"], 2)
    self.assertEqual(beta_entry["recovery_error"], "recovery_reconciliation_required")
    self.assertEqual(beta_entry["profile_id"], beta_profile_id)
    self.assertEqual(beta_entry["created_profile_ids"], [beta_profile_id])
    self.assertEqual(beta_entry["pre_write_version"], 1)
    self.assertEqual(beta_entry["last_attempt_pre_write_version"], 1)
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 2)
    self.assertEqual(len(harness.asc.profiles), 2)
    self.assertEqual(len(harness.update_fields_calls()), 2)
    harness.assert_notes(BETA_ITEM_ID, "preserve-beta-field")
    harness.assert_no_secret_leaks([result, recover])

    repeated = harness.run_tool("recover")
    self.assertEqual(repeated.returncode, 1)
    self.assertIn("reason: recovery_reconciliation_required", repeated.stdout)
    self.assertTrue(harness.rotation_state()["apps"]["beta"]["write_uncertain"])
    self.assertEqual(harness.rotation_state()["apps"]["beta"]["created_profile_ids"], [beta_profile_id])
    self.assertEqual(len(harness.asc.profiles), 2)
    self.assertEqual(len(harness.update_fields_calls()), 2)

    archived_state = harness.rotation_state()
    explicit = harness.run_tool("rotate")
    self.assertEqual(explicit.returncode, 0, explicit.stdout + explicit.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=1", explicit.stdout)
    archives = harness.incomplete_archives()
    self.assertEqual(len(archives), 1)
    self.assertEqual(archives[0].stat().st_mode & 0o777, 0o600)
    archived = json.loads(archives[0].read_text())
    self.assertEqual(archived, archived_state)
    self.assertTrue(archived["apps"]["beta"]["write_uncertain"])
    self.assertEqual(archived["apps"]["beta"]["recovery_error"], "recovery_reconciliation_required")
    self.assertEqual(archived["apps"]["beta"]["created_profile_ids"], [beta_profile_id])
    self.assertEqual(archived["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(len(harness.asc.profiles), 5)
    harness.assert_notes_correctly_preserved()
    harness.assert_no_secret_leaks_anywhere(
      [result, recover, repeated, explicit], extra_paths=[archives[0]]
    )

  def test_update_invalid_output_after_apply_requires_reconciliation(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    harness.update_state(
      lambda state: state.update({"update_invalid_after_once": [BETA_ITEM_ID]})
    )
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 1/3 apps updated; source_version=1", result.stdout)
    self.assertIn("beta: failed (monosecret_update_invalid_output)", result.stdout)
    self.assertIn("gamma: pending", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["last_error"], "monosecret_update_invalid_output")
    beta_entry = state["apps"]["beta"]
    self.assertTrue(beta_entry["write_uncertain"])
    self.assertEqual(beta_entry["write_uncertain_reason"], "monosecret_update_invalid_output")
    self.assertIsNone(beta_entry["write_uncertain_observed_version"])
    beta_profile_id = beta_entry["profile_id"]
    self.assertEqual(beta_entry["created_profile_ids"], [beta_profile_id])
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 2)
    harness.assert_target_fields(BETA_ITEM_ID, BETA_LABELS, first, harness.asc.profiles[1]["cms"])
    self.assertEqual(len(harness.asc.profiles), 2)
    harness.assert_no_secret_leaks([result])

    counts = harness.counts()
    recover = harness.run_tool("recover")
    self.assertEqual(recover.returncode, 1, recover.stdout + recover.stderr)
    self.assertIn("reason: recovery_reconciliation_required", recover.stdout)
    self.assertIn("beta: failed (monosecret_update_invalid_output)", recover.stdout)
    after = harness.counts()
    self.assertEqual(after["item_versions"], counts["item_versions"] + 2)
    self.assertEqual(after["monosecret"], counts["monosecret"] + 2)
    for key in ("config_show", "exports", "updates", "asc_requests", "asc_profiles"):
      self.assertEqual(after[key], counts[key], key)
    state = harness.rotation_state()
    beta_entry = state["apps"]["beta"]
    self.assertTrue(beta_entry["write_uncertain"])
    self.assertEqual(beta_entry["write_uncertain_reason"], "monosecret_update_invalid_output")
    self.assertEqual(beta_entry["write_uncertain_observed_version"], 2)
    self.assertEqual(beta_entry["recovery_observed_version"], 2)
    self.assertEqual(beta_entry["profile_id"], beta_profile_id)
    self.assertEqual(beta_entry["created_profile_ids"], [beta_profile_id])
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    self.assertEqual(len(harness.asc.profiles), 2)
    self.assertEqual(len(harness.update_fields_calls()), 2)
    harness.assert_no_secret_leaks([result, recover])

  def test_uncertain_write_marker_with_unchanged_version_recovers(self):
    harness = self.harness
    harness.update_state(
      lambda state: state.update({"update_invalid_before_once": [BETA_ITEM_ID]})
    )
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 1/3 apps updated; source_version=1", result.stdout)
    self.assertIn("beta: failed (monosecret_update_invalid_output)", result.stdout)
    self.assertIn("gamma: pending", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    beta_entry = state["apps"]["beta"]
    self.assertEqual(beta_entry["status"], "failed")
    self.assertEqual(beta_entry["error"], "monosecret_update_invalid_output")
    self.assertTrue(beta_entry["write_uncertain"])
    self.assertEqual(beta_entry["write_uncertain_reason"], "monosecret_update_invalid_output")
    self.assertIsNone(beta_entry["write_uncertain_observed_version"])
    self.assertEqual(beta_entry["pre_write_version"], 1)
    self.assertEqual(beta_entry["last_attempt_pre_write_version"], 1)
    old_profile_id = beta_entry["profile_id"]
    self.assertEqual(beta_entry["created_profile_ids"], [old_profile_id])
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 1)
    self.assertEqual(harness.destination_fields(BETA_ITEM_ID)[BETA_LABELS["certificate_p12"]], "old-beta-value")
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 1)
    self.assertEqual(len(harness.asc.profiles), 2)
    harness.assert_no_secret_leaks([result])

    counts = harness.counts()
    recover = harness.run_tool("recover")
    self.assertEqual(recover.returncode, 0, recover.stdout + recover.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=1", recover.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    beta_entry = state["apps"]["beta"]
    self.assertEqual(beta_entry["status"], "complete")
    self.assertNotIn("write_uncertain", beta_entry)
    self.assertNotIn("write_uncertain_reason", beta_entry)
    self.assertNotIn("write_uncertain_observed_version", beta_entry)
    self.assertNotIn("error", beta_entry)
    self.assertEqual(beta_entry["pre_write_version"], 1)
    self.assertEqual(beta_entry["last_attempt_pre_write_version"], 1)
    self.assertEqual(beta_entry["post_write_version"], 2)
    self.assertEqual(len(beta_entry["created_profile_ids"]), 2)
    self.assertEqual(beta_entry["created_profile_ids"][0], old_profile_id)
    self.assertEqual(beta_entry["profile_id"], beta_entry["created_profile_ids"][1])
    self.assertEqual(len(harness.asc.profiles), 4)
    self.assertEqual(
      [call["item_id"] for call in harness.update_fields_calls()[counts["updates"] :]],
      [BETA_ITEM_ID, GAMMA_ITEM_ID],
    )
    self.assertEqual(harness.destination_entry(BETA_ITEM_ID)["version"], 2)
    self.assertEqual(harness.destination_entry(GAMMA_ITEM_ID)["version"], 2)
    harness.assert_notes_correctly_preserved()
    self.assertEqual(harness.incomplete_archives(), [])
    harness.assert_no_secret_leaks([result, recover])

  def test_unsafe_item_shape_rejected_by_monosecret_fails_closed(self):
    harness = self.harness
    def duplicate_alpha_field(state):
      fields = state["destinations"][ALPHA_ITEM_ID]["fields"]
      fields.append(
        {
          "id": "duplicate-team",
          "label": ALPHA_LABELS["team_id"],
          "type": "STRING",
          "value": "duplicate",
        }
      )
    harness.update_state(duplicate_alpha_field)
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 0/3 apps updated; source_version=1", result.stdout)
    self.assertIn("alpha: failed (monosecret_update_failed)", result.stdout)
    self.assertIn("beta: pending", result.stdout)
    self.assertIn("gamma: pending", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "monosecret_update_failed")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    alpha_entry = state["apps"]["alpha"]
    self.assertEqual(alpha_entry["status"], "failed")
    self.assertEqual(alpha_entry["error"], "monosecret_update_failed")
    self.assertTrue(alpha_entry["write_uncertain"])
    self.assertEqual(alpha_entry["last_attempt_pre_write_version"], 1)
    self.assertEqual(len(alpha_entry["created_profile_ids"]), 1)
    self.assertEqual(alpha_entry["profile_id"], alpha_entry["created_profile_ids"][0])
    self.assertEqual(len(harness.asc.profiles), 1)
    self.assertEqual(harness.destination_entry(ALPHA_ITEM_ID)["version"], 1)
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]], "old-alpha-value")
    self.assertEqual(harness.destination_fields(BETA_ITEM_ID)[BETA_LABELS["certificate_p12"]], "old-beta-value")
    self.assertEqual(harness.destination_fields(GAMMA_ITEM_ID)[GAMMA_LABELS["certificate_p12"]], "old-gamma-value")
    self.assertEqual([call["item_id"] for call in harness.update_fields_calls()], [ALPHA_ITEM_ID])
    harness.assert_no_secret_leaks([result])

  def test_redirect_blocked_cross_origin_without_credential_leak(self):
    harness = self.harness
    target = RecordingTarget()
    self.addCleanup(target.stop)
    harness.asc.redirect_location = f"{target.url}/steal-credentials"
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 0/3 apps updated; source_version=1", result.stdout)
    self.assertIn("reason: asc_redirect_blocked", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["last_error"], "asc_redirect_blocked")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    self.assertEqual(len(harness.asc.profiles), 0)
    self.assertEqual(harness.update_fields_calls(), [])
    self.assertEqual(target.requests, [])
    self.assertEqual(harness.destination_field_entries(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]]["value"], "old-alpha-value")
    harness.assert_no_secret_leaks([result])

    counts = harness.counts()
    tick = harness.run_tool("tick")
    self.assertEqual(tick.returncode, 1)
    self.assertEqual(harness.counts(), counts)
    self.assertEqual(target.requests, [])

  def test_source_change_during_export_cannot_checkpoint_stale_values(self):
    harness = self.harness
    harness.update_state(
      lambda state: state.update({"bump_source_version_on_export": True})
    )
    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
    self.assertIn("partial: 0/3 apps updated; source_version=1", result.stdout)
    self.assertIn("reason: source_changed_during_export", result.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["source"]["version"], 1)
    self.assertIsNone(state["source"]["certificate_sha256"])
    self.assertEqual(state["pre_write_versions"], {})
    self.assertEqual(state["apps"]["alpha"]["status"], "pending")
    self.assertEqual(len(harness.asc.profiles), 0)
    self.assertEqual(harness.asc.requests, [])
    self.assertEqual(harness.update_fields_calls(), [])
    self.assertEqual(harness.load_state()["source"]["version"], 2)
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_p12"]], "old-alpha-value")
    harness.assert_no_secret_leaks([result])

    counts = harness.counts()
    tick = harness.run_tool("tick")
    self.assertEqual(tick.returncode, 1)
    self.assertIn("source_changed_during_export", tick.stdout)
    self.assertEqual(harness.counts(), counts)

    recover = harness.run_tool("recover")
    self.assertEqual(recover.returncode, 1)
    self.assertIn("source_version_changed", recover.stderr)
    self.assertEqual(len(harness.export_calls()), counts["exports"])
    self.assertEqual(len(harness.config_calls()), counts["config_show"])
    self.assertEqual(len(harness.update_fields_calls()), counts["updates"])
    self.assertEqual(len(harness.asc.requests), counts["asc_requests"])

    second = self.fixtures.distributions[1]
    harness.set_source_distribution(1, 2)
    explicit = harness.run_tool("rotate")
    self.assertEqual(explicit.returncode, 0, explicit.stdout + explicit.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=2", explicit.stdout)
    state = harness.rotation_state()
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["pre_write_versions"], {"alpha": 1, "beta": 1, "gamma": 1})
    archives = harness.incomplete_archives()
    self.assertEqual(len(archives), 1)
    self.assertEqual(archives[0].stat().st_mode & 0o777, 0o600)
    archived = json.loads(archives[0].read_text())
    self.assertEqual(archived["status"], "partial")
    self.assertEqual(archived["last_error"], "source_changed_during_export")
    self.assertEqual(archived["source"]["version"], 1)
    self.assertEqual(archived["pre_write_versions"], {})
    self.assertEqual(archived["apps"]["alpha"]["status"], "pending")
    harness.assert_target_fields(
      ALPHA_ITEM_ID,
      ALPHA_LABELS,
      second,
      harness.asc.profiles[-3]["cms"],
    )
    self.assertNotEqual(
      harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["certificate_password"]],
      self.fixtures.distributions[0]["password"],
    )
    harness.assert_no_secret_leaks_anywhere(
      [result, tick, recover, explicit], extra_paths=[archives[0]]
    )

  def test_tick_bootstrap_and_idempotent_lock(self):
    harness = self.harness
    harness.state_dir.mkdir(mode=0o700)
    lock_path = harness.state_dir / "lock"
    lock_descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
      fcntl.flock(lock_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
      locked_tick = harness.run_tool("tick")
      self.assertEqual(locked_tick.returncode, 0, locked_tick.stdout + locked_tick.stderr)
      self.assertIn("locked", locked_tick.stdout)
      locked_rotate = harness.run_tool("rotate")
      self.assertEqual(locked_rotate.returncode, 1)
      self.assertIn("rotation_locked", locked_rotate.stderr)
      self.assertEqual(harness.monosecret_calls(), [])
      self.assertEqual(harness.asc.requests, [])
    finally:
      fcntl.flock(lock_descriptor, fcntl.LOCK_UN)
      os.close(lock_descriptor)

    bootstrap = harness.run_tool("tick")
    self.assertEqual(bootstrap.returncode, 0, bootstrap.stdout + bootstrap.stderr)
    self.assertIn("rotation complete: 3/3 apps updated; source_version=1", bootstrap.stdout)
    self.assertEqual(len(harness.asc.profiles), 3)
    self.assertEqual(harness.rotation_state()["status"], "complete")
    self.assertEqual(
      harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["team_id"]], TEAM_ID
    )
    harness.assert_no_secret_leaks([bootstrap])

    counts = harness.counts()
    noop = harness.run_tool("tick")
    self.assertEqual(noop.returncode, 0)
    self.assertIn("noop: source_version=1 already applied", noop.stdout)
    after = harness.counts()
    self.assertEqual(after["item_versions"], counts["item_versions"] + 1)
    for key in ("config_show", "exports", "updates", "asc_requests", "asc_profiles"):
      self.assertEqual(after[key], counts[key], key)
    harness.assert_no_secret_leaks([bootstrap, noop])

  def test_profile_and_p12_verification_rejections(self):
    module = self.module
    config = module.Config(
      config_version=1,
      state_dir=str(Path(self.temp_dir.name) / "unit-state"),
      binaries=module.BinaryConfig(
        monosecret=str(Path(self.temp_dir.name) / "monosecret"),
        openssl=OPENSSL,
      ),
      monosecret=module.MonosecretConfig(
        file=str(Path(self.temp_dir.name) / "monosecret.toml"),
        account=self.harness.account,
        provider=PROVIDER,
        reason="unit",
        secrets={key: f"UNIT_{key}" for key in module.SECRET_KEYS},
      ),
      source=module.SourceConfig(vault="Synthetic Vault", item_id="synthetic-source"),
      apple=module.AppleConfig(
        api_base_url="http://127.0.0.1:1",
        cms_ca_file=str(self.fixtures.root_ca),
        profile_name_prefix="unit",
        certificate_types=("IOS_DISTRIBUTION",),
        request_timeout_seconds=10,
      ),
      apps=(),
    )
    first = self.fixtures.distributions[0]
    second = self.fixtures.distributions[1]
    identity = module.validate_distribution_identity(
      config, TEAM_ID, first["p12_b64"], first["password"]
    )
    self.assertEqual(identity.certificate_der, first["der"])
    self.assertEqual(identity.certificate_sha256, first["sha256"])

    def sign(plist):
      return self.fixtures.sign_profile(plist)

    valid_plist = self.fixtures.make_profile_plist(
      "Synthetic Profile", TEAM_ID, ALPHA_BUNDLE, first["der"]
    )
    valid_cms = sign(valid_plist)
    verified = module.verify_provisioning_profile(
      config, valid_cms, identity, TEAM_ID, ALPHA_BUNDLE
    )
    self.assertTrue(verified["uuid"])
    self.assertEqual(verified["name"], "Synthetic Profile")

    def expect_error(expected_code, action):
      with self.assertRaises(module.RotationError) as context:
        action()
      self.assertEqual(context.exception.code, expected_code)

    expect_error(
      "profile_cms_invalid",
      lambda: module.verify_provisioning_profile(
        config, valid_cms[:-1] + bytes([valid_cms[-1] ^ 1]), identity, TEAM_ID, ALPHA_BUNDLE
      ),
    )
    wrong_ca_config = dataclasses.replace(
      config,
      apple=dataclasses.replace(config.apple, cms_ca_file=str(self.fixtures.other_root_ca)),
    )
    expect_error(
      "profile_cms_invalid",
      lambda: module.verify_provisioning_profile(
        wrong_ca_config, valid_cms, identity, TEAM_ID, ALPHA_BUNDLE
      ),
    )
    cases = [
      (
        "profile_team_mismatch",
        self.fixtures.make_profile_plist(
          "Wrong Team", "OTHERTEAM", ALPHA_BUNDLE, first["der"]
        ),
      ),
      (
        "profile_bundle_mismatch",
        self.fixtures.make_profile_plist(
          "Wrong Bundle",
          TEAM_ID,
          ALPHA_BUNDLE,
          first["der"],
          entitlements={
            "application-identifier": f"{TEAM_ID}.com.example.wrong",
            "com.apple.developer.team-identifier": TEAM_ID,
            "get-task-allow": False,
          },
        ),
      ),
      (
        "profile_not_distribution",
        self.fixtures.make_profile_plist(
          "Debug Profile",
          TEAM_ID,
          ALPHA_BUNDLE,
          first["der"],
          entitlements={
            "application-identifier": f"{TEAM_ID}.{ALPHA_BUNDLE}",
            "com.apple.developer.team-identifier": TEAM_ID,
            "get-task-allow": True,
          },
        ),
      ),
      (
        "profile_not_app_store_distribution",
        self.fixtures.make_profile_plist(
          "Device Profile",
          TEAM_ID,
          ALPHA_BUNDLE,
          first["der"],
          extra={"ProvisionedDevices": ["synthetic-device"]},
        ),
      ),
      (
        "profile_expired",
        self.fixtures.make_profile_plist(
          "Expired Profile",
          TEAM_ID,
          ALPHA_BUNDLE,
          first["der"],
          expiration_days=-1,
        ),
      ),
      (
        "profile_certificate_mismatch",
        self.fixtures.make_profile_plist(
          "Wrong Certificate", TEAM_ID, ALPHA_BUNDLE, second["der"]
        ),
      ),
    ]
    for expected_code, plist in cases:
      cms = sign(plist)
      with self.subTest(expected_code=expected_code):
        expect_error(
          expected_code,
          lambda cms=cms: module.verify_provisioning_profile(
            config, cms, identity, TEAM_ID, ALPHA_BUNDLE
          ),
        )
    expect_error(
      "profile_uuid_mismatch",
      lambda: module.verify_provisioning_profile(
        config,
        valid_cms,
        identity,
        TEAM_ID,
        ALPHA_BUNDLE,
        response_attributes={"uuid": "different-uuid"},
      ),
    )

    invalid_ext = self.fixtures.invalid_extension
    expect_error(
      "certificate_not_distribution",
      lambda: module.validate_distribution_identity(
        config, TEAM_ID, invalid_ext["p12_b64"], invalid_ext["password"]
      ),
    )
    expect_error(
      "p12_unlock_failed",
      lambda: module.validate_distribution_identity(
        config, TEAM_ID, first["p12_b64"], "wrong-synthetic-password"
      ),
    )
    expect_error(
      "certificate_team_mismatch",
      lambda: module.validate_distribution_identity(
        config, "OTHERTEAM", first["p12_b64"], first["password"]
      ),
    )
    expect_error(
      "p12_base64_invalid",
      lambda: module.validate_distribution_identity(
        config, TEAM_ID, "not-valid-base64!!!", first["password"]
      ),
    )
    expect_error(
      "certificate_expired",
      lambda: module.validate_distribution_identity(
        config,
        TEAM_ID,
        first["p12_b64"],
        first["password"],
        now=datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=500),
      ),
    )

  def test_launchd_template_and_config_contract(self):
    template_raw = TEMPLATE_PATH.read_text()
    for placeholder in ("__TOOL_PATH__", "__CONFIG_PATH__", "__LOG_PATH__", "__PATH__"):
      self.assertIn(placeholder, template_raw)
    rendered = (
      template_raw.replace("__TOOL_PATH__", "/synthetic/bin/apple-distribution-rotate")
      .replace("__CONFIG_PATH__", "/synthetic/operator/config.json")
      .replace("__LOG_PATH__", "/synthetic/operator/rotation.log")
      .replace("__PATH__", "/synthetic/bin:/usr/bin:/bin")
    )
    plist = plistlib.loads(rendered.encode("utf-8"))
    self.assertEqual(plist["Label"], "org.dotfiles.apple-distribution-rotate")
    self.assertEqual(
      plist["ProgramArguments"],
      [
        "/synthetic/bin/apple-distribution-rotate",
        "--config",
        "/synthetic/operator/config.json",
        "tick",
      ],
    )
    self.assertEqual(plist["StartInterval"], 900)
    self.assertIs(plist["RunAtLoad"], False)
    self.assertIs(plist["KeepAlive"], False)
    self.assertEqual(plist["StandardOutPath"], "/synthetic/operator/rotation.log")
    self.assertEqual(plist["StandardErrorPath"], "/synthetic/operator/rotation.log")
    self.assertEqual(plist["EnvironmentVariables"]["PATH"], "/synthetic/bin:/usr/bin:/bin")

    docs = DOCS_PATH.read_text()
    for token in (
      "IOS_TEAM_ID",
      "IOS_DISTRIBUTION_CERTIFICATE_P12",
      "IOS_DISTRIBUTION_CERTIFICATE_PASSWORD",
      "ASC_ISSUER_ID",
      "ASC_KEY_ID",
      "ASC_PRIVATE_KEY",
      "monosecret.account",
      "monosecret.provider",
      "onepassword://Signing",
      "onepassword item-version",
      "onepassword update-fields",
      "export --format json",
      "pre_write_versions",
      "created_profile_ids",
      "1Password item history",
      "state.incomplete",
      "write_uncertain",
      "recovery_reconciliation_required",
      "RUST_LOG",
      "monosecret_provider_not_desktop",
      "CONCEALED",
    ):
      self.assertIn(token, docs)
    self.assertIn("operator-local", docs)
    self.assertNotIn("op item get", docs)
    self.assertNotIn("dry-run", docs)

    module = self.module
    self.assertEqual(
      module.CANONICAL_SOURCE_FIELDS,
      (
        "IOS_TEAM_ID",
        "IOS_DISTRIBUTION_CERTIFICATE_P12",
        "IOS_DISTRIBUTION_CERTIFICATE_PASSWORD",
      ),
    )
    self.assertEqual(set(module.SECRET_KEYS), set(SECRET_NAMES))
    self.assertEqual(set(module.APP_FIELD_KEYS), set(ALPHA_LABELS))

    with tempfile.TemporaryDirectory() as temp:
      root = Path(temp)
      binary = Path(sys.executable)
      monosecret_file = root / "monosecret.toml"
      monosecret_file.write_text("# synthetic placeholders\n")
      cms_ca = root / "trust.pem"
      cms_ca.write_text("-----BEGIN CERTIFICATE-----\nSynthetic\n-----END CERTIFICATE-----\n")
      config = {
        "config_version": 1,
        "state_dir": str(root / "state"),
        "binaries": {
          "monosecret": str(binary),
          "openssl": str(binary),
        },
        "monosecret": {
          "file": str(monosecret_file),
          "account": "synthetic-account",
          "provider": PROVIDER,
          "reason": "synthetic test",
          "secrets": dict(SECRET_NAMES),
        },
        "source": {"vault": "Synthetic Vault", "item_id": "synthetic-source"},
        "apple": {
          "api_base_url": "https://api.appstoreconnect.apple.com",
          "cms_ca_file": str(cms_ca),
          "profile_name_prefix": "synthetic",
          "certificate_types": ["IOS_DISTRIBUTION"],
          "request_timeout_seconds": 10,
        },
        "apps": [
          {
            "name": "synthetic",
            "bundle_id": "com.example.synthetic",
            "vault": "Synthetic Vault",
            "item_id": "synthetic-item",
            "fields": dict(ALPHA_LABELS),
          }
        ],
      }
      config_path = root / "config.json"
      config_path.write_text(json.dumps(config))
      loaded = module.load_config(str(config_path))
      self.assertEqual(loaded.config_version, 1)
      self.assertEqual(loaded.monosecret.account, "synthetic-account")
      self.assertEqual(loaded.monosecret.provider, PROVIDER)
      self.assertEqual(loaded.apps[0].fields.profile, ALPHA_LABELS["profile"])

      def expect_config_error(mutator, expected):
        candidate = json.loads(json.dumps(config))
        mutator(candidate)
        path = root / "invalid.json"
        path.write_text(json.dumps(candidate))
        with self.assertRaises(module.ConfigError) as context:
          module.load_config(str(path))
        self.assertIn(expected, context.exception.detail)

      expect_config_error(lambda item: item.update({"unknown": True}), "unknown key")
      expect_config_error(lambda item: item.update({"op": {}}), "unknown key")
      expect_config_error(
        lambda item: item["binaries"].update({"op": str(binary)}), "unknown key"
      )
      expect_config_error(
        lambda item: item["binaries"].update({"monosecret": "relative"}),
        "absolute path",
      )
      expect_config_error(
        lambda item: item["monosecret"].pop("account"), "account"
      )
      expect_config_error(
        lambda item: item["monosecret"].pop("provider"), "provider"
      )
      expect_config_error(
        lambda item: item["monosecret"]["secrets"].update({"profile": "x"}),
        "unknown key",
      )
      expect_config_error(
        lambda item: item["monosecret"]["secrets"].update(
          {"certificate_p12": item["monosecret"]["secrets"]["team_id"]}
        ),
        "distinct",
      )
      expect_config_error(
        lambda item: item["apps"][0]["fields"].update({"profile": ALPHA_LABELS["team_id"]}),
        "distinct",
      )
      expect_config_error(
        lambda item: item["apple"].update({"api_base_url": "http://api.example.invalid"}),
        "https",
      )

      def add_duplicate_destination(candidate):
        duplicate = json.loads(json.dumps(candidate["apps"][0]))
        duplicate["name"] = "synthetic-duplicate"
        candidate["apps"].append(duplicate)

      expect_config_error(add_duplicate_destination, "same destination")


if __name__ == "__main__":
  unittest.main()
