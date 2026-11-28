"""api/books.py — CRUD de livros com fallback JSON local."""
import json
import base64
import logging
import os
import re
import time
import unicodedata
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from html.parser import HTMLParser
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

from openai import OpenAI, OpenAIError
from flask import Blueprint, request, jsonify, Response
from pathlib import Path
from utils import get_client, sb_exec, new_id, today_str
from api._helpers import read_json, write_json, table_ok, has_deleted_at, is_offline_error

books_bp   = Blueprint("books", __name__)
logger = logging.getLogger(__name__)
DATA_DIR   = Path(__file__).resolve().parent.parent / "data"
BOOKS_FILE = DATA_DIR / "livros.json"
GENR_FILE  = DATA_DIR / "generos.json"
LOAN_FILE  = DATA_DIR / "emprestimos.json"
_ISBN_CACHE: OrderedDict[str, dict] = OrderedDict()
_ISBN_CACHE_TIMESTAMPS: dict[str, float] = {}
_ISBN_CACHE_TTL_SECONDS = 15 * 60
_ISBN_CACHE_MAX_SIZE = 128
_COVER_CACHE: OrderedDict[str, str] = OrderedDict()
_COVER_CACHE_TIMESTAMPS: dict[str, float] = {}
_COVER_CACHE_TTL_SECONDS = 24 * 60 * 60
_COVER_CACHE_MAX_SIZE = 256
_COVER_IMAGE_CACHE: OrderedDict[str, tuple[bytes, str] | None] = OrderedDict()
_COVER_IMAGE_CACHE_TIMESTAMPS: dict[str, float] = {}
_COVER_MISSING_TTL_SECONDS = 5 * 60
_PROVIDER_TIMEOUT_SECONDS = 6
_PROVIDER_ATTEMPTS = 2
_PROVIDER_RETRY_DELAY_SECONDS = 0.2
_GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions"
_GROQ_BASE_URL = "https://api.groq.com/openai/v1"
_GROQ_DEFAULT_MODEL = "allam-2-7b"
_GROQ_DEFAULT_VISION_MODEL = "qwen/qwen3.8-27b"
_VISION_FRAME_MAX_BYTES = 2 * 1024 * 1024


def _normalize_isbn(value: str) -> str:
    return re.sub(r"[^0-9Xx]", "", str(value or "")).upper()


def _validate_isbn(normalized: str) -> None:
    if len(normalized) == 10:
        if not re.fullmatch(r"[0-9]{9}[0-9X]", normalized):
            raise ValueError("Informe um ISBN-10 válido.")
        total = sum((10 - index) * (10 if digit == "X" else int(digit))
                    for index, digit in enumerate(normalized))
        if total % 11 != 0:
            raise ValueError("Informe um ISBN-10 válido.")
        return

    if len(normalized) == 13 and normalized.isdigit():
        total = sum(int(digit) * (1 if index % 2 == 0 else 3)
                    for index, digit in enumerate(normalized))
        if total % 10 == 0:
            return

    raise ValueError("Informe um ISBN-10 ou ISBN-13 válido.")


class _ProviderError(RuntimeError):
    def __init__(self, source: str, message: str):
        super().__init__(message)
        self.source = source


def _describe_groq_error(exc: Exception, *, source: str, key_name: str, model_name: str) -> str:
    status_code = getattr(exc, "status_code", None)
    response = getattr(exc, "response", None)
    if response is not None and status_code is None:
        status_code = getattr(response, "status_code", None)
    if status_code is None:
        match = re.search(r"(401|403|404|429)", str(exc) or "")
        if match:
            status_code = int(match.group(1))

    text = str(exc).lower()
    if status_code in (401, 403) or "unauthorized" in text or "forbidden" in text:
        return f"{source} não autorizada. Verifique {key_name}."
    if status_code == 404 or "model_not_found" in text or "not found" in text:
        return f"Modelo {source} indisponível. Configure {model_name}."
    if status_code == 429 or "rate limit" in text:
        return f"{source} excedeu o limite de chamadas. Tente novamente em instantes."
    if "timeout" in text or "timed out" in text or "network" in text or "connection" in text:
        return f"Não foi possível acessar {source} agora. Verifique a conexão e tente novamente."
    return f"Não foi possível analisar o frame agora."


def _open_provider(request_obj: Request, source: str):
    for attempt in range(_PROVIDER_ATTEMPTS):
        try:
            return urlopen(request_obj, timeout=_PROVIDER_TIMEOUT_SECONDS)
        except HTTPError as exc:
            retryable = exc.code in {408, 429, 500, 502, 503, 504}
            if retryable and attempt + 1 < _PROVIDER_ATTEMPTS:
                time.sleep(_PROVIDER_RETRY_DELAY_SECONDS)
                continue
            if exc.code == 404:
                raise LookupError("Livro não encontrado para este ISBN.") from exc
            raise _ProviderError(source, f"A fonte {source} respondeu HTTP {exc.code}.") from exc
        except (URLError, TimeoutError) as exc:
            if attempt + 1 < _PROVIDER_ATTEMPTS:
                time.sleep(_PROVIDER_RETRY_DELAY_SECONDS)
                continue
            raise _ProviderError(source, f"Não foi possível consultar {source} agora.") from exc


def _google_books_lookup(isbn: str) -> dict:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)

    api_key = os.getenv("GOOGLE_BOOKS_API_KEY", "").strip()
    url = "https://www.googleapis.com/books/v1/volumes?q=isbn:" + normalized
    if api_key:
        url += "&key=" + api_key
    request_obj = Request(url, headers={"Accept": "application/json"})
    try:
        with _open_provider(request_obj, "Google Books") as response:
            data = json.load(response)
    except (ValueError, TypeError) as exc:
        raise _ProviderError("Google Books", "A Google Books retornou uma resposta inválida.") from exc

    item = (data.get("items") or [None])[0]
    if not item:
        raise LookupError("Livro não encontrado para este ISBN.")

    info = item.get("volumeInfo") or {}
    identifiers = info.get("industryIdentifiers") or []
    found_isbn = normalized
    for identifier in identifiers:
        if identifier.get("type") == "ISBN_13":
            found_isbn = _normalize_isbn(identifier.get("identifier"))
            break
    else:
        for identifier in identifiers:
            if identifier.get("type") == "ISBN_10":
                found_isbn = _normalize_isbn(identifier.get("identifier"))
                break

    result = {
        "isbn": found_isbn,
        "titulo": str(info.get("title") or "").strip(),
        "autor": ", ".join(str(author).strip() for author in (info.get("authors") or []) if str(author).strip()),
        "categorias": [str(category).strip() for category in (info.get("categories") or []) if str(category).strip()],
    }
    if not any((result["titulo"], result["autor"], result["categorias"])):
        raise LookupError("Livro não encontrado para este ISBN.")
    return result


