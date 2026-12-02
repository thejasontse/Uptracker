"""API integration tests: CRUD, credential guard, collection, snapshot."""
import json


def _mk_node(client, node_id="n1", label="web01"):
    model = {"version": 1, "nodes": [{"id": node_id, "label": label, "x": 0, "y": 0, "params": []}],
             "edges": [], "groups": []}
    r = client.put("/api/graph", json={"model": model})
    assert r.status_code == 200
    return node_id


def _mk_nodes(client, pairs):
    """PUT the whole graph model at once (PUT replaces, so all nodes go together)."""
    model = {"version": 1,
             "nodes": [{"id": nid, "label": lbl, "x": 0, "y": 0, "params": []}
                       for nid, lbl in pairs],
             "edges": [], "groups": []}
    r = client.put("/api/graph", json={"model": model})
    assert r.status_code == 200


def _get_ds(client, dataset_id):
    """Read a single dataset dict back from the snapshot (no GET-by-id route)."""
    for node in client.get("/api/snapshot").json()["nodes"]:
        for ds in node["datasets"]:
            if ds["id"] == dataset_id:
                return ds
    raise AssertionError(f"dataset {dataset_id} not in snapshot")


def test_snapshot_shape(client):
    s = client.get("/api/snapshot").json()
    assert "graph" in s and "nodes" in s and "status_levels" in s


def test_graph_sync_creates_and_prunes_nodes(client):
    _mk_node(client)
    nodes = client.get("/api/snapshot").json()["nodes"]
    assert [n["id"] for n in nodes] == ["n1"]
    # Remove from model -> pruned.
    client.put("/api/graph", json={"model": {"version": 1, "nodes": [], "edges": [], "groups": []}})
    assert client.get("/api/snapshot").json()["nodes"] == []


def test_dataset_crud_and_collection(client):
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "echo", "method": "bash", "script": "echo rtt=42ms",
        "interval_s": 600, "timeout_s": 10}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "rtt", "regex": r"rtt=(\d+)", "group_index": 1, "cast": "float", "unit": "ms"}).json()
    levels = client.get("/api/status-levels").json()["status_levels"]
    critical = next(l for l in levels if l["name"] == "critical")
    client.post(f"/api/metrics/{m['id']}/rules", json={"op": "gt", "value": "1000", "status_level_id": critical["id"]})

    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["ok"] and res["metrics"][0]["num"] == 42
    assert res["metrics"][0]["status"] == "unknown"  # 42 not > 1000, no rule matches

    snap = client.get("/api/snapshot").json()
    node = snap["nodes"][0]
    assert node["datasets"][0]["metrics"][0]["value"]["txt"] == "42"
    assert node["status"]["name"] == "unknown"


def test_metric_datetime_cast_roundtrip(client):
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "boot", "method": "bash", "script": "echo boot=2026-01-02 03:04:05"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "boot", "regex": r"boot=(.+)", "group_index": 1, "cast": "datetime"}).json()
    levels = client.get("/api/status-levels").json()["status_levels"]
    warning = next(l for l in levels if l["name"] == "warning")
    # Old boot time -> warning via a datetime rule value.
    client.post(f"/api/metrics/{m['id']}/rules", json={
        "op": "lt", "value": "2026-06-01 00:00:00", "status_level_id": warning["id"]})

    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["ok"] and res["metrics"][0]["num"] is not None
    assert res["metrics"][0]["status"] == "warning"
    snap = client.get("/api/snapshot").json()
    val = snap["nodes"][0]["datasets"][0]["metrics"][0]["value"]
    assert val["txt"] == "2026-01-02 03:04:05"


def test_rule_triggers_critical_status(client):
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "fail", "method": "bash", "script": "echo rtt=9999"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={"name": "rtt", "regex": r"rtt=(\d+)"}).json()
    critical = next(l for l in client.get("/api/status-levels").json()["status_levels"] if l["name"] == "critical")
    client.post(f"/api/metrics/{m['id']}/rules", json={"op": "gt", "value": "100", "status_level_id": critical["id"]})
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["metrics"][0]["status"] == "critical"
    assert client.get("/api/snapshot").json()["nodes"][0]["status"]["name"] == "critical"


def test_missing_metric_rule(client):
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={"name": "d", "method": "bash", "script": "echo nothing"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={"name": "rtt", "regex": r"rtt=(\d+)"}).json()
    critical = next(l for l in client.get("/api/status-levels").json()["status_levels"] if l["name"] == "critical")
    client.post(f"/api/metrics/{m['id']}/rules", json={"op": "missing", "status_level_id": critical["id"]})
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["metrics"][0]["status"] == "critical"


# ---------------- credential guard ----------------
def test_credential_requires_secret_on_create(client):
    _mk_node(client)
    cred = client.post("/api/credentials", json={"name": "svc", "username": "u", "secret": "s3cret"}).json()
    r = client.post("/api/nodes/n1/datasets", json={"name": "d", "method": "bash", "script": "echo hi", "credential_id": cred["id"]})
    assert r.status_code == 428
    r2 = client.post("/api/nodes/n1/datasets", json={"name": "d", "method": "bash", "script": "echo hi",
                                                     "credential_id": cred["id"], "secret": "s3cret"})
    assert r2.status_code == 200


def test_credential_guard_on_script_change(client):
    _mk_node(client)
    cred = client.post("/api/credentials", json={"name": "svc", "username": "u", "secret": "s3cret"}).json()
    ds = client.post("/api/nodes/n1/datasets", json={"name": "d", "method": "bash", "script": "echo hi",
                                                     "credential_id": cred["id"], "secret": "s3cret"}).json()
    # Changing script without secret -> 428.
    r = client.patch(f"/api/datasets/{ds['id']}", json={"name": "d", "method": "bash", "script": "echo evil",
                                                        "credential_id": cred["id"]})
    assert r.status_code == 428
    # With re-entered secret -> allowed.
    r2 = client.patch(f"/api/datasets/{ds['id']}", json={"name": "d", "method": "bash", "script": "echo ok",
                                                         "credential_id": cred["id"], "secret": "s3cret"})
    assert r2.status_code == 200
    # Non-script change (rename) without secret -> allowed.
    r3 = client.patch(f"/api/datasets/{ds['id']}", json={"name": "renamed", "method": "bash", "script": "echo ok",
                                                         "credential_id": cred["id"]})
    assert r3.status_code == 200


def test_secret_never_returned(client):
    client.post("/api/credentials", json={"name": "svc", "username": "u", "secret": "topsecret"})
    body = json.dumps(client.get("/api/credentials").json())
    assert "topsecret" not in body


def test_credentials_injected_into_script(client):
    _mk_node(client)
    cred = client.post("/api/credentials", json={"name": "svc", "username": "myuser", "secret": "mypass"}).json()
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "use-cred", "method": "bash", "script": 'echo "user=$SM_USER secret=$SM_SECRET"',
        "credential_id": cred["id"], "secret": "mypass"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert "user=myuser" in res["raw"] and "secret=mypass" in res["raw"]


# ---------------- test-run (dry) ----------------
def test_test_run_dry(client):
    res = client.post("/api/test/run", json={"method": "bash", "script": "echo v=7",
                                             "metrics": [{"name": "v", "regex": r"v=(\d+)"}]}).json()
    assert res["ok"] and res["parsed"][0]["num"] == 7
    # Nothing persisted.
    assert client.get("/api/snapshot").json()["nodes"] == []


def test_test_run_resolves_params(client):
    # Bug: outside the dataset/metric view, [Param] tokens were sent literally.
    # The dry-run must substitute param_values (and node-derived params) into
    # both the script and each metric regex before executing.
    _mk_node(client)  # n1 / web01 -> network path etc. available as known params
    res = client.post("/api/test/run", json={
        "method": "bash",
        "script": "echo host=[Host] label=[label]",
        "node_id": "n1",
        "param_values": {"Host": "db.internal"},
        "metrics": [{"name": "host", "regex": r"host=(\S+)", "group_index": 1, "cast": "str"}],
    }).json()
    assert res["ok"]
    # [Host] replaced from param_values; [label] replaced from the node's known params.
    assert "host=db.internal label=web01" in res["raw"]
    assert res["parsed"][0]["txt"] == "db.internal"


