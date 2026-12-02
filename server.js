// Servidor do site FELUX (sem dependências).
// - Serve o site e as imagens.
// - /admin: painel para editar produtos, preços, descontos e informações da loja.
// - Os dados ficam em DATA_DIR (no Railway, monte um Volume em /data).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/data') ? '/data' : path.join(ROOT, 'data', 'local'));
const DATA_FILE = path.join(DATA_DIR, 'site.json');
const UPLOADS = path.join(DATA_DIR, 'uploads');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('felux:' + ADMIN_PASSWORD).digest('hex');
const SESSION_HOURS = 12;
const LEADS_FILE = path.join(DATA_DIR, 'leads.json');
const readLeads = () => { try { return JSON.parse(fs.readFileSync(LEADS_FILE, 'utf8')); } catch { return []; } };
const writeLeads = l => { const t = LEADS_FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(l, null, 2)); fs.renameSync(t, LEADS_FILE); };
const leadHits = new Map();
const jread = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const jwrite = (f, v) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 2)); fs.renameSync(t, f); };
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json'), CUST_FILE = path.join(DATA_DIR, 'customers.json');
const phoneKey = v => String(v || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '').slice(-11);
const r2 = n => Math.round(n * 100) / 100;
// saldo de cashback: créditos expiram; débitos consomem primeiro os créditos que vencem antes
function cashbackBalance(c, at = Date.now()) {
  const credits = (c.ledger || []).filter(e => e.type === 'credit').map(e => ({ ...e, left: e.amount })).sort((a, b) => a.expires - b.expires);
  (c.ledger || []).filter(e => e.type === 'debit').sort((a, b) => a.date - b.date).forEach(dbt => {
    let need = dbt.amount;
    for (const cr of credits) { if (need <= 0) break; if (cr.date > dbt.date || cr.expires < dbt.date) continue; const u = Math.min(cr.left, need); cr.left -= u; need -= u; }
  });
  const live = credits.filter(cr => cr.expires >= at && cr.left > 0.004);
  return { balance: r2(live.reduce((s, cr) => s + cr.left, 0)), nextExpiry: live.length ? live[0].expires : null };
}
// mesma conta do site, refeita no servidor com os preços salvos
function priceOrder(d, items, opts) {
  const byId = Object.fromEntries(d.products.filter(p => p.active !== false).map(p => [p.id, p]));
  const lines = [];
  for (const it of (Array.isArray(items) ? items : []).slice(0, 20)) {
    const p = byId[it.pid]; if (!p) continue; const v = (p.variants || [])[0] || {}; if (v.inStock === false) continue;
    const u = v.price == null ? null : (v.salePrice != null && v.salePrice < v.price ? v.salePrice : v.price); if (u == null) continue;
    const q = Math.max(1, Math.min(99, Math.round(Number(it.qty) || 1)));
    lines.push({ pid: p.id, name: p.name, weight: p.weight || '', category: p.category || 'areia', unit: u, qty: q, total: r2(u * q) });
  }
  const subtotal = r2(lines.reduce((s, l) => s + l.total, 0));
  const areiaUnits = lines.filter(l => l.category === 'areia').reduce((s, l) => s + l.qty, 0);
  const areiaSub = r2(lines.filter(l => l.category === 'areia').reduce((s, l) => s + l.total, 0));
  const s = d.settings, club = s.club || {}, isClub = !!opts.club && club.active !== false && (club.pct || 0) > 0;
  let discount = 0, discountLabel = '';
  if (!isClub) {
    const tp = (s.volumeTiers || []).reduce((m, x) => areiaUnits >= x.min ? Math.max(m, x.pct) : m, 0);
    const c = (s.coupons || []).find(c => c.active && c.code === String(opts.coupon || '').trim().toUpperCase() && c.pct > 0);
    const dt = r2(areiaSub * tp / 100), dc = c ? r2(subtotal * c.pct / 100) : 0;
    if (dc >= dt && dc > 0) { discount = dc; discountLabel = `Cupom ${c.code} (${c.pct}%)`; } else if (dt > 0) { discount = dt; discountLabel = `Leve mais, pague menos (${tp}%)`; }
  }
  const afterDiscount = r2(subtotal - discount);
  const freeShip = isClub && afterDiscount >= (club.freeShipping ?? 269.9);
  return { lines, subtotal, discount, discountLabel, afterDiscount, isClub, cashbackPct: isClub ? club.pct : 0,
    cashbackEarn: isClub ? r2(afterDiscount * club.pct / 100) : 0, freeShip };
}

fs.mkdirSync(UPLOADS, { recursive: true });

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.mp4': 'video/mp4', '.webm': 'video/webm'
};
const PUBLIC = new Set(['index.html', 'robots.txt', 'sitemap.xml']);