def _groq_lookup(isbn: str) -> dict:
    """Obtém uma sugestão inicial do Groq; as outras fontes fazem a confirmação."""
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    api_key = (
        os.getenv("GROQ_API_KEY")
        or os.getenv("API_GROQ")
        or os.getenv("GROQ_API")
        or ""
    ).strip()
    if not api_key:
        raise LookupError("Groq não configurado.")

    model = os.getenv("GROQ_MODEL", _GROQ_DEFAULT_MODEL).strip() or _GROQ_DEFAULT_MODEL
    payload = {
        "model": model,
        "temperature": 0,
        "max_tokens": 300,
        "messages": [
            {
                "role": "system",
                "content": (
                    "Você é um extrator de metadados bibliográficos. Responda somente JSON com "
                    "isbn, titulo, autor e categorias. Não invente dados: use string vazia ou "
                    "lista vazia quando não souber. O ISBN informado é a única identidade aceita."
                ),
            },
            {
                "role": "user",
                "content": f"ISBN: {normalized}. Retorne os metadados conhecidos deste livro.",
            },
        ],
    }
    try:
        client = OpenAI(
            api_key=api_key,
            base_url=_GROQ_BASE_URL,
            timeout=_PROVIDER_TIMEOUT_SECONDS,
            max_retries=0,
        )
        response = client.chat.completions.create(**payload)
        content = response.choices[0].message.content
    except (OpenAIError, OSError) as exc:
        raise _ProviderError("Groq", _describe_groq_error(exc, source="Groq", key_name="GROQ_API_KEY", model_name="GROQ_MODEL")) from exc
    try:
        result = json.loads(content)
    except (KeyError, IndexError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise _ProviderError("Groq", "O Groq retornou uma resposta inválida.") from exc

    result = {
        "isbn": normalized,
        "titulo": str(result.get("titulo") or "").strip(),
        "autor": str(result.get("autor") or "").strip(),
        "categorias": [str(item).strip() for item in (result.get("categorias") or []) if str(item).strip()],
    }
    if not any((result["titulo"], result["autor"], result["categorias"])):
        raise LookupError("Groq não encontrou dados para este ISBN.")
    return result


def _vision_isbn_from_image(image_data: str, provider: str) -> dict:
    """Extrai e valida um ISBN de um frame temporário usando um provedor de visão."""
    provider = str(provider or "").strip().lower()
    if provider not in {"groq", "openai"}:
        raise ValueError("Provedor de visão inválido. Escolha Groq ou OpenAI.")
    if not isinstance(image_data, str) or not image_data.startswith("data:image/") or "," not in image_data:
        raise ValueError("Frame de imagem inválido.")

    header, encoded = image_data.split(",", 1)
    try:
        image_bytes = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError) as exc:
        raise ValueError("Frame de imagem inválido.") from exc
    if not image_bytes or len(image_bytes) > _VISION_FRAME_MAX_BYTES:
        raise ValueError("Frame de imagem inválido.")

    if provider == "groq":
        source = "Groq Vision"
        key_name = "GROQ_API_KEY"
        model_name = "GROQ_VISION_MODEL"
        api_key = (
            os.getenv("GROQ_API_KEY")
            or os.getenv("API_GROQ")
            or os.getenv("GROQ_API")
            or ""
        ).strip()
        model = (os.getenv(model_name) or _GROQ_DEFAULT_VISION_MODEL).strip()
        client_options = {"base_url": _GROQ_BASE_URL}
    else:
        source = "OpenAI Vision"
        key_name = "OPENAI_API_KEY"
        model_name = "OPENAI_VISION_MODEL"
        api_key = os.getenv(key_name, "").strip()
        model = os.getenv(model_name, "gpt-4o-mini").strip() or "gpt-4o-mini"
        client_options = {}
    if not api_key:
        raise LookupError(f"{source} não configurado. Defina {key_name} no backend.")
    payload = {
        "model": model,
        "temperature": 0,
        "max_tokens": 80,
        "response_format": {"type": "json_object"},
        "messages": [{
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": (
                        "Analise esta imagem procurando somente um ISBN impresso. "
                        "Nao invente numeros. Responda somente JSON no formato "
                        '{"encontrado":true,"isbn":"978..."} ou '
                        '{"encontrado":false,"isbn":""}. O ISBN pode conter hifens ou espacos.'
                    ),
                },
                {"type": "image_url", "image_url": {"url": image_data}},
            ],
        }],
    }
    try:
        client = OpenAI(
            api_key=api_key,
            **client_options,
            timeout=_PROVIDER_TIMEOUT_SECONDS,
            max_retries=0,
        )
        response = client.chat.completions.create(**payload)
        content = response.choices[0].message.content or "{}"
    except (OpenAIError, OSError) as exc:
        raise _ProviderError(source, _describe_groq_error(exc, source=source, key_name=key_name, model_name=model_name)) from exc

    try:
        parsed = json.loads(content)
    except (TypeError, ValueError, json.JSONDecodeError) as exc:
        raise _ProviderError(source, f"{source} retornou uma resposta inválida.") from exc

    isbn = _normalize_isbn(parsed.get("isbn", "")) if parsed.get("encontrado") else ""
    if not isbn:
        return {"encontrado": False, "isbn": ""}
    try:
        _validate_isbn(isbn)
    except ValueError:
        return {"encontrado": False, "isbn": ""}
    return {"encontrado": True, "isbn": isbn}


def _groq_isbn_from_image(image_data: str) -> dict:
    return _vision_isbn_from_image(image_data, "groq")


def _openai_isbn_from_image(image_data: str) -> dict:
    return _vision_isbn_from_image(image_data, "openai")


class _IsbnSearchParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.title = ""
        self.authors = ""
        self._in_title = False
        self._in_authors = False
        self._capture_authors = False

    def handle_starttag(self, tag, attrs):
        if tag == "title":
            self._in_title = True
        if tag == "p":
            self._capture_authors = False

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        if tag == "p":
            self._in_authors = False
            self._capture_authors = False

    def handle_data(self, data):
        text = " ".join(data.split())
        if self._in_title:
            self.title += text
        if self._capture_authors:
            self.authors += text
        label = text.split(":", 1)[0].strip().lower()
        if label in {"author", "authors"}:
            self._capture_authors = True
            self._in_authors = True
            self.authors += text.split(":", 1)[1].strip()


