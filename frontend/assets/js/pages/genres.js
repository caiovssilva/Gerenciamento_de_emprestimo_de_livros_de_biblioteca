/**
 * pages/genres.js  —  Gerenciamento de Gêneros de Livro
 */

let _selectedGenreId = null;
let _genreDetailBooks = [];
let _genreDetailLoans = [];

function renderGenres() {
  const genres = Store.genres();
  const wrap   = Utils.el("genres-grid");
  if (!wrap) return;

  if (!genres.length) {
    wrap.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><i class="ti ti-books"></i><p>Nenhum gênero cadastrado.</p></div>`;
    return;
  }

  wrap.innerHTML = genres.map(g => {
    const total = (g.total_livros||0);
    const ico   = g.icone||"ti-book";
    const cor   = g.cor||"#6366f1";
    return `<div class="genre-card" data-genre-id="${g.id}" tabindex="0" role="button" aria-label="Ver livros do gênero ${g.nome}" style="border-top:3px solid ${cor};">
      <div class="genre-icon" style="background:${cor}22;color:${cor};">
        <i class="ti ${ico}"></i>
      </div>
      <div class="genre-info">
        <div class="genre-name">${g.nome}</div>
        <div class="genre-count">${total} livro(s)</div>
      </div>
      <div class="genre-actions">
        <button class="btn btn-sm" type="button" title="Ver livros e exemplares" aria-label="Ver livros do gênero ${g.nome}" onclick="event.stopPropagation();openGenreDetails('${g.id}')"><i class="ti ti-books"></i></button>
        <button class="btn btn-sm" title="Editar"  onclick="editGenre('${g.id}')"><i class="ti ti-edit"></i></button>
        <button class="btn btn-sm btn-danger" title="Excluir" onclick="deleteGenre('${g.id}')"><i class="ti ti-trash"></i></button>
      </div>
    </div>`;
  }).join("");

  wrap.onclick = event => {
    if (event.target.closest("button")) return;
    const card = event.target.closest("[data-genre-id]");
    if (card) openGenreDetails(card.dataset.genreId);
  };
  wrap.onkeydown = event => {
    if (!["Enter", " "].includes(event.key) || event.target.closest("button")) return;
    const card = event.target.closest("[data-genre-id]");
    if (!card) return;
    event.preventDefault();
    openGenreDetails(card.dataset.genreId);
  };
}

function closeGenreDetails() {
  _selectedGenreId = null;
  _genreDetailBooks = [];
  _genreDetailLoans = [];
  Utils.el("genre-detail").hidden = true;
  Utils.el("genres-grid").hidden = false;
}

async function openGenreDetails(genreId) {
  const genre = Store.genreById(genreId);
  if (!genre) return;

  _selectedGenreId = genreId;
  _genreDetailBooks = Store.books().filter(book => String(book.genero_id) === String(genreId));
  _genreDetailLoans = Store.loans().filter(loan => !loan.devolvido_em);
  Utils.el("genres-grid").hidden = true;
  Utils.el("genre-detail").hidden = false;
  renderGenreDetails();

  try {
    const [books, loans] = await Promise.all([
      API.books.list("", genreId),
      API.loans.list("active"),
    ]);
    if (_selectedGenreId !== genreId) return;
    _genreDetailBooks = books;
    _genreDetailLoans = loans;
    renderGenreDetails();
  } catch (error) {
    if (_selectedGenreId !== genreId) return;
    Utils.el("genre-detail-status").textContent = `Não foi possível atualizar os exemplares: ${error.message}`;
  }
}

function renderGenreDetails() {
  const genre = Store.genreById(_selectedGenreId);
  if (!genre) return;

  const title = Utils.el("genre-detail-title");
  const status = Utils.el("genre-detail-status");
  const container = Utils.el("genre-detail-books");
  title.textContent = `Livros — ${genre.nome}`;
  status.textContent = `${_genreDetailBooks.length} livro(s) neste gênero.`;

  if (!_genreDetailBooks.length) {
    container.innerHTML = `<div class="genre-empty-state">Nenhum livro cadastrado neste gênero.</div>`;
    return;
  }

  const students = new Map(Store.students().map(student => [String(student.id), student]));
  const canDelete = !isLibrarian();
  const booksWithCovers = [];
  container.innerHTML = _genreDetailBooks.map(book => {
    const bookTitle = book.titulo || book.title || "Livro sem título";
    const hasCover = Boolean(Utils.bookCoverUrl(book) || Utils.bookCoverSearchUrl(book));
    if (hasCover) booksWithCovers.push(book);
    const exemplars = Array.isArray(book.exemplares_meta) && book.exemplares_meta.length
      ? book.exemplares_meta
      : Array.from({ length: Number(book.exemplares || book.copies || 1) }, (_, index) => ({
          code: String(index + 1).padStart(3, "0"),
        }));
    const activeLoans = _genreDetailLoans.filter(loan => String(loan.livro_id) === String(book.id));
    const rows = exemplars.map(exemplar => {
      const code = String(exemplar.code || "");
      const loan = activeLoans.find(item =>
        String(item.exemplar || "").padStart(3, "0") === code.padStart(3, "0")
        || (exemplar.id && String(item.exemplar_id || "").replace(/^EXEMPLAR-/, "") === String(exemplar.id).replace(/^EXEMPLAR-/, ""))
      );
      if (loan) {
        const student = students.get(String(loan.aluno_id));
        const dueDate = loan.data_devolucao_prevista ? ` · devolução ${Utils.fmtDate(loan.data_devolucao_prevista)}` : "";
        return `<div class="exemplar-item unavailable">
          <div><span class="exemplar-code">#${code}</span><span class="badge badge-red">Indisponível</span><span>${_genreEscapeHtml(student?.nome || student?.name || "Emprestado")}${dueDate}</span></div>
          ${canDelete ? `<button class="btn btn-sm btn-danger" type="button" title="Exemplar emprestado não pode ser excluído" aria-label="Exemplar #${code} emprestado" disabled><i class="ti ti-trash"></i></button>` : ""}
        </div>`;
      }
      return `<div class="exemplar-item">
        <div><span class="exemplar-code">#${code}</span><span class="badge badge-green">Disponível</span></div>
        ${canDelete ? `<button class="btn btn-sm btn-danger" type="button" title="${exemplars.length === 1 ? "O último exemplar não pode ser excluído" : `Excluir exemplar #${code}`}" aria-label="Excluir exemplar #${code}" ${exemplars.length === 1 ? "disabled" : `onclick="deleteExemplarFromGenre('${book.id}','${code}')"`}><i class="ti ti-trash"></i></button>` : ""}
      </div>`;
    }).join("");

    return `<article class="genre-detail-book">
      <h3>${_genreEscapeHtml(bookTitle)}</h3>
      <div class="genre-detail-book-content">
        <div class="genre-book-cover">
          <div class="genre-book-cover-placeholder" aria-hidden="true"><i class="ti ti-book-2"></i></div>
          ${hasCover ? `<img alt="Capa de ${_genreEscapeHtml(bookTitle)}" loading="lazy" decoding="async">` : ""}
        </div>
        <div class="genre-detail-book-info">
          <p>${_genreEscapeHtml(book.autor || book.author || "Autor não informado")} · ${exemplars.length} exemplar(es)</p>
          <div class="exemplar-list">${rows}</div>
        </div>
      </div>
    </article>`;
  }).join("");

  container.querySelectorAll(".genre-book-cover img").forEach((image, index) => {
    Utils.loadBookCover(image, booksWithCovers[index]);
  });
}

function _genreEscapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

async function deleteExemplarFromGenre(bookId, exemplarCode) {
  const book = _genreDetailBooks.find(item => item.id === bookId) || Store.bookById(bookId);
  if (!book) return;
  const confirmed = await Utils.confirmDialog(
    `Excluir permanentemente o exemplar #${exemplarCode} de "${book.titulo || book.title}"? O QR desse exemplar deixará de funcionar. O histórico de empréstimos já concluídos será mantido.`,
    {
      title: "Excluir exemplar",
      confirmText: "Excluir exemplar",
      danger: true,
    },
  );
  if (!confirmed) return;

  try {
    const updatedBook = await API.books.deleteExemplar(bookId, exemplarCode);
    const books = Store.books();
    Store.setBooks(books.some(item => item.id === bookId)
      ? books.map(item => item.id === bookId ? updatedBook : item)
      : [...books, updatedBook]);
    _genreDetailBooks = _genreDetailBooks.map(item => item.id === bookId ? updatedBook : item);
    renderGenreDetails();
    renderBooks();
    Utils.toast(`Exemplar #${exemplarCode} excluído permanentemente do acervo.`, "success");
  } catch (error) {
    Utils.toast(error.message || "Não foi possível excluir o exemplar.", "error");
  }
}

function openAddGenre() {
  Utils.el("genre-edit-id").value = "";
  Utils.el("modal-genre-title").textContent = "Novo gênero";
  Utils.el("genre-name").value  = "";
  Utils.el("genre-icon").value  = "ti-book";
  Utils.el("genre-color").value = "#6366f1";
  Utils.openModal("modal-genre");
}

function editGenre(id) {
  const g = Store.genreById(id);
  if (!g) return;
  Utils.el("genre-edit-id").value           = id;
  Utils.el("modal-genre-title").textContent = "Editar gênero";
  Utils.el("genre-name").value  = g.nome||"";
  Utils.el("genre-icon").value  = g.icone||"ti-book";
  Utils.el("genre-color").value = g.cor||"#6366f1";
  Utils.openModal("modal-genre");
}

async function saveGenre() {
  const nome  = Utils.el("genre-name").value.trim();
  const icone = Utils.el("genre-icon").value.trim()||"ti-book";
  const cor   = Utils.el("genre-color").value||"#6366f1";
  const editId = Utils.el("genre-edit-id").value;

  if (!nome) { Utils.toast("Informe o nome do gênero.","error"); return; }

  try {
    const payload = { nome, icone, cor };
    if (editId) {
      await API.genres.update(editId, payload);
      Utils.toast("Gênero atualizado!","success");
    } else {
      await API.genres.create(payload);
      Utils.toast("Gênero criado!","success");
    }
    Utils.closeModal("modal-genre");
    await syncGenres();
  } catch(e) { Utils.toast("Erro: "+e.message,"error"); }
}

async function deleteGenre(id) {
  if (!await Utils.confirmDialog("Excluir este gênero? Os livros vinculados ficarão sem gênero.", {
    title: "Excluir gênero",
    confirmText: "Excluir gênero",
    danger: true,
  })) return;
  try {
    await API.genres.delete(id);
    Utils.toast("Gênero excluído.","info");
    await syncGenres();
    await syncData();
  } catch(e) { Utils.toast(e.message,"error"); }
}

async function syncGenres({ render = true } = {}) {
  try {
    const genres = await API.genres.list();
    Store.setGenres(genres);
    if (render && Utils.el("page-generos")?.classList.contains("active")) renderGenres();
  } catch(e) {
    if (e.code !== "NETWORK_UNAVAILABLE") console.warn("genres sync:", e.message);
    if (render && Utils.el("page-generos")?.classList.contains("active")) renderGenres();
  }
}