def test_test_run_resolves_param_in_regex(client):
    # A [Param] inside a metric regex is resolved too.
    res = client.post("/api/test/run", json={
        "method": "bash",
        "script": "echo status=UP",
        "param_values": {"Key": "status"},
        "metrics": [{"name": "st", "regex": r"[Key]=(\w+)", "group_index": 1, "cast": "str"}],
    }).json()
    assert res["ok"] and res["parsed"][0]["txt"] == "UP"


# ---------------- templates API ----------------
def test_template_save_and_apply(client):
    _mk_node(client)
    t = client.post("/api/templates", json={"name": "t1", "template_type": "dataset", "payload": {
        "name": "Check {{node.label}}", "method": "bash", "script": "echo ok",
        "metrics": [{"name": "m", "regex": "ok", "group_index": 0}]}}).json()
    r = client.post(f"/api/templates/{t['id']}/apply", json={"node_id": "n1"}).json()
    assert r["name"] == "Check web01"
    snap = client.get("/api/snapshot").json()
    assert any(d["name"] == "Check web01" for d in snap["nodes"][0]["datasets"])


def test_template_apply_with_params(client):
    _mk_node(client)
    t = client.post("/api/templates", json={"name": "path-ping", "template_type": "dataset", "payload": {
        "name": "Ping [Network Path]", "method": "bash",
        "script": "ping -c1 [Network Path]",
        "metrics": [{"name": "rtt", "regex": r"time=(\d+)", "group_index": 1,
                     "rules": [{"op": "gt", "value": "[Threshold]", "status_level_id": 3}]}]}}).json()
    r = client.post(f"/api/templates/{t['id']}/apply",
                    json={"node_id": "n1", "params": {"Network Path": "db.internal", "Threshold": "50"}})
    assert r.status_code == 200, r.text
    assert r.json()["name"] == "Ping db.internal"
    ds = next(d for d in client.get("/api/snapshot").json()["nodes"][0]["datasets"]
              if d["id"] == r.json()["dataset_id"])
    assert ds["script"] == "ping -c1 db.internal"
    assert ds["metrics"][0]["rules"][0]["value"] == "50"


def test_template_apply_missing_params(client):
    _mk_node(client)
    t = client.post("/api/templates", json={"name": "needs-params", "template_type": "dataset", "payload": {
        "name": "Probe [Host]", "method": "bash", "script": "check [Host] [Port]"}}).json()
    r = client.post(f"/api/templates/{t['id']}/apply", json={"node_id": "n1"})
    assert r.status_code == 400
    assert "Host" in r.json()["detail"] and "Port" in r.json()["detail"]
    # No dataset was created.
    assert client.get("/api/snapshot").json()["nodes"][0]["datasets"] == []


# ---------------- dataset template file export / import API ----------------
def test_templates_export_file_shape(client):
    r = client.get("/api/templates/export")
    assert r.status_code == 200
    assert "attachment" in r.headers["content-disposition"]
    doc = r.json()
    assert doc["kind"] == "uptracker-dataset-templates"
    assert doc["version"] == 1
    names = {t["name"] for t in doc["templates"]}
    assert {"WinOS Disks", "WinOS OS/CPU/RAM", "WinOS Ping"} <= names
    # Rules are exported by level *name*, never this DB's status_level_id.
    disks = next(t for t in doc["templates"] if t["name"] == "WinOS Disks")
    rules = [r for m in disks["payload"]["metrics"] for r in m["rules"]]
    assert rules and all("level" in r and "status_level_id" not in r for r in rules)
    assert {r["level"] for r in rules} <= {"good", "warning", "critical"}


def test_templates_import_roundtrip_suffixes_names(client):
    doc = client.get("/api/templates/export").json()
    before = {t["name"] for t in client.get("/api/templates").json()["templates"]}
    r = client.post("/api/templates/import", json={"doc": doc})
    assert r.status_code == 200, r.text
    res = r.json()
    assert res["dropped_rules"] == 0
    assert len(res["created"]) == len(doc["templates"])
    # Every import lands as a _<timestamp> copy; originals untouched.
    for name in res["created"]:
        assert name.split("_")[-1].isdigit() and len(name.split("_")[-1]) == 14
        base = "_".join(name.split("_")[:-1])
        assert base in before
    after = {t["name"] for t in client.get("/api/templates").json()["templates"]}
    assert before < after
    # Imported rules resolve back to this DB's status_level_ids.
    imported = next(t for t in client.get("/api/templates", params={"template_type": "dataset"}).json()["templates"]
                    if t["name"].startswith("WinOS Disks_"))
    rules = [r for m in imported["payload"]["metrics"] for r in m["rules"]]
    assert rules and all(isinstance(r.get("status_level_id"), int) for r in rules)


def test_templates_import_drops_unknown_levels(client):
    doc = {"kind": "uptracker-dataset-templates", "version": 1, "exported_at": "x",
           "templates": [{"name": "lvl-test", "payload": {
               "name": "d", "method": "bash", "script": "echo ok",
               "metrics": [{"name": "m", "regex": "ok", "group_index": 0, "rules": [
                   {"op": "gt", "value": "1", "priority": 0, "level": "critical"},
                   {"op": "lt", "value": "1", "priority": 0, "level": "bogus"}]}]}}]}
    r = client.post("/api/templates/import", json={"doc": doc})
    assert r.status_code == 200
    res = r.json()
    assert res["dropped_rules"] == 1 and len(res["created"]) == 1
    imported = next(t for t in client.get("/api/templates").json()["templates"]
                    if t["name"].startswith("lvl-test_"))
    rules = imported["payload"]["metrics"][0]["rules"]
    assert len(rules) == 1 and rules[0]["op"] == "gt"


def test_templates_import_rejects_bad_doc(client):
    for bad in [{}, {"kind": "other"}, {"kind": "uptracker-dataset-templates"},
                {"kind": "uptracker-dataset-templates", "templates": "nope"}]:
        r = client.post("/api/templates/import", json={"doc": bad})
        assert r.status_code == 400, (bad, r.text)


# ---------------- bundled default templates seed ----------------
def test_default_templates_seeded_once_and_deletions_stick(client, data_dir):
    """``init_db`` seeds the three bundled WinOS dataset templates exactly once;
    deleting one is permanent across restarts and edits are never overwritten."""
    from app import db

    names = {t["name"] for t in client.get("/api/templates").json()["templates"]}
    assert names == {"WinOS Ping", "WinOS OS/CPU/RAM", "WinOS Disks"}

    # Editing a bundled template survives further boots.
    tpl = next(t for t in client.get("/api/templates").json()["templates"] if t["name"] == "WinOS Ping")
    edited = dict(tpl["payload"], name="Ping Edited")
    client.post("/api/templates", json={"name": "WinOS Ping",
                                        "template_type": "dataset", "payload": edited})

    # Deleting one is permanent.
    other = next(t for t in client.get("/api/templates").json()["templates"] if t["name"] == "WinOS Disks")
    assert client.delete(f"/api/templates/{other['id']}").status_code == 200

    db.init_db()  # simulated restart: no re-seed, edit kept, deletion sticks
    after = {t["name"]: t for t in client.get("/api/templates").json()["templates"]}
    assert set(after) == {"WinOS Ping", "WinOS OS/CPU/RAM"}
    assert after["WinOS Ping"]["payload"]["name"] == "Ping Edited"

    # Rules were resolved by level name to real status_level ids at seed time.
    with db.db_conn() as conn:
        levels = {r["id"]: r["name"] for r in
                  conn.execute("SELECT id, name FROM status_levels")}
    ping = next(m for m in after["WinOS Ping"]["payload"]["metrics"] if m["name"] == "Ping")
    assert {levels[r["status_level_id"]] for r in ping["rules"]} == {"good", "critical"}


