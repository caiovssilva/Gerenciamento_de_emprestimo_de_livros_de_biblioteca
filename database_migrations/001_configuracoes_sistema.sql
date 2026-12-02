CREATE TABLE IF NOT EXISTS configuracoes_sistema (
    chave TEXT  PRIMARY KEY,
    valor JSONB NOT NULL
);

ALTER TABLE configuracoes_sistema ENABLE ROW LEVEL SECURITY;
