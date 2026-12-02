"""api/loans.py — Empréstimos e devoluções com fallback JSON local."""
from flask import Blueprint, request, jsonify, session
from pathlib import Path
from utils import get_client, sb_exec, new_id, today_str, add_days, loan_status
from api._helpers import read_json, write_json, table_ok, is_offline_error


def _coerce_days(value, fallback=7):
    try:
        days = int(value)
    except (TypeError, ValueError):
        return max(1, min(365, int(fallback)))
    return max(1, min(365, days))


def _effective_loan_days(body):
    from api.controle import get_self_service_settings

    settings = get_self_service_settings()
    default_days = _coerce_days(settings.get("renewal_days", 7), 7)
    access_scope = session.get("access_scope")

    if access_scope == "staff_admin":
        requested = body.get("dias")
        return default_days if requested is None else _coerce_days(requested, default_days)
    return default_days

loans_bp    = Blueprint("loans", __name__)
DATA_DIR    = Path(__file__).resolve().parent.parent / "data"
LOANS_FILE  = DATA_DIR / "emprestimos.json"
BOOKS_FILE  = DATA_DIR / "livros.json"
ALUNOS_FILE = DATA_DIR / "alunos.json"


def _available_copies(sb, book_id, total, exemplar_ids=None, exemplares_meta=None):
    try:
        rows = sb_exec(sb.table("emprestimos").select("exemplar","exemplar_id").eq("livro_id",book_id).is_("devolvido_em","null"))
    except:
        rows = [l for l in read_json(LOANS_FILE) if l.get("livro_id")==book_id and not l.get("devolvido_em")]

    return _available_copies_from_rows(book_id, total, exemplar_ids, exemplares_meta, rows)


def _available_copies_from_rows(book_id, total, exemplar_ids=None, exemplares_meta=None, rows=None):
    rows = rows or []
    usados_codigos = {str(r.get("exemplar", "")).strip() for r in rows if str(r.get("exemplar", "")).strip()}
    usados_ids = {str(r.get("exemplar_id", "")).strip() for r in rows if str(r.get("exemplar_id", "")).strip()}

    if exemplares_meta:
        return [
            {"code": str(item.get("code") or str(idx + 1).zfill(3)), "id": item.get("id")}
            for idx, item in enumerate(exemplares_meta)
            if str(item.get("id", "")) not in usados_ids
            and str(item.get("code") or str(idx + 1).zfill(3)) not in usados_codigos
        ]

    if exemplar_ids:
        return [
            {"code": str(idx + 1).zfill(3), "id": exemplar_id}
            for idx, exemplar_id in enumerate(exemplar_ids)
            if str(exemplar_id) not in usados_ids and str(idx + 1).zfill(3) not in usados_codigos
        ]

    return [
        {"code": str(i + 1).zfill(3), "id": f"{book_id}-{str(i + 1).zfill(3)}"}
        for i in range(max(1, int(total)))
        if str(i + 1).zfill(3) not in usados_codigos
    ]


def _find_student_by_ref(sb, student_ref):
    if not student_ref:
        return None
    student_ref = str(student_ref).strip()
    if not student_ref:
        return None

    try:
        rows = sb_exec(sb.table("alunos").select("id,carteirinha").eq("id", student_ref))
        if rows:
            return rows[0]
    except Exception:
        rows = []

    try:
        rows = sb_exec(sb.table("alunos").select("id,carteirinha").eq("carteirinha", student_ref))
        if rows:
            return rows[0]
    except Exception:
        rows = []

    local_students = [s for s in read_json(ALUNOS_FILE) if str(s.get("id", "")) == student_ref or str(s.get("carteirinha", "")) == student_ref]
    return local_students[0] if local_students else None


def _matches_loan_exemplar_qr(loan, scanned_qr):
    code = str(scanned_qr or "").strip()
    prefix = "EXEMPLAR-"
    loan_exemplar_id = str(loan.get("exemplar_id", "")).strip()

    def without_prefix(value):
        value = str(value or "").strip()
        return value[len(prefix):] if value.upper().startswith(prefix) else value

    if loan_exemplar_id and without_prefix(code).casefold() == without_prefix(loan_exemplar_id).casefold():
        return True
    if not code.upper().startswith(prefix):
        return False

    rest = code[len(prefix):]
    if "-EX-" not in rest:
        return False
    book_id, tail = rest.split("-EX-", 1)
    exemplar_code = tail.split("-", 1)[0]

    def normalize_code(value):
        value = str(value or "").strip()
        return str(int(value)) if value.isdigit() else value.casefold()

    return (
        book_id.casefold() == str(loan.get("livro_id", "")).strip().casefold()
        and normalize_code(exemplar_code) == normalize_code(loan.get("exemplar"))
    )


