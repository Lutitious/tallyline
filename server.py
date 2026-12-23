#!/usr/bin/env python3
"""Self-hosted Tallyline server."""

import argparse
import base64
from contextlib import contextmanager
import io
import json
import logging
import os
import re
import secrets
import sqlite3
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import jwt
import qrcode
import qrcode.image.svg


ROOT = Path(__file__).resolve().parent
DATABASE = Path(os.environ.get("TALLYLINE_DB", ROOT / "data" / "tallyline.sqlite3"))
KEYCLOAK_URL = os.environ.get("TALLYLINE_KEYCLOAK_URL", "http://localhost:8080").rstrip("/")
KEYCLOAK_INTERNAL_URL = os.environ.get("TALLYLINE_KEYCLOAK_INTERNAL_URL", KEYCLOAK_URL).rstrip("/")
KEYCLOAK_REALM = os.environ.get("TALLYLINE_KEYCLOAK_REALM", "tallyline")
KEYCLOAK_CLIENT = os.environ.get("TALLYLINE_KEYCLOAK_CLIENT", "tallyline-web")
KEYCLOAK_AUDIENCE = os.environ.get("TALLYLINE_KEYCLOAK_AUDIENCE", "tallyline-api")
KEYCLOAK_ISSUER = f"{KEYCLOAK_URL}/realms/{KEYCLOAK_REALM}"
JWKS = jwt.PyJWKClient(
    f"{KEYCLOAK_INTERNAL_URL}/realms/{KEYCLOAK_REALM}/protocol/openid-connect/certs", timeout=5
)
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/silent-check-sso.html": ("silent-check-sso.html", "text/html; charset=utf-8"),
    "/silent-check-sso.js": ("silent-check-sso.js", "text/javascript; charset=utf-8"),
    "/vendor/keycloak.js": ("node_modules/keycloak-js/lib/keycloak.js", "text/javascript; charset=utf-8"),
    "/vendor/deprecations.js": ("node_modules/keycloak-js/lib/deprecations.js", "text/javascript; charset=utf-8"),
}
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{20,100}$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


class APIError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message
        super().__init__(message)


@contextmanager
def connect():
    db = sqlite3.connect(DATABASE, timeout=15)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    try:
        with db:
            yield db
    finally:
        db.close()


def initialise():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    with connect() as db:
        columns = {row["name"] for row in db.execute("PRAGMA table_info(instances)")}
        if columns and "owner_subject" not in columns:
            raise RuntimeError("This database uses the old password-based format. Use a new database for account-based counts.")
        db.executescript("""
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS instances (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, contest TEXT NOT NULL,
                owner_issuer TEXT NOT NULL, owner_subject TEXT NOT NULL,
                volunteer_token TEXT NOT NULL UNIQUE
            );
            CREATE TABLE IF NOT EXISTS parties (
                id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES instances(id),
                name TEXT NOT NULL, color TEXT NOT NULL, position INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS boxes (
                id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES instances(id),
                number TEXT NOT NULL COLLATE NOCASE, district TEXT NOT NULL DEFAULT '',
                completed INTEGER NOT NULL DEFAULT 0,
                UNIQUE(instance_id, number)
            );
            CREATE TABLE IF NOT EXISTS votes (
                id TEXT PRIMARY KEY, box_id INTEGER NOT NULL REFERENCES boxes(id),
                party_id INTEGER NOT NULL REFERENCES parties(id),
                volunteer TEXT NOT NULL, undone INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS votes_by_box ON votes(box_id, party_id, undone);
            CREATE INDEX IF NOT EXISTS instances_by_owner ON instances(owner_issuer, owner_subject);
        """)


