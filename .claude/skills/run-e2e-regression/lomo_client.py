"""A second client for the isolated e2e lomod (alice / secret123 on 127.0.0.1:8765).

Lets a test change the server behind the app's back, e.g. delete a photo "from another
phone" before deleting it in the app (the "already gone" case).

  python lomo_client.py token
  python lomo_client.py list 2019 3          # hash and original name of every asset that month
  python lomo_client.py delete <hash> [...]  # DELETE /asset, prints lomod's per-item result

Needs argon2-cffi: pip install --target <dir> argon2-cffi, then set LOMO_PYLIB=<dir>
(or install it normally). Login hashing mirrors src/services/AuthService.js.
"""
import base64, json, os, sys, urllib.request
if os.environ.get("LOMO_PYLIB"):
    sys.path.insert(0, os.environ["LOMO_PYLIB"])
from argon2.low_level import hash_secret, Type

URL = os.environ.get("LOMO_URL", "http://127.0.0.1:8765")
USER = os.environ.get("LOMO_USER", "alice")
PASSWORD = os.environ.get("LOMO_PASSWORD", "secret123")


def login():
    encoded = hash_secret(PASSWORD.encode(), (USER + "@lomorage.lomoware").encode(), time_cost=3,
                          memory_cost=4096, parallelism=1, hash_len=32, type=Type.ID)
    cred = base64.b64encode(f"{USER}:{encoded.hex()}00:e2e-other-client".encode()).decode()
    req = urllib.request.Request(URL + "/login", headers={"Authorization": "Basic " + cred})
    return json.load(urllib.request.urlopen(req))["Token"]


def main(args):
    token = login()
    auth = {"Authorization": "token=" + token}
    if args[0] == "token":
        print(token)
    elif args[0] == "list":
        req = urllib.request.Request(f"{URL}/assets/merkletree/{args[1]}/{args[2]}?all=1", headers=auth)
        tree = json.load(urllib.request.urlopen(req))
        for day in tree.get("Days") or []:
            for asset in day.get("Assets") or []:
                print(asset["Hash"], asset.get("OrigName") or asset.get("Name"))
    elif args[0] == "delete":
        body = json.dumps({"List": [{"ID": h, "Type": 1} for h in args[1:]]}).encode()
        req = urllib.request.Request(URL + "/asset", data=body, method="DELETE",
                                     headers={**auth, "Content-Type": "application/json"})
        print(urllib.request.urlopen(req).read().decode())
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:] or ["help"])
