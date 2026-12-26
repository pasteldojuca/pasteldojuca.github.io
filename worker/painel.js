// Painel do cardápio — pasteldojuca.com.br/painel
// Acesso em duas etapas:
//   1) Cloudflare Access (código por e-mail), quando configurado em "ajustes" (access_team e access_aud);
//   2) senha da loja, com sessão salva no aparelho por 30 dias.
// O cardápio fica no D1 e é sincronizado com a planilha do Google:
//   planilha → painel: a cada 5 min (CSV publicado) e na hora, pelo script da planilha (Apps Script);
//   painel → planilha: pelo script da planilha, quando ele estiver ligado.

import PAGINA, { CSP_PAINEL } from "./painel-html.js";

const SEC = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Robots-Tag": "noindex, nofollow",
};
const CSV_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vQrGinDpFjLx7eIIPvERm4sXKKUO71ooM2VwDlweQsrw1uKOsqGEP8mmF7Tg2EUcl9SVRVo9JM6QRPB/pub?gid=448997387&single=true&output=csv";
const APPS_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,120}\/exec$/;
const COOKIE = "__Host-pj_painel";
const SESSAO_MS = 30 * 24 * 3600 * 1000;
const GRUPOS = ["pastel", "lanche"];
const DIA = 24 * 3600 * 1000;
const FUSO_MS = -3 * 3600 * 1000;           // America/Bahia (sem horário de verão)
const ESPERA_CSV = 15 * 60 * 1000;          // o CSV publicado pode atrasar alguns minutos

export const slug = s => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const limpa = (s, max) => String(s ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const preco = v => { const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/[^\d,.-]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".")); return isFinite(n) ? Math.round(n * 100) / 100 : NaN; };
// WhatsApp brasileiro: 55 + DDD + 8 ou 9 dígitos (celular começa com 9)
const numeroZap = v => {
  let d = String(v ?? "").replace(/\D/g, "");
  if (/^\d{10,11}$/.test(d)) d = "55" + d;
  return /^55[1-9]{2}(9\d{8}|[2-5]\d{7})$/.test(d) ? d : "";
};
const fmtZap = d => d.length === 13 ? `(${d.slice(2, 4)}) ${d.slice(4, 9)}-${d.slice(9)}` : `(${d.slice(2, 4)}) ${d.slice(4, 8)}-${d.slice(8)}`;
const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SEC, ...extra } });
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const deB64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
async function sha(s) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, "0")).join(""); }
function iguais(a, b) { if (typeof a !== "string" || typeof b !== "string") return false; let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }

/* ---------- Disponibilidade ---------- */
const DIAS_AB = { dom: 0, seg: 1, ter: 2, qua: 3, qui: 4, sex: 5, sab: 6 };
export function normDisp(v) {
  const t = limpa(v, 40), s = slug(t);
  if (!s || ["sim", "s", "1", "true", "disponivel"].includes(s)) return "SIM";
  if (["nao", "n", "0", "false", "esgotado", "indisponivel"].includes(s)) return "ESGOTADO";
  if (/fim-?de-?semana|fds/.test(s)) return "FIM DE SEMANA";
  const nomes = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
  const d = [...new Set(s.split("-").map(w => DIAS_AB[w.slice(0, 3)]).filter(x => x !== undefined))];
  if (!d.length) return "SIM";
  if (d.length === 2 && d.includes(6) && d.includes(0)) return "FIM DE SEMANA";
  return [1, 2, 3, 4, 5, 6, 0].filter(x => d.includes(x)).map(x => nomes[x]).join(", ");
}

/* ---------- Ajustes (chave/valor) ---------- */
async function ajustes(env, ...chaves) {
  const r = await env.DB.prepare(`SELECT chave, valor FROM ajustes WHERE chave IN (${chaves.map(() => "?").join(",")})`).bind(...chaves).all();
  return Object.fromEntries(r.results.map(x => [x.chave, x.valor]));
}
const setAjuste = (env, k, v) => env.DB.prepare("INSERT INTO ajustes (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(k, String(v));
async function registrar(env, quem, acao, detalhe, dados) {
  try {
    const r = await env.DB.prepare("INSERT INTO historico (quando, quem, acao, detalhe, dados) VALUES (?, ?, ?, ?, ?)").bind(Date.now(), quem || null, acao, limpa(detalhe, 300), dados ? JSON.stringify(dados).slice(0, 60000) : null).run();
    return r.meta && r.meta.last_row_id;
  } catch (e) { console.error("histórico", e && e.message); return null; }
}

/* ---------- Cloudflare Access (código por e-mail) ---------- */
let certs = { quando: 0, team: "", chaves: {} };
async function chaveAccess(team, kid) {
  if (team !== certs.team || Date.now() - certs.quando > 3600e3 || !certs.chaves[kid]) {
    const r = await fetch(`https://${team}/cdn-cgi/access/certs`, { cf: { cacheTtl: 3600 } });
    if (!r.ok) throw new Error("certs " + r.status);
    const { keys = [] } = await r.json();
    const chaves = {};
    for (const k of keys) if (k.kty === "RSA") chaves[k.kid] = await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    certs = { quando: Date.now(), team, chaves };
  }
  return certs.chaves[kid];
}
async function checaAccess(req, env) {
  const a = await ajustes(env, "access_team", "access_aud");
  if (!a.access_team || !a.access_aud) return { ok: true, ativo: false, email: null };
  let tok = req.headers.get("Cf-Access-Jwt-Assertion");
  if (!tok) { const m = (req.headers.get("Cookie") || "").match(/(?:^|;\s*)CF_Authorization=([^;]+)/); tok = m && m[1]; }
  if (!tok) return { ok: false, ativo: true };
  try {
    const [h, p, s] = tok.split(".");
    const cab = JSON.parse(new TextDecoder().decode(deB64u(h))), dados = JSON.parse(new TextDecoder().decode(deB64u(p)));
    if (cab.alg !== "RS256") return { ok: false, ativo: true };
    const chave = await chaveAccess(a.access_team, cab.kid);
    if (!chave) return { ok: false, ativo: true };
    const valido = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", chave, deB64u(s), new TextEncoder().encode(h + "." + p));
    const aud = Array.isArray(dados.aud) ? dados.aud : [dados.aud];
    const agora = Date.now() / 1000;
    if (!valido || !aud.includes(a.access_aud) || !(dados.exp > agora) || (dados.nbf && dados.nbf > agora + 60) || dados.iss !== `https://${a.access_team}`) return { ok: false, ativo: true };
    return { ok: true, ativo: true, email: limpa(dados.email, 120) || null };
  } catch (e) { console.error("access", e && e.message); return { ok: false, ativo: true }; }
}

/* ---------- Senha da loja ---------- */
export async function hashSenha(senha, salt = crypto.getRandomValues(new Uint8Array(16)), iter = 100000) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(senha), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, k, 256);
  return `pbkdf2:${iter}:${b64u(salt)}:${b64u(bits)}`;
}
async function confereSenha(senha, guardada) {
  const [tipo, iter, salt] = String(guardada || "").split(":");
  if (tipo !== "pbkdf2" || !salt) { await hashSenha(senha); return false; }   // mesmo tempo de resposta
  return iguais(await hashSenha(senha, deB64u(salt), +iter), guardada);
}
function senhaFraca(s) {
  if (typeof s !== "string" || s.length < 10 || s.length > 128) return true;
  const n = s.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
  return n.length < 8 || /^(.)\1+$/.test(n) || /^\d+$/.test(n)
    || /^(senha|password|pastel|pastello|pastellocia|pasteldojuca|pasteldojuca|qwerty|asdfgh|abc|admin|loja|painel)\d*$/.test(n);
}
function ipDe(req) { return req.headers.get("CF-Connecting-IP") || "0"; }
async function bloqueioLogin(env, ip) {
  const agora = Date.now();
  const r = await env.DB.prepare("SELECT chave, falhas, ate, ultimo FROM tentativas WHERE chave IN (?, 'global')").bind("ip:" + ip).all();
  let espera = 0;
  for (const t of r.results) if (t.ate > agora) espera = Math.max(espera, t.ate - agora);
  return espera;
}
async function falhaLogin(env, ip) {
  const agora = Date.now();
  const atual = await env.DB.prepare("SELECT chave, falhas, ultimo FROM tentativas WHERE chave IN (?, 'global')").bind("ip:" + ip).all();
  const mapa = Object.fromEntries(atual.results.map(t => [t.chave, t]));
  const ops = [];
  for (const [chave, limite, max, janela] of [["ip:" + ip, 5, 60, 6 * 3600e3], ["global", 30, 5, 3600e3]]) {
    const t = mapa[chave];
    const falhas = (t && agora - t.ultimo < janela ? t.falhas : 0) + 1;
    // espera crescente: 1, 2, 4… minutos (máx. 60 por aparelho; 5 no geral) — nunca trava a conta de vez
    const ate = falhas >= limite ? agora + Math.min(2 ** (falhas - limite), max) * 60e3 : 0;
    ops.push(env.DB.prepare("INSERT INTO tentativas (chave, falhas, ate, ultimo) VALUES (?, ?, ?, ?) ON CONFLICT(chave) DO UPDATE SET falhas = excluded.falhas, ate = excluded.ate, ultimo = excluded.ultimo").bind(chave, falhas, ate, agora));
  }
  await env.DB.batch(ops);
}