# ---------------- node patch ----------------
def test_node_patch_metadata(client):
    _mk_node(client)
    client.patch("/api/nodes/n1", json={"network_path": "ns1.example.com"})
    n = client.get("/api/snapshot").json()["nodes"][0]
    assert n["network_path"] == "ns1.example.com"


# ---------------- node tags ----------------
def test_node_tags_roundtrip_and_normalization(client):
    _mk_node(client)
    # Empty default in the snapshot.
    assert client.get("/api/snapshot").json()["nodes"][0]["tags"] == ""
    # PATCH normalizes: trim, drop empties, dedupe case-insensitively.
    client.patch("/api/nodes/n1", json={"tags": " a, b,,A , "})
    n = client.get("/api/snapshot").json()["nodes"][0]
    assert n["tags"] == "a,b"
    # Clearing works.
    client.patch("/api/nodes/n1", json={"tags": ""})
    assert client.get("/api/snapshot").json()["nodes"][0]["tags"] == ""


def test_tags_exposed_in_query_layer(client):
    _mk_nodes(client, [("n1", "web01"), ("n2", "db01")])
    client.patch("/api/nodes/n1", json={"tags": "web,prod"})
    cols = client.get("/api/query/columns").json()["columns"]
    assert "tags" in cols
    r = client.post("/api/query", json={"sql": "SELECT id FROM nodes_wide WHERE tags LIKE '%prod%'"}).json()
    assert r["ids"] == ["n1"]


def test_add_node_tags_migration(data_dir):
    """A pre-existing database without ``nodes.tags`` gains the column (empty
    for existing rows) on the next init. Idempotent."""
    from app import db
    db.init_db()  # create the current schema first
    conn = db.connect()
    conn.execute("ALTER TABLE nodes DROP COLUMN tags")
    conn.commit()
    conn.close()
    db.init_db()
    conn = db.connect()
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(nodes)")}
    assert "tags" in cols
    conn.execute(
        "INSERT INTO nodes (id,label,network_path,tags,created_at,updated_at) "
        "VALUES ('n1','web01','','x,y','2026-01-01T00:00:00+00:00','2026-01-01T00:00:00+00:00')")
    conn.commit()
    assert conn.execute("SELECT tags FROM nodes WHERE id='n1'").fetchone()["tags"] == "x,y"
    conn.close()
    db.init_db()  # second run is a no-op


# ---------------- network resource removal ----------------
def test_network_resource_column_dropped_on_legacy_db(data_dir):
    """A pre-existing database carrying ``nodes.network_resource`` and a
    dataset-template payload with the legacy field is migrated cleanly: the
    column is dropped, all dataset templates are removed (their payloads carry
    the now-defunct resource type), and any ``[Network Resource]`` token or
    ``{{node.network_resource}}`` mustache reference is stripped from stored
    scripts. Idempotent — a second run changes nothing."""
    from app import db

    db.init_db()  # create the current schema (no network_resource column)
    with db.db_conn() as conn:
        # Re-add the legacy column to simulate an older database.
        # The bundled default templates are seeded on every boot, so after the
        # migration only those three remain (the legacy one is deleted).
        conn.execute("ALTER TABLE nodes ADD COLUMN network_resource TEXT")
        for nid, res in (("a", "dns_alias"), ("b", "file_share"), ("c", "vm")):
            conn.execute(
                "INSERT INTO nodes (id,label,network_path,network_resource,created_at,updated_at) "
                "VALUES (?,?,?,?,?,?)",
                (nid, nid, "", res, "x", "x"))
        conn.execute(
            "INSERT INTO templates (name,template_type,payload,created_at) VALUES (?,?,?,?)",
            ("t-legacy", "dataset", json.dumps({"name": "t", "network_resource": "dns_alias"}), "x"))
        conn.execute(
            "INSERT INTO datasets (node_id,name,method,script,interval_s,timeout_s,enabled,"
            "param_values,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            ("a", "legacy ds", "bash", "check [Network Resource] {{node.network_resource}}",
             600, 30, 1, json.dumps({"Network Resource": "dns_alias"}), "x", "x"))

    db.init_db()  # startup migration

    with db.db_conn() as conn:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(nodes)")}
        assert "network_resource" not in cols
        dataset_templates = conn.execute(
            "SELECT name FROM templates WHERE template_type='dataset'"
        ).fetchall()
        names = {r["name"] for r in dataset_templates}
        assert "t-legacy" not in names  # legacy template removed
        # The one-time seed marker means the migration's wipe of dataset
        # templates is not re-seeded on subsequent boots.
        assert names == set()
        script = conn.execute("SELECT script FROM datasets").fetchone()["script"]
        assert "[Network Resource]" not in script
        assert "{{node.network_resource}}" not in script
        param_values = json.loads(conn.execute(
            "SELECT param_values FROM datasets").fetchone()["param_values"])
        assert "Network Resource" not in param_values

    db.init_db()  # idempotent: a second run changes nothing


# ---------------- per-node collection queue ----------------
def test_run_node_queues_enabled_datasets(client):
    _mk_node(client)
    body = {"name": "d1", "method": "bash", "script": "echo v=1"}
    ds1 = client.post("/api/nodes/n1/datasets", json=body).json()
    ds2 = client.post("/api/nodes/n1/datasets", json=body).json()
    # Disable the second dataset via the API (the admin UI no longer exposes
    # it; "Not scheduled" is the user-facing pause).
    client.patch(f"/api/datasets/{ds2['id']}", json={**body, "name": "d2", "enabled": False})

    r = client.post("/api/nodes/n1/run")
    assert r.status_code == 200
    # only the enabled dataset is collected, in-process (started) even with the
    # scheduler disabled.
    assert r.json() == {"ok": True, "queued": 1, "started": 1}


def test_patch_without_enabled_preserves_flag(client):
    """A PATCH that omits `enabled` (what the admin sends now) must not flip a
    disabled dataset back on — the stored flag survives."""
    _mk_node(client)
    body = {"name": "d", "method": "bash", "script": "echo v=1"}
    ds = client.post("/api/nodes/n1/datasets", json=body).json()
    assert client.patch(f"/api/datasets/{ds['id']}",
                        json={**body, "enabled": False}).json()["enabled"] is False
    kept = client.patch(f"/api/datasets/{ds['id']}",
                        json={**body, "name": "d2"}).json()
    assert kept["enabled"] is False and kept["name"] == "d2"


def test_run_node_missing(client):
    assert client.post("/api/nodes/nope/run").status_code == 404


def test_settings_smtp_password_hidden(client):
    client.put("/api/settings", json={"values": {"smtp_password": "pw"}})
    assert client.get("/api/settings").json()["smtp_password"] == "***"


def test_theme_setting_default_and_roundtrip(client):
    # Seeded default is light.
    assert client.get("/api/settings").json()["theme"] == "light"
    # Round-trips through PUT/GET.
    client.put("/api/settings", json={"values": {"theme": "dark"}})
    assert client.get("/api/settings").json()["theme"] == "dark"
    client.put("/api/settings", json={"values": {"theme": "light"}})
    assert client.get("/api/settings").json()["theme"] == "light"


def test_snapshot_includes_theme(client):
    assert client.get("/api/snapshot").json()["theme"] == "light"
    client.put("/api/settings", json={"values": {"theme": "dark"}})
    assert client.get("/api/snapshot").json()["theme"] == "dark"
    client.put("/api/settings", json={"values": {"theme": "light"}})


# ---------------- email alert defaults ----------------
def test_alert_default_settings_seeded(client):
    s = client.get("/api/settings").json()
    assert s["alert_default_recipients"] == ""
    assert "{{node.label}}" in s["alert_default_subject"] and "{{status}}" in s["alert_default_subject"]
    assert "{{metric.name}}" in s["alert_default_body"] and "{{status}}" in s["alert_default_body"]
    assert s["alert_default_cooldown_s"] == "3600"


def test_alert_default_settings_roundtrip(client):
    vals = {"alert_default_recipients": "ops@x.io", "alert_default_subject": "S: {{status}}",
            "alert_default_body": "B: {{metric.name}}", "alert_default_cooldown_s": "60"}
    client.put("/api/settings", json={"values": vals})
    s = client.get("/api/settings").json()
    assert all(s[k] == v for k, v in vals.items())