def validate_settings():
    parsed = urlsplit(KEYCLOAK_URL)
    try:
        parsed.port
    except ValueError as exc:
        raise RuntimeError("Invalid Keycloak URL port.") from exc
    if (parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password
            or parsed.query or parsed.fragment or any(char.isspace() or char in "';\"<>" for char in KEYCLOAK_URL)):
        raise RuntimeError("TALLYLINE_KEYCLOAK_URL must be an absolute Keycloak URL without credentials, query or fragment.")
    if parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise RuntimeError("Keycloak must use HTTPS except on localhost.")
    internal = urlsplit(KEYCLOAK_INTERNAL_URL)
    try:
        internal.port
    except ValueError as exc:
        raise RuntimeError("Invalid internal Keycloak URL port.") from exc
    if (internal.scheme not in ("http", "https") or not internal.hostname or internal.username or internal.password
            or internal.query or internal.fragment
            or any(char.isspace() or char in "';\"<>" for char in KEYCLOAK_INTERNAL_URL)):
        raise RuntimeError("TALLYLINE_KEYCLOAK_INTERNAL_URL must be an absolute URL without credentials, query or fragment.")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", KEYCLOAK_REALM) or not KEYCLOAK_CLIENT or not KEYCLOAK_AUDIENCE:
        raise RuntimeError("Invalid Keycloak realm, client or audience configuration.")


def text(value, label, maximum, required=True):
    if not isinstance(value, str):
        raise APIError(400, f"{label} must be text.")
    value = value.strip()
    if len(value) > maximum or (required and not value):
        raise APIError(400, f"{label} must be {'1 to ' if required else 'at most '}{maximum} characters.")
    return value


def instance_data(db, instance_id):
    instance = db.execute("SELECT id, name, contest FROM instances WHERE id = ?", (instance_id,)).fetchone()
    if not instance:
        raise APIError(404, "Instance not found.")
    parties = [dict(row) for row in db.execute(
        "SELECT id, name, color FROM parties WHERE instance_id = ? ORDER BY position", (instance_id,)
    )]
    boxes = []
    for row in db.execute("SELECT id, number, district, completed FROM boxes WHERE instance_id = ? ORDER BY number COLLATE NOCASE", (instance_id,)):
        box = dict(row)
        box["completed"] = bool(box["completed"])
        box["totals"] = {str(v["party_id"]): v["total"] for v in db.execute(
            "SELECT party_id, COUNT(*) AS total FROM votes WHERE box_id = ? AND undone = 0 GROUP BY party_id", (box["id"],)
        )}
        boxes.append(box)
    return {**dict(instance), "parties": parties, "boxes": boxes}