/* ---------- Sessão ---------- */
function lerCookie(req) { const m = (req.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{40,64})`)); return m && m[1]; }
async function sessao(req, env) {
  const tok = lerCookie(req); if (!tok) return null;
  const h = await sha(tok), agora = Date.now();
  const s = await env.DB.prepare("SELECT hash, expira, visto FROM sessoes WHERE hash = ?").bind(h).first();
  if (!s || s.expira < agora) return null;
  if (agora - s.visto > 3600e3) await env.DB.prepare("UPDATE sessoes SET visto = ? WHERE hash = ?").bind(agora, h).run();
  return { hash: h };
}
async function novaSessao(env, quem) {
  const tok = b64u(crypto.getRandomValues(new Uint8Array(32))), agora = Date.now();
  await env.DB.prepare("INSERT INTO sessoes (hash, criado, expira, visto, quem) VALUES (?, ?, ?, ?, ?)").bind(await sha(tok), agora, agora + SESSAO_MS, agora, quem || null).run();
  return `${COOKIE}=${tok}; Path=/; Max-Age=${SESSAO_MS / 1000}; HttpOnly; Secure; SameSite=Strict`;
}
const apagaCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

/* ---------- Cardápio público (para o site) ---------- */
export async function cardapioPublico(req, env, ctx) {
  if (req.method !== "GET" && req.method !== "HEAD") return json({ erro: "método" }, 405);
  if (!env.DB) return json({ erro: "indisponível" }, 503);
  const cache = caches.default, chave = new Request(new URL("/api/cardapio?v=1", req.url).toString());
  // o navegador sempre confere (max-age=0); a borda guarda 15 s e é limpa quando o painel muda algo
  const paraNavegador = r => { const n = new Response(r.body, r); n.headers.set("Cache-Control", "no-cache"); return n; };
  const hit = await cache.match(chave);
  if (hit) return paraNavegador(hit);
  const agora = Date.now();
  const [it, ad, aj] = await env.DB.batch([
    env.DB.prepare("SELECT categoria, item, descricao, preco, CASE WHEN esgotado_ate > ? THEN 'ESGOTADO' ELSE disponivel END disponivel, pergunta FROM itens ORDER BY ordem, id").bind(agora),
    env.DB.prepare("SELECT grupo, nome, preco FROM adicionais WHERE disponivel = 1 AND esgotado_ate <= ? ORDER BY ordem, id").bind(agora),
    env.DB.prepare("SELECT chave, valor FROM ajustes WHERE chave IN ('fechado_ate', 'fechado_motivo', 'loja')"),
  ]);
  if (!it.results.length) { if (ctx) ctx.waitUntil(puxarPlanilha(env).catch(() => {})); return json({ erro: "vazio" }, 503); }
  const a = Object.fromEntries(aj.results.map(x => [x.chave, x.valor]));
  const adicionais = {}; for (const g of GRUPOS) adicionais[g] = [];
  for (const x of ad.results) if (adicionais[x.grupo]) adicionais[x.grupo].push([x.nome, x.preco]);
  const restante = Math.max(0, (+a.fechado_ate || 0) - Date.now());
  const corpo = {
    v: 1,
    linhas: it.results.map(x => [x.categoria, x.item, x.descricao, x.preco, x.disponivel, x.pergunta]),
    adicionais,
    fechado: restante ? { restante, motivo: a.fechado_motivo || "" } : null,
    loja: lerLoja(a.loja),
  };
  const res = new Response(JSON.stringify(corpo), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=15", ...SEC } });
  if (ctx) ctx.waitUntil(cache.put(chave, res.clone()));
  return paraNavegador(res);
}
async function limparCacheCardapio(req) { try { await caches.default.delete(new Request(new URL("/api/cardapio?v=1", req.url).toString())); } catch {} }

/* ---------- Sincronização com a planilha ---------- */
const hashLinha = l => sha(JSON.stringify([limpa(l.categoria, 40), limpa(l.item, 80), limpa(l.descricao, 250), preco(l.preco), normDisp(l.disponivel), limpa(l.pergunta, 60)]));
const hashAd = a => sha(JSON.stringify([a.grupo, limpa(a.nome, 60), preco(a.preco), a.disponivel ? 1 : 0]));
function linhaValida(l) {
  const p = preco(l.preco);
  return l.categoria && l.item && isFinite(p) && p >= 0 && p <= 1000;
}
function parseCSV(t) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < t.length; i++) { const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { row.push(f); f = ""; } else if (ch === "\n") { row.push(f); rows.push(row); row = []; f = ""; } else if (ch !== "\r") f += ch; }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
function linhasDeTabela(rows) {
  const h = (rows.shift() || []).map(slug);
  const ix = n => h.indexOf(n);
  const [ci, ni, di, pi, ai, qi] = ["categoria", "item", "descricao", "preco", "disponivel", "pergunta"].map(ix);
  if (ci < 0 || ni < 0 || pi < 0) throw new Error("colunas da planilha");
  const out = [];
  for (const r of rows.slice(0, 1000)) {
    const l = { categoria: limpa(r[ci], 40), item: limpa(r[ni], 80), descricao: di < 0 ? "" : limpa(r[di], 250), preco: r[pi], disponivel: ai < 0 ? "SIM" : r[ai], pergunta: qi < 0 ? "" : limpa(r[qi], 60) };
    if (slug(l.categoria) === "config") { if (l.item) out.push({ ...l, preco: 0, config: true, descricao: limpa((di < 0 ? "" : r[di]) || r[pi], 250) }); continue; }
    if (linhaValida(l)) out.push(l);
  }
  return out;
}
async function chamarApps(env, corpo, timeout = 20000) {
  const a = await ajustes(env, "apps_url", "apps_segredo");
  if (!a.apps_url || !a.apps_segredo || !APPS_RE.test(a.apps_url)) return null;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(a.apps_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...corpo, segredo: a.apps_segredo }), redirect: "follow", signal: ctl.signal });
    const txt = await r.text();
    let d; try { d = JSON.parse(txt); } catch { throw new Error("resposta inválida do script"); }
    if (d.erro) throw new Error("script: " + d.erro);
    return d;
  } finally { clearTimeout(t); }
}

let puxando = null;
export function puxarPlanilha(env, motivo = "auto") {
  if (!puxando) puxando = puxar(env, motivo).finally(() => { puxando = null; });
  return puxando;
}
async function puxar(env, motivo) {
  const agora = Date.now();
  let fonte = "csv", linhas, ads = null;
  try {
    const d = await chamarApps(env, { acao: "ler" });
    if (d) { fonte = "script"; linhas = linhasDeTabela(d.cardapio || []); ads = Array.isArray(d.adicionais) ? d.adicionais : null; }
  } catch (e) { await setAjuste(env, "apps_erro", `${new Date().toISOString()} · ${e.message}`).run(); }
  if (!linhas) {
    const r = await fetch(CSV_URL + "&_=" + Math.floor(agora / 60000), { cf: { cacheTtl: 0 } });
    if (!r.ok) throw new Error("planilha " + r.status);
    const txt = await r.text(); if (txt.length > 500000) throw new Error("planilha grande demais");
    linhas = linhasDeTabela(parseCSV(txt.replace(/^﻿/, "")));
  }
  if (!linhas.length) throw new Error("planilha vazia");

  const [itR, plR] = await env.DB.batch([
    env.DB.prepare("SELECT id, chave, editado FROM itens"),
    env.DB.prepare("SELECT chave, hash FROM planilha"),
  ]);
  const itens = new Map(itR.results.map(x => [x.chave, x]));
  const vistos = new Map(plR.results.map(x => [x.chave, x.hash]));
  const ops = [], naPlanilha = new Set();
  let novos = 0, mudados = 0, removidos = 0;
  const recente = it => fonte === "csv" && it && agora - it.editado < ESPERA_CSV;
  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i], chave = slug(l.categoria) + "/" + slug(l.item);
    if (!slug(l.item) || naPlanilha.has(chave)) continue;
    naPlanilha.add(chave);
    const h = await hashLinha(l), antes = vistos.get(chave), it = itens.get(chave);
    if (antes === h) continue;
    if (recente(it)) continue;
    const vals = [limpa(l.categoria, 40), limpa(l.item, 80), limpa(l.descricao, 250), preco(l.preco), normDisp(l.disponivel), limpa(l.pergunta, 60), i * 10];
    if (it) { ops.push(env.DB.prepare("UPDATE itens SET categoria = ?, item = ?, descricao = ?, preco = ?, disponivel = ?, pergunta = ? WHERE id = ?").bind(...vals.slice(0, 6), it.id)); mudados++; }
    else { ops.push(env.DB.prepare("INSERT INTO itens (chave, categoria, item, descricao, preco, disponivel, pergunta, ordem) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chave) DO NOTHING").bind(chave, ...vals)); novos++; }
    ops.push(env.DB.prepare("INSERT INTO planilha (chave, hash) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET hash = excluded.hash").bind(chave, h));
  }
  // linhas apagadas na planilha (com trava contra uma planilha que veio pela metade)
  const sumiram = [...vistos.keys()].filter(k => !k.startsWith("a:") && !naPlanilha.has(k));
  const vistosItens = [...vistos.keys()].filter(k => !k.startsWith("a:")).length;
  if (sumiram.length && naPlanilha.size >= 5 && naPlanilha.size >= 0.6 * vistosItens) {
    for (const k of sumiram) {
      const it = itens.get(k);
      if (recente(it)) continue;
      if (it) { ops.push(env.DB.prepare("DELETE FROM itens WHERE id = ?").bind(it.id)); removidos++; }
      ops.push(env.DB.prepare("DELETE FROM planilha WHERE chave = ?").bind(k));
    }
  }
  // adicionais (só pelo script, que lê a aba "Adicionais")
  if (ads) {
    const adR = await env.DB.prepare("SELECT id, grupo, nome FROM adicionais").all();
    const mapa = new Map(adR.results.map(x => [`a:${x.grupo}/${slug(x.nome)}`, x]));
    if (!ads.length && adR.results.length) {
      // aba ainda vazia: o painel preenche a planilha
      await enviarAdicionais(env);
    } else {
      const vistosAd = new Set();
      for (let i = 0; i < Math.min(ads.length, 300); i++) {
        const r = ads[i]; const a = { grupo: slug(r[0]), nome: limpa(r[1], 60), preco: preco(r[2]), disponivel: normDisp(r[3]) !== "ESGOTADO" };
        if (!GRUPOS.includes(a.grupo) || !a.nome || !isFinite(a.preco) || a.preco < 0 || a.preco > 500) continue;
        const k = `a:${a.grupo}/${slug(a.nome)}`; if (vistosAd.has(k)) continue; vistosAd.add(k);
        const h = await hashAd(a); if (vistos.get(k) === h) continue;
        const ex = mapa.get(k);
        if (ex) ops.push(env.DB.prepare("UPDATE adicionais SET nome = ?, preco = ?, disponivel = ?, ordem = ? WHERE id = ?").bind(a.nome, a.preco, a.disponivel ? 1 : 0, i * 10, ex.id));
        else ops.push(env.DB.prepare("INSERT INTO adicionais (grupo, nome, preco, disponivel, ordem) VALUES (?, ?, ?, ?, ?) ON CONFLICT(grupo, nome) DO NOTHING").bind(a.grupo, a.nome, a.preco, a.disponivel ? 1 : 0, i * 10));
        ops.push(env.DB.prepare("INSERT INTO planilha (chave, hash) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET hash = excluded.hash").bind(k, h));
        mudados++;
      }
      const sumAd = [...vistos.keys()].filter(k => k.startsWith("a:") && !vistosAd.has(k));
      if (ads.length >= 3) for (const k of sumAd) { const ex = mapa.get(k); if (ex) { ops.push(env.DB.prepare("DELETE FROM adicionais WHERE id = ?").bind(ex.id)); removidos++; } ops.push(env.DB.prepare("DELETE FROM planilha WHERE chave = ?").bind(k)); }
    }
  }
  for (let i = 0; i < ops.length; i += 90) await env.DB.batch(ops.slice(i, i + 90));
  const resumo = `${fonte} · ${novos} novo(s), ${mudados} alterado(s), ${removidos} removido(s)`;
  await env.DB.batch([setAjuste(env, "sync_ultima", agora), setAjuste(env, "sync_resumo", resumo)]);
  if (novos || mudados || removidos) await registrar(env, "planilha", "sincronizou", `${motivo} · ${resumo}`);
  return { fonte, novos, mudados, removidos };
}

async function enviarItem(env, antiga, linha) {
  const d = await chamarApps(env, { acao: "gravar", antiga, linha });
  if (!d) return false;
  const ops = [];
  if (antiga) { const k = slug(antiga.categoria) + "/" + slug(antiga.item); ops.push(env.DB.prepare("DELETE FROM planilha WHERE chave = ?").bind(k)); }
  if (linha) ops.push(env.DB.prepare("INSERT INTO planilha (chave, hash) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET hash = excluded.hash").bind(slug(linha.categoria) + "/" + slug(linha.item), await hashLinha(linha)));
  if (ops.length) await env.DB.batch(ops);
  return true;
}
async function enviarLote(env, pares) {
  if (!pares.length) return true;
  const d = await chamarApps(env, { acao: "lote", itens: pares }, 25000);
  if (!d) return false;
  const ops = [];
  for (const { antiga, linha } of pares) {
    if (antiga) ops.push(env.DB.prepare("DELETE FROM planilha WHERE chave = ?").bind(slug(antiga.categoria) + "/" + slug(antiga.item)));
    if (linha) ops.push(env.DB.prepare("INSERT INTO planilha (chave, hash) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET hash = excluded.hash").bind(slug(linha.categoria) + "/" + slug(linha.item), await hashLinha(linha)));
  }
  for (let i = 0; i < ops.length; i += 90) await env.DB.batch(ops.slice(i, i + 90));
  return true;
}
async function enviarOrdem(env, categoria) {
  const r = await env.DB.prepare("SELECT item FROM itens WHERE lower(categoria) = lower(?) ORDER BY ordem, id").bind(categoria).all();
  return !!(await chamarApps(env, { acao: "ordenar", categoria, itens: r.results.map(x => x.item) }));
}
async function enviarAdicionais(env) {
  const r = await env.DB.prepare("SELECT grupo, nome, preco, disponivel FROM adicionais ORDER BY grupo, ordem, id").all();
  const d = await chamarApps(env, { acao: "adicionais", linhas: r.results.map(a => [a.grupo === "pastel" ? "Pastel" : "Lanche", a.nome, a.preco, a.disponivel ? "SIM" : "ESGOTADO"]) });
  if (!d) return false;
  const ops = [env.DB.prepare("DELETE FROM planilha WHERE chave LIKE 'a:%'")];
  for (const a of r.results) ops.push(env.DB.prepare("INSERT INTO planilha (chave, hash) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET hash = excluded.hash").bind(`a:${a.grupo}/${slug(a.nome)}`, await hashAd({ ...a, disponivel: !!a.disponivel })));
  await env.DB.batch(ops);
  return true;
}
async function emSegundoPlano(env, fn) {
  try { await fn(); await setAjuste(env, "apps_erro", "").run(); }
  catch (e) { console.error("planilha", e && e.message); try { await setAjuste(env, "apps_erro", `${new Date().toISOString()} · ${e.message}`).run(); } catch {} }
}

/* ---------- Aviso do script da planilha (alguém editou a planilha) ---------- */
export async function avisoPlanilha(req, env, ctx) {
  if (req.method !== "POST") return json({ erro: "método" }, 405);
  if (env.LIMITE) { try { const { success } = await env.LIMITE.limit({ key: "aviso:" + ipDe(req) }); if (!success) return json({ erro: "muitas chamadas" }, 429); } catch {} }
  const corpo = await req.text(); if (corpo.length > 2000) return json({ erro: "grande" }, 413);
  let d; try { d = JSON.parse(corpo); } catch { return json({ erro: "json" }, 400); }
  const a = await ajustes(env, "apps_segredo");
  if (!a.apps_segredo || !iguais(String(d.segredo || ""), a.apps_segredo)) return json({ erro: "segredo" }, 403);
  ctx.waitUntil(puxarPlanilha(env, "edição na planilha").then(() => limparCacheCardapio(req)).catch(e => console.error("sync", e && e.message)));
  return json({ ok: true }, 202);
}

/* ---------- Painel ---------- */
function fimDoDiaDeFuncionamento(agora = Date.now()) {
  // pedidos fechados até as 5h do dia seguinte (a madrugada conta como a noite anterior)
  const local = agora + FUSO_MS, base = Math.floor(local / DIA) * DIA, horaLocal = local - base;
  const fim = horaLocal < 5 * 3600e3 ? base + 5 * 3600e3 : base + DIA + 5 * 3600e3;
  return fim - FUSO_MS;
}
const SCRIPT_TEMPLATE = (segredo, origem) => `// Script da planilha do cardápio — Pastello & Cia
// Liga a planilha ao painel ${origem}/painel nos dois sentidos.
const SEGREDO = "${segredo}";
const PAINEL = "${origem}";
const ABA = "Cardápio", ABA_AD = "Adicionais";

function slug_(s) { return String(s == null ? "" : s).toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); }
// texto que começa com = + - @ vira texto puro (não é executado como fórmula)
function txt_(s) { s = String(s == null ? "" : s); return /^[=+@-]/.test(s) ? "'" + s : s; }
function saida_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function doPost(e) {
  let b; try { b = JSON.parse(e.postData.contents); } catch (x) { return saida_({ erro: "json" }); }
  if (!b || b.segredo !== SEGREDO) return saida_({ erro: "segredo" });
  const trava = LockService.getScriptLock(); trava.waitLock(20000);
  try {
    if (b.acao === "ler") return saida_(ler_());
    if (b.acao === "gravar") { gravar_(b.antiga, b.linha); return saida_({ ok: true }); }
    if (b.acao === "adicionais") { adicionais_(b.linhas || []); return saida_({ ok: true }); }
    if (b.acao === "lote") { (b.itens || []).forEach(function (x) { gravar_(x.antiga, x.linha); }); return saida_({ ok: true }); }
    if (b.acao === "ordenar") { ordenar_(b.categoria, b.itens || []); return saida_({ ok: true }); }
    return saida_({ erro: "ação" });
  } catch (x) { return saida_({ erro: String(x && x.message || x) }); }
  finally { trava.releaseLock(); }
}