class _GoogleBooksPageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.title = ""
        self.description = ""
        self.cover_url = ""
        self.metadata = {}
        self._row = None
        self._capture = None

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "meta":
            name = (attributes.get("name") or "").lower()
            property_name = (attributes.get("property") or "").lower()
            if name == "title":
                self.title = attributes.get("content", "")
            elif name == "description":
                self.description = attributes.get("content", "")
            elif property_name == "og:image" or name == "image":
                self.cover_url = attributes.get("content", "")
        elif tag == "tr" and "metadata_row" in (attributes.get("class") or "").split():
            self._row = {"label": "", "value": ""}
        elif tag == "td" and self._row is not None:
            classes = (attributes.get("class") or "").split()
            if "metadata_label" in classes:
                self._capture = "label"
            elif "metadata_value" in classes:
                self._capture = "value"

    def handle_endtag(self, tag):
        if tag == "td":
            self._capture = None
        elif tag == "tr" and self._row is not None:
            label = self._row["label"].strip().lower()
            value = self._row["value"].strip()
            if label and value:
                self.metadata[label] = value
            self._row = None

    def handle_data(self, data):
        if self._row is not None and self._capture:
            self._row[self._capture] += data


def _google_books_page_lookup(isbn: str) -> dict:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    request_obj = Request(
        f"https://books.google.com/books?vid=ISBN{normalized}&hl=pt-BR",
        headers={"Accept": "text/html", "User-Agent": "Mozilla/5.0"},
    )
    try:
        with _open_provider(request_obj, "Google Books") as response:
            parser = _GoogleBooksPageParser()
            parser.feed(response.read().decode("utf-8", errors="replace"))
    except (ValueError, TypeError, UnicodeError) as exc:
        raise _ProviderError("Google Books", "A página do Google Books retornou uma resposta inválida.") from exc

    title = parser.metadata.get("título") or parser.metadata.get("title") or parser.title
    title = re.sub(r"\s+-\s+Google Books$", "", title, flags=re.IGNORECASE).strip()
    author = parser.metadata.get("autor") or parser.metadata.get("author") or ""
    categories = parser.metadata.get("assunto") or parser.metadata.get("subject") or ""
    if not title and not author and not categories:
        raise LookupError("Livro não encontrado para este ISBN.")
    return {
        "isbn": normalized,
        "titulo": title,
        "autor": author,
        "categorias": [item.strip() for item in re.split(r"[,;]", categories) if item.strip()],
    }


def _google_books_cover_lookup(isbn: str) -> str:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    cached = _COVER_CACHE.get(normalized)
    cached_at = _COVER_CACHE_TIMESTAMPS.get(normalized, 0)
    if cached and time.monotonic() - cached_at < _COVER_CACHE_TTL_SECONDS:
        _COVER_CACHE.move_to_end(normalized)
        return cached
    if cached:
        _COVER_CACHE.pop(normalized, None)
        _COVER_CACHE_TIMESTAMPS.pop(normalized, None)

    request_obj = Request(
        f"https://books.google.com/books?vid=ISBN{normalized}&hl=pt-BR",
        headers={"Accept": "text/html", "User-Agent": "Mozilla/5.0"},
    )
    try:
        with _open_provider(request_obj, "Google Books") as response:
            parser = _GoogleBooksPageParser()
            parser.feed(response.read().decode("utf-8", errors="replace"))
    except (ValueError, TypeError, UnicodeError) as exc:
        raise _ProviderError("Google Books", "A página do Google Books retornou uma resposta inválida.") from exc

    cover_url = parser.cover_url.strip()
    parsed_url = urlsplit(cover_url)
    if (
        parsed_url.scheme != "https"
        or parsed_url.hostname != "books.google.com"
        or not parsed_url.path.startswith("/books/content")
        or parsed_url.username
        or parsed_url.password
    ):
        raise LookupError("Capa não encontrada para este ISBN.")

    _COVER_CACHE[normalized] = cover_url
    _COVER_CACHE_TIMESTAMPS[normalized] = time.monotonic()
    _COVER_CACHE.move_to_end(normalized)
    while len(_COVER_CACHE) > _COVER_CACHE_MAX_SIZE:
        expired_isbn, _ = _COVER_CACHE.popitem(last=False)
        _COVER_CACHE_TIMESTAMPS.pop(expired_isbn, None)
    return cover_url


def _google_books_cover_lookup_by_title(title: str, author: str = "") -> str:
    clean_title = str(title or "").strip()[:200]
    clean_author = str(author or "").strip()[:120]
    if not clean_title:
        raise LookupError("Capa não encontrada para este livro.")

    query = f'intitle:"{clean_title}"'
    if clean_author:
        query += f' inauthor:"{clean_author}"'
    url = "https://www.googleapis.com/books/v1/volumes?" + urlencode({
        "q": query,
        "maxResults": "1",
    })
    request_obj = Request(url, headers={"Accept": "application/json"})
    try:
        with _open_provider(request_obj, "Google Books") as response:
            data = json.load(response)
    except (ValueError, TypeError) as exc:
        raise _ProviderError("Google Books", "A Google Books retornou uma resposta inválida.") from exc

    items = data.get("items") or []
    info = items[0].get("volumeInfo") or {} if items else {}
    image_links = info.get("imageLinks") or {}
    cover_url = str(image_links.get("thumbnail") or image_links.get("smallThumbnail") or "").strip()
    parsed_url = urlsplit(cover_url)
    host = (parsed_url.hostname or "").lower()
    if (
        parsed_url.scheme not in {"http", "https"}
        or not (host == "books.google.com" or host.endswith(".googleusercontent.com"))
        or parsed_url.username
        or parsed_url.password
    ):
        raise LookupError("Capa não encontrada para este livro.")

    return parsed_url._replace(scheme="https").geturl()


def _openlibrary_cover_lookup_by_title(title: str, author: str = "") -> str:
    params = {
        "title": str(title or "").strip()[:200],
        "limit": "1",
        "fields": "cover_i",
    }
    clean_author = str(author or "").strip()[:120]
    if clean_author:
        params["author"] = clean_author
    request_obj = Request(
        "https://openlibrary.org/search.json?" + urlencode(params),
        headers={"Accept": "application/json"},
    )
    try:
        with _open_provider(request_obj, "Open Library") as response:
            data = json.load(response)
    except (ValueError, TypeError) as exc:
        raise _ProviderError("Open Library", "A Open Library retornou uma resposta inválida.") from exc

    documents = data.get("docs") or []
    cover_id = documents[0].get("cover_i") if documents else None
    if not isinstance(cover_id, int) or cover_id <= 0:
        raise LookupError("Capa não encontrada para este livro.")
    return f"https://covers.openlibrary.org/b/id/{cover_id}-L.jpg?default=false"


