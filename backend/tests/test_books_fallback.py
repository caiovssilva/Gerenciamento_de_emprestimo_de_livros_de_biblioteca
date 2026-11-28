import sys
from pathlib import Path

import pytest
from werkzeug.exceptions import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app as app_module
import api.books as books_module
import api._helpers as helpers_module


def test_list_books_does_not_fall_back_to_local_data_when_supabase_is_unavailable(monkeypatch):
    def failing_client():
        raise OSError("[Errno -2] Name or service not known")

    monkeypatch.setattr(books_module, "get_client", failing_client)

    with app_module.app.test_request_context("/api/books/?q=&genre="):
        with pytest.raises(HTTPException) as error:
            books_module.list_books()

    assert error.value.code == 503


def test_list_books_hides_soft_deleted_records(monkeypatch):
    class Query:
        def select(self, *_args):
            return self

        def order(self, *_args):
            return self

    class Client:
        def table(self, _name):
            return Query()

    monkeypatch.setattr(books_module, "get_client", lambda: Client())
    monkeypatch.setattr(books_module, "table_ok", lambda *_args: True)
    monkeypatch.setattr(books_module, "sb_exec", lambda _query: [
        {"id": "book-visible", "titulo": "Visível"},
        {"id": "book-deleted", "titulo": "Arquivado", "deleted_at": "2026-11-28"},
    ])

    with app_module.app.test_request_context("/api/books/"):
        response = books_module.list_books()

    assert [book["id"] for book in response.get_json()] == ["book-visible"]


def test_get_book_uses_plain_select_by_id_without_genre_relationship(monkeypatch):
    book = {"id": "4b73b99a-a84f-4cd5-a59e-63831f4f2350", "titulo": "Livro existente"}

    class Query:
        def __init__(self):
            self.filters = {}

        def select(self, columns):
            assert columns == "*"
            return self

        def eq(self, field, value):
            self.filters[field] = value
            return self

        def contains(self, field, value):
            self.filters[field] = value
            return self

    class Client:
        def table(self, _name):
            return Query()

    def fake_sb_exec(query):
        return [book] if query.filters.get("id") == book["id"] else []

    monkeypatch.setattr(books_module, "get_client", lambda: Client())
    monkeypatch.setattr(books_module, "sb_exec", fake_sb_exec)
    monkeypatch.setattr(books_module, "read_json", lambda *_args: pytest.fail("Não deve ler JSON local"))

    with app_module.app.test_request_context(f"/api/books/{book['id']}"):
        response = books_module.get_book(book["id"])

    assert response.status_code == 200
    assert response.get_json()["id"] == book["id"]


def test_get_book_reports_database_unavailable_without_local_fallback(monkeypatch):
    monkeypatch.setattr(
        books_module,
        "get_client",
        lambda: (_ for _ in ()).throw(ConnectionError("Supabase indisponível")),
    )
    monkeypatch.setattr(books_module, "read_json", lambda *_args: pytest.fail("Não deve ler JSON local"))

    with app_module.app.test_request_context("/api/books/book-1"):
        response, status = books_module.get_book("book-1")

    assert status == 503
    assert "banco" in response.get_json()["error"]


def test_database_records_cannot_be_written_to_local_json_during_request(tmp_path):
    local_file = tmp_path / "alunos.json"

    with app_module.app.test_request_context("/api/students/", method="POST"):
        with pytest.raises(HTTPException) as error:
            helpers_module.write_json(local_file, [{"id": "local-student"}])

    assert error.value.code == 503
    assert not local_file.exists()


def test_delete_book_with_loan_history_does_not_delete_book_or_touch_students(monkeypatch):
    queried_tables = []

    class Query:
        def __init__(self, table):
            self.table = table
            self.action = "select"
            self.filters = {}

        def select(self, *_columns):
            self.action = "select"
            return self

        def eq(self, field, value):
            self.filters[field] = value
            return self

        def update(self, _payload):
            self.action = "update"
            return self

        def delete(self):
            self.action = "delete"
            return self

    class Client:
        def table(self, name):
            queried_tables.append(name)
            return Query(name)

    def fake_sb_exec(query):
        if query.table == "emprestimos":
            return [{"id": "loan-1", "devolvido_em": "2026-10-01"}]
        if query.table == "livros" and query.action == "select":
            return [{"id": "book-1"}]
        if query.action == "delete":
            raise AssertionError("A exclusão física apagaria o histórico em cascata")
        return []

    monkeypatch.setattr(books_module, "get_client", lambda: Client())
    monkeypatch.setattr(books_module, "sb_exec", fake_sb_exec)
    monkeypatch.setattr(books_module, "table_ok", lambda *_args: True)
    monkeypatch.setattr(books_module, "has_deleted_at", lambda *_args: False)

    with app_module.app.test_request_context("/api/books/book-1", method="DELETE"):
        response, status = books_module.delete_book("book-1")

    assert status == 409
    assert "histórico" in response.get_json()["error"]
    assert "alunos" not in queried_tables