function ler_() {
  const ss = SpreadsheetApp.getActive(), aba = ss.getSheetByName(ABA), ad = ss.getSheetByName(ABA_AD);
  return { cardapio: aba.getDataRange().getDisplayValues(), adicionais: ad ? ad.getDataRange().getDisplayValues().slice(1).filter(function (r) { return r[1]; }) : [] };
}

function gravar_(antiga, linha) {
  const aba = SpreadsheetApp.getActive().getSheetByName(ABA);
  const dados = aba.getDataRange().getDisplayValues(), cab = dados[0].map(slug_);
  const col = function (n) { return cab.indexOf(n); };
  const procurar = function (c, i) { for (let r = 1; r < dados.length; r++) if (slug_(dados[r][col("categoria")]) === slug_(c) && slug_(dados[r][col("item")]) === slug_(i)) return r + 1; return 0; };
  let r = antiga ? procurar(antiga.categoria, antiga.item) : (linha ? procurar(linha.categoria, linha.item) : 0);
  if (!linha) { if (r) aba.deleteRow(r); return; }
  if (!r) {
    let ultima = 0;
    for (let k = 1; k < dados.length; k++) if (slug_(dados[k][col("categoria")]) === slug_(linha.categoria)) ultima = k + 1;
    if (!ultima) { for (let k = 1; k < dados.length; k++) if (slug_(dados[k][col("categoria")]) !== "config") ultima = k + 1; }
    if (!ultima) ultima = 1;
    aba.insertRowAfter(ultima); r = ultima + 1;
  }
  const v = { categoria: txt_(linha.categoria), item: txt_(linha.item), descricao: txt_(linha.descricao || ""), preco: Number(linha.preco), disponivel: txt_(linha.disponivel || "SIM"), pergunta: txt_(linha.pergunta || "") };
  Object.keys(v).forEach(function (n) { const c = col(n); if (c >= 0) aba.getRange(r, c + 1).setValue(v[n]); });
}

