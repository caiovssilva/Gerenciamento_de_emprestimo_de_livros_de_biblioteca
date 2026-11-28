import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import api.controle as controle_module
from app import app


class FakeSettingsQuery:
    def __init__(self, rows):
        self.rows = rows
        self.filters = {}
        self.action = "select"
        self.values = None

    def select(self, *_columns):
        self.action = "select"
        return self

    def eq(self, field, value):
        self.filters[field] = value
        return self

    def limit(self, _count):
        return self

    def upsert(self, values, on_conflict=None):
        assert on_conflict == "chave"
        self.action = "upsert"
        self.values = values
        return self

    def execute(self):
        if self.action == "upsert":
            self.rows[:] = [
                row for row in self.rows
                if row.get("chave") != self.values["chave"]
            ]
            self.rows.append(self.values)
            return [self.values]
        return [
            row for row in self.rows
            if all(row.get(key) == value for key, value in self.filters.items())
        ]


class FakeSettingsClient:
    def __init__(self):
        self.rows = []

    def table(self, name):
        assert name == controle_module.SETTINGS_TABLE
        return FakeSettingsQuery(self.rows)


def test_legacy_settings_are_imported_once_to_shared_database(monkeypatch):
    client = FakeSettingsClient()
    legacy = {
        "enabled": True,
        "allow_borrow": True,
        "allow_return": False,
        "allow_renew": True,
        "renewal_days": 14,
    }
    monkeypatch.setattr(controle_module.utils, "get_client", lambda: client)
    monkeypatch.setattr(controle_module, "read_json", lambda _path: legacy)

    assert controle_module.get_self_service_settings() == legacy
    assert client.rows == [{"chave": "autoatendimento", "valor": legacy}]

    monkeypatch.setattr(
        controle_module,
        "read_json",
        lambda _path: (_ for _ in ()).throw(AssertionError("legacy file read again")),
    )
    assert controle_module.get_self_service_settings() == legacy


def test_admin_update_is_visible_from_shared_settings(monkeypatch):
    client = FakeSettingsClient()
    monkeypatch.setattr(controle_module.utils, "get_client", lambda: client)
    monkeypatch.setattr(controle_module, "read_json", lambda _path: {})
    settings = {
        "enabled": True,
        "allow_borrow": True,
        "allow_return": True,
        "allow_renew": False,
        "renewal_days": 21,
    }

    with app.test_request_context(
        "/api/controle/autoatendimento",
        method="PUT",
        json=settings,
    ):
        from flask import session

        session["access_scope"] = "staff_admin"
        response, status = controle_module.autoatendimento_settings()

    assert status == 200
    assert response.get_json() == settings
    assert controle_module.get_self_service_settings() == settings


def test_settings_api_reports_unavailable_shared_storage(monkeypatch):
    def unavailable_client():
        raise ConnectionError("Supabase indisponível")

    monkeypatch.setattr(controle_module.utils, "get_client", unavailable_client)
    monkeypatch.setattr(controle_module, "read_json", lambda _path: {})

    with app.test_request_context("/api/controle/autoatendimento", method="GET"):
        response, status = controle_module.autoatendimento_settings()

    assert status == 503
    assert "compartilhadas" in response.get_json()["error"]
