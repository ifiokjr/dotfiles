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
SOURCE_ITEM_ID = "source-cert-note"
ALPHA_ITEM_ID = "alpha-ios-store"
BETA_ITEM_ID = "beta-ios-store"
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

  def _make_distribution(self, suffix, password):
    key = self.root / f"dist-{suffix}.key"
    csr = self.root / f"dist-{suffix}.csr"
    cert = self.root / f"dist-{suffix}.pem"
    ext = self.root / f"dist-{suffix}.ext"
    p12 = self.root / f"dist-{suffix}.p12"
    generate_ec_key(key)
    run_checked(
      [
        OPENSSL,
        "req",
        "-new",
        "-key",
        str(key),
        "-subj",
        f"/UID={TEAM_ID}/CN=Apple Distribution: Synthetic {suffix}/OU={TEAM_ID}/O=Synthetic Test Org/C=US",
        "-out",
        str(csr),
      ]
    )
    ext.write_text(
      "basicConstraints=critical,CA:FALSE\n"
      "keyUsage=critical,digitalSignature\n"
      "extendedKeyUsage=critical,codeSigning\n"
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


def make_fake_op(path, state_path):
  script = f"""#!{sys.executable}
import json
import os
from pathlib import Path
import sys

STATE = Path({str(state_path)!r})

def load():
  return json.loads(STATE.read_text())

def save(state):
  STATE.write_text(json.dumps(state, sort_keys=True))

raw = list(sys.argv[1:])
state = load()
entry = {{
  "argv": raw,
  "service_account_env": bool(os.environ.get("OP_SERVICE_ACCOUNT_TOKEN")),
  "connect_env": bool(os.environ.get("OP_CONNECT_HOST") or os.environ.get("OP_CONNECT_TOKEN")),
  "session_env": any(key.startswith("OP_SESSION_") for key in os.environ),
  "account_env": bool(os.environ.get("OP_ACCOUNT")),
}}

def record_and_exit(code=98):
  state.setdefault("forbidden_calls", []).append(entry)
  save(state)
  sys.exit(code)

if "item" not in raw:
  record_and_exit()
item_index = raw.index("item")
prefix = raw[:item_index]
if len(prefix) % 2 != 0:
  record_and_exit()
for index in range(0, len(prefix), 2):
  if prefix[index] not in ("--account", "--config"):
    record_and_exit()
rest = raw[item_index + 1:]
if not rest:
  record_and_exit()
action = rest[0]

if action == "list":
  args = rest[1:]
  parsed = {{}}
  index = 0
  allowed = {{"--vault", "--categories", "--format"}}
  while index < len(args):
    token = args[index]
    if token not in allowed or index + 1 >= len(args):
      record_and_exit(96)
    parsed[token] = args[index + 1]
    index += 2
  source = state["source"]
  if (
    parsed.get("--vault") != source["vault"]
    or parsed.get("--categories") != "Secure Note"
    or parsed.get("--format") != "json"
  ):
    record_and_exit(95)
  entry["stdin"] = None
  state.setdefault("calls", []).append(entry)
  save(state)
  item = {{
    "id": source["id"],
    "title": source["title"],
    "version": source["version"],
    "vault": {{"id": "synthetic-vault-id", "name": source["vault"]}},
    "category": "SECURE_NOTE",
    "updated_at": "2026-01-01T00:00:00Z",
  }}
  print(json.dumps([item]))
  sys.exit(0)

if action == "edit":
  args = rest[1:]
  item_id = None
  vault = None
  index = 0
  while index < len(args):
    token = args[index]
    if token == "--vault":
      if index + 1 >= len(args):
        record_and_exit(96)
      vault = args[index + 1]
      index += 2
    elif token.startswith("--") or "=" in token:
      record_and_exit(95)
    elif item_id is None:
      item_id = token
      index += 1
    else:
      record_and_exit(96)
  payload = sys.stdin.read()
  entry["stdin"] = payload
  entry["item_id"] = item_id
  entry["vault"] = vault
  state.setdefault("calls", []).append(entry)
  fail_once = state.setdefault("fail_edits_once", [])
  if item_id in fail_once:
    fail_once.remove(item_id)
    save(state)
    sys.stderr.write("synthetic write failure\\n")
    sys.exit(1)
  destination = state.get("destinations", {{}}).get(item_id)
  if not isinstance(destination, dict) or destination.get("vault") != vault:
    save(state)
    sys.exit(2)
  try:
    template = json.loads(payload)
  except Exception:
    save(state)
    sys.exit(3)
  fields = destination.setdefault("fields", [])
  for field in template.get("fields", []):
    label = field.get("label")
    existing = next((item for item in fields if item.get("label") == label), None)
    if existing is not None:
      existing["value"] = field.get("value")
    else:
      fields.append({{
        "id": f"generated{{len(fields)}}",
        "label": label,
        "type": field.get("type", "STRING"),
        "value": field.get("value"),
      }})
  destination["version"] = destination.get("version", 1) + 1
  save(state)
  print("{{}}")
  sys.exit(0)

record_and_exit(97)
"""
  write_executable(path, script)


def make_fake_monosecret(path, state_path):
  script = f"""#!{sys.executable}
import json
from pathlib import Path
import sys

STATE = Path({str(state_path)!r})
args = list(sys.argv[1:])
state = json.loads(STATE.read_text())
state.setdefault("calls", []).append(args)
STATE.write_text(json.dumps(state, sort_keys=True))
if "get" not in args:
  sys.exit(98)
get_index = args.index("get")
if get_index + 1 >= len(args):
  sys.exit(97)
if "-f" not in args or "--reason" not in args:
  sys.exit(96)
name = args[get_index + 1]
values = state.get("values", {{}})
if name not in values:
  sys.exit(1)
sys.stdout.write(values[name] + "\\n")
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
      self.requests.append({"method": method, "path": parsed.path, "query": parsed.query, "body": body})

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
    self.op_state_path = self.root / "op-state.json"
    self.monosecret_state_path = self.root / "monosecret-state.json"
    self.openssl_state_path = self.root / "openssl-state.json"
    self.op_bin = self.bin_dir / "op"
    self.monosecret_bin = self.bin_dir / "monosecret"
    self.openssl_bin = self.bin_dir / "openssl"
    make_fake_op(self.op_bin, self.op_state_path)
    make_fake_monosecret(self.monosecret_bin, self.monosecret_state_path)
    make_fake_openssl(self.openssl_bin, self.openssl_state_path, OPENSSL)

    self.op_config_dir = self.root / "op-config"
    self.op_config_dir.mkdir()
    self.monosecret_file = self.root / "monosecret.toml"
    self.monosecret_file.write_text("# synthetic test placeholder\n")
    self.state_dir = self.root / "state"

    initial = fixtures.distributions[0]
    self.op_state = {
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
          "version": 1,
          "fields": [
            {"id": "notes", "label": "Notes", "type": "STRING", "value": "preserve-this-field"},
            *[
              {
                "id": f"old-{key}",
                "label": label,
                "type": "STRING" if key == "team_id" else "CONCEALED",
                "value": "old-value",
              }
              for key, label in ALPHA_LABELS.items()
            ],
          ],
        },
        BETA_ITEM_ID: {
          "vault": "Synthetic Apps Vault",
          "title": "Synthetic Beta ios-store",
          "category": "SECURE_NOTE",
          "version": 1,
          "fields": [
            {"id": "notes", "label": "Notes", "type": "STRING", "value": "preserve-beta-field"},
            *[
              {
                "id": f"old-{key}",
                "label": label,
                "type": "STRING" if key == "team_id" else "CONCEALED",
                "value": "old-beta-value",
              }
              for key, label in BETA_LABELS.items()
            ],
          ],
        },
      },
      "fail_edits_once": [],
      "calls": [],
      "forbidden_calls": [],
    }
    self.monosecret_state = {
      "values": {
        SECRET_NAMES["team_id"]: TEAM_ID,
        SECRET_NAMES["certificate_p12"]: initial["p12_b64"],
        SECRET_NAMES["certificate_password"]: initial["password"],
        SECRET_NAMES["asc_issuer_id"]: "synthetic-issuer-id",
        SECRET_NAMES["asc_key_id"]: "SYNTHETICKEYID",
        SECRET_NAMES["asc_private_key"]: fixtures.asc_key_pem,
      },
      "calls": [],
    }
    self.openssl_state = {"calls": []}
    self.save_op_state()
    self.save_monosecret_state()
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
        "op": str(self.op_bin),
        "monosecret": str(self.monosecret_bin),
        "openssl": str(self.openssl_bin),
      },
      "op": {
        "account": "synthetic-desktop-account",
        "config_dir": str(self.op_config_dir),
      },
      "monosecret": {
        "file": str(self.monosecret_file),
        "reason": "rotate synthetic Apple distribution assets",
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
      ],
    }
    self.config_path.write_text(json.dumps(self.config, indent=2))

  def save_op_state(self):
    self.op_state_path.write_text(json.dumps(self.op_state, sort_keys=True))

  def save_monosecret_state(self):
    self.monosecret_state_path.write_text(json.dumps(self.monosecret_state, sort_keys=True))

  def save_openssl_state(self):
    self.openssl_state_path.write_text(json.dumps(self.openssl_state, sort_keys=True))

  def load_op_state(self):
    return json.loads(self.op_state_path.read_text())

  def load_monosecret_state(self):
    return json.loads(self.monosecret_state_path.read_text())

  def load_openssl_state(self):
    return json.loads(self.openssl_state_path.read_text())

  def run_tool(self, command):
    env = os.environ.copy()
    env.update(
      {
        "OP_SERVICE_ACCOUNT_TOKEN": "synthetic-ambient-service-account",
        "OP_CONNECT_HOST": "https://ambient.invalid",
        "OP_CONNECT_TOKEN": "synthetic-ambient-connect-token",
        "OP_SESSION_SYNTHETIC": "synthetic-ambient-session",
        "OP_ACCOUNT": "synthetic-ambient-account",
      }
    )
    return subprocess.run(
      [sys.executable, str(TOOL_PATH), "--config", str(self.config_path), command],
      env=env,
      capture_output=True,
      text=True,
    )

  def set_source_distribution(self, index, version):
    distribution = self.fixtures.distributions[index]
    op_state = self.load_op_state()
    op_state["source"]["version"] = version
    self.op_state_path.write_text(json.dumps(op_state, sort_keys=True))
    monosecret_state = self.load_monosecret_state()
    monosecret_state["values"][SECRET_NAMES["certificate_p12"]] = distribution["p12_b64"]
    monosecret_state["values"][SECRET_NAMES["certificate_password"]] = distribution["password"]
    self.monosecret_state_path.write_text(json.dumps(monosecret_state, sort_keys=True))
    self.monosecret_state = monosecret_state
    self.asc.add_certificate(f"asc-cert-{index + 1}", distribution["der"])
    return distribution

  def destination_fields(self, item_id):
    state = self.load_op_state()
    fields = state["destinations"][item_id]["fields"]
    return {field["label"]: field["value"] for field in fields}

  def assert_no_secret_leaks(self, results, extra_values=()):
    secret_values = [
      self.monosecret_state["values"][SECRET_NAMES["certificate_p12"]],
      self.monosecret_state["values"][SECRET_NAMES["certificate_password"]],
      self.monosecret_state["values"][SECRET_NAMES["asc_private_key"]],
      *extra_values,
    ]
    state_path = self.state_dir / "state.json"
    surfaces = []
    if state_path.exists():
      surfaces.append(("state", state_path.read_text()))
    for result in results:
      surfaces.append(("stdout", result.stdout))
      surfaces.append(("stderr", result.stderr))
    for label, text in surfaces:
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, text, f"secret leaked in {label}")
    op_calls = self.load_op_state()["calls"]
    for call in op_calls:
      argv_text = " ".join(call["argv"])
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, argv_text, "secret leaked in op argv")
    for call in self.load_monosecret_state()["calls"]:
      argv_text = " ".join(call)
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, argv_text, "secret leaked in monosecret argv")
    for call in self.load_openssl_state()["calls"]:
      argv_text = " ".join(call)
      for secret_value in secret_values:
        self.test_case.assertNotIn(secret_value, argv_text, "secret leaked in openssl argv")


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

  def test_rotate_renew_and_noop(self):
    harness = self.harness
    first = self.fixtures.distributions[0]
    second = self.fixtures.distributions[1]

    result = harness.run_tool("rotate")
    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
    self.assertIn("rotation complete: 2/2 apps updated; source_version=1", result.stdout)
    op_state = harness.load_op_state()
    self.assertEqual(op_state["forbidden_calls"], [])
    self.assertTrue(
      all(call["argv"][:3] == ["--account", "synthetic-desktop-account", "--config"] for call in op_state["calls"])
    )
    for call in op_state["calls"]:
      self.assertFalse(call["service_account_env"])
      self.assertFalse(call["connect_env"])
      self.assertFalse(call["session_env"])
      self.assertFalse(call["account_env"])
      self.assertIn("--account", call["argv"])
    actions = [call["argv"][4:6] for call in op_state["calls"]]
    self.assertEqual(actions.count(["item", "list"]), 2)
    self.assertEqual(actions.count(["item", "edit"]), 2)
    self.assertEqual(len(harness.load_monosecret_state()["calls"]), 6)
    self.assertEqual({call[0] for call in harness.load_monosecret_state()["calls"]}, {"-f"})
    for call in harness.load_monosecret_state()["calls"]:
      self.assertIn("--reason", call)
      self.assertIn("rotate synthetic Apple distribution assets", call)
      self.assertIn("-f", call)
      self.assertIn("get", call)

    self.assertEqual(len(harness.asc.profiles), 2)
    self.assertEqual(harness.asc.auth_failures, [])
    self.assertEqual(
      {profile["bundle_id"] for profile in harness.asc.profiles}, {ALPHA_BUNDLE, BETA_BUNDLE}
    )
    self.assertTrue(
      all(profile["certificate_resource_ids"] == ["asc-cert-1"] for profile in harness.asc.profiles)
    )
    self.assertTrue(
      all(profile["certificate_der"] == first["der"] for profile in harness.asc.profiles)
    )
    alpha_fields = harness.destination_fields(ALPHA_ITEM_ID)
    beta_fields = harness.destination_fields(BETA_ITEM_ID)
    self.assertEqual(alpha_fields["Notes"], "preserve-this-field")
    self.assertEqual(beta_fields["Notes"], "preserve-beta-field")
    for labels, fields in ((ALPHA_LABELS, alpha_fields), (BETA_LABELS, beta_fields)):
      self.assertEqual(fields[labels["team_id"]], TEAM_ID)
      self.assertEqual(fields[labels["certificate_p12"]], first["p12_b64"])
      self.assertEqual(fields[labels["certificate_password"]], first["password"])
    alpha_profile_cms = base64.b64decode(alpha_fields[ALPHA_LABELS["profile"]])
    beta_profile_cms = base64.b64decode(beta_fields[BETA_LABELS["profile"]])
    self.assertEqual(
      {alpha_profile_cms, beta_profile_cms}, {profile["cms"] for profile in harness.asc.profiles}
    )
    self.assertNotEqual(alpha_profile_cms, beta_profile_cms)

    state = json.loads((harness.state_dir / "state.json").read_text())
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["source"]["version"], 1)
    self.assertEqual(state["source"]["certificate_sha256"], first["sha256"])
    self.assertEqual(set(state["apps"]), {"alpha", "beta"})
    self.assertTrue(all(entry["status"] == "complete" for entry in state["apps"].values()))
    self.assertEqual((harness.state_dir / "state.json").stat().st_mode & 0o777, 0o600)
    self.assertEqual((harness.state_dir).stat().st_mode & 0o777, 0o700)
    harness.assert_no_secret_leaks([result], [alpha_fields[ALPHA_LABELS["profile"]]])

    counts_before = (
      len(harness.load_monosecret_state()["calls"]),
      len(harness.asc.requests),
      len([call for call in harness.load_op_state()["calls"] if call["argv"][4:6] == ["item", "edit"]]),
    )
    noop = harness.run_tool("tick")
    self.assertEqual(noop.returncode, 0, noop.stdout + noop.stderr)
    self.assertIn("noop: source_version=1 already applied", noop.stdout)
    counts_after = (
      len(harness.load_monosecret_state()["calls"]),
      len(harness.asc.requests),
      len([call for call in harness.load_op_state()["calls"] if call["argv"][4:6] == ["item", "edit"]]),
    )
    self.assertEqual(counts_after, counts_before)
    self.assertEqual(len(harness.asc.profiles), 2)
    harness.assert_no_secret_leaks([result, noop])

    harness.set_source_distribution(1, 2)
    renewal = harness.run_tool("tick")
    self.assertEqual(renewal.returncode, 0, renewal.stdout + renewal.stderr)
    self.assertIn("rotation complete: 2/2 apps updated; source_version=2", renewal.stdout)
    self.assertEqual(len(harness.asc.profiles), 4)
    new_profiles = harness.asc.profiles[2:]
    self.assertEqual(
      {profile["bundle_id"] for profile in new_profiles}, {ALPHA_BUNDLE, BETA_BUNDLE}
    )
    self.assertTrue(
      all(profile["certificate_resource_ids"] == ["asc-cert-2"] for profile in new_profiles)
    )
    self.assertTrue(
      all(profile["certificate_der"] == second["der"] for profile in new_profiles)
    )
    alpha_fields = harness.destination_fields(ALPHA_ITEM_ID)
    beta_fields = harness.destination_fields(BETA_ITEM_ID)
    for labels, fields in ((ALPHA_LABELS, alpha_fields), (BETA_LABELS, beta_fields)):
      self.assertEqual(fields[labels["team_id"]], TEAM_ID)
      self.assertEqual(fields[labels["certificate_p12"]], second["p12_b64"])
      self.assertEqual(fields[labels["certificate_password"]], second["password"])
    self.assertEqual(
      {base64.b64decode(alpha_fields[ALPHA_LABELS["profile"]]), base64.b64decode(beta_fields[BETA_LABELS["profile"]])},
      {profile["cms"] for profile in new_profiles},
    )
    state = json.loads((harness.state_dir / "state.json").read_text())
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["source"]["version"], 2)
    self.assertEqual(state["source"]["certificate_sha256"], second["sha256"])
    self.assertNotIn(first["p12_b64"], (harness.state_dir / "state.json").read_text())
    harness.assert_no_secret_leaks([result, noop, renewal])

    # No certificate issuance or revocation endpoint was ever called.
    for request in harness.asc.requests:
      if request["method"] == "POST":
        self.assertEqual(request["path"], "/v1/profiles")
      self.assertNotEqual(request["method"], "DELETE")
      self.assertNotIn("/certificates/", request["path"])

    noop_two = harness.run_tool("tick")
    self.assertEqual(noop_two.returncode, 0, noop_two.stdout + noop_two.stderr)
    self.assertIn("noop: source_version=2 already applied", noop_two.stdout)
    self.assertEqual(len(harness.asc.profiles), 4)
    harness.assert_no_secret_leaks([result, noop, renewal, noop_two])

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
      self.assertEqual(harness.load_op_state()["calls"], [])
      self.assertEqual(harness.load_monosecret_state()["calls"], [])
      self.assertEqual(harness.asc.requests, [])
    finally:
      fcntl.flock(lock_descriptor, fcntl.LOCK_UN)
      os.close(lock_descriptor)

    bootstrap = harness.run_tool("tick")
    self.assertEqual(bootstrap.returncode, 0, bootstrap.stdout + bootstrap.stderr)
    self.assertIn("rotation complete: 2/2 apps updated; source_version=1", bootstrap.stdout)
    self.assertEqual(len(harness.asc.profiles), 2)
    state = json.loads((harness.state_dir / "state.json").read_text())
    self.assertEqual(state["status"], "complete")
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID)[ALPHA_LABELS["team_id"]], TEAM_ID)
    harness.assert_no_secret_leaks([bootstrap])

    counts = (
      len(harness.load_monosecret_state()["calls"]),
      len(harness.asc.requests),
    )
    noop = harness.run_tool("tick")
    self.assertEqual(noop.returncode, 0)
    self.assertIn("noop: source_version=1 already applied", noop.stdout)
    self.assertEqual(
      (len(harness.load_monosecret_state()["calls"]), len(harness.asc.requests)), counts
    )
    harness.assert_no_secret_leaks([bootstrap, noop])

  def test_partial_failure_recovery_no_blind_retry(self):
    harness = self.harness
    initial = self.fixtures.distributions[0]
    second = self.fixtures.distributions[1]

    first_run = harness.run_tool("rotate")
    self.assertEqual(first_run.returncode, 0, first_run.stdout + first_run.stderr)
    alpha_v1 = harness.destination_fields(ALPHA_ITEM_ID)
    beta_v1 = harness.destination_fields(BETA_ITEM_ID)
    self.assertEqual(len(harness.asc.profiles), 2)

    harness.set_source_distribution(1, 2)
    op_state = harness.load_op_state()
    op_state["fail_edits_once"] = [BETA_ITEM_ID]
    harness.op_state_path.write_text(json.dumps(op_state, sort_keys=True))

    partial = harness.run_tool("tick")
    self.assertEqual(partial.returncode, 1, partial.stdout + partial.stderr)
    self.assertIn("partial: 1/2 apps updated; source_version=2", partial.stdout)
    self.assertIn("alpha: complete", partial.stdout)
    self.assertIn("beta: failed (op_write_failed)", partial.stdout)
    self.assertIn("recover", partial.stdout)
    state = json.loads((harness.state_dir / "state.json").read_text())
    self.assertEqual(state["status"], "partial")
    self.assertEqual(state["source"]["version"], 2)
    self.assertEqual(state["source"]["certificate_sha256"], second["sha256"])
    self.assertEqual(state["apps"]["alpha"]["status"], "complete")
    self.assertEqual(state["apps"]["beta"]["status"], "failed")
    self.assertEqual(state["apps"]["beta"]["error"], "op_write_failed")
    alpha_v2 = harness.destination_fields(ALPHA_ITEM_ID)
    self.assertEqual(alpha_v2[ALPHA_LABELS["certificate_p12"]], second["p12_b64"])
    self.assertEqual(alpha_v2[ALPHA_LABELS["certificate_password"]], second["password"])
    self.assertEqual(harness.destination_fields(BETA_ITEM_ID), beta_v1)
    self.assertEqual(len(harness.asc.profiles), 4)
    self.assertEqual(harness.asc.auth_failures, [])
    harness.assert_no_secret_leaks([first_run, partial])

    counts = {
      "monosecret": len(harness.load_monosecret_state()["calls"]),
      "asc_requests": len(harness.asc.requests),
      "asc_profiles": len(harness.asc.profiles),
      "op_edits": len([call for call in harness.load_op_state()["calls"] if call["argv"][4:6] == ["item", "edit"]]),
    }
    no_retry = harness.run_tool("tick")
    self.assertEqual(no_retry.returncode, 1, no_retry.stdout + no_retry.stderr)
    self.assertIn("partial: 1/2 apps updated; source_version=2", no_retry.stdout)
    self.assertIn("beta: failed (op_write_failed)", no_retry.stdout)
    self.assertEqual(len(harness.load_monosecret_state()["calls"]), counts["monosecret"])
    self.assertEqual(len(harness.asc.requests), counts["asc_requests"])
    self.assertEqual(len(harness.asc.profiles), counts["asc_profiles"])
    self.assertEqual(
      len([call for call in harness.load_op_state()["calls"] if call["argv"][4:6] == ["item", "edit"]]),
      counts["op_edits"],
    )
    self.assertEqual(harness.load_op_state()["fail_edits_once"], [])
    harness.assert_no_secret_leaks([first_run, partial, no_retry])

    recovery = harness.run_tool("recover")
    self.assertEqual(recovery.returncode, 0, recovery.stdout + recovery.stderr)
    self.assertIn("rotation complete: 2/2 apps updated; source_version=2", recovery.stdout)
    self.assertEqual(len(harness.asc.profiles), 5)
    # Recovery only issued a fresh profile for beta; alpha was already checkpointed.
    recovery_profiles = harness.asc.profiles[counts["asc_profiles"] :]
    self.assertEqual([profile["bundle_id"] for profile in recovery_profiles], [BETA_BUNDLE])
    self.assertEqual(recovery_profiles[0]["certificate_resource_ids"], ["asc-cert-2"])
    self.assertEqual(recovery_profiles[0]["certificate_der"], second["der"])
    self.assertEqual(harness.destination_fields(ALPHA_ITEM_ID), alpha_v2)
    beta_v2 = harness.destination_fields(BETA_ITEM_ID)
    self.assertEqual(beta_v2[BETA_LABELS["certificate_p12"]], second["p12_b64"])
    self.assertEqual(beta_v2[BETA_LABELS["certificate_password"]], second["password"])
    self.assertEqual(
      base64.b64decode(beta_v2[BETA_LABELS["profile"]]), recovery_profiles[0]["cms"]
    )
    self.assertEqual(beta_v2["Notes"], "preserve-beta-field")
    state = json.loads((harness.state_dir / "state.json").read_text())
    self.assertEqual(state["status"], "complete")
    self.assertEqual(state["source"]["version"], 2)
    self.assertTrue(all(entry["status"] == "complete" for entry in state["apps"].values()))
    recovery_edits = [
      call
      for call in harness.load_op_state()["calls"]
      if call["argv"][4:6] == ["item", "edit"]
    ]
    self.assertEqual(len(recovery_edits), counts["op_edits"] + 1)
    self.assertEqual(
      [call["item_id"] for call in recovery_edits[counts["op_edits"] :]],
      [BETA_ITEM_ID],
    )
    harness.assert_no_secret_leaks([first_run, partial, no_retry, recovery])

    final_noop = harness.run_tool("tick")
    self.assertEqual(final_noop.returncode, 0, final_noop.stdout + final_noop.stderr)
    self.assertIn("noop: source_version=2 already applied", final_noop.stdout)
    self.assertEqual(len(harness.asc.profiles), 5)
    harness.assert_no_secret_leaks([first_run, partial, no_retry, recovery, final_noop])

    self.assertNotEqual(
      alpha_v1[ALPHA_LABELS["certificate_p12"]], alpha_v2[ALPHA_LABELS["certificate_p12"]]
    )
    self.assertEqual(initial["p12_b64"], alpha_v1[ALPHA_LABELS["certificate_p12"]])

  def test_profile_and_p12_verification_rejections(self):
    module = self.module
    config = module.Config(
      config_version=1,
      state_dir=str(Path(self.temp_dir.name) / "unit-state"),
      binaries=module.BinaryConfig(
        op=str(Path(self.temp_dir.name) / "op"),
        monosecret=str(Path(self.temp_dir.name) / "monosecret"),
        openssl=OPENSSL,
      ),
      op=module.OpConfig(account=None, config_dir=None),
      monosecret=module.MonosecretConfig(
        file=str(Path(self.temp_dir.name) / "monosecret.toml"),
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
    ):
      self.assertIn(token, docs)
    self.assertIn("operator-local", docs)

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
      op_config_dir = root / "op-config"
      op_config_dir.mkdir()
      config = {
        "config_version": 1,
        "state_dir": str(root / "state"),
        "binaries": {
          "op": str(binary),
          "monosecret": str(binary),
          "openssl": str(binary),
        },
        "op": {"account": "synthetic-account", "config_dir": str(op_config_dir)},
        "monosecret": {
          "file": str(monosecret_file),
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
      expect_config_error(
        lambda item: item["binaries"].update({"op": "relative/op"}), "absolute path"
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