// Reordena as linhas de uma categoria, mantendo as mesmas posições na planilha
function ordenar_(categoria, nomes) {
  const aba = SpreadsheetApp.getActive().getSheetByName(ABA);
  const rng = aba.getDataRange(), dados = rng.getValues(), cab = dados[0].map(slug_);
  const ci = cab.indexOf("categoria"), ni = cab.indexOf("item");
  const pos = [], linhas = [];
  for (let r = 1; r < dados.length; r++) if (slug_(dados[r][ci]) === slug_(categoria)) { pos.push(r); linhas.push(dados[r]); }
  const ordem = nomes.map(slug_);
  linhas.sort(function (a, b) { const x = ordem.indexOf(slug_(a[ni])), y = ordem.indexOf(slug_(b[ni])); return (x < 0 ? 1e6 : x) - (y < 0 ? 1e6 : y); });
  pos.forEach(function (r, k) { aba.getRange(r + 1, 1, 1, linhas[k].length).setValues([linhas[k]]); });
}

function adicionais_(linhas) {
  const ss = SpreadsheetApp.getActive();
  let ad = ss.getSheetByName(ABA_AD);
  if (!ad) {
    ad = ss.insertSheet(ABA_AD);
    ad.getRange(1, 1, 1, 4).setValues([["Grupo", "Adicional", "Preço", "Disponível"]]).setFontWeight("bold");
    ad.setFrozenRows(1); ad.setColumnWidth(2, 220);
  }
  const ultima = ad.getLastRow();
  if (ultima > 1) ad.getRange(2, 1, ultima - 1, 4).clearContent();
  if (linhas.length) {
    ad.getRange(2, 1, linhas.length, 4).setValues(linhas.map(function (r) { return [txt_(r[0]), txt_(r[1]), Number(r[2]), txt_(r[3])]; }));
    ad.getRange(2, 3, linhas.length, 1).setNumberFormat('"R$" #,##0.00');
    ad.getRange(2, 1, linhas.length, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(["Pastel", "Lanche"], true).build());
    ad.getRange(2, 4, linhas.length, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(["SIM", "ESGOTADO"], true).build());
  }
}