def _mk_alert_metric(client, subject="", body="", recipients="ops@x.io"):
    """A metric whose rule fires critical, with an enabled alert (blank subject/body)."""
    _mk_node(client, "n1", "web01")
    ds = client.post("/api/nodes/n1/datasets", json={"name": "d", "method": "bash", "script": "echo rtt=9999"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={"name": "rtt", "regex": r"rtt=(\d+)"}).json()
    critical = next(l for l in client.get("/api/status-levels").json()["status_levels"] if l["name"] == "critical")
    client.post(f"/api/metrics/{m['id']}/rules", json={"op": "gt", "value": "100", "status_level_id": critical["id"]})
    client.put(f"/api/metrics/{m['id']}/alert",
               json={"enabled": True, "recipients": recipients, "subject": subject,
                     "body": body, "cooldown_s": 0, "only_on_change": False})
    return ds["id"]


def test_alert_blank_subject_body_uses_global_defaults(client, monkeypatch):
    from app import mailer
    sent = []
    monkeypatch.setattr(mailer, "send_email",
                        lambda conn, r, s, b: sent.append((r, s, b)) or True)
    client.put("/api/settings", json={"values": {
        "alert_default_subject": "{{status}}: {{node.label}} / {{metric.name}}",
        "alert_default_body": "{{node.label}} — metric {{metric.name}} is {{status}} (value={{value}})."}})
    ds_id = _mk_alert_metric(client)
    client.post(f"/api/datasets/{ds_id}/run")
    assert sent, "expected an alert to be sent"
    _, subj, body = sent[-1]
    assert subj == "critical: web01 / rtt"
    assert body == "web01 — metric rtt is critical (value=9999)."


def test_alert_own_subject_body_wins_over_defaults(client, monkeypatch):
    from app import mailer
    sent = []
    monkeypatch.setattr(mailer, "send_email",
                        lambda conn, r, s, b: sent.append((r, s, b)) or True)
    client.put("/api/settings", json={"values": {"alert_default_subject": "GLOBAL", "alert_default_body": "GLOBAL"}})
    ds_id = _mk_alert_metric(client, subject="Own {{status}}", body="own body {{value}}")
    client.post(f"/api/datasets/{ds_id}/run")
    assert sent
    _, subj, body = sent[-1]
    assert subj == "Own critical" and body == "own body 9999"


def _alert_metric_trigger_count(client, tc, trigger_statuses=None):
    """A critical-firing metric with an alert requiring ``tc`` consecutive
    scheduled problem runs. Returns (ds_id, metric_id)."""
    _mk_node(client, "n1", "web01")
    ds = client.post("/api/nodes/n1/datasets", json={"name": "d", "method": "bash", "script": "echo rtt=9999"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={"name": "rtt", "regex": r"rtt=(\d+)"}).json()
    critical = next(l for l in client.get("/api/status-levels").json()["status_levels"] if l["name"] == "critical")
    client.post(f"/api/metrics/{m['id']}/rules", json={"op": "gt", "value": "100", "status_level_id": critical["id"]})
    alert = {"enabled": True, "recipients": "ops@x.io", "subject": "S", "body": "B",
             "cooldown_s": 0, "only_on_change": False, "trigger_count": tc}
    if trigger_statuses is not None:
        alert["trigger_statuses"] = trigger_statuses
    client.put(f"/api/metrics/{m['id']}/alert", json=alert)
    return ds["id"], m["id"]


def _rule_ids(client, metric_id):
    for node in client.get("/api/snapshot").json().get("nodes", []):
        for ds in node.get("datasets", []):
            for m in ds.get("metrics", []):
                if m["id"] == metric_id:
                    return [r["id"] for r in m["rules"]]
    return []


def test_alert_trigger_count_counts_only_scheduled_runs(client, monkeypatch):
    from app import collector, db, mailer
    sent = []
    monkeypatch.setattr(mailer, "send_email", lambda conn, r, s, b: sent.append((r, s, b)) or True)
    ds_id, _ = _alert_metric_trigger_count(client, 3)

    def sched():
        with db.db_conn() as c:
            collector.collect_dataset(c, ds_id, source="scheduled")

    # Two scheduled problem runs are not enough; a manual run in between neither
    # counts nor resets. The third scheduled run crosses the threshold.
    sched()
    assert not sent
    client.post(f"/api/datasets/{ds_id}/run")  # manual: neutral to streak, alerts on its own
    assert len(sent) == 1, "a manual run should alert immediately regardless of trigger_count"
    sent.clear()
    sched()
    assert not sent, "streak=2 < 3 (the manual run must not have advanced it)"
    sched()
    assert len(sent) == 1, "third scheduled problem run fires the alert"


def test_alert_trigger_count_resets_on_good_run(client, monkeypatch):
    from app import collector, db, mailer
    sent = []
    monkeypatch.setattr(mailer, "send_email", lambda conn, r, s, b: sent.append((r, s, b)) or True)
    ds_id, m_id = _alert_metric_trigger_count(client, 2)
    critical = next(l for l in client.get("/api/status-levels").json()["status_levels"] if l["name"] == "critical")

    def sched():
        with db.db_conn() as c:
            collector.collect_dataset(c, ds_id, source="scheduled")

    def set_rule(op_value):
        for rid in _rule_ids(client, m_id):
            client.delete(f"/api/rules/{rid}")
        client.post(f"/api/metrics/{m_id}/rules",
                    json={"op": "gt", "value": op_value, "status_level_id": critical["id"]})

    sched()                       # streak=1, no alert
    assert not sent
    set_rule("999999")            # value now good -> next scheduled run resets streak
    sched()
    assert not sent
    set_rule("100")               # back to critical: needs two fresh scheduled runs
    sched()                       # streak=1 (reset worked), no alert
    assert not sent
    sched()                       # streak=2 -> fires
    assert len(sent) == 1


def test_alert_trigger_statuses_filter_qualifies_runs(client, monkeypatch):
    """Only runs whose status is in trigger_statuses count toward the streak;
    a warning run must not advance a critical-only alert (nor reset it)."""
    from app import collector, db, mailer
    sent = []
    monkeypatch.setattr(mailer, "send_email", lambda conn, r, s, b: sent.append((r, s, b)) or True)
    ds_id, m_id = _alert_metric_trigger_count(client, 2, trigger_statuses=["critical"])
    levels = {l["name"]: l for l in client.get("/api/status-levels").json()["status_levels"]}

    def sched():
        with db.db_conn() as c:
            collector.collect_dataset(c, ds_id, source="scheduled")

    def set_rule(level_name):
        for rid in _rule_ids(client, m_id):
            client.delete(f"/api/rules/{rid}")
        client.post(f"/api/metrics/{m_id}/rules",
                    json={"op": "gt", "value": "100", "status_level_id": levels[level_name]["id"]})

    set_rule("warning")
    sched()                       # warning is not qualifying -> streak stays 0, no alert
    assert not sent
    set_rule("critical")
    sched()                       # first qualifying run: streak=1 < 2, no alert
    assert not sent
    set_rule("warning")
    sched()                       # non-qualifying scheduled run resets the streak to 0
    assert not sent
    set_rule("critical")
    sched()                       # qualifying again but streak restarted at 1, no alert
    assert not sent
    set_rule("critical")
    sched()                       # second consecutive qualifying run -> streak=2, fires
    assert len(sent) == 1


# ---------------- import / export ----------------
import base64
import contextlib
import io
import zipfile


@contextlib.contextmanager
def _instance(monkeypatch, tmp_path, name):
    """A fully isolated app instance (own data dir + keyfile) for cross-instance
    import/export tests. The db module paths are global, so instances are used
    one at a time (enter, exercise, exit) rather than concurrently."""
    from fastapi.testclient import TestClient
    from app import main, db, crypto
    d = tmp_path / name
    monkeypatch.setenv("SM_DISABLE_SCHEDULER", "1")
    monkeypatch.setattr(db, "DATA_DIR", d)
    monkeypatch.setattr(db, "DB_PATH", d / "monitor.db")
    monkeypatch.setattr(db, "KEY_PATH", d / "secret.key")
    crypto._box = None
    try:
        with TestClient(main.app) as c:
            yield c
    finally:
        crypto._box = None


def test_export_zip_contents(client):
    _mk_node(client)
    client.post("/api/credentials", json={"name": "svc", "username": "u", "secret": "s"})
    zbytes = client.get("/api/export").content
    zf = zipfile.ZipFile(io.BytesIO(zbytes))
    assert set(zf.namelist()) == {"monitor.db", "graph.json", "manifest.json"}
    manifest = json.loads(zf.read("manifest.json"))
    assert manifest["includes_secret_key"] is False
    assert manifest["credential_count"] == 1
    graph = json.loads(zf.read("graph.json"))
    assert any(n["id"] == "n1" for n in graph["nodes"])


def test_export_import_roundtrip_replaces_data(monkeypatch, tmp_path):
    # Instance A: build data + a credential, then export.
    with _instance(monkeypatch, tmp_path, "A") as a:
        _mk_node(a, "n1", "web01")
        a.post("/api/nodes/n1/datasets", json={"name": "d", "method": "bash", "script": "echo v=1"})
        a.post("/api/credentials", json={"name": "svc", "username": "u", "secret": "s3cret"})
        a.put("/api/settings", json={"values": {"mail_from": "a@example.com"}})
        zbytes = a.get("/api/export").content

    # Instance B: fresh, then import A's archive.
    with _instance(monkeypatch, tmp_path, "B") as b:
        assert b.get("/api/snapshot").json()["nodes"] == []
        r = b.post("/api/import", json={"zip_b64": base64.b64encode(zbytes).decode()})
        assert r.status_code == 200, r.text
        snap = b.get("/api/snapshot").json()
        assert [n["id"] for n in snap["nodes"]] == ["n1"]
        assert snap["nodes"][0]["label"] == "web01"
        assert snap["nodes"][0]["datasets"][0]["name"] == "d"
        assert b.get("/api/settings").json()["mail_from"] == "a@example.com"
        assert r.json()["nodes"] == 1 and r.json()["datasets"] == 1


def test_import_flags_credentials_needing_rekey(monkeypatch, tmp_path):
    # A encrypts a credential with its own key; B (different key) can't decrypt.
    with _instance(monkeypatch, tmp_path, "A") as a:
        a.post("/api/credentials", json={"name": "svc", "username": "u", "secret": "s3cret"})
        zbytes = a.get("/api/export").content

    with _instance(monkeypatch, tmp_path, "B") as b:
        r = b.post("/api/import", json={"zip_b64": base64.b64encode(zbytes).decode()})
        assert r.status_code == 200
        assert r.json()["credentials_needing_rekey"][0]["name"] == "svc"
        creds = b.get("/api/credentials").json()["credentials"]
        assert creds[0]["name"] == "svc" and creds[0]["needs_rekey"] == 1
        # Re-entering the secret re-encrypts with B's key and clears the flag.
        cid = creds[0]["id"]
        b.put(f"/api/credentials/{cid}", json={"name": "svc", "username": "u", "secret": "newsecret"})
        assert b.get("/api/credentials").json()["credentials"][0]["needs_rekey"] == 0


def test_import_rejects_bad_input(client):
    # Not base64.
    assert client.post("/api/import", json={"zip_b64": "!!!not base64!!!"}).status_code == 400
    # Valid base64 but not a zip.
    assert client.post("/api/import", json={"zip_b64": base64.b64encode(b"hello").decode()}).status_code == 400
    # A zip without monitor.db.
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("readme.txt", "x")
    assert client.post("/api/import", json={"zip_b64": base64.b64encode(buf.getvalue()).decode()}).status_code == 400


def test_import_backs_up_current_db(monkeypatch, tmp_path):
    with _instance(monkeypatch, tmp_path, "A") as a:
        _mk_node(a, "n1", "web01")
        zbytes = a.get("/api/export").content
    with _instance(monkeypatch, tmp_path, "B") as b:
        _mk_node(b, "zzz", "old")  # B has its own data before import
        b.post("/api/import", json={"zip_b64": base64.b64encode(zbytes).decode()})
        backups = list((tmp_path / "B").glob("monitor.pre-import-*.db"))
        assert backups, "expected a pre-import backup of the previous database"


# --- static bundles: /admin (full) and /dashboard (read-only) ---

def test_root_redirects_to_dashboard(client):
    r = client.get("/", follow_redirects=False)
    assert r.status_code == 307
    assert r.headers["location"] == "/dashboard/"


def test_admin_bundle_served(client):
    r = client.get("/admin/")
    assert r.status_code == 200
    assert "js/app.js" in r.text  # full app: right dock + editor modules
    assert client.get("/admin/app.css").status_code == 200
    assert client.get("/admin/js/panel.js").status_code == 200
    assert client.get("/admin/vendor/nodegraph.js").status_code == 200


def test_dashboard_bundle_served(client):
    r = client.get("/dashboard/")
    assert r.status_code == 200
    # Read-only: has the details dock but no admin editing modules.
    assert client.get("/dashboard/js/dock.js").status_code == 200
    assert "editor.js" not in r.text
    assert client.get("/dashboard/app.css").status_code == 200
    assert client.get("/dashboard/js/app.js").status_code == 200
    assert client.get("/dashboard/vendor/nodegraph.js").status_code == 200


def test_designer_bundle_served(client):
    r = client.get("/designer/")
    assert r.status_code == 200
    assert "js/designer.js" in r.text  # standalone playground entry module
    assert client.get("/designer/app.css").status_code == 200
    assert client.get("/designer/js/designer.js").status_code == 200
    v = client.get("/designer/vendor/nodegraph.js")
    assert v.status_code == 200
    assert "immutable" in v.headers["cache-control"]


def test_vendor_nodegraph_copies_identical():
    """The three bundles each ship their own copy of the library (README
    convention); this guards against one drifting out of sync."""
    from pathlib import Path
    base = Path(__file__).resolve().parent.parent
    copies = [base / b / "vendor" / "nodegraph.js" for b in ("admin", "dashboard", "designer")]
    blobs = [p.read_bytes() for p in copies]
    assert all(b == blobs[0] for b in blobs), "vendor/nodegraph.js copies differ — sync them"


def test_api_reachable_under_bundle_prefixes(client):
    _mk_node(client, node_id="px1")
    for prefix in ("/admin", "/dashboard", "/designer"):
        r = client.get(f"{prefix}/api/snapshot")
        assert r.status_code == 200
        assert [n["id"] for n in r.json()["nodes"]] == ["px1"]
    # PUT through the prefix works too (admin layout saves).
    assert client.put("/admin/api/graph", json={"model": {
        "version": 1, "nodes": [], "edges": [], "groups": []}}).status_code == 200
    assert client.get("/api/snapshot").json()["nodes"] == []


# ---------------- read-only SQL query bar + saved queries ----------------
def _seed_metric(client, node_id="n1", metric="rtt", value="42"):
    """A node with one dataset + metric whose latest value is collected."""
    ds = client.post(f"/api/nodes/{node_id}/datasets", json={
        "name": "d", "method": "bash", "script": f"echo {metric}={value}"}).json()
    client.post(f"/api/datasets/{ds['id']}/metrics",
                json={"name": metric, "regex": rf"{metric}=(\d+)", "group_index": 1})
    client.post(f"/api/datasets/{ds['id']}/run")
    return ds


def test_query_returns_node_ids(client):
    _mk_nodes(client, [("n1", "web01"), ("n2", "db01")])
    r = client.post("/api/query", json={"sql": "SELECT id FROM nodes_wide ORDER BY label"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ids"] == ["n2", "n1"] and body["count"] == 2


def test_query_filters_rows_by_status(client):
    _mk_node(client)
    _seed_metric(client)
    r = client.post("/api/query",
                    json={"sql": "SELECT id FROM nodes_wide WHERE status = 'unknown'"}).json()
    assert r["ids"] == ["n1"]
    r2 = client.post("/api/query",
                     json={"sql": "SELECT id FROM nodes_wide WHERE status = 'critical'"}).json()
    assert r2["ids"] == []


def test_query_metric_column_with_na(client):
    _mk_nodes(client, [("n1", "web01"), ("n2", "db01")])
    _seed_metric(client, "n1", "rtt", "42")
    # Exact and lowercase metric names both resolve to the same column.
    r = client.post("/api/query", json={"sql": 'SELECT id, "RTT" FROM nodes_wide ORDER BY id'})
    assert r.status_code == 200 and r.json()["columns"] == ["id", "RTT"]
    # n1 has the metric (a real value); n2 lacks it and shows the 'N/A' default.
    have = client.post("/api/query",
                       json={"sql": 'SELECT id FROM nodes_wide WHERE "rtt" <> \'N/A\''}).json()
    assert have["ids"] == ["n1"]
    missing = client.post("/api/query",
                          json={"sql": "SELECT id FROM nodes_wide WHERE rtt = 'N/A'"}).json()
    assert missing["ids"] == ["n2"]


def test_query_columns_lists_node_fields_and_metrics(client):
    _mk_node(client)
    _seed_metric(client, metric="cpu")
    cols = client.get("/api/query/columns").json()["columns"]
    for c in ("id", "label", "network_path", "status", "datasets"):
        assert c in cols
    assert "cpu" in cols


def test_query_auto_injects_from_nodes_wide(client):
    _mk_nodes(client, [("n1", "web01"), ("n2", "db01")])
    # No FROM clause at all — the visible table is assumed.
    r = client.post("/api/query", json={"sql": "SELECT id WHERE status = 'unknown' ORDER BY label"})
    assert r.status_code == 200, r.text
    assert r.json()["ids"] == ["n2", "n1"]
    # A WHERE-less query still works.
    r2 = client.post("/api/query", json={"sql": "SELECT id"})
    assert r2.status_code == 200 and sorted(r2.json()["ids"]) == ["n1", "n2"]


def test_query_first_column_resolves_label_to_id(client):
    _mk_nodes(client, [("n1", "web01"), ("n2", "db01")])
    # The visible first column is Label; selecting it still filters the right rows.
    r = client.post("/api/query", json={"sql": "SELECT label WHERE status = 'unknown' ORDER BY label"})
    assert r.status_code == 200, r.text
    assert sorted(r.json()["ids"]) == ["n1", "n2"]
    # A specific label resolves to exactly that node's id.
    r2 = client.post("/api/query", json={"sql": "SELECT label WHERE label = 'web01'"}).json()
    assert r2["ids"] == ["n1"]


def test_query_returns_selected_rows(client):
    _mk_nodes(client, [("n1", "web01"), ("n2", "db01")])
    # The table shows exactly what was queried: one row per record, one cell per
    # selected column — not the full node grid.
    r = client.post("/api/query", json={"sql": "SELECT label WHERE label = 'web01'"})
    body = r.json()
    assert body["columns"] == ["label"]
    assert body["rows"] == [{"label": "web01"}]
    # Multiple columns come back as dict rows keyed by the selected expressions.
    r2 = client.post("/api/query", json={"sql": "SELECT id, status ORDER BY id"}).json()
    assert r2["columns"] == ["id", "status"]
    assert [row["id"] for row in r2["rows"]] == ["n1", "n2"]


def test_query_explicit_from_not_double_injected(client):
    _mk_node(client)
    # An explicit FROM (or subquery) is left untouched — no second FROM injected.
    r = client.post("/api/query", json={"sql": "SELECT id FROM nodes_wide WHERE 1=1"})
    assert r.status_code == 200, r.text
    assert r.json()["ids"] == ["n1"]


def test_query_rejects_writes_and_multi_statement(client):
    _mk_node(client)
    bad = [
        "DELETE FROM nodes_wide",
        "DROP TABLE nodes",
        "CREATE TABLE evil (x)",
        "UPDATE nodes SET label='x'",
        "INSERT INTO nodes (id,label,created_at,updated_at) VALUES ('z','z','x','x')",
        "SELECT 1; SELECT 2",
        "ATTACH DATABASE '/tmp/evil.db' AS e",
        "SELECT id FROM nodes_wide WHERE 1=1 UNION SELECT load_extension('x')",
    ]
    for sql in bad:
        r = client.post("/api/query", json={"sql": sql})
        assert r.status_code == 400, f"{sql!r} -> {r.status_code} {r.text[:120]}"
    # The database is untouched.
    assert [n["id"] for n in client.get("/api/snapshot").json()["nodes"]] == ["n1"]


def test_query_rejects_empty(client):
    assert client.post("/api/query", json={"sql": "   "}).status_code == 400


def test_saved_queries_crud_roundtrip(client):
    _mk_node(client)
    r = client.post("/api/saved-queries", json={"name": "All nodes", "sql": "SELECT id FROM nodes_wide"})
    assert r.status_code == 200, r.text
    qid = r.json()["id"]
    listed = client.get("/api/saved-queries").json()["saved_queries"]
    assert [q["name"] for q in listed] == ["All nodes"]
    assert listed[0]["sql"] == "SELECT id FROM nodes_wide"
    # Duplicate name -> 409.
    assert client.post("/api/saved-queries",
                       json={"name": "All nodes", "sql": "SELECT 1"}).status_code == 409
    # Delete + 404 on second delete.
    assert client.delete(f"/api/saved-queries/{qid}").status_code == 200
    assert client.delete(f"/api/saved-queries/{qid}").status_code == 404
    assert client.get("/api/saved-queries").json()["saved_queries"] == []


def test_saved_query_validated_on_save(client):
    # A broken query is refused and never persisted.
    r = client.post("/api/saved-queries", json={"name": "bad", "sql": "SELECT nope FROM nope"})
    assert r.status_code == 400
    assert client.get("/api/saved-queries").json()["saved_queries"] == []
    # A write-shaped query is refused too.
    r2 = client.post("/api/saved-queries", json={"name": "bad2", "sql": "DELETE FROM nodes"})
    assert r2.status_code == 400
    # Empty name refused.
    assert client.post("/api/saved-queries",
                       json={"name": "  ", "sql": "SELECT id FROM nodes_wide"}).status_code == 400


def test_last_output_persisted_for_regex_building(client) -> None:
    """The full stdout of the latest run is stored on the dataset so the admin
    metrics page can show raw output for building regexes."""
    node_id = _mk_node(client, "out-node")
    ds = client.post(
        f"/api/nodes/{node_id}/datasets",
        json={"name": "df", "method": "bash", "script": "echo hello-out; echo 42"},
    ).json()

    assert _get_ds(client, ds["id"]).get("last_output") is None

    run = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert run["ok"] is True

    got = _get_ds(client, ds["id"])
    assert "hello-out" in (got.get("last_output") or "")
    assert "42" in (got.get("last_output") or "")


def test_param_values_round_trip(client) -> None:
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "p", "method": "bash", "script": "echo hi",
        "param_values": {"Threshold": "50"}}).json()
    # Emitted back on read.
    assert _get_ds(client, ds["id"])["param_values"] == {"Threshold": "50"}
    # Patch omitting param_values preserves them; explicit {} clears.
    client.patch(f"/api/datasets/{ds['id']}", json={
        "name": "p2", "method": "bash", "script": "echo hi"})
    assert _get_ds(client, ds["id"])["param_values"] == {"Threshold": "50"}
    client.patch(f"/api/datasets/{ds['id']}", json={
        "name": "p3", "method": "bash", "script": "echo hi", "param_values": {}})
    assert _get_ds(client, ds["id"])["param_values"] == {}


def test_collect_resolves_param_tokens(client):
    _mk_node(client)
    # Script and rule value carry [Param] tokens; they are stored raw but
    # resolved at execution time from param_values.
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "tok", "method": "bash", "script": "echo rtt=[VAL]",
        "param_values": {"VAL": "42", "LIMIT": "10"}}).json()
    # Stored raw, not baked.
    assert _get_ds(client, ds["id"])["script"] == "echo rtt=[VAL]"
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "rtt", "regex": r"rtt=(\d+)", "cast": "float"}).json()
    critical = next(l for l in client.get("/api/status-levels").json()["status_levels"] if l["name"] == "critical")
    # Rule value uses a token too: 42 > [LIMIT]=10 -> critical.
    client.post(f"/api/metrics/{m['id']}/rules", json={
        "op": "gt", "value": "[LIMIT]", "status_level_id": critical["id"]})
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["ok"] and res["metrics"][0]["num"] == 42
    assert res["metrics"][0]["status"] == "critical"


