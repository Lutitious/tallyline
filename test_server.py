import base64
import concurrent.futures
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

import server


class SharedCountTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.old_database = server.DATABASE
        cls.old_jwks = server.JWKS
        cls.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.public_key = cls.private_key.public_key()

        class TestKeys:
            def get_signing_key_from_jwt(self, token):
                return SimpleNamespace(key=cls.public_key)

        server.JWKS = TestKeys()
        server.DATABASE = Path(cls.temp.name) / "test.sqlite3"
        server.initialise()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        server.DATABASE = cls.old_database
        server.JWKS = cls.old_jwks
        cls.temp.cleanup()

    def setUp(self):
        self.admin = self.account_token("admin-one")
        self.instance_id = None

    def account_token(self, subject, **changes):
        claims = {
            "iss": server.KEYCLOAK_ISSUER, "sub": subject, "aud": server.KEYCLOAK_AUDIENCE,
            "exp": int(time.time()) + 300, "iat": int(time.time()), "typ": "Bearer", "azp": server.KEYCLOAK_CLIENT,
        }
        claims.update(changes)
        return jwt.encode(claims, self.private_key, algorithm="RS256")

    def request(self, path, body=None, token=None, origin=None, instance=None):
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if instance or (token == self.admin and self.instance_id):
            headers["X-Instance-ID"] = instance or self.instance_id
        if origin:
            headers["Origin"] = origin
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = Request(self.base + path, data=None if body is None else json.dumps(body).encode(), headers=headers)
        try:
            with urlopen(request, timeout=10) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            with error:
                return error.code, json.load(error)

    def create(self):
        status, result = self.request("/api/instances", {
            "name": "Test Ward", "contest": "Council",
            "parties": [{"name": "Labour", "color": "#e84747"}, {"name": "Conservative", "color": "#368bd5"}],
        }, self.admin)
        self.assertEqual(status, 200)
        self.instance_id = result["instance"]["id"]
        volunteer = self.request("/api/admin/link", token=self.admin)[1]["volunteerToken"]
        return {**result, "adminToken": self.admin, "volunteerToken": volunteer}

    def test_shared_boxes_votes_and_admin_controls(self):
        created = self.create()
        admin, volunteer = created["adminToken"], created["volunteerToken"]
        instance = created["instance"]
        self.assertEqual(self.request("/api/instance", token=volunteer)[1]["id"], instance["id"])
        self.assertEqual(self.request("/api/admin/link", token=volunteer)[0], 403)
        self.assertEqual(self.request("/api/admin/link", token=admin)[1]["volunteerToken"], volunteer)

        status, box = self.request("/api/boxes", {"number": "47", "district": "Central"}, volunteer)
        self.assertEqual(status, 200)
        box_id = box["boxId"]
        self.assertEqual(self.request("/api/boxes", {"number": "47", "district": "Other"}, volunteer)[1]["boxId"], box_id)
        party_id = instance["parties"][0]["id"]
        second_id = self.request("/api/boxes", {"number": "48", "district": "North"}, volunteer)[1]["boxId"]
        second_party = instance["parties"][1]["id"]
        self.assertEqual(self.request("/api/votes", {"boxId": second_id, "partyId": second_party, "volunteer": "Sam"}, volunteer)[0], 200)

        def cast(_):
            return self.request("/api/votes", {"boxId": box_id, "partyId": party_id, "volunteer": "Alex"}, volunteer)

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(cast, range(16)))
        self.assertTrue(all(status == 200 for status, _ in results))
        current = self.request("/api/instance", token=admin)[1]
        self.assertEqual(current["boxes"][0]["totals"][str(party_id)], 16)
        self.assertEqual(current["boxes"][1]["totals"], {str(second_party): 1})
        vote_id = results[0][1]["voteId"]
        self.assertEqual(self.request("/api/undo", {"voteId": vote_id}, volunteer)[0], 200)
        self.assertEqual(self.request("/api/undo", {"voteId": vote_id}, volunteer)[0], 409)
        self.assertEqual(self.request("/api/box-status", {"boxId": box_id, "completed": True}, volunteer)[0], 200)
        self.assertEqual(cast(0)[0], 409)
        self.assertEqual(self.request("/api/box-status", {"boxId": box_id, "completed": False}, volunteer)[0], 403)
        self.assertEqual(self.request("/api/box-status", {"boxId": box_id, "completed": False}, admin)[0], 200)
        self.assertEqual(cast(0)[0], 200)
        current = self.request("/api/instance", token=volunteer)[1]
        self.assertEqual(current["boxes"][0]["totals"][str(party_id)], 16)

        replacement = self.request("/api/rotate-link", {}, admin)[1]["volunteerToken"]
        self.assertEqual(self.request("/api/instance", token=volunteer)[0], 403)
        self.assertEqual(self.request("/api/instance", token=replacement)[0], 200)
        self.assertIn(instance["id"], [item["id"] for item in self.request("/api/admin/instances", token=admin)[1]["instances"]])

    def test_validation_origin_and_static_allowlist(self):
        self.assertEqual(self.request("/api/instances", {}, origin="https://evil.example")[0], 403)
        self.assertEqual(self.request("/server.py")[0], 404)
        self.assertEqual(self.request("/api/instances", {
            "name": "Bad",
            "parties": [{"name": "A", "color": "#112233"}, {"name": "a", "color": "#112233"}],
        }, self.admin)[0], 400)

    def test_oauth_callback_query_is_not_logged(self):
        with self.assertLogs(level="INFO") as logs:
            with urlopen(self.base + "/?code=private-test-code&state=private-test-state", timeout=10) as response:
                self.assertEqual(response.status, 200)
        self.assertNotIn("private-test-code", "\n".join(logs.output))
        self.assertNotIn("private-test-state", "\n".join(logs.output))

    def test_silent_sso_callback_can_only_be_framed_by_the_app(self):
        with urlopen(self.base + "/silent-check-sso.html", timeout=10) as response:
            self.assertIn("frame-ancestors 'self'", response.headers["Content-Security-Policy"])
            self.assertIn(b'/silent-check-sso.js', response.read())
        with urlopen(self.base + "/silent-check-sso.js", timeout=10) as response:
            self.assertEqual(response.status, 200)
        with urlopen(self.base + "/", timeout=10) as response:
            policy = response.headers["Content-Security-Policy"]
            self.assertIn("frame-ancestors 'none'", policy)
            self.assertIn(f"frame-src 'self' {server.KEYCLOAK_URL}", policy)

    def test_account_authorization_and_invalid_tokens(self):
        created = self.create()
        instance_id = created["instance"]["id"]
        other = self.account_token("another-admin")
        self.assertEqual(self.request("/api/instances", {"name": "No auth"})[0], 401)
        self.assertEqual(self.request("/api/admin/instances", token=created["volunteerToken"])[0], 401)
        self.assertEqual(self.request("/api/admin/instances", token=other)[1]["instances"], [])
        self.assertEqual(self.request("/api/instance", token=other, instance=instance_id)[0], 403)
        self.assertEqual(self.request("/api/admin/link", token=other, instance=instance_id)[0], 403)
        for token in (
            self.account_token("admin-one", iss="https://wrong.example/realm"),
            self.account_token("admin-one", aud="different-api"),
            self.account_token("admin-one", azp="different-client"),
            self.account_token("admin-one", typ="ID"),
            self.account_token("admin-one", exp=int(time.time()) - 1),
        ):
            self.assertIn(self.request("/api/instance", token=token, instance=instance_id)[0], (401, 403))
        wrong_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        claims = jwt.decode(self.admin, options={"verify_signature": False})
        forged = jwt.encode(claims, wrong_key, algorithm="RS256")
        self.assertEqual(self.request("/api/instance", token=forged, instance=instance_id)[0], 401)

    def test_old_database_format_is_not_changed(self):
        path = Path(self.temp.name) / "old.sqlite3"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE instances (id TEXT, password_hash BLOB)")
            db.execute("INSERT INTO instances VALUES ('old-count', X'01')")
        original = server.DATABASE
        server.DATABASE = path
        try:
            with self.assertRaisesRegex(RuntimeError, "old password-based format"):
                server.initialise()
        finally:
            server.DATABASE = original
        with sqlite3.connect(path) as db:
            self.assertEqual(db.execute("SELECT id FROM instances").fetchone()[0], "old-count")

    def test_admin_qr_uses_shared_link_and_rotates(self):
        created = self.create()
        body = {"baseUrl": self.base + "/"}
        self.assertEqual(self.request("/api/admin/qr", body, created["volunteerToken"], origin=self.base)[0], 403)
        status, qr = self.request("/api/admin/qr", body, self.admin, origin=self.base)
        self.assertEqual(status, 200)
        self.assertEqual(qr["volunteerToken"], created["volunteerToken"])
        image = qr["image"].removeprefix("data:image/svg+xml;base64,")
        self.assertIn(b"<svg", base64.b64decode(image))
        self.assertEqual(self.request("/api/admin/qr", {"baseUrl": "https://example.com/"}, self.admin, origin=self.base)[0], 400)
        replacement = self.request("/api/rotate-link", {}, self.admin)[1]["volunteerToken"]
        new_qr = self.request("/api/admin/qr", body, self.admin, origin=self.base)[1]
        self.assertEqual(new_qr["volunteerToken"], replacement)
        self.assertNotEqual(qr["image"], new_qr["image"])

    def test_admin_can_reorder_ward_parties_without_changing_votes(self):
        created = self.create()
        admin, volunteer = created["adminToken"], created["volunteerToken"]
        ids = [party["id"] for party in created["instance"]["parties"]]
        box = self.request("/api/boxes", {"number": "23", "district": "West"}, volunteer)[1]
        vote = self.request("/api/votes", {"boxId": box["boxId"], "partyId": ids[0], "volunteer": "Alex"}, volunteer)[1]
        order = {"partyIds": list(reversed(ids)), "originalPartyIds": ids}
        self.assertEqual(self.request("/api/party-order", order, volunteer)[0], 403)
        status, result = self.request("/api/party-order", order, admin)
        self.assertEqual(status, 200)
        self.assertEqual([party["id"] for party in result["instance"]["parties"]], list(reversed(ids)))
        self.assertEqual(result["instance"]["boxes"][0]["totals"], {str(ids[0]): 1})
        self.assertEqual(self.request("/api/party-order", order, admin)[0], 409)
        for invalid in ([ids[0]], [ids[0], ids[0]], [ids[0], -1], [True, ids[1]]):
            payload = {"partyIds": invalid, "originalPartyIds": list(reversed(ids))}
            self.assertEqual(self.request("/api/party-order", payload, admin)[0], 400)
        self.assertEqual(self.request("/api/undo", {"voteId": vote["voteId"]}, volunteer)[0], 200)
        persisted = self.request("/api/instance", token=volunteer)[1]
        self.assertEqual([party["id"] for party in persisted["parties"]], list(reversed(ids)))
        self.assertEqual(persisted["boxes"][0]["totals"], {})

    def test_multiple_volunteers_share_a_box(self):
        created = self.create()
        token = created["volunteerToken"]
        party_a, party_b = [party["id"] for party in created["instance"]["parties"]]

        def open_box(name):
            return self.request("/api/boxes", {"number": name, "district": ""}, token)

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            opened = list(executor.map(open_box, ["B12", "b12"]))
        self.assertTrue(all(status == 200 for status, _ in opened))
        box_id = opened[0][1]["boxId"]
        self.assertEqual(opened[1][1]["boxId"], box_id)

        def cast(item):
            name, party = item
            return self.request("/api/votes", {"boxId": box_id, "partyId": party, "volunteer": name}, token)

        taps = [("Alex", party_a)] * 12 + [("Sam", party_b)] * 9
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(cast, taps))
        self.assertTrue(all(status == 200 for status, _ in results))
        box = self.request("/api/instance", token=token)[1]["boxes"][0]
        self.assertEqual(box["totals"], {str(party_a): 12, str(party_b): 9})

        self.assertEqual(self.request("/api/undo", {"voteId": results[0][1]["voteId"]}, token)[0], 200)
        box = self.request("/api/instance", token=token)[1]["boxes"][0]
        self.assertEqual(box["totals"], {str(party_a): 11, str(party_b): 9})
        self.assertEqual(self.request("/api/box-status", {"boxId": box_id, "completed": True}, token)[0], 200)
        self.assertEqual(cast(("Sam", party_b))[0], 409)
        self.assertEqual(self.request("/api/boxes", {"number": "b12", "district": ""}, token)[0], 409)


if __name__ == "__main__":
    unittest.main()