def test_delete_book_without_loan_history_deletes_from_supabase(monkeypatch):
    executed = []

    class Query:
        def __init__(self, table):
            self.table = table
            self.action = "select"

        def select(self, *_args):
            self.action = "select"
            return self

        def eq(self, *_args):
            return self

        def delete(self):
            self.action = "delete"
            return self

    class Client:
        def table(self, name):
            return Query(name)

    def fake_sb_exec(query):
        executed.append((query.table, query.action))
        if query.table == "livros" and query.action == "select":
            return [{"id": "book-1"}]
        if query.table == "emprestimos":
            return []
        if query.table == "livros" and query.action == "delete":
            return []
        raise AssertionError(f"Consulta inesperada: {query.table} {query.action}")

    monkeypatch.setattr(books_module, "get_client", lambda: Client())
    monkeypatch.setattr(books_module, "sb_exec", fake_sb_exec)
    monkeypatch.setattr(books_module, "table_ok", lambda *_args: True)
    monkeypatch.setattr(books_module, "has_deleted_at", lambda *_args: False)

    with app_module.app.test_request_context("/api/books/book-1", method="DELETE"):
        response = books_module.delete_book("book-1")

    assert response.status_code == 200
    assert response.get_json() == {"success": True}
    assert ("livros", "delete") in executed


def test_delete_book_with_history_archives_when_soft_delete_is_available(monkeypatch):
    executed = []

    class Query:
        def __init__(self, table):
            self.table = table
            self.action = "select"
            self.payload = None

        def select(self, *_args):
            self.action = "select"
            return self

        def eq(self, *_args):
            return self

        def update(self, payload):
            self.action = "update"
            self.payload = payload
            return self

        def delete(self):
            self.action = "delete"
            return self

    class Client:
        def table(self, name):
            return Query(name)

    def fake_sb_exec(query):
        executed.append((query.table, query.action, query.payload))
        if query.table == "livros" and query.action == "select":
            return [{"id": "book-1"}]
        if query.table == "emprestimos":
            return [{"id": "loan-1", "devolvido_em": "2026-10-01"}]
        return []

    monkeypatch.setattr(books_module, "get_client", lambda: Client())
    monkeypatch.setattr(books_module, "sb_exec", fake_sb_exec)
    monkeypatch.setattr(books_module, "table_ok", lambda *_args: True)
    monkeypatch.setattr(books_module, "has_deleted_at", lambda *_args: True)

    with app_module.app.test_request_context("/api/books/book-1", method="DELETE"):
        response = books_module.delete_book("book-1")

    assert response.status_code == 200
    update = next(item for item in executed if item[0] == "livros" and item[1] == "update")
    assert update[2]["deleted_at"]
    assert not any(item[1] == "delete" for item in executed)


def test_delete_book_returns_503_if_loan_check_fails_and_does_not_read_local(monkeypatch):
    class Query:
        def __init__(self, table):
            self.table = table

        def select(self, *_args):
            return self

        def eq(self, *_args):
            return self

    class Client:
        def table(self, name):
            return Query(name)

    def fake_sb_exec(query):
        if query.table == "livros":
            return [{"id": "book-1"}]
        raise ConnectionError("Supabase indisponível")

    monkeypatch.setattr(books_module, "get_client", lambda: Client())
    monkeypatch.setattr(books_module, "sb_exec", fake_sb_exec)
    monkeypatch.setattr(books_module, "table_ok", lambda *_args: True)
    monkeypatch.setattr(books_module, "read_json", lambda *_args: pytest.fail("Não deve usar JSON local"))

    with app_module.app.test_request_context("/api/books/book-1", method="DELETE"):
        response, status = books_module.delete_book("book-1")

    assert status == 503
    assert "empréstimos" in response.get_json()["error"]