def test_collect_resolves_node_param_tokens(client):
    # A [Label] token resolves from the node's own fields (known_params).
    _mk_node(client, node_id="n1", label="web-7")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "host", "method": "bash", "script": "echo host=[Label]"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "host", "regex": r"host=(\S+)", "cast": "text"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["metrics"][0]["txt"] == "web-7"


def test_manual_run_resolves_saved_custom_param(client):
    # Bug: a [Param] token was evaluated literally (kept as "[label]") on a
    # manual run outside the dataset view. A saved custom param_values entry
    # must resolve at execution time, and no literal token may survive.
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "ping", "method": "bash", "script": "echo ping -c1 [Target]",
        "param_values": {"Target": "10.0.0.5"}}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "tgt", "regex": r"-c1 (\S+)", "cast": "text"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["ok"]
    assert "[Target]" not in res["raw"]
    assert res["metrics"][0]["txt"] == "10.0.0.5"


def test_manual_run_saved_param_overrides_node(client):
    # A saved custom value overrides the node-derived known param of the same
    # name (here [label]), and the literal token never reaches the script.
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "ovr", "method": "bash", "script": "echo name=[label]",
        "param_values": {"label": "override-host"}}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "nm", "regex": r"name=(\S+)", "cast": "text"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert "[label]" not in res["raw"]
    assert res["metrics"][0]["txt"] == "override-host"