@loans_bp.route("/", methods=["GET"])
def list_loans():
    sb     = get_client()
    status = request.args.get("status","")
    try:    loans = sb_exec(sb.table("emprestimos").select("*").order("data_emprestimo",desc=True))
    except: loans = sorted(read_json(LOANS_FILE), key=lambda l: l.get("data_emprestimo",""), reverse=True)
    if status in ("active","overdue","returned"):
        loans = [l for l in loans if loan_status(l)==status]
    return jsonify(loans)


@loans_bp.route("/<loan_id>", methods=["GET"])
def get_loan(loan_id):
    sb = get_client()
    try:    rows = sb_exec(sb.table("emprestimos").select("*").eq("id",loan_id))
    except: rows = [l for l in read_json(LOANS_FILE) if l.get("id")==loan_id]
    if not rows: return jsonify({"error":"Empréstimo não encontrado"}),404
    return jsonify(rows[0])


@loans_bp.route("/", methods=["POST"])
def create_loan():
    return _create_loan_record(request.get_json(force=True) or {})


def _create_loan_record(body, forced_student_id=None, created_by_override=None):
    book_id = body.get("livro_id"); student_id = forced_student_id or body.get("aluno_id")
    days = _effective_loan_days(body)
    if not book_id or not student_id:
        return jsonify({"error":"livro_id e aluno_id são obrigatórios"}),400
    sb = get_client()
    student_qr = str(body.get("student_qr") or "").strip()
    if not student_qr:
        return jsonify({"error":"Leia a carteirinha do aluno antes de registrar o empréstimo."}),400
    scanned_student = _find_student_by_ref(sb, student_qr)
    if not scanned_student:
        return jsonify({"error":"Carteirinha não reconhecida."}),404
    if str(scanned_student.get("id", "")) != str(student_id):
        return jsonify({"error":"A carteirinha lida não corresponde ao aluno selecionado."}),403

    try:    books = sb_exec(sb.table("livros").select("*").eq("id",book_id))
    except: books = [b for b in read_json(BOOKS_FILE) if b.get("id")==book_id]
    if not books: return jsonify({"error":"Livro não encontrado"}),404
    avail = _available_copies(
        sb,
        book_id,
        books[0].get("exemplares", 1),
        books[0].get("exemplares_ids"),
        books[0].get("exemplares_meta"),
    )
    if not avail: return jsonify({"error":"Nenhum exemplar disponível no momento"}),409
    exemplar_escolhido = str(body.get("exemplar","")).strip()
    if exemplar_escolhido:
        match = next((a for a in avail if a["code"] == exemplar_escolhido), None)
        if not match:
            return jsonify({"error": f"Exemplar {exemplar_escolhido} não está disponível"}), 409
        exemplar_info = match
    else:
        exemplar_info = avail[0]
    try:    aluno = sb_exec(sb.table("alunos").select("id").eq("id",student_id))
    except: aluno = [a for a in read_json(ALUNOS_FILE) if a.get("id")==student_id]
    if not aluno: return jsonify({"error":"Aluno não encontrado"}),404
    dt = body.get("data_emprestimo") or today_str()
    exemplar_id_override = body.get("exemplar_id", "").strip()
    payload = {"id":new_id(),"livro_id":book_id,"aluno_id":student_id,"exemplar":exemplar_info["code"],
               "exemplar_id": exemplar_id_override or exemplar_info["id"],
               "data_emprestimo":dt,"data_devolucao_prevista":add_days(dt,days),
               "devolvido_em":None,"observacao":body.get("observacao",""),
               "criado_por":created_by_override if created_by_override is not None else body.get("criado_por","system")}
    try:    rows = sb_exec(sb.table("emprestimos").insert(payload))
    except Exception as e:
        m=str(e).lower()
        if is_offline_error(e): ls=read_json(LOANS_FILE); ls.append(payload); write_json(LOANS_FILE,ls); return jsonify(payload),201
        if "criado_por" in m or "observacao" in m:
            payload.pop("criado_por",None); payload.pop("observacao",None)
            rows=sb_exec(sb.table("emprestimos").insert(payload))
        else: raise
    return jsonify(rows[0] if rows else payload), 201


