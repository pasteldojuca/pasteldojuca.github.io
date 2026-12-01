-- Painel do cardápio (mesmo banco D1 dos links do entregador)
CREATE TABLE IF NOT EXISTS itens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chave TEXT NOT NULL UNIQUE,            -- categoria/item em minúsculas, sem acento
  categoria TEXT NOT NULL,
  item TEXT NOT NULL,
  descricao TEXT NOT NULL DEFAULT '',
  preco REAL NOT NULL,
  disponivel TEXT NOT NULL DEFAULT 'SIM', -- SIM, ESGOTADO, FIM DE SEMANA ou dias (sex, sáb, dom)
  pergunta TEXT NOT NULL DEFAULT '',
  ordem INTEGER NOT NULL DEFAULT 0,
  editado INTEGER NOT NULL DEFAULT 0      -- última edição feita pelo painel (ms)
);
CREATE TABLE IF NOT EXISTS adicionais (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  grupo TEXT NOT NULL,                   -- pastel | lanche
  nome TEXT NOT NULL,
  preco REAL NOT NULL,
  disponivel INTEGER NOT NULL DEFAULT 1,
  ordem INTEGER NOT NULL DEFAULT 0,
  editado INTEGER NOT NULL DEFAULT 0,
  UNIQUE (grupo, nome)
);
CREATE TABLE IF NOT EXISTS ajustes (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessoes (hash TEXT PRIMARY KEY, criado INTEGER NOT NULL, expira INTEGER NOT NULL, visto INTEGER NOT NULL, quem TEXT);
CREATE TABLE IF NOT EXISTS tentativas (chave TEXT PRIMARY KEY, falhas INTEGER NOT NULL, ate INTEGER NOT NULL, ultimo INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS planilha (chave TEXT PRIMARY KEY, hash TEXT NOT NULL);  -- última versão vista de cada linha da planilha
CREATE TABLE IF NOT EXISTS historico (id INTEGER PRIMARY KEY AUTOINCREMENT, quando INTEGER NOT NULL, quem TEXT, acao TEXT NOT NULL, detalhe TEXT);
CREATE INDEX IF NOT EXISTS historico_quando ON historico (quando);
CREATE INDEX IF NOT EXISTS sessoes_expira ON sessoes (expira);