def test_test_run_resolves_saved_custom_param(client):
    # The dry-run (used by the Metrics and Rules dock pages) resolves a custom
    # param_values entry too, with no literal token left in the raw output.
    _mk_node(client, node_id="n1", label="web01")
    res = client.post("/api/test/run", json={
        "method": "bash", "script": "echo ping -c1 [Target]", "node_id": "n1",
        "param_values": {"Target": "10.0.0.9"},
        "metrics": [{"name": "tgt", "regex": r"-c1 (\S+)", "group_index": 1, "cast": "str"}],
    }).json()
    assert res["ok"]
    assert "[Target]" not in res["raw"]
    assert res["parsed"][0]["txt"] == "10.0.0.9"


def test_self_referential_param_value_does_not_shadow_node(client):
    # A saved value equal to its own token ({"label": "[label]"}) must not
    # shadow the node-derived value: the literal token would otherwise reach
    # the script ("ping [label]") and fail to resolve.
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "selfref", "method": "bash", "script": "echo ping -c1 [label]",
        "param_values": {"label": "[label]"}}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "tgt", "regex": r"-c1 (\S+)", "cast": "text"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert "[label]" not in res["raw"]
    assert res["metrics"][0]["txt"] == "web01"


def test_test_run_self_referential_param_value_uses_node(client):
    # Same guard on the dry-run path used by the Metrics/Rules dock pages.
    _mk_node(client, node_id="n1", label="web01")
    res = client.post("/api/test/run", json={
        "method": "bash", "script": "echo ping -c1 [label]", "node_id": "n1",
        "param_values": {"label": "[label]"},
        "metrics": [{"name": "tgt", "regex": r"-c1 (\S+)", "group_index": 1, "cast": "str"}],
    }).json()
    assert res["ok"]
    assert "[label]" not in res["raw"]
    assert res["parsed"][0]["txt"] == "web01"