def _download_book_cover(url: str, source: str) -> tuple[bytes, str]:
    request_obj = Request(
        url,
        headers={"Accept": "image/avif,image/webp,image/png,image/jpeg", "User-Agent": "Biblioteca/1.0"},
    )
    with _open_provider(request_obj, source) as response:
        final_url = urlsplit(response.geturl())
        final_host = (final_url.hostname or "").lower()
        allowed_host = (
            final_host == "covers.openlibrary.org"
            or final_host == "books.google.com"
            or final_host.endswith(".googleusercontent.com")
            or final_host.endswith(".us.archive.org")
        )
        if final_url.scheme != "https" or not allowed_host:
            raise _ProviderError(source, "A fonte retornou um endereço de imagem inválido.")

        content_type = response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if not content_type.startswith("image/"):
            raise LookupError("Capa não encontrada para este ISBN.")
        image_data = response.read(5 * 1024 * 1024 + 1)
        if not image_data or len(image_data) > 5 * 1024 * 1024:
            raise _ProviderError(source, "A imagem da capa é inválida ou muito grande.")
        return image_data, content_type


def _book_cover_image(isbn: str) -> tuple[bytes, str] | None:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    cached_at = _COVER_IMAGE_CACHE_TIMESTAMPS.get(normalized, 0)
    cached_ttl = (
        _COVER_MISSING_TTL_SECONDS
        if _COVER_IMAGE_CACHE.get(normalized) is None
        else _COVER_CACHE_TTL_SECONDS
    )
    if normalized in _COVER_IMAGE_CACHE and time.monotonic() - cached_at < cached_ttl:
        _COVER_IMAGE_CACHE.move_to_end(normalized)
        return _COVER_IMAGE_CACHE[normalized]

    image = None
    sources = []
    try:
        sources.append((_google_books_cover_lookup(normalized), "Google Books"))
    except LookupError:
        pass
    except _ProviderError as exc:
        logger.warning("Não foi possível localizar capa no Google Books: %s", exc)

    sources.append((f"https://covers.openlibrary.org/b/isbn/{normalized}-M.jpg?default=false", "Open Library"))
    for image_url, source in sources:
        try:
            image = _download_book_cover(image_url, source)
            break
        except LookupError:
            continue
        except _ProviderError as exc:
            logger.warning("Não foi possível baixar capa em %s: %s", source, exc)

    _COVER_IMAGE_CACHE[normalized] = image
    _COVER_IMAGE_CACHE_TIMESTAMPS[normalized] = time.monotonic()
    _COVER_IMAGE_CACHE.move_to_end(normalized)
    while len(_COVER_IMAGE_CACHE) > _COVER_CACHE_MAX_SIZE:
        expired_isbn, _ = _COVER_IMAGE_CACHE.popitem(last=False)
        _COVER_IMAGE_CACHE_TIMESTAMPS.pop(expired_isbn, None)
    return image


def _isbnsearch_lookup(isbn: str) -> dict:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    url = "https://isbnsearch.org/isbn/" + normalized
    request_obj = Request(url, headers={"Accept": "text/html", "User-Agent": "Mozilla/5.0"})
    try:
        with _open_provider(request_obj, "ISBNsearch") as response:
            parser = _IsbnSearchParser()
            parser.feed(response.read().decode("utf-8", errors="replace"))
    except UnicodeError as exc:
        raise _ProviderError("ISBNsearch", "O ISBNsearch retornou uma resposta inválida.") from exc

    title = re.sub(r"^ISBN\s+\S+\s*-\s*", "", parser.title, flags=re.IGNORECASE).strip()
    authors = re.sub(r"\s*[-|].*$", "", parser.authors).strip()
    if re.search(r"checking your browser|just a moment|enable javascript|cloudflare", title, re.IGNORECASE):
        raise _ProviderError("ISBNsearch", "ISBNsearch retornou uma página de bloqueio.")
    if not title or title.upper().startswith("ISBN "):
        raise LookupError("Livro não encontrado para este ISBN.")

    return {"isbn": normalized, "titulo": title, "autor": authors, "categorias": []}


def _openlibrary_lookup(isbn: str) -> dict:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    url = "https://openlibrary.org/api/books?bibkeys=ISBN:" + normalized + "&jscmd=data&format=json"
    request_obj = Request(url, headers={"Accept": "application/json", "User-Agent": "Biblioteca/1.0"})
    try:
        with _open_provider(request_obj, "Open Library") as response:
            data = json.load(response)
    except (ValueError, TypeError) as exc:
        raise _ProviderError("Open Library", "A Open Library retornou uma resposta inválida.") from exc

    book = data.get("ISBN:" + normalized) or {}
    authors = []
    for author in book.get("authors") or []:
        name = author.get("name") if isinstance(author, dict) else author
        if str(name or "").strip():
            authors.append(str(name).strip())

    categories = []
    for subject in book.get("subjects") or []:
        name = subject.get("name") if isinstance(subject, dict) else subject
        if str(name or "").strip():
            categories.append(str(name).strip())

    author_text = ", ".join(authors)
    title = str(book.get("title") or "").strip()
    if not title and not author_text and not categories:
        raise LookupError("Livro não encontrado para este ISBN.")
    return {"isbn": normalized, "titulo": title, "autor": author_text, "categorias": categories}


def _openlibrary_search_lookup(isbn: str) -> dict:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    url = (
        "https://openlibrary.org/search.json?isbn=" + normalized
        + "&fields=isbn,title,author_name,subject&limit=5"
    )
    request_obj = Request(url, headers={"Accept": "application/json", "User-Agent": "Biblioteca/1.0"})
    try:
        with _open_provider(request_obj, "Open Library Search") as response:
            data = json.load(response)
    except (ValueError, TypeError) as exc:
        raise _ProviderError("Open Library Search", "A busca da Open Library retornou uma resposta inválida.") from exc

    for book in data.get("docs") or []:
        if not isinstance(book, dict):
            continue
        identifiers = book.get("isbn") or []
        if isinstance(identifiers, str):
            identifiers = [identifiers]
        if normalized not in {_normalize_isbn(value) for value in identifiers}:
            continue
        title = str(book.get("title") or "").strip()
        authors = book.get("author_name") or []
        categories = book.get("subject") or []
        if isinstance(authors, str):
            authors = [authors]
        if isinstance(categories, str):
            categories = [categories]
        if title or authors or categories:
            return {
                "isbn": normalized,
                "titulo": title,
                "autor": ", ".join(str(author).strip() for author in authors if str(author).strip()),
                "categorias": [str(category).strip() for category in categories if str(category).strip()],
            }
    raise LookupError("Livro não encontrado para este ISBN.")