// ---------- dados ----------
const DEFAULTS = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'default.json'), 'utf8'));
function readData() {
  let d; try { d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return DEFAULTS(); }
  // dados salvos antes das páginas de produto: completa com os textos padrão
  const def = DEFAULTS(), byId = Object.fromEntries(def.products.map(p => [p.id, p]));
  if (!d.products.some(p => Array.isArray(p.variants))) {
    // formato antigo (Milho, Mista, Mandioca como produtos): vira Finos/Mistos/Grossos com versões,
    // levando preço, promoção, link e estoque de cada matéria-prima para as três granulações
    const old = Object.fromEntries(d.products.map(p => [p.id, p]));
    d.products = def.products.map(p => ({ ...p, variants: p.variants.map(v => {
      const o = old[v.id]; return o ? { ...v, price: o.price ?? null, salePrice: o.salePrice ?? null, buyUrl: o.buyUrl || '', inStock: o.inStock !== false } : v;
    }) }));
  }
  // Grãos Grossos virou Grãos Médios (embalagens novas): leva preços, links, estoque e fotos extras
  const gi = d.products.findIndex(p => p.id === 'grossos');
  if (gi >= 0 && !d.products.some(p => p.id === 'medios') && byId.medios) {
    const old = d.products[gi], m = JSON.parse(JSON.stringify(byId.medios));
    m.badge = old.badge || ''; m.active = old.active !== false;
    m.variants.forEach(v => { const o = (old.variants || []).find(x => x.id === v.id); if (o) Object.assign(v, { price: o.price ?? null, salePrice: o.salePrice ?? null, buyUrl: o.buyUrl || '', inStock: o.inStock !== false, gallery: o.gallery || [] }); });
    d.products[gi] = m;
    const order = def.products.map(p => p.id); d.products.sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99));
  }
  d.products.forEach(p => {
    const dp = byId[p.id];
    if (!p.color && dp) p.color = dp.color;
    // embalagens geradas antigas viram as fotos oficiais
    const OLDV = { '#1F3F86': 'milho', '#8E3B22': 'mandioca', '#2B6144': 'mista' }; // cores antigas das versões
    (p.variants || []).forEach(v => { if (OLDV[(v.color || '').toUpperCase()] === v.id && dp) { const dv = dp.variants.find(x => x.id === v.id); if (dv) v.color = dv.color; } });
    (p.variants || []).forEach(v => { const m = /^assets\/packs\/felux-(finos|mistos|grossos)-[a-z]+\.webp$/.exec(v.image || ''); if (m) v.image = `assets/packs/felux-${m[1] === 'grossos' ? 'medios' : m[1]}.webp`; });
  });
  d.products.forEach(p => { if (!p.page) p.page = (byId[p.id] && byId[p.id].page) || null; });
  // versões salvas antes das fotos extras recebem as fotos padrão (ex.: foto real do grão)
  d.products.forEach(p => (p.variants || []).forEach(v => { if (!Array.isArray(v.gallery)) v.gallery = []; }));
  // fotos padrão novas entram uma vez nos dados salvos; se forem removidas no painel, não voltam
  const applied = new Set(d.appliedDefaults || []);
  def.products.forEach(dp => (dp.variants || []).forEach(dv => (dv.gallery || []).forEach(g => {
    const key = `${dp.id}/${dv.id}/${g}`; if (applied.has(key)) return;
    const sp = d.products.find(x => x.id === dp.id), sv = sp && (sp.variants || []).find(x => x.id === dv.id);
    if (sv && !sv.gallery.includes(g)) sv.gallery.push(g);
    applied.add(key);
  })));
  // linha exclusiva de milho (comunicada como "base de planta"): uma vez só, tira as outras versões e
  // troca nomes e destaques antigos pelos da embalagem; o que foi editado no painel é mantido
  if (!applied.has('linha-base-planta-v1')) {
    const OLDN = { 'FELUX Grãos Finos': 'finos', 'FELUX Grãos Médios': 'medios', 'FELUX Grãos Mistos': 'mistos', 'FELUX Grãos Grossos': 'medios' };
    d.products.forEach(p => {
      const dp = byId[p.id]; if (!dp) return;
      if (OLDN[p.name] === p.id) p.name = dp.name;
      if ((p.variants || []).some(v => v.id === 'milho')) {
        p.variants = p.variants.filter(v => v.id === 'milho');
        const dv = dp.variants[0]; p.variants[0].label = dv.label; p.variants[0].composition = dv.composition;
        p.variants[0].gallery = (p.variants[0].gallery || []).filter(g => !/mandioca/.test(g));
      }
      p.bullets = dp.bullets;
    });
    applied.add('linha-base-planta-v1');
  }
  // WhatsApp oficial de compras e representantes: entra uma vez se o painel ainda estava sem número
  if (!applied.has('whatsapp-44991292930')) { if (!(d.settings.whatsapp || '').trim()) d.settings.whatsapp = def.settings.whatsapp; applied.add('whatsapp-44991292930'); }
  // mensagens automáticas do WhatsApp: preenche as que ainda não existem; a mensagem geral antiga padrão vira a nova
  if (!d.settings.whatsappBuyMessage) d.settings.whatsappBuyMessage = def.settings.whatsappBuyMessage;
  if (!d.settings.whatsappRepMessage) d.settings.whatsappRepMessage = def.settings.whatsappRepMessage;
  if (!d.settings.whatsappMessage || d.settings.whatsappMessage === 'Olá! Quero comprar a areia FELUX.') d.settings.whatsappMessage = def.settings.whatsappMessage;
  if (!applied.has('email-comercial')) { if (!d.settings.email) d.settings.email = def.settings.email; applied.add('email-comercial'); }
  // troca do número oficial: (44) 99129-2930 -> (44) 99999-3262
  if (!applied.has('whatsapp-44999993262')) { if (['', '44991292930', '5544991292930'].includes((d.settings.whatsapp || '').replace(/\D/g, ''))) d.settings.whatsapp = def.settings.whatsapp; applied.add('whatsapp-44999993262'); }
  // foto de torrão nos cartões e preço inicial de R$ 69,90 (uma vez; promoções ficam no painel)
  if (!applied.has('cartao-torrao-preco-6990')) {
    d.products.forEach(p => { const dp = byId[p.id];
      if (!p.cardImage && dp) p.cardImage = dp.cardImage;
      (p.variants || []).forEach(v => { if (v.price == null) { v.price = 69.9; v.salePrice = null; } });
    });
    applied.add('cartao-torrao-preco-6990');
  }
  if (d.settings.whatsappBuyMessage === 'Olá! Gostaria de adquirir a areia FELUX {produto} {peso}.') d.settings.whatsappBuyMessage = def.settings.whatsappBuyMessage; // passa a incluir a quantidade
  // foto real do torrão dos Grãos mistos (se o cartão ainda usa a imagem gerada)
  if (!applied.has('torrao-mistos-real')) { const m = d.products.find(p => p.id === 'mistos'); if (m && (!m.cardImage || m.cardImage === 'assets/scenes/torrao-mistos.webp')) m.cardImage = 'assets/photos/torrao-mistos-real.webp'; applied.add('torrao-mistos-real'); }
  // atualização de 24/11: textos das granulações, especificações da ficha técnica, contatos e CNPJ
  if (!applied.has('conteudo-2026-11-24')) {
    d.products.forEach(p => { const dp = byId[p.id]; if (!dp) return;
      if (!p.tagline) p.tagline = dp.tagline;
      if (p.page && dp.page) p.page.specs = dp.page.specs;
      // descrição e destaque antigos padrão (sem os textos novos) viram os da FELUX
      if (p.page && dp.page && /^A FELUX Grãos/i.test(p.page.description || '') && !/médicos veterinários/.test(p.page.description || '')) { p.page.description = dp.page.description; p.page.chip = dp.page.chip; }
    });
    const st = d.settings;
    if (!st.cnpj || st.cnpj === '00.000.000/0001-00') st.cnpj = def.settings.cnpj;
    if (!st.email || st.email === 'comercial@felux.com.br') st.email = def.settings.email;
    if (!st.sac) st.sac = def.settings.sac;
    if (!st.city) st.city = def.settings.city;
    applied.add('conteudo-2026-11-24');
  }
  // descontos: leve mais pague menos (2 = 3%, 3 = 4%, 4+ = 5%) e cupom de recompra VOLTEI10 (10%)
  if (!applied.has('descontos-2026-11-24')) {
    const st = d.settings;
    if (!Array.isArray(st.volumeTiers) || !st.volumeTiers.length) st.volumeTiers = def.settings.volumeTiers;
    st.coupons = (st.coupons || []).map(c => ({ public: !!c.active, pct: c.pct ?? (Number((/(\d+)\s*%/.exec(c.text || '') || [])[1]) || 0), ...c }));
    def.settings.coupons.forEach(dc => { if (!st.coupons.some(c => c.code === dc.code)) st.coupons.push(dc); });
    applied.add('descontos-2026-11-24');
  }
  if (!applied.has('clube-essencial')) { if (!d.settings.club) d.settings.club = def.settings.club; applied.add('clube-essencial'); }
  // brinde sortido, frete grátis acima de R$ 269,90 e textos legais (Política de Privacidade e Termos de Uso)
  if (!applied.has('clube-brinde-frete-legal')) {
    const c = d.settings.club, dc = def.settings.club;
    if (c) {
      if (!c.gift || ['Brinde exclusivo para assinantes', 'Brinde sortido para assinantes'].includes(c.gift)) c.gift = dc.gift;
      if (!c.shipping || c.shipping === 'Frete especial para assinantes') c.shipping = dc.shipping;
      if (c.terms) {
        const sec = (txt, n) => (txt.match(new RegExp('(^|\\n\\n)' + n + '\\. [^\\n]*\\n[^\\n]*')) || [])[0];
        [5, 6].forEach(n => { const o = sec(c.terms, n), nw = sec(dc.terms, n); if (o && nw && /exclusivo|condições especiais de frete/.test(o)) c.terms = c.terms.replace(o, nw); });
        c.terms = c.terms.replace('O assinante tem 15% de desconto', 'O assinante tem {desconto}% de desconto');
      }
    }
    if (!d.settings.legal || !d.settings.legal.privacy) d.settings.legal = def.settings.legal;
    applied.add('clube-brinde-frete-legal');
  }
  // Seca Xixi, categorias e clube com cashback (27/11)
  if (!applied.has('seca-xixi-cashback')) {
    d.products.forEach(p => { if (!p.category) p.category = (byId[p.id] && byId[p.id].category) || 'areia'; });
    if (!d.products.some(p => p.id === 'seca-xixi') && byId['seca-xixi']) d.products.push(JSON.parse(JSON.stringify(byId['seca-xixi'])));
    const c = d.settings.club, dc = def.settings.club;
    if (c) {
      c.cashbackDays = c.cashbackDays || dc.cashbackDays; if (c.freeShipping == null) c.freeShipping = 269.9;
      if (c.terms && /\n4\. Desconto\n/.test('\n' + c.terms)) {
        const sec = (txt, n) => (txt.match(new RegExp('(^|\\n\\n)' + n + '\\. [^\\n]*\\n[^\\n]*')) || [])[0];
        [1, 4, 6].forEach(n => { const o = sec(c.terms, n), nw = sec(dc.terms, n); if (o && nw) c.terms = c.terms.replace(o, nw); });
      }
    }
    if (d.settings.legal && d.settings.legal.privacy) d.settings.legal.privacy = d.settings.legal.privacy.replace("Clube FELUX Essencial: nome, contatos, CEP, granulação, quantidade e frequência das entregas.", "Clube FELUX Essencial e cashback: nome, contatos, CEP, granulação, quantidade e frequência das entregas, e o saldo e o histórico de cashback, vinculados ao seu WhatsApp e e-mail.");
    applied.add('seca-xixi-cashback');
  }
  d.appliedDefaults = [...applied];
  // textos e imagens padrão antigos (nunca editados no painel) viram os novos; a dica do tapete sai
  let up = {}; try { up = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'updates.json'), 'utf8')); } catch {}
  const T = up.text || {}, I = up.img || {}, fix = v => (typeof v === 'string' && T[v]) || v;
  d.products.forEach(p => {
    p.bullets = (p.bullets || []).map(fix);
    const pg = p.page; if (!pg) return;
    p.tagline = fix(p.tagline);
    pg.chip = fix(pg.chip); pg.description = fix(pg.description);
    if (/tapete anti-rastro/i.test(pg.tip || '')) pg.tip = '';
    // a linha é comunicada como "base de planta": tira a escolha de matéria-prima dos textos padrão antigos
    pg.description = (pg.description || '').replace(/ Escolha entre milho, mandioca ou milho \+ mandioca\./g, '').replace('junta grãos finos e grossos:', 'junta grãos de vários tamanhos:').replace(/^A FELUX Grãos (Finos|Médios|Mistos)/, (m, g) => 'A FELUX Grãos ' + g.toLowerCase());
    (pg.specs || []).forEach(x => { if (x.value === 'Mista (grãos finos e grossos)') x.value = 'Mista (grãos de vários tamanhos)'; });
    (pg.sections || []).forEach(x => { x.title = fix(x.title); x.text = fix(x.text); if (I[x.image]) [x.image, x.round] = I[x.image]; });
    if (I[p.cardImage]) p.cardImage = I[p.cardImage][0]; // foto padronizada dos grãos
  });
  // imagem gerada antiga do bloco dos Grãos Mistos vira a foto real, se ninguém trocou
  d.products.forEach(p => ((p.page && p.page.sections) || []).forEach(s => { if (s.image === 'assets/scenes/torrao-mistos.webp') s.image = 'assets/photos/mistos-milho-grao-wide.webp'; }));
  if (!d.settings.cycle) d.settings.cycle = def.settings.cycle;
  return d;
}
function writeData(data) {
  if (fs.existsSync(DATA_FILE)) fs.copyFileSync(DATA_FILE, DATA_FILE + '.bak');
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const money = v => { if (v === '' || v === null || v === undefined) return null; const n = Math.round(Number(String(v).replace(',', '.')) * 100) / 100; return Number.isFinite(n) && n >= 0 && n < 100000 ? n : null; };
const url = v => { const s = str(v, 500); return /^(https?:\/\/|#|\/|assets\/|uploads\/)/i.test(s) || s === '' ? s : ''; };
const color = v => (/^#[0-9a-f]{6}$/i.test(v) ? v : '#242424');
function cleanPage(pg) {
  pg = pg && typeof pg === 'object' ? pg : {};
  return {
    chip: str(pg.chip, 40), statement: str(pg.statement, 160), description: str(pg.description, 800),
    sections: (Array.isArray(pg.sections) ? pg.sections : []).slice(0, 8).map(x => ({ title: str(x.title, 120), text: str(x.text, 800), image: url(x.image), round: !!x.round })).filter(x => x.title || x.text),
    tip: str(pg.tip, 300), quote: str(pg.quote, 400),
    specs: (Array.isArray(pg.specs) ? pg.specs : []).slice(0, 16).map(x => ({ label: str(x.label, 40), value: str(x.value, 120) })).filter(x => x.label && x.value)
  };
}
function clean(input) {
  const s = input.settings || {};
  const products = (Array.isArray(input.products) ? input.products : []).slice(0, 40).map((p, i) => {
    let id = str(p.id, 40).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'produto-' + (i + 1);
    const vseen = new Set();
    const variants = (Array.isArray(p.variants) ? p.variants : []).slice(0, 12).map((v, j) => {
      let vid = str(v.id, 30).toLowerCase().replace(/[^a-z0-9]/g, '') || 'v' + (j + 1);
      while (vseen.has(vid)) vid += '2'; vseen.add(vid);
      let price = money(v.price), salePrice = money(v.salePrice);
      if (salePrice !== null && (price === null || salePrice >= price)) salePrice = null; // promoção só se for menor que o preço
      return { id: vid, label: str(v.label, 40) || 'Versão', color: color(v.color), image: url(v.image), composition: str(v.composition, 80),
               price, salePrice, buyUrl: url(v.buyUrl), inStock: v.inStock !== false,
               gallery: (Array.isArray(v.gallery) ? v.gallery : []).map(url).filter(Boolean).slice(0, 8) };
    });
    return {
      id, category: p.category === 'acessorio' ? 'acessorio' : 'areia', name: str(p.name, 80) || 'Produto', tag: str(p.tag, 80), color: color(p.color), weight: str(p.weight, 20),
      bullets: (Array.isArray(p.bullets) ? p.bullets : []).map(b => str(b, 160)).filter(Boolean).slice(0, 6),
      badge: str(p.badge, 30), tagline: str(p.tagline, 160), cardImage: url(p.cardImage), active: p.active !== false, variants, page: cleanPage(p.page)
    };
  });
  const seen = new Set(); products.forEach(p => { while (seen.has(p.id)) p.id += '-2'; seen.add(p.id); });
  return {
    appliedDefaults: (Array.isArray(input.appliedDefaults) ? input.appliedDefaults : []).filter(x => typeof x === 'string').slice(0, 200),
    settings: {
      whatsapp: str(s.whatsapp, 20).replace(/\D/g, ''),
      whatsappMessage: str(s.whatsappMessage, 200),
      whatsappBuyMessage: str(s.whatsappBuyMessage, 300),
      whatsappRepMessage: str(s.whatsappRepMessage, 300),
      instagram: str(s.instagram, 60),
      email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(s.email, 120)) ? str(s.email, 120).toLowerCase() : '',
      cnpj: str(s.cnpj, 30),
      sac: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(s.sac, 120)) ? str(s.sac, 120).toLowerCase() : '',
      city: str(s.city, 60),
      announcement: { active: !!(s.announcement && s.announcement.active), text: str(s.announcement && s.announcement.text, 140), link: url(s.announcement && s.announcement.link) },
      stores: (Array.isArray(s.stores) ? s.stores : []).slice(0, 8).map(x => ({ name: str(x.name, 40), url: url(x.url) })).filter(x => x.name),
      cycle: { title: str(s.cycle && s.cycle.title, 80), text: str(s.cycle && s.cycle.text, 1500) },
      coupons: (Array.isArray(s.coupons) ? s.coupons : []).slice(0, 20).map(c => ({ code: str(c.code, 30).toUpperCase().replace(/\s+/g, ''), text: str(c.text, 100),
        pct: Math.max(0, Math.min(90, Math.round(Number(c.pct) || 0))), active: !!c.active, public: !!c.public })).filter(c => c.code),
      club: { active: !!(s.club && s.club.active), name: str(s.club && s.club.name, 60) || 'Clube FELUX Essencial',
        pct: Math.max(0, Math.min(50, Math.round(Number(s.club && s.club.pct) || 0))), gift: str(s.club && s.club.gift, 120),
        shipping: str(s.club && s.club.shipping, 120), terms: str(s.club && s.club.terms, 8000),
        cashbackDays: Math.max(7, Math.min(365, Math.round(Number(s.club && s.club.cashbackDays) || 90))), freeShipping: money(s.club && s.club.freeShipping) ?? 269.9 },
      legal: { privacy: str(s.legal && s.legal.privacy, 20000), terms: str(s.legal && s.legal.terms, 20000) },
      volumeTiers: (Array.isArray(s.volumeTiers) ? s.volumeTiers : []).slice(0, 6).map(x => ({ min: Math.max(2, Math.min(99, Math.round(Number(x.min) || 0))), pct: Math.max(0, Math.min(50, Math.round(Number(x.pct) || 0))) }))
        .filter(x => x.pct > 0).sort((a, b) => a.min - b.min)
    },
    products
  };
}
function publicData() {
  const d = readData();
  return { settings: d.settings, products: d.products.filter(p => p.active) };
}

// ---------- sessão ----------
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
function makeSession() { const exp = Date.now() + SESSION_HOURS * 3600e3; const v = 'admin.' + exp; return v + '.' + sign(v); }
function isAdmin(req) {
  const m = /(?:^|;\s*)felux_admin=([^;]+)/.exec(req.headers.cookie || ''); if (!m || !ADMIN_PASSWORD) return false;
  const [who, exp, sig] = decodeURIComponent(m[1]).split('.');
  const expect = sign(who + '.' + exp);
  return who === 'admin' && Number(exp) > Date.now() && sig && sig.length === expect.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}
const attempts = new Map(); // limite de tentativas de login por IP
function tooMany(ip) {
  const now = Date.now(), a = (attempts.get(ip) || []).filter(t => now - t < 15 * 60e3);
  attempts.set(ip, a); return a.length >= 8;
}

// ---------- utilidades HTTP ----------
function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': isObj ? TYPES['.json'] : 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too_big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad_json')); } });
    req.on('error', reject);
  });
}
function serveFile(res, file, cache, req) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Página não encontrada');
    const ext = path.extname(file).toLowerCase(), type = TYPES[ext] || 'application/octet-stream';
    const head = { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes' };
    // vídeo: entrega em partes (o Safari/iPhone exige)
    const m = req && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? +m[1] : st.size - +m[2], end = m[1] && m[2] ? +m[2] : st.size - 1;
      if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...head, 'Content-Length': st.size });
    if (req && req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- rotas ----------
async function api(req, res, route) {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const json = /application\/json/.test(req.headers['content-type'] || '');
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';

  if (route === 'site' && req.method === 'GET') return send(res, 200, publicData(), { 'Cache-Control': 'no-cache' });

  // cadastro de revendedor (público, com limite por IP)
  // saldo de cashback: WhatsApp + e-mail precisam bater com o cadastro
  if (route === 'cashback' && req.method === 'POST') {
    if (!json) return send(res, 415, { error: 'Formato inválido' });
    const now = Date.now(), h = (leadHits.get('cb' + ip) || []).filter(t => now - t < 600e3);
    if (h.length >= 10) return send(res, 429, { error: 'Muitas consultas. Tente em alguns minutos.' });
    h.push(now); leadHits.set('cb' + ip, h);
    const b = await readBody(req, 2e3).catch(() => ({}));
    const c = jread(CUST_FILE, {})[phoneKey(b.phone)];
    if (!c || !c.email || c.email !== str(b.email, 120).toLowerCase()) return send(res, 200, { balance: 0, found: false });
    return send(res, 200, { ...cashbackBalance(c), found: true });
  }
  // novo pedido: confere preços, descontos e cashback no servidor
  if (route === 'order' && req.method === 'POST') {
    if (!json) return send(res, 415, { error: 'Formato inválido' });
    const now = Date.now(), h = (leadHits.get('o' + ip) || []).filter(t => now - t < 3600e3);
    if (h.length >= 10) return send(res, 429, { error: 'Muitos pedidos seguidos. Fale com a gente pelo WhatsApp.' });
    const b = await readBody(req, 20e3).catch(() => null); if (!b || b.website) return send(res, 200, { ok: true });
    const cu = b.customer || {}, C = { name: str(cu.name, 80), phone: str(cu.phone, 20), email: str(cu.email, 120).toLowerCase(), cep: str(cu.cep, 12),
      street: str(cu.street, 120), number: str(cu.number, 20), extra: str(cu.extra, 80), district: str(cu.district, 80), city: str(cu.city, 80) };
    if (!C.name || phoneKey(C.phone).length < 10 || !C.cep || !C.street || !C.number || !C.city || !b.accept) return send(res, 400, { error: 'Preencha nome, WhatsApp, endereço completo e aceite os termos.' });
    const d = readData(), P = priceOrder(d, b.items, { club: b.club && b.club.on, coupon: b.coupon });
    if (!P.lines.length) return send(res, 400, { error: 'Seu carrinho está vazio ou os produtos estão indisponíveis.' });
    const customers = jread(CUST_FILE, {}), key = phoneKey(C.phone), cust = customers[key] || { ledger: [] };
    let cashbackUsed = 0;
    if (b.useCashback && cust.email && cust.email === C.email) cashbackUsed = Math.min(cashbackBalance(cust).balance, P.afterDiscount);
    cashbackUsed = r2(cashbackUsed);
    const orders = jread(ORDERS_FILE, []), seq = (orders.reduce((m, o) => Math.max(m, o.seq || 0), 0) || 1000) + 1;
    const o = { id: crypto.randomBytes(6).toString('hex'), seq, number: 'FX-' + seq, date: new Date().toISOString(), status: 'novo', customer: C,
      payment: str(b.payment, 20), notes: str(b.notes, 400), club: P.isClub ? { freq: str(b.club && b.club.freq, 20) || '30 dias' } : null,
      coupon: str(b.coupon, 30).toUpperCase(), ...P, cashbackUsed, total: r2(P.afterDiscount - cashbackUsed), cashbackCredited: false };
    if (cashbackUsed > 0) cust.ledger.push({ type: 'debit', amount: cashbackUsed, date: now, order: o.number });
    cust.name = C.name; cust.email = cust.email || C.email; cust.phone = C.phone; customers[key] = cust; jwrite(CUST_FILE, customers);
    orders.unshift(o); jwrite(ORDERS_FILE, orders.slice(0, 5000)); h.push(now); leadHits.set('o' + ip, h);
    return send(res, 200, { ok: true, number: o.number, total: o.total, subtotal: o.subtotal, discount: o.discount, discountLabel: o.discountLabel,
      cashbackUsed, cashbackEarn: o.cashbackEarn, freeShip: o.freeShip, lines: o.lines });
  }
  if (route === 'lead' && req.method === 'POST') {
    if (!json) return send(res, 415, { error: 'Formato inválido' });
    const now = Date.now(), h = (leadHits.get(ip) || []).filter(t => now - t < 3600e3);
    if (h.length >= 5) return send(res, 429, { error: 'Muitos envios. Tente mais tarde ou fale pelo WhatsApp.' });
    const b = await readBody(req, 8e3).catch(() => null);
    if (!b || b.website) return send(res, 200, { ok: true }); // campo isca contra robôs
    const L = { id: now.toString(36) + crypto.randomBytes(3).toString('hex'), date: new Date().toISOString(),
      name: str(b.name, 80), company: str(b.company, 100), cnpj: str(b.cnpj, 20), city: str(b.city, 80),
      phone: str(b.phone, 20), email: str(b.email, 120), type: str(b.type, 40), volume: str(b.volume, 40), message: str(b.message, 600), status: 'novo' };
    L.kind = b.kind === 'clube' ? 'clube' : 'revenda';
    if (L.kind === 'clube') Object.assign(L, { product: str(b.product, 40), qty: str(b.qty, 10), freq: str(b.freq, 20), cep: str(b.cep, 12), terms: !!b.terms });
    if (!L.name || (L.kind === 'revenda' && !L.company) || (!L.phone && !L.email) || (L.kind === 'clube' && !L.terms))
      return send(res, 400, { error: 'Preencha os campos obrigatórios.' });
    h.push(now); leadHits.set(ip, h);
    const all = readLeads(); all.unshift(L); writeLeads(all.slice(0, 2000));
    return send(res, 200, { ok: true });
  }
  if (route === 'admin/login' && req.method === 'POST') {
    if (!ADMIN_PASSWORD) return send(res, 503, { error: 'Painel desativado. Defina a variável ADMIN_PASSWORD no Railway.' });
    if (!json) return send(res, 415, { error: 'Formato inválido' });
    if (tooMany(ip)) return send(res, 429, { error: 'Muitas tentativas. Espere 15 minutos.' });
    const body = await readBody(req, 4e3).catch(() => ({}));
    const a = Buffer.from(String(body.password || '')), b = Buffer.from(ADMIN_PASSWORD);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { attempts.get(ip).push(Date.now()); return send(res, 401, { error: 'Senha incorreta.' }); }
    attempts.delete(ip);
    return send(res, 200, { ok: true }, { 'Set-Cookie': `felux_admin=${makeSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${secure}` });
  }
  if (route === 'admin/logout' && req.method === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': `felux_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}` });
  if (route === 'admin/me') return send(res, 200, { admin: isAdmin(req), enabled: !!ADMIN_PASSWORD });

  if (!route.startsWith('admin/')) return send(res, 404, { error: 'Rota não encontrada' });
  if (!isAdmin(req)) return send(res, 401, { error: 'Entre com a senha do painel.' });
  if (req.method !== 'GET' && !json) return send(res, 415, { error: 'Formato inválido' });

  if (route === 'admin/orders' && req.method === 'GET') {
    const cs = jread(CUST_FILE, {});
    return send(res, 200, jread(ORDERS_FILE, []).map(o => ({ ...o, balance: cs[phoneKey(o.customer.phone)] ? cashbackBalance(cs[phoneKey(o.customer.phone)]).balance : 0 })), { 'Cache-Control': 'no-store' });
  }
  if (route === 'admin/orders' && req.method === 'PUT') {
    const b = await readBody(req, 4e3).catch(() => ({}));
    const orders = jread(ORDERS_FILE, []), o = orders.find(x => x.id === b.id); if (!o) return send(res, 404, { error: 'Pedido não encontrado' });
    const ST = ['novo', 'pago', 'enviado', 'entregue', 'cancelado']; if (!ST.includes(b.status)) return send(res, 400, { error: 'Status inválido' });
    const customers = jread(CUST_FILE, {}), key = phoneKey(o.customer.phone), cust = customers[key] || { ledger: [], name: o.customer.name, email: o.customer.email, phone: o.customer.phone };
    const days = ((readData().settings.club || {}).cashbackDays) || 90;
    // cashback do clube entra quando o pagamento é confirmado e sai se o pedido for cancelado
    if (['pago', 'enviado', 'entregue'].includes(b.status) && o.isClub && !o.cashbackCredited && o.cashbackEarn > 0) {
      cust.ledger.push({ type: 'credit', amount: o.cashbackEarn, date: Date.now(), expires: Date.now() + days * 86400e3, order: o.number }); o.cashbackCredited = true;
    }
    if (b.status === 'cancelado') {
      cust.ledger = cust.ledger.filter(e => e.order !== o.number); o.cashbackCredited = false;
    } else if (o.status === 'cancelado' && o.cashbackUsed > 0 && !cust.ledger.some(e => e.type === 'debit' && e.order === o.number)) {
      cust.ledger.push({ type: 'debit', amount: o.cashbackUsed, date: Date.now(), order: o.number });
    }
    o.status = b.status; customers[key] = cust; jwrite(CUST_FILE, customers); jwrite(ORDERS_FILE, orders);
    return send(res, 200, { ok: true, balance: cashbackBalance(cust).balance });
  }
  if (route === 'admin/leads' && req.method === 'GET') return send(res, 200, readLeads(), { 'Cache-Control': 'no-store' });
  if (route === 'admin/leads' && req.method === 'PUT') {
    const b = await readBody(req, 4e3).catch(() => ({}));
    const all = readLeads(), L = all.find(x => x.id === b.id); if (!L) return send(res, 404, { error: 'Cadastro não encontrado' });
    if (b.delete) all.splice(all.indexOf(L), 1); else if (['novo', 'em contato', 'cliente', 'descartado'].includes(b.status)) L.status = b.status;
    writeLeads(all); return send(res, 200, { ok: true });
  }
  if (route === 'admin/data' && req.method === 'GET') return send(res, 200, readData(), { 'Cache-Control': 'no-store' });
  if (route === 'admin/data' && req.method === 'PUT') {
    const body = await readBody(req, 300e3).catch(e => e);
    if (body instanceof Error) return send(res, 400, { error: 'Não foi possível ler os dados enviados.' });
    const data = clean(body); writeData(data); return send(res, 200, data);
  }
  if (route === 'admin/upload' && req.method === 'POST') {
    const body = await readBody(req, 6e6).catch(e => e);
    if (body instanceof Error) return send(res, 413, { error: 'Imagem muito grande. Envie até 4 MB.' });
    const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ''));
    if (!m) return send(res, 400, { error: 'Use uma imagem PNG, JPG ou WEBP.' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4 * 1024 * 1024) return send(res, 413, { error: 'Imagem muito grande. Envie até 4 MB.' });
    const name = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
    fs.writeFileSync(path.join(UPLOADS, name), buf);
    return send(res, 200, { url: 'uploads/' + name });
  }
  return send(res, 404, { error: 'Rota não encontrada' });
}

http.createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (pathname.startsWith('/api/')) return await api(req, res, pathname.slice(5).replace(/\/+$/, ''));
    const pm = /^\/produto\/([a-z0-9-]+)\/?$/.exec(pathname); // link bonito: /produto/milho
    if (pm) { res.writeHead(302, { Location: '/#' + pm[1] }); return res.end(); }
    if (pathname === '/admin' || pathname === '/admin/') return serveFile(res, path.join(ROOT, 'admin.html'), 'no-cache');
    if (pathname.startsWith('/uploads/')) {
      const f = path.normalize(path.join(UPLOADS, pathname.slice(9)));
      if (!f.startsWith(UPLOADS + path.sep)) return send(res, 404, 'Página não encontrada');
      return serveFile(res, f, 'public, max-age=31536000, immutable');
    }
    const rel = pathname.replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(ROOT, rel));
    const allowed = file.startsWith(path.join(ROOT, 'assets') + path.sep) || PUBLIC.has(rel);
    if (!allowed) return serveFile(res, path.join(ROOT, 'index.html'), 'no-cache');
    return serveFile(res, file, path.extname(file) === '.html' ? 'no-cache' : 'public, max-age=604800', req);
  } catch (e) {
    console.error(e); send(res, 500, 'Erro interno');
  }
}).listen(PORT, () => console.log(`FELUX no ar na porta ${PORT} · dados em ${DATA_DIR}${ADMIN_PASSWORD ? '' : ' · painel desativado (defina ADMIN_PASSWORD)'}`));