// Avisa o painel quando alguém edita a planilha (rode "instalar" uma vez)
function aoEditar(e) {
  UrlFetchApp.fetch(PAINEL + "/api/planilha/aviso", { method: "post", contentType: "application/json", payload: JSON.stringify({ segredo: SEGREDO }), muteHttpExceptions: true });
}
function instalar() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === "aoEditar") ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("aoEditar").forSpreadsheet(SpreadsheetApp.getActive()).onEdit().create();
}
`;

/* ---------- Ajustes da loja (horários, folga, regiões, taxa do VR) ---------- */
export const LOJA_PADRAO = { abre: "18:30", fecha: "00:30", diaFechado: 2, regioes: [{ nome: "Caldas do Jorro", taxa: 3 }, { nome: "Jorrinho", taxa: 6 }, { nome: "Tucano", taxa: 6 }], taxaVR: 2 };
const HORA_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export function validaLoja(o) {
  if (!o || typeof o !== "object") return [null, "Dados inválidos."];
  const abre = String(o.abre || ""), fecha = String(o.fecha || "");
  if (!HORA_RE.test(abre) || !HORA_RE.test(fecha)) return [null, "Horário inválido (use 18:30)."];
  if (abre === fecha) return [null, "O horário de abrir e de fechar não podem ser iguais."];
  const dia = Number(o.diaFechado);
  if (!Number.isInteger(dia) || dia < -1 || dia > 6) return [null, "Dia de folga inválido."];
  if (!Array.isArray(o.regioes) || !o.regioes.length || o.regioes.length > 12) return [null, "Cadastre de 1 a 12 regiões de entrega."];
  const regioes = [], nomes = new Set();
  for (const r of o.regioes) {
    const nome = limpa(r && r.nome, 30), taxa = preco(r && r.taxa);
    if (!slug(nome)) return [null, "Toda região precisa de um nome."];
    if (nomes.has(slug(nome))) return [null, `A região "${nome}" está repetida.`];
    if (!isFinite(taxa) || taxa < 0 || taxa > 50) return [null, `Taxa inválida em "${nome}" (de 0 a 50).`];
    nomes.add(slug(nome)); regioes.push(r.semEntrega === true ? { nome, taxa, semEntrega: true } : { nome, taxa });
  }
  const taxaVR = preco(o.taxaVR);
  if (!isFinite(taxaVR) || taxaVR < 0 || taxaVR > 20) return [null, "Taxa do VR inválida (de 0 a 20)."];
  return [{ abre, fecha, diaFechado: dia, regioes, taxaVR }, null];
}
function lerLoja(txt) { try { const [l] = validaLoja(JSON.parse(txt)); return l || LOJA_PADRAO; } catch { return LOJA_PADRAO; } }

function validaItem(b) {
  const l = { categoria: limpa(b.categoria, 40), item: limpa(b.item, 80), descricao: limpa(b.descricao, 250), preco: preco(b.preco), disponivel: normDisp(b.disponivel), pergunta: limpa(b.pergunta, 60) };
  if (!l.categoria || !l.item) return [null, "Preencha a categoria e o nome."];
  if (slug(l.categoria) === "config") return [null, "Categoria reservada."];
  if (!slug(l.item) || !slug(l.categoria)) return [null, "Nome inválido."];
  if (!isFinite(l.preco) || l.preco < 0 || l.preco > 1000) return [null, "Preço inválido (de 0 a 1000)."];
  return [l, null];
}
const COLS = "id, chave, categoria, item, descricao, preco, disponivel, pergunta, ordem, editado, esgotado_ate, disp_anterior";
const linhaDe = r => r && ({ categoria: r.categoria, item: r.item, descricao: r.descricao, preco: r.preco, disponivel: r.disponivel, pergunta: r.pergunta });
const pegaItem = (env, id) => env.DB.prepare(`SELECT ${COLS} FROM itens WHERE id = ?`).bind(id).first();

// grava um item exatamente como estava (para desfazer)
async function restaurarItem(env, antes) {
  const ex = await pegaItem(env, antes.id);
  const outro = await env.DB.prepare("SELECT id FROM itens WHERE chave = ? AND id != ?").bind(antes.chave, antes.id).first();
  if (outro) throw new Error("já existe outro item com esse nome");
  const v = [antes.chave, antes.categoria, antes.item, antes.descricao, antes.preco, antes.disponivel, antes.pergunta, antes.ordem, Date.now(), antes.esgotado_ate || 0, antes.disp_anterior || ""];
  if (ex) await env.DB.prepare("UPDATE itens SET chave = ?, categoria = ?, item = ?, descricao = ?, preco = ?, disponivel = ?, pergunta = ?, ordem = ?, editado = ?, esgotado_ate = ?, disp_anterior = ? WHERE id = ?").bind(...v, antes.id).run();
  else await env.DB.prepare("INSERT INTO itens (chave, categoria, item, descricao, preco, disponivel, pergunta, ordem, editado, esgotado_ate, disp_anterior, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(...v, antes.id).run();
  return ex;
}
async function restaurarAdicional(env, antes) {
  const ex = await env.DB.prepare("SELECT id FROM adicionais WHERE id = ?").bind(antes.id).first();
  const v = [antes.grupo, antes.nome, antes.preco, antes.disponivel, antes.ordem, Date.now(), antes.esgotado_ate || 0];
  if (ex) await env.DB.prepare("UPDATE adicionais SET grupo = ?, nome = ?, preco = ?, disponivel = ?, ordem = ?, editado = ?, esgotado_ate = ? WHERE id = ?").bind(...v, antes.id).run();
  else await env.DB.prepare("INSERT INTO adicionais (grupo, nome, preco, disponivel, ordem, editado, esgotado_ate, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(...v, antes.id).run();
}
// mudança de disponibilidade: hoje (volta às 5h), sempre (até reativar) ou reativar
function novoEstado(it, modo, ate) {
  if (modo === "hoje") return { disponivel: it.disponivel, esgotado_ate: ate, disp_anterior: it.disp_anterior || "" };
  if (modo === "sempre") return { disponivel: "ESGOTADO", esgotado_ate: 0, disp_anterior: it.disponivel === "ESGOTADO" ? (it.disp_anterior || "SIM") : it.disponivel };
  return { disponivel: it.disponivel === "ESGOTADO" ? (it.disp_anterior && it.disp_anterior !== "ESGOTADO" ? it.disp_anterior : "SIM") : it.disponivel, esgotado_ate: 0, disp_anterior: "" };
}

const MANIFESTO = JSON.stringify({
  name: "Painel · Pastello & Cia", short_name: "Painel Pastello", start_url: "/painel", scope: "/painel", display: "standalone",
  background_color: "#F2F2F5", theme_color: "#141414", lang: "pt-BR",
  icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }, { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }],
});

export async function painel(req, env, ctx) {
  const url = new URL(req.url), p = url.pathname;
  if (!env.DB) return json({ erro: "indisponível" }, 503);

  // 1ª etapa: Cloudflare Access (quando ligado)
  const acc = await checaAccess(req, env);
  if (!acc.ok) {
    if (p.startsWith("/api/")) return json({ erro: "acesso" }, 403);
    return new Response("Acesso restrito.", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", ...SEC } });
  }

  if (p === "/painel" || p === "/painel/") {
    if (req.method !== "GET" && req.method !== "HEAD") return json({ erro: "método" }, 405);
    return new Response(PAGINA, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": CSP_PAINEL, "Cross-Origin-Opener-Policy": "same-origin", "Permissions-Policy": "geolocation=(), camera=(), microphone=()", ...SEC } });
  }
  if (p === "/painel/app.webmanifest") return new Response(MANIFESTO, { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache", ...SEC } });
  if (!p.startsWith("/api/painel/")) return json({ erro: "não encontrado" }, 404);
  if (req.method !== "POST") return json({ erro: "método" }, 405);
  // pedidos do próprio site apenas (proteção contra CSRF, além do SameSite=Strict)
  if (req.headers.get("Origin") !== url.origin) return json({ erro: "origem" }, 403);
  const raw = await req.text(); if (raw.length > 30000) return json({ erro: "grande" }, 413);
  let b = {}; if (raw) { try { b = JSON.parse(raw); } catch { return json({ erro: "json" }, 400); } }
  if (typeof b !== "object" || !b) b = {};
  const acao = p.slice("/api/painel/".length);
  const quem = acc.email || "loja";

  if (acao === "entrar") {
    const ip = ipDe(req);
    if (env.LIMITE) { try { const { success } = await env.LIMITE.limit({ key: "login:" + ip }); if (!success) return json({ erro: "Muitas tentativas. Aguarde um minuto." }, 429); } catch {} }
    const espera = await bloqueioLogin(env, ip);
    if (espera) return json({ erro: `Muitas tentativas. Tente de novo em ${Math.ceil(espera / 60000)} min.` }, 429);
    const a = await ajustes(env, "senha");
    if (!a.senha) return json({ erro: "Senha ainda não configurada." }, 503);
    if (typeof b.senha !== "string" || b.senha.length > 128 || !(await confereSenha(b.senha, a.senha))) {
      await falhaLogin(env, ip);
      await registrar(env, quem, "senha errada", ip);
      return json({ erro: "Senha incorreta." }, 401);
    }
    await env.DB.prepare("DELETE FROM tentativas WHERE chave = ?").bind("ip:" + ip).run();
    const ck = await novaSessao(env, quem);
    await registrar(env, quem, "entrou", "");
    return json({ ok: true }, 200, { "Set-Cookie": ck });
  }

  // 2ª etapa: sessão da senha
  const s = await sessao(req, env);
  if (!s) return json({ erro: "sessão" }, 401, { "Set-Cookie": apagaCookie });
  const pronto = async (extra = {}) => { await limparCacheCardapio(req); return json({ ok: true, ...extra }); };
  const plano = fn => ctx.waitUntil(emSegundoPlano(env, fn));
  const agora = Date.now();

  switch (acao) {
    case "estado": {
      const [it, ad, aj, hi] = await env.DB.batch([
        env.DB.prepare("SELECT id, categoria, item, descricao, preco, disponivel, pergunta, esgotado_ate, disp_anterior FROM itens WHERE lower(categoria) != 'config' ORDER BY ordem, id"),
        env.DB.prepare("SELECT id, grupo, nome, preco, disponivel, esgotado_ate FROM adicionais ORDER BY grupo, ordem, id"),
        env.DB.prepare("SELECT chave, valor FROM ajustes WHERE chave IN ('fechado_ate','fechado_motivo','sync_ultima','sync_resumo','apps_url','apps_erro','loja')"),
        env.DB.prepare("SELECT id, quando, quem, acao, detalhe, desfeito, dados IS NOT NULL AS desfaz FROM historico ORDER BY id DESC LIMIT 40"),
      ]);
      const cfg = await env.DB.prepare("SELECT item, descricao FROM itens WHERE lower(categoria) = 'config'").all();
      const a = Object.fromEntries(aj.results.map(x => [x.chave, x.valor]));
      return json({
        agora, itens: it.results, adicionais: ad.results, historico: hi.results,
        fechado: (+a.fechado_ate || 0) > agora ? { ate: +a.fechado_ate, motivo: a.fechado_motivo || "" } : null,
        sync: { ultima: +a.sync_ultima || 0, resumo: a.sync_resumo || "", script: !!a.apps_url, erro: a.apps_erro || "" },
        loja: lerLoja(a.loja), whatsapp: cfg.results, fimDoDia: fimDoDiaDeFuncionamento(agora),
        email: acc.email, access: acc.ativo,
      });
    }
    case "item": {
      const [l, erro] = validaItem(b); if (erro) return json({ erro }, 400);
      const chave = slug(l.categoria) + "/" + slug(l.item);
      let antiga = null, hist;
      if (b.id != null) {
        const id = Number(b.id); if (!Number.isInteger(id)) return json({ erro: "id" }, 400);
        const ex = await pegaItem(env, id);
        if (!ex || slug(ex.categoria) === "config") return json({ erro: "Item não encontrado. Atualize a página." }, 404);
        if (ex.chave !== chave && await env.DB.prepare("SELECT 1 FROM itens WHERE chave = ?").bind(chave).first()) return json({ erro: "Já existe um item com esse nome nessa categoria." }, 409);
        let ordem = ex.ordem;
        if (slug(ex.categoria) !== slug(l.categoria)) { const m = await env.DB.prepare("SELECT MAX(ordem) m FROM itens WHERE lower(categoria) = lower(?)").bind(l.categoria).first(); ordem = m && m.m != null ? m.m + 1 : 100000; }
        const esg = l.disponivel === "ESGOTADO" ? ex.esgotado_ate : (l.disponivel !== ex.disponivel ? 0 : ex.esgotado_ate);
        await env.DB.prepare("UPDATE itens SET chave = ?, categoria = ?, item = ?, descricao = ?, preco = ?, disponivel = ?, pergunta = ?, ordem = ?, editado = ?, esgotado_ate = ? WHERE id = ?").bind(chave, l.categoria, l.item, l.descricao, l.preco, l.disponivel, l.pergunta, ordem, agora, esg, id).run();
        antiga = { categoria: ex.categoria, item: ex.item };
        hist = await registrar(env, quem, "editou item", `${l.categoria} / ${l.item} · R$ ${l.preco.toFixed(2)} · ${l.disponivel}`, { tipo: "item", antes: ex, novo: false });
      } else {
        if (await env.DB.prepare("SELECT 1 FROM itens WHERE chave = ?").bind(chave).first()) return json({ erro: "Já existe um item com esse nome nessa categoria." }, 409);
        const m = await env.DB.prepare("SELECT MAX(ordem) m FROM itens WHERE lower(categoria) = lower(?)").bind(l.categoria).first();
        const r = await env.DB.prepare("INSERT INTO itens (chave, categoria, item, descricao, preco, disponivel, pergunta, ordem, editado) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(chave, l.categoria, l.item, l.descricao, l.preco, l.disponivel, l.pergunta, m && m.m != null ? m.m + 1 : 100000, agora).run();
        hist = await registrar(env, quem, "criou item", `${l.categoria} / ${l.item} · R$ ${l.preco.toFixed(2)}`, { tipo: "item", id: r.meta.last_row_id, novo: true });
      }
      plano(() => enviarItem(env, antiga, l));
      return pronto({ hist });
    }
    case "item/remover": {
      const id = Number(b.id); if (!Number.isInteger(id)) return json({ erro: "id" }, 400);
      const ex = await pegaItem(env, id);
      if (!ex || slug(ex.categoria) === "config") return json({ erro: "Item não encontrado." }, 404);
      await env.DB.prepare("DELETE FROM itens WHERE id = ?").bind(id).run();
      const hist = await registrar(env, quem, "removeu item", `${ex.categoria} / ${ex.item}`, { tipo: "item", antes: ex, removido: true });
      plano(() => enviarItem(env, linhaDe(ex), null));
      return pronto({ hist });
    }
    case "item/estado":
    case "itens/lote": {
      const modo = String(b.modo || "");
      if (!["hoje", "sempre", "reativar"].includes(modo)) return json({ erro: "modo" }, 400);
      const ids = acao === "item/estado" ? [Number(b.id)] : (Array.isArray(b.ids) ? b.ids.map(Number) : []);
      if (!ids.length || ids.length > 400 || !ids.every(Number.isInteger)) return json({ erro: "itens" }, 400);
      const lista = [];
      for (let i = 0; i < ids.length; i += 90) {
        const r = await env.DB.prepare(`SELECT ${COLS} FROM itens WHERE id IN (${ids.slice(i, i + 90).map(() => "?").join(",")}) AND lower(categoria) != 'config'`).bind(...ids.slice(i, i + 90)).all();
        lista.push(...r.results);
      }
      if (!lista.length) return json({ erro: "Item não encontrado." }, 404);
      const ate = fimDoDiaDeFuncionamento(agora), ops = [], pares = [];
      for (const it of lista) {
        const n = novoEstado(it, modo, ate);
        ops.push(env.DB.prepare("UPDATE itens SET disponivel = ?, esgotado_ate = ?, disp_anterior = ?, editado = ? WHERE id = ?").bind(n.disponivel, n.esgotado_ate, n.disp_anterior, agora, it.id));
        if (n.disponivel !== it.disponivel) pares.push({ antiga: null, linha: { ...linhaDe(it), disponivel: n.disponivel } });
      }
      for (let i = 0; i < ops.length; i += 90) await env.DB.batch(ops.slice(i, i + 90));
      const nomeModo = { hoje: "esgotou só hoje", sempre: "esgotou", reativar: "reativou" }[modo];
      const det = lista.length === 1 ? `${lista[0].categoria} / ${lista[0].item}` : `${lista.length} itens${b.categoria ? " de " + limpa(b.categoria, 40) : ""}`;
      const hist = await registrar(env, quem, nomeModo, det, { tipo: "estado", antes: lista.map(x => ({ id: x.id, disponivel: x.disponivel, esgotado_ate: x.esgotado_ate, disp_anterior: x.disp_anterior })) });
      if (pares.length) plano(() => enviarLote(env, pares));
      return pronto({ hist });
    }
    case "itens/ordem": {
      const cat = limpa(b.categoria, 40), ids = Array.isArray(b.ids) ? b.ids.map(Number) : [];
      if (slug(cat) === "config") return json({ erro: "dados" }, 400);
      if (!cat || !ids.length || ids.length > 300 || !ids.every(Number.isInteger)) return json({ erro: "dados" }, 400);
      const r = await env.DB.prepare("SELECT id, ordem FROM itens WHERE lower(categoria) = lower(?)").bind(cat).all();
      const atuais = new Map(r.results.map(x => [x.id, x.ordem]));
      if (ids.length !== atuais.size || !ids.every(id => atuais.has(id))) return json({ erro: "A lista mudou. Atualize a página." }, 409);
      const base = Math.min(...r.results.map(x => x.ordem));
      await env.DB.batch(ids.map((id, i) => env.DB.prepare("UPDATE itens SET ordem = ? WHERE id = ?").bind(base + i, id)));
      const hist = await registrar(env, quem, "reorganizou", cat, { tipo: "ordem", categoria: cat, antes: r.results });
      plano(() => enviarOrdem(env, cat));
      return pronto({ hist });
    }
    case "adicional": {
      const g = slug(b.grupo), nome = limpa(b.nome, 60), pr = preco(b.preco), disp = b.disponivel === false || b.disponivel === 0 ? 0 : 1;
      if (!GRUPOS.includes(g)) return json({ erro: "Grupo inválido." }, 400);
      if (!slug(nome)) return json({ erro: "Preencha o nome." }, 400);
      if (!isFinite(pr) || pr < 0 || pr > 500) return json({ erro: "Preço inválido (de 0 a 500)." }, 400);
      let hist;
      try {
        if (b.id != null) {
          const id = Number(b.id); if (!Number.isInteger(id)) return json({ erro: "id" }, 400);
          const ex = await env.DB.prepare("SELECT * FROM adicionais WHERE id = ?").bind(id).first();
          if (!ex) return json({ erro: "Adicional não encontrado." }, 404);
          await env.DB.prepare("UPDATE adicionais SET grupo = ?, nome = ?, preco = ?, disponivel = ?, editado = ?, esgotado_ate = ? WHERE id = ?").bind(g, nome, pr, disp, agora, disp ? ex.esgotado_ate : 0, id).run();
          hist = await registrar(env, quem, "editou adicional", `${g} · ${nome} · R$ ${pr.toFixed(2)}${disp ? "" : " · esgotado"}`, { tipo: "adicional", antes: ex });
        } else {
          const m = await env.DB.prepare("SELECT MAX(ordem) m FROM adicionais WHERE grupo = ?").bind(g).first();
          const r = await env.DB.prepare("INSERT INTO adicionais (grupo, nome, preco, disponivel, ordem, editado) VALUES (?, ?, ?, ?, ?, ?)").bind(g, nome, pr, disp, (m && m.m != null ? m.m : 0) + 10, agora).run();
          hist = await registrar(env, quem, "criou adicional", `${g} · ${nome} · R$ ${pr.toFixed(2)}`, { tipo: "adicional", id: r.meta.last_row_id, novo: true });
        }
      } catch (e) { if (/UNIQUE/i.test(e.message)) return json({ erro: "Já existe um adicional com esse nome nesse grupo." }, 409); throw e; }
      plano(() => enviarAdicionais(env));
      return pronto({ hist });
    }
    case "adicional/estado": {
      const id = Number(b.id), modo = String(b.modo || "");
      if (!Number.isInteger(id) || !["hoje", "sempre", "reativar"].includes(modo)) return json({ erro: "dados" }, 400);
      const ex = await env.DB.prepare("SELECT * FROM adicionais WHERE id = ?").bind(id).first();
      if (!ex) return json({ erro: "Adicional não encontrado." }, 404);
      const n = modo === "hoje" ? [ex.disponivel, fimDoDiaDeFuncionamento(agora)] : modo === "sempre" ? [0, 0] : [1, 0];
      await env.DB.prepare("UPDATE adicionais SET disponivel = ?, esgotado_ate = ?, editado = ? WHERE id = ?").bind(n[0], n[1], agora, id).run();
      const hist = await registrar(env, quem, { hoje: "esgotou só hoje", sempre: "esgotou", reativar: "reativou" }[modo], `adicional ${ex.grupo} · ${ex.nome}`, { tipo: "adicional", antes: ex });
      if (n[0] !== ex.disponivel) plano(() => enviarAdicionais(env));
      return pronto({ hist });
    }
    case "adicional/remover": {
      const id = Number(b.id); if (!Number.isInteger(id)) return json({ erro: "id" }, 400);
      const ex = await env.DB.prepare("SELECT * FROM adicionais WHERE id = ?").bind(id).first();
      if (!ex) return json({ erro: "Adicional não encontrado." }, 404);
      await env.DB.prepare("DELETE FROM adicionais WHERE id = ?").bind(id).run();
      const hist = await registrar(env, quem, "removeu adicional", `${ex.grupo} · ${ex.nome}`, { tipo: "adicional", antes: ex, removido: true });
      plano(() => enviarAdicionais(env));
      return pronto({ hist });
    }
    case "loja": {
      const a = await ajustes(env, "fechado_ate", "fechado_motivo");
      const antes = { fechado_ate: a.fechado_ate || "0", fechado_motivo: a.fechado_motivo || "" };
      let hist;
      if (b.fechar) {
        const ate = fimDoDiaDeFuncionamento(agora), motivo = limpa(b.motivo, 80);
        await env.DB.batch([setAjuste(env, "fechado_ate", ate), setAjuste(env, "fechado_motivo", motivo)]);
        hist = await registrar(env, quem, "fechou os pedidos de hoje", motivo, { tipo: "ajustes", antes });
      } else {
        await env.DB.batch([setAjuste(env, "fechado_ate", 0), setAjuste(env, "fechado_motivo", "")]);
        hist = await registrar(env, quem, "reabriu os pedidos", "", { tipo: "ajustes", antes });
      }
      return pronto({ hist });
    }
    case "loja/ajustes": {
      const [l, erro] = validaLoja(b); if (erro) return json({ erro }, 400);
      const a = await ajustes(env, "loja");
      await setAjuste(env, "loja", JSON.stringify(l)).run();
      const dia = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"][l.diaFechado] || "nenhuma folga";
      const hist = await registrar(env, quem, "mudou horários e taxas", `${l.abre}–${l.fecha} · folga: ${dia} · ${l.regioes.map(r => r.nome + " " + r.taxa).join(", ")} · VR ${l.taxaVR}`, { tipo: "ajustes", antes: { loja: a.loja || JSON.stringify(LOJA_PADRAO) } });
      return pronto({ hist });
    }
    case "loja/entrega": {
      // liga/desliga a entrega numa região (o site avisa o cliente e oferece a retirada)
      const a = await ajustes(env, "loja");
      const l = lerLoja(a.loja || "");
      const r = l.regioes.find(x => slug(x.nome) === slug(limpa(b.nome, 30)));
      if (!r) return json({ erro: "Região não encontrada. Atualize a página." }, 404);
      if (typeof b.entrega !== "boolean") return json({ erro: "Dados inválidos." }, 400);
      if (b.entrega === !r.semEntrega) return pronto();
      const nova = { ...l, regioes: l.regioes.map(x => x === r ? (b.entrega ? { nome: x.nome, taxa: x.taxa } : { ...x, semEntrega: true }) : x) };
      await setAjuste(env, "loja", JSON.stringify(nova)).run();
      const hist = await registrar(env, quem, b.entrega ? "voltou a entregar" : "parou de entregar", r.nome, { tipo: "ajustes", antes: { loja: a.loja || JSON.stringify(LOJA_PADRAO) } });
      return pronto({ hist });
    }
    case "historico/desfazer": {
      const id = Number(b.id); if (!Number.isInteger(id)) return json({ erro: "id" }, 400);
      const h = await env.DB.prepare("SELECT id, quando, acao, detalhe, dados, desfeito FROM historico WHERE id = ?").bind(id).first();
      if (!h || !h.dados) return json({ erro: "Essa mudança não pode ser desfeita." }, 400);
      if (h.desfeito) return json({ erro: "Essa mudança já foi desfeita." }, 409);
      if (agora - h.quando > 7 * DIA) return json({ erro: "Só dá para desfazer mudanças dos últimos 7 dias." }, 400);
      let d; try { d = JSON.parse(h.dados); } catch { return json({ erro: "Essa mudança não pode ser desfeita." }, 400); }
      try {
        if (d.tipo === "item") {
          if (d.novo) { const ex = await pegaItem(env, d.id); if (ex) { await env.DB.prepare("DELETE FROM itens WHERE id = ?").bind(d.id).run(); plano(() => enviarItem(env, linhaDe(ex), null)); } }
          else { const ex = await restaurarItem(env, d.antes); plano(() => enviarItem(env, ex ? linhaDe(ex) : null, linhaDe(d.antes))); }
        } else if (d.tipo === "estado") {
          const pares = [], ops = [];
          for (const x of d.antes) {
            const ex = await pegaItem(env, x.id); if (!ex) continue;
            ops.push(env.DB.prepare("UPDATE itens SET disponivel = ?, esgotado_ate = ?, disp_anterior = ?, editado = ? WHERE id = ?").bind(x.disponivel, x.esgotado_ate || 0, x.disp_anterior || "", agora, x.id));
            if (ex.disponivel !== x.disponivel) pares.push({ antiga: null, linha: { ...linhaDe(ex), disponivel: x.disponivel } });
          }
          for (let i = 0; i < ops.length; i += 90) await env.DB.batch(ops.slice(i, i + 90));
          if (pares.length) plano(() => enviarLote(env, pares));
        } else if (d.tipo === "ordem") {
          await env.DB.batch(d.antes.map(x => env.DB.prepare("UPDATE itens SET ordem = ? WHERE id = ?").bind(x.ordem, x.id)));
          plano(() => enviarOrdem(env, d.categoria));
        } else if (d.tipo === "adicional") {
          if (d.novo) await env.DB.prepare("DELETE FROM adicionais WHERE id = ?").bind(d.id).run();
          else await restaurarAdicional(env, d.antes);
          plano(() => enviarAdicionais(env));
        } else if (d.tipo === "ajustes") {
          await env.DB.batch(Object.entries(d.antes).map(([k, v]) => setAjuste(env, k, v)));
        } else return json({ erro: "Essa mudança não pode ser desfeita." }, 400);
      } catch (e) {
        if (/UNIQUE|já existe/i.test(e.message)) return json({ erro: "Não deu para desfazer: já existe outro item com esse nome." }, 409);
        throw e;
      }
      await env.DB.prepare("UPDATE historico SET desfeito = 1 WHERE id = ?").bind(id).run();
      await registrar(env, quem, "desfez", `${h.acao}${h.detalhe ? " · " + h.detalhe : ""}`);
      return pronto();
    }
    case "sincronizar": {
      try { const r = await puxarPlanilha(env, "pelo painel"); return pronto({ resultado: r }); }
      catch (e) { return json({ erro: "Não consegui ler a planilha: " + e.message }, 502); }
    }
    case "planilha/script": {
      let a = await ajustes(env, "apps_segredo");
      if (!a.apps_segredo) { a.apps_segredo = b64u(crypto.getRandomValues(new Uint8Array(24))); await setAjuste(env, "apps_segredo", a.apps_segredo).run(); }
      return json({ codigo: SCRIPT_TEMPLATE(a.apps_segredo, url.origin) });
    }
    case "planilha/ligar": {
      const u = String(b.url || "").trim();
      if (u && !APPS_RE.test(u)) return json({ erro: "Cole o endereço do app da web do script (termina em /exec)." }, 400);
      await setAjuste(env, "apps_url", u).run();
      if (!u) { await registrar(env, quem, "desligou o script da planilha", ""); return pronto(); }
      try {
        const d = await chamarApps(env, { acao: "ler" });
        if (!d || !Array.isArray(d.cardapio)) throw new Error("o script não respondeu como esperado");
        await registrar(env, quem, "ligou o script da planilha", "");
        await emSegundoPlano(env, async () => { await puxarPlanilha(env, "script ligado"); await enviarAdicionais(env); });
        return pronto();
      } catch (e) { await setAjuste(env, "apps_url", "").run(); return json({ erro: "Não funcionou: " + e.message + ". Confira se o app da web foi implantado com acesso para \"Qualquer pessoa\"." }, 400); }
    }
    case "senha": {
      const a = await ajustes(env, "senha");
      if (typeof b.atual !== "string" || !(await confereSenha(b.atual, a.senha))) { await falhaLogin(env, ipDe(req)); return json({ erro: "Senha atual incorreta." }, 401); }
      if (senhaFraca(b.nova)) return json({ erro: "Use pelo menos 10 caracteres e evite sequências óbvias." }, 400);
      await env.DB.batch([
        setAjuste(env, "senha", await hashSenha(b.nova)),
        env.DB.prepare("DELETE FROM sessoes WHERE hash != ?").bind(s.hash),
      ]);
      await registrar(env, quem, "trocou a senha", "outros aparelhos foram desconectados");
      return json({ ok: true });
    }
    case "whatsapp": {
      // trocar o número que recebe os pedidos exige a senha de novo (protege contra um aparelho esquecido logado)
      const ip = ipDe(req);
      const espera = await bloqueioLogin(env, ip);
      if (espera) return json({ erro: `Muitas tentativas. Tente de novo em ${Math.ceil(espera / 60000)} min.` }, 429);
      const a = await ajustes(env, "senha");
      if (typeof b.senha !== "string" || b.senha.length > 128 || !(await confereSenha(b.senha, a.senha))) {
        await falhaLogin(env, ip); await registrar(env, quem, "senha errada", "ao trocar o WhatsApp");
        return json({ erro: "Senha incorreta." }, 401);
      }
      const principal = numeroZap(b.principal), reserva = b.reserva ? numeroZap(b.reserva) : "";
      if (!principal) return json({ erro: "Número de pedidos inválido. Use DDD + número, ex.: (75) 99119-8351." }, 400);
      if (b.reserva && !reserva) return json({ erro: "Número reserva inválido. Use DDD + número, ou deixe em branco." }, 400);
      const atuais = await env.DB.prepare("SELECT id, chave, categoria, item, descricao, preco, disponivel, pergunta FROM itens WHERE chave IN ('config/whatsapp', 'config/whatsapp-reserva')").all();
      const porChave = Object.fromEntries(atuais.results.map(x => [x.chave, x]));
      const ops = [], envios = [], mudou = [];
      for (const [chave, nome, num] of [["config/whatsapp", "WhatsApp", principal], ["config/whatsapp-reserva", "WhatsApp reserva", reserva]]) {
        const ex = porChave[chave], desc = num ? fmtZap(num) : "";
        if (ex && numeroZap(ex.descricao) === num) continue;
        if (!ex && !num) continue;
        if (ex && !num) { ops.push(env.DB.prepare("DELETE FROM itens WHERE id = ?").bind(ex.id)); envios.push({ antiga: ex, linha: null }); }
        else if (ex) { ops.push(env.DB.prepare("UPDATE itens SET descricao = ?, editado = ? WHERE id = ?").bind(desc, agora, ex.id)); envios.push({ antiga: ex, linha: { ...ex, descricao: desc } }); }
        else {
          const linha = { categoria: "Config", item: nome, descricao: desc, preco: 0, disponivel: "SIM", pergunta: "" };
          ops.push(env.DB.prepare("INSERT INTO itens (chave, categoria, item, descricao, preco, disponivel, pergunta, ordem, editado) VALUES (?, 'Config', ?, ?, 0, 'SIM', '', 99990, ?) ON CONFLICT(chave) DO UPDATE SET descricao = excluded.descricao, editado = excluded.editado").bind(chave, nome, desc, agora));
          envios.push({ antiga: null, linha });
        }
        mudou.push(`${nome}: ${ex ? ex.descricao : "—"} → ${desc || "—"}`);
      }
      if (!ops.length) return json({ ok: true, igual: true });
      await env.DB.batch(ops);
      await registrar(env, quem, "trocou o WhatsApp", mudou.join(" · "));
      plano(() => enviarLote(env, envios));
      return pronto();
    }
    case "sair": {
      await env.DB.prepare("DELETE FROM sessoes WHERE hash = ?").bind(s.hash).run();
      return json({ ok: true }, 200, { "Set-Cookie": apagaCookie });
    }
  }
  return json({ erro: "ação desconhecida" }, 404);
}

export async function limpezaPainel(env) {
  const agora = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessoes WHERE expira < ?").bind(agora),
      env.DB.prepare("DELETE FROM tentativas WHERE ultimo < ?").bind(agora - 2 * DIA),
      env.DB.prepare("DELETE FROM historico WHERE quando < ?").bind(agora - 120 * DIA),
    ]);
  } catch (e) { console.error("limpeza painel", e && e.message); }
}