def _isbndb_lookup(isbn: str) -> dict:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    api_key = os.getenv("ISBNDB_API_KEY", "").strip()
    if not api_key:
        raise LookupError("ISBNdb não configurado.")

    request_obj = Request(
        "https://api2.isbndb.com/book/" + normalized,
        headers={"Accept": "application/json", "Authorization": api_key},
    )
    try:
        with _open_provider(request_obj, "ISBNdb") as response:
            data = json.load(response)
    except (ValueError, TypeError) as exc:
        raise _ProviderError("ISBNdb", "O ISBNdb retornou uma resposta inválida.") from exc

    book = data.get("book") or {}
    authors = book.get("authors") or []
    categories = book.get("subjects") or []
    if isinstance(authors, str):
        authors = [authors]
    if isinstance(categories, str):
        categories = [categories]
    result = {
        "isbn": normalized,
        "titulo": str(book.get("title") or "").strip(),
        "autor": ", ".join(str(author).strip() for author in authors if str(author).strip()),
        "categorias": [str(category).strip() for category in categories if str(category).strip()],
    }
    if not any((result["titulo"], result["autor"], result["categorias"])):
        raise LookupError("Livro não encontrado para este ISBN.")
    return result


def _match_genre(categories: list[str]) -> tuple[str, str]:
    """Relaciona categorias externas a um gênero existente ou cria um gênero novo."""
    def normalize(value):
        without_accents = unicodedata.normalize("NFKD", str(value or ""))
        without_accents = "".join(char for char in without_accents if not unicodedata.combining(char))
        return re.sub(r"[^a-z0-9]+", " ", without_accents.lower()).strip()
    aliases = {
        "ficcao cientifica": ["science fiction", "sci fi", "scifi"],
        "historia": ["history", "historical"],
        "biografia": ["biography", "autobiography", "memoir"],
        "romance": ["romance", "love story", "romantic fiction"],
        "aventura": ["adventure"],
        "comedia": ["comedy", "humor"],
        "terror suspense": ["horror", "thriller", "suspense"],
        "autoajuda": ["self help", "self improvement"],
        "tecnico didatico": ["textbook", "technical", "educational"],
    }
    category_values = [str(category).strip() for category in categories or [] if str(category).strip()]
    if not category_values:
        return "", ""

    try:
        sb = get_client()
        genres = sb_exec(sb.table("generos").select("id,nome").order("nome"))
    except Exception as error:
        logger.debug("Não foi possível relacionar categorias do ISBN aos gêneros cadastrados: %s", error)
        genres = []

    normalized_categories = [normalize(category) for category in category_values]
    for genre in genres:
        genre_name = str(genre.get("nome") or "").strip()
        normalized_name = normalize(genre_name)
        terms = [normalized_name, *aliases.get(normalized_name, [])]
        if any(category and (term in category or category in term)
               for category in normalized_categories for term in terms):
            return str(genre.get("id") or ""), genre_name

    category_name = next(
        (
            re.sub(r"\s+", " ", str(category)).strip(" -:/")[:80]
            for category in category_values
            if re.sub(r"[^a-z0-9]+", "", normalize(category))
        ),
        "",
    )
    if category_name:
        try:
            genre = {
                "id": new_id(),
                "nome": category_name,
                "icone": "ti-book",
                "cor": "#6366f1",
            }
            rows = sb_exec(sb.table("generos").insert(genre))
            created = rows[0] if rows else genre
            return str(created.get("id") or genre["id"]), str(created.get("nome") or category_name)
        except Exception as error:
            logger.warning("Não foi possível cadastrar automaticamente o gênero %r: %s", category_name, error)
    return "", ""


def _normalize_metadata_text(value: str) -> str:
    without_accents = unicodedata.normalize("NFKD", str(value or ""))
    without_accents = "".join(char for char in without_accents if not unicodedata.combining(char))
    return re.sub(r"\s+", " ", without_accents).strip().casefold()


def _select_metadata_field(results: list[dict], field: str, groq_result: dict | None = None) -> str:
    candidates = []
    for provider_name, result in results:
        value = str(result.get(field) or "").strip()
        if value:
            candidates.append((provider_name, value, _normalize_metadata_text(value)))

    if candidates:
        counts = {}
        for _, _, normalized in candidates:
            counts[normalized] = counts.get(normalized, 0) + 1
        consensus = max(counts.values())
        if consensus >= 2:
            for provider_name, value, normalized in candidates:
                if counts[normalized] == consensus:
                    return value
        return candidates[0][1]

    return str((groq_result or {}).get(field) or "").strip()


def _combine_metadata_categories(results: list[dict], groq_result: dict | None = None) -> list[str]:
    categories = []
    for _, result in results:
        for category in result.get("categorias") or []:
            value = str(category).strip()
            if value and not any(_normalize_metadata_text(value) == _normalize_metadata_text(existing)
                                 for existing in categories):
                categories.append(value)
    if categories:
        return categories
    return [str(category).strip() for category in (groq_result or {}).get("categorias") or [] if str(category).strip()]