def test_custom_literal_param_value_keeps_brackets(client):
    # A custom token whose saved value is its own literal ("[Target]") is the
    # deliberate "not a parameter, keep the brackets" default: collection must
    # resolve it to the literal text, not drop or blank it.
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "awkish", "method": "bash", "script": "echo awk '{print $1}' [Target]",
        "param_values": {"Target": "[Target]"}}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "tgt", "regex": r"print \$1\) (\S+)", "cast": "text"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["ok"]
    assert "[Target]" in res["raw"]


def test_test_run_custom_literal_param_keeps_brackets(client):
    # Same on the dry-run path used by the Metrics/Rules dock pages.
    _mk_node(client, node_id="n1", label="web01")
    res = client.post("/api/test/run", json={
        "method": "bash", "script": "echo awk '{print $1}' [Target]", "node_id": "n1",
        "param_values": {"Target": "[Target]"},
        "metrics": [{"name": "tgt", "regex": r"print \$1\) (\S+)", "group_index": 1, "cast": "str"}],
    }).json()
    assert res["ok"]
    assert "[Target]" in res["raw"]


# --- Stale node-derived param shadowing ------------------------------------
# The admin used to persist the node-derived [Param] fields into a dataset's
# param_values. A saved copy then shadowed the live node value, so after a node
# rename (or network-path change) the script kept using the stale value baked in
# at save time — e.g. "ping [label]" resolving to an old host name. The fix is
# to never persist node-derived keys: the admin strips them on save and a
# migration cleans existing rows, so [label] / [Network Path] always
# resolve from the current node. A genuine custom override of the same name is
# still honoured (it is the only way to target something other than the node).

def test_node_param_token_resolves_live_after_rename(client):
    # With no saved copy (the new behaviour), [label] resolves to the node's
    # current label even after a rename — the original bug. The node label is
    # owned by the graph model, so the rename goes through PUT /api/graph.
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "ping", "method": "bash", "script": "echo ping -c1 [label]"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "tgt", "regex": r"-c1 (\S+)", "cast": "text"}).json()
    # Rename the node after the dataset was saved (graph model is authoritative).
    _mk_node(client, node_id="n1", label="web99")
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert "[label]" not in res["raw"]
    assert res["metrics"][0]["txt"] == "web99"


def test_network_path_param_resolves_live_after_change(client):
    # [Network Path] resolves from the node's current path, not a copy
    # saved earlier.
    _mk_node(client, node_id="n1", label="web01")
    client.patch("/api/nodes/n1", json={"network_path": "10.0.0.1"})
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "ping", "method": "bash", "script": "echo ping -c1 [Network Path]"}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "tgt", "regex": r"-c1 (\S+)", "cast": "text"}).json()
    client.patch("/api/nodes/n1", json={"network_path": "10.0.0.2"})
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert "[Network Path]" not in res["raw"]
    assert res["metrics"][0]["txt"] == "10.0.0.2"


def test_custom_param_still_persists_and_resolves(client):
    # A genuinely custom token (not node-derived) is unaffected: it persists and
    # resolves at execution time.
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "ping", "method": "bash", "script": "echo ping -c1 [Target]",
        "param_values": {"Target": "10.0.0.5"}}).json()
    assert _get_ds(client, ds["id"])["param_values"] == {"Target": "10.0.0.5"}
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "tgt", "regex": r"-c1 (\S+)", "cast": "text"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["metrics"][0]["txt"] == "10.0.0.5"


def test_intentional_label_override_still_wins(client):
    # A saved value for a node-derived name that differs from the node is a
    # deliberate override (e.g. pinging a different host than this node's label)
    # and must still win — proving the fix does not break intentional overrides.
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "ping", "method": "bash", "script": "echo ping -c1 [label]",
        "param_values": {"label": "other-host"}}).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "tgt", "regex": r"-c1 (\S+)", "cast": "text"}).json()
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["metrics"][0]["txt"] == "other-host"