class Handler(BaseHTTPRequestHandler):
    server_version = "Tallyline"

    def log_request(self, code="-", size="-"):
        logging.info("%s %s %s %s", self.address_string(), self.command, urlsplit(self.path).path, code)

    def log_message(self, format_string, *args):
        logging.info("%s %s", self.address_string(), format_string % args)

    def respond(self, status, data):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        if self.headers.get_content_type() != "application/json":
            raise APIError(415, "Expected application/json.")
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as exc:
            raise APIError(400, "Invalid request length.") from exc
        if length < 1 or length > 65536:
            raise APIError(413, "Request body must be between 1 and 65536 bytes.")
        try:
            value = json.loads(self.rfile.read(length))
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise APIError(400, "Invalid JSON.") from exc
        if not isinstance(value, dict):
            raise APIError(400, "Expected a JSON object.")
        return value

    def check_origin(self):
        origin = self.headers.get("Origin")
        if origin:
            parsed = urlsplit(origin)
            if parsed.scheme not in ("http", "https") or parsed.netloc != self.headers.get("Host"):
                raise APIError(403, "Cross-origin requests are not allowed.")

    def token(self):
        authorization = self.headers.get("Authorization", "")
        token = authorization.removeprefix("Bearer ")
        if not authorization.startswith("Bearer ") or not token or len(token) > 16384:
            raise APIError(401, "A valid access link or admin login is required.")
        return token

    def admin_subject(self, token=None):
        token = self.token() if token is None else token
        try:
            key = JWKS.get_signing_key_from_jwt(token)
            claims = jwt.decode(token, key.key, algorithms=["RS256"], issuer=KEYCLOAK_ISSUER,
                                audience=KEYCLOAK_AUDIENCE,
                                options={"require": ["iss", "sub", "aud", "exp", "iat", "typ", "azp"]})
        except jwt.PyJWKClientConnectionError as exc:
            logging.warning("Could not reach the configured Keycloak server: %s", exc)
            raise APIError(503, "Cannot reach the admin sign-in service.") from exc
        except (jwt.InvalidTokenError, jwt.PyJWKClientError) as exc:
            raise APIError(401, "Admin sign-in is invalid or expired. Sign in again.") from exc
        if claims["typ"] != "Bearer" or claims["azp"] != KEYCLOAK_CLIENT:
            raise APIError(403, "This account token is not valid for Tallyline.")
        return text(claims["sub"], "Account ID", 255)

    def access(self, db, admin=False):
        token = self.token()
        if TOKEN_RE.fullmatch(token):
            if not admin:
                row = db.execute("SELECT id FROM instances WHERE volunteer_token = ?", (token,)).fetchone()
                if row:
                    return row["id"]
            raise APIError(403, "Access denied. Open the volunteer link or sign in as admin.")
        subject = self.admin_subject(token)
        instance_id = self.headers.get("X-Instance-ID", "")
        if not TOKEN_RE.fullmatch(instance_id):
            raise APIError(400, "Choose an instance.")
        row = db.execute("SELECT id FROM instances WHERE id = ? AND owner_issuer = ? AND owner_subject = ?",
                         (instance_id, KEYCLOAK_ISSUER, subject)).fetchone()
        if not row:
            raise APIError(403, "This account cannot administer that instance.")
        return row["id"]

    def do_GET(self):
        try:
            path = urlsplit(self.path).path
            if path == "/api/config":
                self.respond(200, {"keycloakUrl": KEYCLOAK_URL, "realm": KEYCLOAK_REALM, "clientId": KEYCLOAK_CLIENT})
                return
            if path == "/api/admin/instances":
                subject = self.admin_subject()
                with connect() as db:
                    instances = [dict(row) for row in db.execute(
                        "SELECT id, name, contest FROM instances WHERE owner_issuer = ? AND owner_subject = ? ORDER BY name",
                        (KEYCLOAK_ISSUER, subject))]
                    self.respond(200, {"instances": instances})
                return
            if path == "/api/instance":
                with connect() as db:
                    instance_id = self.access(db)
                    db.execute("BEGIN")
                    self.respond(200, instance_data(db, instance_id))
                return
            if path == "/api/admin/link":
                with connect() as db:
                    instance_id = self.access(db, admin=True)
                    row = db.execute("SELECT volunteer_token FROM instances WHERE id = ?", (instance_id,)).fetchone()
                    self.respond(200, {"volunteerToken": row["volunteer_token"]})
                return
            item = STATIC_FILES.get(path)
            if not item:
                raise APIError(404, "Not found.")
            content = (ROOT / item[0]).read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", item[1])
            self.send_header("Content-Length", str(len(content)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            keycloak_origin = urlsplit(KEYCLOAK_URL)
            keycloak_source = f"{keycloak_origin.scheme}://{keycloak_origin.netloc}"
            ancestors = "'self'" if path == "/silent-check-sso.html" else "'none'"
            self.send_header("Content-Security-Policy", f"default-src 'self'; connect-src 'self' {keycloak_source}; frame-src 'self' {keycloak_source}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://gravatar.com; base-uri 'none'; frame-ancestors {ancestors}")
            self.end_headers()
            self.wfile.write(content)
        except APIError as error:
            self.respond(error.status, {"error": error.message})
        except (sqlite3.Error, OSError):
            logging.exception("Could not read requested data")
            self.respond(500, {"error": "Could not read requested data."})

    def do_POST(self):
        try:
            self.check_origin()
            data = self.read_json()
            path = urlsplit(self.path).path
            with connect() as db:
                result = self.post(db, path, data)
            self.respond(200, result)
        except APIError as error:
            self.respond(error.status, {"error": error.message})
        except (sqlite3.Error, OSError):
            logging.exception("Request failed")
            self.respond(500, {"error": "Server could not save the request."})

    def post(self, db, path, data):
        if path == "/api/instances":
            subject = self.admin_subject()
            name = text(data.get("name"), "Instance name", 70)
            contest = text(data.get("contest", ""), "Contest", 70, False)
            parties = data.get("parties")
            if not isinstance(parties, list) or not 2 <= len(parties) <= 30:
                raise APIError(400, "Choose between 2 and 30 parties or candidates.")
            parsed = []
            for party in parties:
                if not isinstance(party, dict):
                    raise APIError(400, "Invalid party.")
                party_name = text(party.get("name"), "Party name", 50)
                color = party.get("color")
                if not isinstance(color, str) or not COLOR_RE.fullmatch(color):
                    raise APIError(400, "Invalid party color.")
                if party_name.casefold() in {item[0].casefold() for item in parsed}:
                    raise APIError(400, "Party names must be unique.")
                parsed.append((party_name, color))
            instance_id = secrets.token_urlsafe(16)
            volunteer_token = secrets.token_urlsafe(32)
            db.execute("INSERT INTO instances VALUES (?, ?, ?, ?, ?, ?)",
                       (instance_id, name, contest, KEYCLOAK_ISSUER, subject, volunteer_token))
            db.executemany("INSERT INTO parties(instance_id, name, color, position) VALUES (?, ?, ?, ?)",
                           [(instance_id, party_name, color, position) for position, (party_name, color) in enumerate(parsed)])
            return {"instance": instance_data(db, instance_id)}

        if path == "/api/admin/qr":
            instance_id = self.access(db, admin=True)
            base_url = text(data.get("baseUrl"), "App address", 2048)
            parsed = urlsplit(base_url)
            if (parsed.scheme not in ("http", "https") or parsed.netloc != self.headers.get("Host")
                    or parsed.path not in ("/", "/index.html") or parsed.query or parsed.fragment
                    or self.headers.get("Origin") != f"{parsed.scheme}://{parsed.netloc}"):
                raise APIError(400, "The QR code must use this app's address.")
            token = db.execute("SELECT volunteer_token FROM instances WHERE id = ?", (instance_id,)).fetchone()["volunteer_token"]
            try:
                image = qrcode.make(f"{base_url}#join={token}", image_factory=qrcode.image.svg.SvgPathImage, box_size=8, border=4)
            except qrcode.exceptions.DataOverflowError as exc:
                raise APIError(400, "The app address is too long for a QR code.") from exc
            output = io.BytesIO()
            image.save(output)
            return {"volunteerToken": token, "image": "data:image/svg+xml;base64," + base64.b64encode(output.getvalue()).decode("ascii")}

        if path == "/api/rotate-link":
            instance_id = self.access(db, admin=True)
            volunteer_token = secrets.token_urlsafe(32)
            db.execute("UPDATE instances SET volunteer_token = ? WHERE id = ?", (volunteer_token, instance_id))
            return {"volunteerToken": volunteer_token}

        if path == "/api/party-order":
            instance_id = self.access(db, admin=True)
            party_ids = data.get("partyIds")
            original_ids = data.get("originalPartyIds")
            if (not isinstance(party_ids, list) or not isinstance(original_ids, list)
                    or any(type(value) is not int for value in party_ids + original_ids)):
                raise APIError(400, "Party order must contain party IDs.")
            db.execute("BEGIN IMMEDIATE")
            current_ids = [row["id"] for row in db.execute(
                "SELECT id FROM parties WHERE instance_id = ? ORDER BY position", (instance_id,)
            )]
            if len(party_ids) != len(current_ids) or set(party_ids) != set(current_ids):
                raise APIError(400, "Party order must include each party exactly once.")
            if original_ids != current_ids:
                raise APIError(409, "Party order changed elsewhere. Close this window and try again.")
            db.executemany("UPDATE parties SET position = ? WHERE id = ? AND instance_id = ?",
                           [(position, party_id, instance_id) for position, party_id in enumerate(party_ids)])
            return {"instance": instance_data(db, instance_id)}

        if path == "/api/boxes":
            instance_id = self.access(db)
            number = text(data.get("number"), "Box number", 40)
            district = text(data.get("district", ""), "District", 60, False)
            db.execute("INSERT INTO boxes(instance_id, number, district) VALUES (?, ?, ?) ON CONFLICT(instance_id, number) DO NOTHING",
                       (instance_id, number, district))
            row = db.execute("SELECT id, completed FROM boxes WHERE instance_id = ? AND number = ? COLLATE NOCASE", (instance_id, number)).fetchone()
            if row["completed"]:
                raise APIError(409, "This box is already marked counted. Ask an admin to reopen it.")
            return {"boxId": row["id"], "instance": instance_data(db, instance_id)}

        if path == "/api/votes":
            instance_id = self.access(db)
            box_id, party_id = data.get("boxId"), data.get("partyId")
            if type(box_id) is not int or type(party_id) is not int:
                raise APIError(400, "Invalid box or party.")
            volunteer = text(data.get("volunteer"), "Volunteer name", 50)
            db.execute("BEGIN IMMEDIATE")
            box = db.execute("SELECT completed FROM boxes WHERE id = ? AND instance_id = ?", (box_id, instance_id)).fetchone()
            party = db.execute("SELECT id FROM parties WHERE id = ? AND instance_id = ?", (party_id, instance_id)).fetchone()
            if not box or not party:
                raise APIError(404, "Box or party not found.")
            if box["completed"]:
                raise APIError(409, "This box is marked counted. Ask an admin to reopen it.")
            vote_id = secrets.token_urlsafe(24)
            db.execute("INSERT INTO votes(id, box_id, party_id, volunteer) VALUES (?, ?, ?, ?)", (vote_id, box_id, party_id, volunteer))
            return {"voteId": vote_id, "instance": instance_data(db, instance_id)}

        if path == "/api/undo":
            instance_id = self.access(db)
            vote_id = text(data.get("voteId"), "Vote ID", 100)
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT votes.undone, boxes.completed FROM votes JOIN boxes ON boxes.id = votes.box_id WHERE votes.id = ? AND boxes.instance_id = ?", (vote_id, instance_id)).fetchone()
            if not row:
                raise APIError(404, "Vote not found.")
            if row["undone"] or row["completed"]:
                raise APIError(409, "This vote cannot be undone.")
            db.execute("UPDATE votes SET undone = 1 WHERE id = ?", (vote_id,))
            return {"instance": instance_data(db, instance_id)}

        if path == "/api/box-status":
            completed = data.get("completed")
            if not isinstance(completed, bool) or type(data.get("boxId")) is not int:
                raise APIError(400, "Invalid box status.")
            instance_id = self.access(db, admin=not completed)
            db.execute("BEGIN IMMEDIATE")
            result = db.execute("UPDATE boxes SET completed = ? WHERE id = ? AND instance_id = ?", (completed, data["boxId"], instance_id))
            if not result.rowcount:
                raise APIError(404, "Box not found.")
            return {"instance": instance_data(db, instance_id)}
        raise APIError(404, "Not found.")


def main():
    parser = argparse.ArgumentParser(description="Run the Tallyline server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    validate_settings()
    initialise()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Tallyline listening on http://{args.host}:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