def _lookup_isbn(isbn: str, use_groq: bool = False) -> dict:
    normalized = _normalize_isbn(isbn)
    _validate_isbn(normalized)
    cached = _ISBN_CACHE.get(normalized)
    cached_at = _ISBN_CACHE_TIMESTAMPS.get(normalized, 0)
    if cached and time.monotonic() - cached_at < _ISBN_CACHE_TTL_SECONDS:
        _ISBN_CACHE.move_to_end(normalized)
        if not cached.get("genero_id") and cached.get("categorias"):
            cached["genero_id"], cached["genero_nome"] = _match_genre(cached["categorias"])
        return deepcopy(cached)
    if cached:
        _ISBN_CACHE.pop(normalized, None)
        _ISBN_CACHE_TIMESTAMPS.pop(normalized, None)

    providers = (
        ("Google Books", _google_books_lookup),
        ("ISBNsearch", _isbnsearch_lookup),
        ("Open Library", _openlibrary_lookup),
    )
    providers_to_call = (("Groq", _groq_lookup), *providers) if use_groq else providers
    errors = []
    groq_result = None
    unavailable_provider = False
    provider_responded = False

    def call_provider(item):
        provider_name, provider = item
        try:
            return provider_name, provider(normalized), None
        except (LookupError, _ProviderError) as exc:
            return provider_name, None, exc

    # As fontes de confirmação são independentes; consultá-las juntas reduz a latência.
    with ThreadPoolExecutor(max_workers=len(providers_to_call)) as executor:
        responses = list(executor.map(call_provider, providers_to_call))

    bibliographic_results = []
    for provider_name, found, error in responses:
        if error:
            errors.append(error)
            if isinstance(error, LookupError):
                provider_responded = True
            if isinstance(error, _ProviderError):
                unavailable_provider = True
                logger.warning("Consulta de ISBN falhou no provedor %s: %s", error.source, error)
            continue
        provider_responded = True
        try:
            if isinstance(found, dict):
                if provider_name == "Groq":
                    groq_result = deepcopy(found)
                else:
                    bibliographic_results.append((provider_name, found))
        except (AttributeError, TypeError) as exc:
            errors.append(_ProviderError(provider_name, "A fonte retornou dados inválidos."))
            logger.warning("Consulta de ISBN falhou no provedor %s: %s", provider_name, exc)

    has_complete_metadata = any(
        result.get("titulo") and result.get("autor") for _, result in bibliographic_results
    )
    if not has_complete_metadata:
        fallback_providers = [
            ("Google Books Page", _google_books_page_lookup),
            ("Open Library Search", _openlibrary_search_lookup),
        ]
        if os.getenv("ISBNDB_API_KEY", "").strip():
            fallback_providers.append(("ISBNdb", _isbndb_lookup))
        with ThreadPoolExecutor(max_workers=len(fallback_providers)) as executor:
            fallback_responses = list(executor.map(call_provider, fallback_providers))
        for provider_name, found, error in fallback_responses:
            if error:
                errors.append(error)
                if isinstance(error, LookupError):
                    provider_responded = True
                if isinstance(error, _ProviderError):
                    unavailable_provider = True
                    logger.warning("Consulta de ISBN falhou no provedor %s: %s", error.source, error)
                continue
            provider_responded = True
            if isinstance(found, dict):
                bibliographic_results.append((provider_name, found))

    result = None
    if bibliographic_results or groq_result is not None:
        result = {
            "isbn": normalized,
            "titulo": _select_metadata_field(bibliographic_results, "titulo", groq_result),
            "autor": _select_metadata_field(bibliographic_results, "autor", groq_result),
            "categorias": _combine_metadata_categories(bibliographic_results, groq_result),
        }

    if result is not None:
        result["area"] = "Geral"
        result["genero_id"], result["genero_nome"] = _match_genre(result.get("categorias", []))
        if result.get("titulo") and result.get("autor") and result.get("categorias"):
            _ISBN_CACHE[normalized] = deepcopy(result)
            _ISBN_CACHE_TIMESTAMPS[normalized] = time.monotonic()
            _ISBN_CACHE.move_to_end(normalized)
            while len(_ISBN_CACHE) > _ISBN_CACHE_MAX_SIZE:
                expired_isbn, _ = _ISBN_CACHE.popitem(last=False)
                _ISBN_CACHE_TIMESTAMPS.pop(expired_isbn, None)
        return deepcopy(result)
    if unavailable_provider and errors and not provider_responded:
        raise RuntimeError("Não foi possível consultar fontes de ISBN agora.") from errors[-1]
    raise LookupError("Livro não encontrado para este ISBN.")


def _build_exemplar_meta(book_id: str, total: int) -> list[dict]:
    copies = []
    for idx in range(max(1, int(total))):
        code = str(idx + 1).zfill(3)
        exemplar_id = f"{book_id}-EX-{code}-{new_id()}"
        copies.append({
            "id": exemplar_id,
            "code": code,
            "qr_data": f"EXEMPLAR-{exemplar_id}",
        })
    return copies


def _metadata_for_existing_copies(book: dict) -> list[dict]:
    book_id = str(book.get("id", ""))
    total = max(1, int(book.get("exemplares", 1) or 1))
    exemplar_ids = book.get("exemplares_ids") or []
    metadata = [dict(item) for item in (book.get("exemplares_meta") or [])]

    if not metadata:
        for index in range(total):
            default_code = str(index + 1).zfill(3)
            exemplar_id = str(exemplar_ids[index]) if index < len(exemplar_ids) else f"{book_id}-EX-{default_code}-{new_id()}"
            match = re.search(r"-EX-(\d+)-", exemplar_id)
            code = match.group(1) if match else default_code
            qr_data = f"EXEMPLAR-{exemplar_id}" if match else f"EXEMPLAR-{book_id}-EX-{code}-{exemplar_id}"
            metadata.append({"id": exemplar_id, "code": code, "qr_data": qr_data})

    for item in metadata:
        code = str(item.get("code", "")).zfill(3)
        item["code"] = code
        if not item.get("id"):
            item["id"] = f"{book_id}-EX-{code}-{new_id()}"
        if not item.get("qr_data"):
            item["qr_data"] = f"EXEMPLAR-{item['id']}"
    return metadata


@books_bp.route("/", methods=["GET"])
def list_books():
    q     = request.args.get("q", "").strip().lower()
    genre = request.args.get("genre", "").strip()

    try:
        sb = get_client()
        if table_ok(sb, "livros"):
            try:
                books = sb_exec(sb.table("livros").select("*, generos(nome,cor,icone)").order("titulo"))
            except Exception:
                books = sb_exec(sb.table("livros").select("*").order("titulo"))
        else:
            books = read_json(BOOKS_FILE)
    except Exception:
        books = read_json(BOOKS_FILE)

    books = [book for book in books if not book.get("deleted_at")]
    if q:
        books = [b for b in books if q in (b.get("titulo","")).lower() or
                 q in (b.get("autor","")).lower() or q in (b.get("isbn","")).lower()]
    if genre:
        books = [b for b in books if b.get("genero_id") == genre]

    for b in books:
        g = b.pop("generos", None) or {}
        b["genero_nome"] = g.get("nome",""); b["genero_cor"] = g.get("cor",""); b["genero_icone"] = g.get("icone","")
    return jsonify(books)


@books_bp.route("/cover-image/<isbn>", methods=["GET"])
def get_book_cover(isbn):
    try:
        normalized = _normalize_isbn(isbn)
        _validate_isbn(normalized)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    try:
        image = _book_cover_image(normalized)
    except _ProviderError:
        return jsonify({"error": "Não foi possível carregar a capa agora."}), 503
    if image is None:
        return jsonify({"error": "Capa não encontrada para este ISBN."}), 404

    image_data, content_type = image
    response = Response(image_data, mimetype=content_type)
    response.headers["Cache-Control"] = "public, max-age=86400"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@books_bp.route("/cover-image/by-title", methods=["GET"])