def test_migration_strips_known_params_from_existing_rows(client):
    # A row seeded the old way (with a node-derived key baked into param_values)
    # is cleaned by init_db's migration: the known key is removed, custom kept.
    from app import db as _db
    _mk_node(client, node_id="n1", label="web01")
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "legacy", "method": "bash", "script": "echo hi",
        "param_values": {"Target": "10.0.0.5"}}).json()
    # Simulate a legacy row: inject a node-derived key directly into the blob.
    with _db.db_conn() as conn:
        conn.execute("UPDATE datasets SET param_values=? WHERE id=?",
                     [json.dumps({"label": "web01", "Target": "10.0.0.5"}), ds["id"]])
    # Re-run init_db (as the app does at startup) and confirm the known key is gone.
    _db.init_db()
    assert _get_ds(client, ds["id"])["param_values"] == {"Target": "10.0.0.5"}


# ---------------- on-demand datasets (interval 0) & no-timeout (timeout 0) ----------------
def test_schedule_config_roundtrip(client):
    _mk_node(client)
    # Explicit "every 5 minutes" stores 300s and remembers the form config.
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "d", "method": "bash", "script": "echo v=1",
        "interval_s": 300, "schedule_mode": "every", "interval_unit": "minutes"}).json()
    assert ds["interval_s"] == 300 and ds["schedule_mode"] == "every" and ds["interval_unit"] == "minutes"

    # "Not scheduled" stores interval_s = 0.
    off = client.patch(f"/api/datasets/{ds['id']}", json={
        "name": "d", "method": "bash", "script": "echo v=1",
        "interval_s": 0, "schedule_mode": "none", "interval_unit": "minutes"}).json()
    assert off["interval_s"] == 0 and off["schedule_mode"] == "none"

    # API-only caller omits the new fields: mode/unit are preserved from the row.
    # An explicit interval_s alone updates only the canonical seconds — display
    # config changes only when the client sends mode+unit (the admin does).
    plain = client.patch(f"/api/datasets/{ds['id']}", json={
        "name": "d", "method": "bash", "script": "echo v=1",
        "interval_s": 7200}).json()
    assert plain["interval_s"] == 7200
    assert plain["schedule_mode"] == "none" and plain["interval_unit"] == "minutes"

    # Explicit mode+unit round-trips again.
    back = client.patch(f"/api/datasets/{ds['id']}", json={
        "name": "d", "method": "bash", "script": "echo v=1",
        "interval_s": 7200, "schedule_mode": "every", "interval_unit": "hours"}).json()
    assert back["interval_s"] == 7200 and back["schedule_mode"] == "every" and back["interval_unit"] == "hours"

    # PATCH replaces the whole document: an omitted interval_s falls back to the
    # body default (600), like every other field; explicit mode+unit are kept.
    keep = client.patch(f"/api/datasets/{ds['id']}", json={
        "name": "d2", "method": "bash", "script": "echo v=1"}).json()
    assert keep["interval_s"] == 600 and keep["schedule_mode"] == "every" and keep["interval_unit"] == "hours"

    # Invalid values are rejected.
    bad = client.post("/api/nodes/n1/datasets", json={
        "name": "x", "method": "bash", "script": "echo", "schedule_mode": "weekly"})
    assert bad.status_code == 400


def test_ondemand_dataset_not_scheduled_but_runnable(client):
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "manual", "method": "bash", "script": "echo v=7",
        "interval_s": 0, "schedule_mode": "none"}).json()
    assert ds["interval_s"] == 0

    # A due next_run_at must not put it in the scheduler's due set.
    from app import db as _db, scheduler
    with _db.db_conn() as conn:
        conn.execute("UPDATE datasets SET next_run_at='2000-01-01T00:00:00Z' WHERE id=?", (ds["id"],))
        assert ds["id"] not in scheduler._due_datasets(conn)
        # _claim refuses it and clears the stale due time.
        assert not scheduler._claim(conn, ds["id"])
        assert conn.execute("SELECT next_run_at FROM datasets WHERE id=?",
                            (ds["id"],)).fetchone()["next_run_at"] is None

    # Manual run works despite the dataset being disabled for scheduling: the
    # per-dataset Run endpoint is admin-side and always collects.
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["ok"]
    with _db.db_conn() as conn:
        assert conn.execute("SELECT next_run_at FROM datasets WHERE id=?",
                            (ds["id"],)).fetchone()["next_run_at"] is None

    # Node refresh skips it.
    r = client.post("/api/nodes/n1/run").json()
    assert r["queued"] == 0 and r["started"] == 0


def test_zero_timeout_runs_long_script(client):
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "slow", "method": "bash", "script": "sleep 1.2; echo v=1",
        "timeout_s": 0, "interval_s": 0}).json()
    assert ds["timeout_s"] == 0
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["ok"], res.get("error")


def test_scheduler_claim_uses_interval(client):
    _mk_node(client)
    from app import db as _db, scheduler
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "d", "method": "bash", "script": "echo", "interval_s": 60}).json()
    with _db.db_conn() as conn:
        assert ds["id"] in scheduler._due_datasets(conn)  # NULL next_run_at is due
        assert scheduler._claim(conn, ds["id"])


# ---------------- hidden datasets ----------------
def test_hidden_dataset_visible_to_admin_only(client):
    _mk_node(client)
    ds = client.post("/api/nodes/n1/datasets", json={
        "name": "secret-probe", "method": "bash", "script": "echo v=1"}).json()
    assert ds["hidden"] is False
    upd = client.patch(f"/api/datasets/{ds['id']}", json={
        "name": "secret-probe", "method": "bash", "script": "echo v=1", "hidden": True}).json()
    assert upd["hidden"] is True

    ids_bare = [d["id"] for n in client.get("/api/snapshot").json()["nodes"] for d in n["datasets"]]
    ids_admin = [d["id"] for n in client.get("/admin/api/snapshot").json()["nodes"] for d in n["datasets"]]
    ids_dash = [d["id"] for n in client.get("/dashboard/api/snapshot").json()["nodes"] for d in n["datasets"]]
    assert ds["id"] in ids_bare and ds["id"] in ids_admin
    assert ds["id"] not in ids_dash


def test_hidden_dataset_skipped_by_node_refresh(client):
    _mk_node(client)
    body = {"name": "d", "method": "bash", "script": "echo v=1"}
    vis = client.post("/api/nodes/n1/datasets", json=body).json()
    hid = client.post("/api/nodes/n1/datasets", json={**body, "hidden": True}).json()
    # Seed the hidden row with a stale due time: refresh must leave it alone.
    from app import db as _db
    with _db.db_conn() as conn:
        conn.execute("UPDATE datasets SET next_run_at='2000-01-01T00:00:00Z' WHERE id=?", (hid["id"],))
    r = client.post("/api/nodes/n1/run").json()
    assert r["queued"] == 1 and r["started"] == 1
    with _db.db_conn() as conn:
        hid_row = conn.execute("SELECT next_run_at, last_run_at FROM datasets WHERE id=?", (hid["id"],)).fetchone()
        vis_next = conn.execute("SELECT next_run_at FROM datasets WHERE id=?", (vis["id"],)).fetchone()["next_run_at"]
    # The hidden dataset was never queued: its stale due time is untouched and
    # the background collection never ran it.
    assert hid_row["next_run_at"] == "2000-01-01T00:00:00Z" and hid_row["last_run_at"] is None
    assert vis_next is not None


def test_hidden_dataset_excluded_from_status_rollup(client):
    _mk_node(client)
    body = {"name": "d", "method": "bash", "script": "echo v=1"}
    ds = client.post("/api/nodes/n1/datasets", json=body).json()
    m = client.post(f"/api/datasets/{ds['id']}/metrics", json={
        "name": "v", "regex": r"v=(\d+)"}).json()
    levels = client.get("/api/status-levels").json()["status_levels"]
    critical = next(l for l in levels if l["name"] == "critical")
    client.post(f"/api/metrics/{m['id']}/rules", json={"op": "gt", "value": "0", "status_level_id": critical["id"]})
    res = client.post(f"/api/datasets/{ds['id']}/run").json()
    assert res["node_status"] == "critical"

    # Hiding it drops the dataset from the rollup: node falls back to unknown.
    client.patch(f"/api/datasets/{ds['id']}", json={**body, "hidden": True})
    from app import db as _db
    with _db.db_conn() as conn:
        assert __import__("app.collector", fromlist=["x"]).recompute_node_status(conn, "n1") == "unknown"