@loans_bp.route("/<loan_id>/renew", methods=["POST"])
def renew_loan(loan_id, trusted_self_service=False):
    """Renova um empréstimo ativo, estendendo a data de devolução prevista."""
    from api.controle import get_self_service_settings

    body = request.get_json(force=True) or {}
    settings = get_self_service_settings()
    days = settings["renewal_days"]
    if session.get("access_scope") == "staff_admin" and body.get("dias") is not None:
        days = _coerce_days(body.get("dias"), days)
    sb = get_client()
    try:    loans = sb_exec(sb.table("emprestimos").select("*").eq("id",loan_id))
    except: loans = [l for l in read_json(LOANS_FILE) if l.get("id")==loan_id]
    if not loans: return jsonify({"error":"Empréstimo não encontrado"}),404
    loan = loans[0]
    if loan.get("devolvido_em"): return jsonify({"error":"Empréstimo já foi devolvido — não é possível renovar"}),409
    if not trusted_self_service:
        student_qr = str(body.get("student_qr") or "").strip()
        if not student_qr:
            return jsonify({"error":"Leia a carteirinha do aluno para confirmar a renovação."}),400
        student = _find_student_by_ref(sb, student_qr)
        if not student:
            return jsonify({"error":"Carteirinha não reconhecida."}),404
        if str(student.get("id", "")) != str(loan.get("aluno_id", "")):
            return jsonify({"error":"A carteirinha lida não corresponde ao aluno deste empréstimo."}),403

        exemplar_qr = body.get("exemplar_qr")
        if not exemplar_qr:
            return jsonify({"error":"Leia o QR do exemplar emprestado para confirmar a renovação."}),400
        if not _matches_loan_exemplar_qr(loan, exemplar_qr):
            return jsonify({"error":"O QR lido não corresponde ao exemplar deste empréstimo."}),403

    base = loan.get("data_devolucao_prevista") or today_str()
    nova_data = add_days(base, days)
    renov_anterior = int(loan.get("renovacoes", 0) or 0)
    upd = {"data_devolucao_prevista": nova_data, "renovacoes": renov_anterior + 1}

    def renewal_update_query(include_renewal_count=True):
        query = (
            sb.table("emprestimos")
            .update(upd)
            .eq("id", loan_id)
            .is_("devolvido_em", "null")
            .eq("data_devolucao_prevista", base)
        )
        if include_renewal_count and "renovacoes" in upd:
            query = query.eq("renovacoes", renov_anterior)
        return query

    try:    rows = sb_exec(renewal_update_query())
    except Exception as e:
        m=str(e).lower()
        if is_offline_error(e):
            ls=read_json(LOANS_FILE); res=None
            for l in ls:
                if l.get("id")==loan_id: l.update(upd); res=l; break
            write_json(LOANS_FILE,ls); return jsonify(res or {**loan, **upd})
        if "renovacoes" in m:
            upd.pop("renovacoes",None)
            rows = sb_exec(renewal_update_query(include_renewal_count=False))
        else: raise
    if not rows:
        return jsonify({"error":"Empréstimo alterado por outra operação. Atualize os dados e tente novamente."}),409
    return jsonify(rows[0])


@loans_bp.route("/<loan_id>/return", methods=["POST"])
def return_loan(loan_id, trusted_self_service=False):
    body = request.get_json(force=True) or {}
    sb   = get_client()
    try:    loans = sb_exec(sb.table("emprestimos").select("*").eq("id",loan_id))
    except: loans = [l for l in read_json(LOANS_FILE) if l.get("id")==loan_id]
    if not loans: return jsonify({"error":"Empréstimo não encontrado"}),404
    if loans[0].get("devolvido_em"): return jsonify({"error":"Empréstimo já foi devolvido"}),409

    if not trusted_self_service:
        student_qr = str(body.get("student_qr") or "").strip()
        if not student_qr:
            return jsonify({"error":"Leia a carteirinha do aluno para confirmar a devolução."}),400
        student = _find_student_by_ref(sb, student_qr)
        if not student:
            return jsonify({"error":"Carteirinha não reconhecida."}),404
        if str(student.get("id", "")) != str(loans[0].get("aluno_id", "")):
            return jsonify({"error":"A carteirinha lida não corresponde ao aluno deste empréstimo."}),403

        exemplar_qr = body.get("exemplar_qr")
        if not exemplar_qr:
            return jsonify({"error":"Leia o QR do exemplar emprestado para confirmar a devolução."}),400
        if not _matches_loan_exemplar_qr(loans[0], exemplar_qr):
            return jsonify({"error":"O QR lido não corresponde ao exemplar deste empréstimo."}),403

    upd = {"devolvido_em": body.get("devolvido_em") or today_str(), "observacao": body.get("observacao","") or ""}
    def active_return_update_query():
        return (
            sb.table("emprestimos")
            .update(upd)
            .eq("id", loan_id)
            .is_("devolvido_em", "null")
        )

    try:    rows = sb_exec(active_return_update_query())
    except Exception as e:
        m=str(e).lower()
        if is_offline_error(e):
            ls=read_json(LOANS_FILE); res=None
            for l in ls:
                if l.get("id")==loan_id: l.update(upd); res=l; break
            write_json(LOANS_FILE,ls); return jsonify(res or upd)
        if "observacao" in m:
            upd.pop("observacao",None)
            rows = sb_exec(active_return_update_query())
        else: raise
    if not rows:
        return jsonify({"error":"Empréstimo já foi devolvido ou alterado por outra operação."}),409
    return jsonify(rows[0])