def get_book_cover_by_title():
    title = request.args.get("title", "").strip()
    author = request.args.get("author", "").strip()
    if not title or len(title) > 200 or len(author) > 120:
        return jsonify({"error": "Informe um título válido para buscar a capa."}), 400

    image = None
    provider_error = None
    for lookup, source in (
        (_google_books_cover_lookup_by_title, "Google Books"),
        (_openlibrary_cover_lookup_by_title, "Open Library"),
    ):
        try:
            cover_url = lookup(title, author)
            image = _download_book_cover(cover_url, source)
            break
        except LookupError:
            continue
        except _ProviderError as exc:
            provider_error = exc
            logger.warning("Não foi possível obter capa por título em %s: %s", source, exc)

    if image is None:
        if provider_error:
            return jsonify({"error": "Não foi possível carregar a capa agora."}), 503
        return jsonify({"error": "Capa não encontrada para este livro."}), 404

    image_data, content_type = image
    response = Response(image_data, mimetype=content_type)
    response.headers["Cache-Control"] = "public, max-age=86400"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@books_bp.route("/isbn-lookup", methods=["GET"])
def lookup_isbn():
    isbn = request.args.get("isbn", "")
    source = request.args.get("source", "manual").strip().lower()
    try:
        return jsonify(_lookup_isbn(isbn, use_groq=source == "scanner"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except LookupError as exc:
        return jsonify({"error": str(exc)}), 404
    except RuntimeError as exc:
        return jsonify({"error": str(exc)}), 502


@books_bp.route("/isbn-vision", methods=["POST"])
def lookup_isbn_from_image():
    body = request.get_json(silent=True) or {}
    provider = str(body.get("provider") or os.getenv("ISBN_VISION_PROVIDER", "groq")).strip().lower()
    try:
        vision_readers = {
            "groq": _groq_isbn_from_image,
            "openai": _openai_isbn_from_image,
        }
        reader = vision_readers.get(provider)
        if reader is None:
            raise ValueError("Provedor de visão inválido. Escolha Groq ou OpenAI.")
        vision_result = reader(body.get("image", ""))
        if not vision_result["encontrado"]:
            return jsonify(vision_result)
        result = _lookup_isbn(vision_result["isbn"], use_groq=False)
        return jsonify({"encontrado": True, **result})
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except LookupError as exc:
        return jsonify({"error": str(exc)}), 404
    except RuntimeError as exc:
        return jsonify({"error": str(exc)}), 502


@books_bp.route("/<book_id>", methods=["GET"])
def get_book(book_id):
    try:
        sb = get_client()
        query = sb.table("livros").select("*")
        rows = sb_exec(query.eq("id", book_id))
        if not rows:
            rows = sb_exec(sb.table("livros").select("*").eq("isbn", book_id))
        if not rows:
            rows = sb_exec(sb.table("livros").select("*").contains("exemplares_ids", [book_id]))
    except Exception as exc:
        logger.warning("Falha ao consultar livro %s no Supabase: %s", book_id, exc)
        return jsonify({"error": "Não foi possível consultar o livro no banco agora. Tente novamente."}), 503
    rows = [book for book in rows if not book.get("deleted_at")]
    if not rows: return jsonify({"error": "Livro não encontrado"}), 404
    b = rows[0]; g = b.pop("generos", None) or {}
    b["genero_nome"] = g.get("nome",""); b["genero_cor"] = g.get("cor",""); b["genero_icone"] = g.get("icone","")
    return jsonify(b)


@books_bp.route("/", methods=["POST"])
def create_book():
    body = request.get_json(force=True) or {}
    if not body.get("titulo") or not body.get("autor"):
        return jsonify({"error": "titulo e autor são obrigatórios"}), 400
    sb = get_client()
    try: copies = max(1, int(body.get("exemplares", 1)))
    except: copies = 1
    book_id = new_id()
    payload = {"id": book_id, "isbn": body.get("isbn",""), "titulo": body["titulo"].strip(),
               "autor": body["autor"].strip(), "area": body.get("area","Geral"), "exemplares": copies}
    exemplar_meta = _build_exemplar_meta(book_id, copies)
    payload["exemplares_ids"] = [item["id"] for item in exemplar_meta]
    payload["exemplares_meta"] = exemplar_meta
    gid = body.get("genero_id") or None
    if gid:
        try:
            if sb_exec(sb.table("generos").select("id").eq("id", gid)): payload["genero_id"] = gid
        except:
            if any(g.get("id")==gid for g in read_json(GENR_FILE)): payload["genero_id"] = gid

    if table_ok(sb, "livros"):
        try: rows = sb_exec(sb.table("livros").insert(payload))
        except Exception as e:
            if "genero_id" in str(e): payload.pop("genero_id",None); rows = sb_exec(sb.table("livros").insert(payload))
            elif is_offline_error(e): books=read_json(BOOKS_FILE); books.append(payload); write_json(BOOKS_FILE,books); rows=[payload]
            else: raise
    else:
        books=read_json(BOOKS_FILE); books.append(payload); write_json(BOOKS_FILE,books); rows=[payload]

    result = rows[0] if rows else payload
    try:
        import qrcode as ql, base64; from io import BytesIO
        qr = ql.QRCode(version=1, box_size=6, border=2)
        qr.add_data(payload["id"]); qr.make(fit=True)
        img = qr.make_image(fill_color="#1a4f8a", back_color="white")
        buf = BytesIO(); img.save(buf, format="PNG")
        result["qr_code"] = "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    except: result["qr_code"] = None
    return jsonify(result), 201


@books_bp.route("/<book_id>", methods=["PUT"])
def update_book(book_id):
    body = request.get_json(force=True) or {}
    for k in ["id","criado_em","generos","genero_nome","genero_cor","genero_icone"]: body.pop(k,None)
    sb = get_client()
    if table_ok(sb, "livros"):
        try:
            current_rows = sb_exec(sb.table("livros").select("*").eq("id", book_id))
            if not current_rows: return jsonify({"error": "Livro não encontrado"}), 404
            book = current_rows[0]
            if "exemplares" in body:
                try:
                    body = _prepare_copy_count_update(book, body)
                except ValueError as exc:
                    return jsonify({"error": str(exc)}), 409
            rows = sb_exec(sb.table("livros").update(body).eq("id", book_id))
        except Exception as e:
            if "genero_id" in str(e): body.pop("genero_id",None); rows = sb_exec(sb.table("livros").update(body).eq("id", book_id))
            elif is_offline_error(e):
                books=read_json(BOOKS_FILE); rows=[]
                for b in books:
                    if b.get("id")==book_id:
                        if "exemplares" in body:
                            try:
                                body = _prepare_copy_count_update(b, body)
                            except ValueError as exc:
                                return jsonify({"error": str(exc)}), 409
                        b.update(body); rows=[b]; break
                write_json(BOOKS_FILE,books)
            else: raise
        if not rows: return jsonify({"error": "Livro não encontrado"}), 404
        return jsonify(rows[0])
    books=read_json(BOOKS_FILE)
    for b in books:
        if b.get("id")==book_id:
            if "exemplares" in body:
                try:
                    body = _prepare_copy_count_update(b, body)
                except ValueError as exc:
                    return jsonify({"error": str(exc)}), 409
            b.update(body); write_json(BOOKS_FILE,books); return jsonify(b)
    return jsonify({"error": "Livro não encontrado"}), 404


def _prepare_copy_count_update(book: dict, body: dict) -> dict:
    try:
        requested_total = max(1, int(body.get("exemplares", book.get("exemplares", 1))))
    except (TypeError, ValueError):
        requested_total = max(1, int(book.get("exemplares", 1) or 1))

    metadata = _metadata_for_existing_copies(book)
    if requested_total < len(metadata):
        raise ValueError("Reduza a quantidade removendo cada exemplar pelo modal de exemplares para preservar seus QRs.")

    used_codes = {str(item["code"]) for item in metadata}
    next_code = max((int(code) for code in used_codes if code.isdigit()), default=0) + 1
    while len(metadata) < requested_total:
        code = str(next_code).zfill(3)
        next_code += 1
        if code in used_codes:
            continue
        exemplar_id = f"{book['id']}-EX-{code}-{new_id()}"
        metadata.append({"id": exemplar_id, "code": code, "qr_data": f"EXEMPLAR-{exemplar_id}"})
        used_codes.add(code)

    return {
        **body,
        "exemplares": len(metadata),
        "exemplares_meta": metadata,
        "exemplares_ids": [item["id"] for item in metadata],
    }


@books_bp.route("/<book_id>", methods=["DELETE"])
def delete_book(book_id):
    try:
        sb = get_client()
    except Exception as exc:
        logger.warning("Não foi possível iniciar exclusão do livro %s: %s", book_id, exc)
        return jsonify({"error": "Banco de dados indisponível. Não foi possível excluir o livro."}), 503

    if not table_ok(sb, "livros"):
        return jsonify({"error": "Tabela de livros indisponível. Não foi possível excluir o livro."}), 503

    try:
        book_rows = sb_exec(sb.table("livros").select("*").eq("id", book_id))
        if not book_rows:
            return jsonify({"error": "Livro não encontrado."}), 404
        loans = sb_exec(sb.table("emprestimos").select("id", "devolvido_em").eq("livro_id", book_id))
    except Exception as exc:
        logger.warning("Não foi possível verificar livro/empréstimos para exclusão %s: %s", book_id, exc)
        return jsonify({"error": "Não foi possível verificar o livro e seus empréstimos. Tente novamente."}), 503

    ativos = [loan for loan in loans if not loan.get("devolvido_em")]
    if ativos: return jsonify({"error": "Livro possui empréstimos ativos."}), 409

    if has_deleted_at(sb, "livros"):
        try:
            sb_exec(sb.table("livros").update({"deleted_at": today_str()}).eq("id", book_id))
        except Exception as exc:
            logger.warning("Falha ao arquivar livro %s: %s", book_id, exc)
            if is_offline_error(exc):
                return jsonify({"error": "Banco de dados indisponível. Não foi possível excluir o livro."}), 503
            return jsonify({"error": "Não foi possível arquivar o livro."}), 500
        return jsonify({"success": True})

    if loans:
        return jsonify({"error": "Livro possui histórico de empréstimos e não pode ser excluído sem apagar o histórico."}), 409

    try:
        sb_exec(sb.table("livros").delete().eq("id", book_id))
    except Exception as exc:
        logger.warning("Falha ao excluir livro %s: %s", book_id, exc)
        if is_offline_error(exc):
            return jsonify({"error": "Banco de dados indisponível. Não foi possível excluir o livro."}), 503
        return jsonify({"error": "Não foi possível excluir o livro."}), 500
    return jsonify({"success": True})


@books_bp.route("/<book_id>/exemplars/<exemplar_code>", methods=["DELETE"])
def delete_exemplar(book_id, exemplar_code):
    sb = get_client()
    if not table_ok(sb, "livros"):
        return jsonify({"error": "Banco de dados indisponível para excluir o exemplar."}), 503
    try:
        rows = sb_exec(sb.table("livros").select("*").eq("id", book_id))
    except Exception as exc:
        if is_offline_error(exc):
            return jsonify({"error": "Banco de dados indisponível para excluir o exemplar."}), 503
        raise
    book = rows[0] if rows else None
    if book is None:
        return jsonify({"error": "Livro não encontrado."}), 404

    total = max(1, int(book.get("exemplares", 1) or 1))
    exemplar_ids = book.get("exemplares_ids") or []
    metadata = book.get("exemplares_meta") or [
        {
            "id": exemplar_ids[index] if index < len(exemplar_ids) else f"{book_id}-{str(index + 1).zfill(3)}",
            "code": str(index + 1).zfill(3),
            "qr_data": f"EXEMPLAR-{book_id}-EX-{str(index + 1).zfill(3)}-{exemplar_ids[index] if index < len(exemplar_ids) else f'{book_id}-{str(index + 1).zfill(3)}'}",
        }
        for index in range(total)
    ]
    target = next((item for item in metadata if str(item.get("code", "")) == str(exemplar_code)), None)
    if target is None:
        return jsonify({"error": f"Exemplar #{exemplar_code} não encontrado."}), 404
    if len(metadata) <= 1:
        return jsonify({"error": "Não é possível remover o último exemplar. Exclua o livro pelo acervo, se apropriado."}), 409

    try:
        loans = sb_exec(sb.table("emprestimos").select("exemplar", "exemplar_id", "devolvido_em").eq("livro_id", book_id))
    except Exception as exc:
        if is_offline_error(exc):
            return jsonify({"error": "Não foi possível verificar empréstimos ativos; tente novamente."}), 503
        raise
    target_ids = {str(target.get("id", "")), str(target.get("qr_data", "")), f"EXEMPLAR-{target.get('id', '')}"}
    has_active_loan = any(
        not loan.get("devolvido_em")
        and (str(loan.get("exemplar", "")) == str(exemplar_code) or str(loan.get("exemplar_id", "")) in target_ids)
        for loan in loans
    )
    if has_active_loan:
        return jsonify({"error": f"O exemplar #{exemplar_code} está emprestado e não pode ser removido."}), 409

    remaining = [item for item in metadata if str(item.get("code", "")) != str(exemplar_code)]
    payload = {
        "exemplares": len(remaining),
        "exemplares_meta": remaining,
        "exemplares_ids": [item.get("id") for item in remaining if item.get("id")],
    }

    try:
        sb_exec(sb.table("livros").update(payload).eq("id", book_id))
    except Exception as exc:
        if is_offline_error(exc):
            return jsonify({"error": "Não foi possível salvar a exclusão do exemplar; tente novamente."}), 503
        raise
    updated_book = {**book, **payload}
    return jsonify(updated_book)