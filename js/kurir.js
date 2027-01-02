// Kurir toko: tombol di halaman toko, persetujuan di dasbor pedagang, dan langganan di halaman koordinator
(() => {
  const URL_ = 'https://lzcvykadtpqiqaebmmbh.supabase.co';
  const KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx6Y3Z5a2FkdHBxaXFhZWJtbWJoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODgwOTIzODMsImV4cCI6MjEwMzY2ODM4M30.uY4lkVvdYWW7bTR1gyvoQempvbMGNyHJQRYITKsKgtQ';
  const rpc = (fn, body) => fetch(`${URL_}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(async r => { const j = await r.json(); if (!r.ok || (j && j.error)) throw new Error(j.error || j.message || 'Gagal'); return j; });
  const el = (tag, text, attrs = {}) => { const e = Object.assign(document.createElement(tag), attrs); if (text) e.textContent = text; return e; };

  async function tombol(box) {
    const wa = await rpc('kurir_wa', { p_vendor: box.dataset.v }).catch(() => null);
    if (!wa) return;
    const pesan = `Halo Admin Kurir JajanDekat, saya mau pesan dari ${box.dataset.n}.\nPesanan:\nAlamat antar (kirim lokasi):\nNama:`;
    box.append(el('a', '🛵 Antar pakai Kurir', { className: 'vs-btn ghost wide', target: '_blank', rel: 'noopener', href: `https://wa.me/${wa}?text=${encodeURIComponent(pesan)}` }));
  }

  async function kartu(box, id, status) {
    let r;
    try { r = await rpc('kurir_toko_saya', { p_vendor: box.dataset.v, p_pin: myVendorPin, p_id: id || null, p_status: status || null }); }
    catch (e) { box.textContent = id ? e.message : ''; return; }
    box.textContent = '';
    if (!r.daftar.length) return;
    const card = el('div', '', { className: 'pd-card' });
    card.append(el('b', '🛵 Kurir toko Anda'), el('div', 'Jika disetujui, tombol kurir muncul di halaman toko. Anda bisa menghentikannya kapan saja.', { className: 'pd-card-ds' }));
    r.daftar.forEach(k => {
      card.append(el('div', k.kurir + (k.status === 'menunggu' ? ' ingin menjadi kurir toko Anda' : ' · aktif')));
      const aksi = k.status === 'menunggu' ? [['Setuju', 'disetujui'], ['Tolak', 'ditolak']] : [['Hentikan', 'dihentikan']];
      aksi.forEach(([label, s]) => card.append(el('button', label, { type: 'button', className: 'follow-btn', onclick: () => kartu(box, k.id, s) })));
    });
    box.append(card);
  }

  async function koor(root, aksi, driver, vendor) {
    let r;
    try { r = await rpc('kurir_koor', { p_whatsapp: cred.wa, p_pin: cred.pin, p_action: aksi, p_driver: driver || null, p_vendor: vendor || null }); }
    catch (e) { alert(e.message); return; }
    const s = el('section', '', { className: 'card', id: 'kurir-koor' });
    s.append(el('h2', '🛵 Toko langganan kurir'));
    const pilih = (data) => { const p = el('select'); data.forEach(x => p.append(el('option', x.name, { value: x.id }))); return p; };
    const d = pilih(r.kurir), v = pilih(r.toko);
    s.append(el('p', 'Toko harus menyetujui dari akunnya.', { className: 'mu' }), d, v,
      el('button', 'Ajukan ke toko', { className: 'p', type: 'button', disabled: !r.kurir.length, onclick: () => koor(root, 'ajukan', d.value, v.value) }));
    r.langganan.forEach(l => {
      const baris = el('p', `${l.toko} — ${l.kurir} (${l.status}) `);
      if (l.status === 'menunggu' || l.status === 'disetujui') baris.append(el('button', 'Hentikan', { type: 'button', onclick: () => koor(root, 'hentikan', l.driver, l.vendor) }));
      s.append(baris);
    });
    document.getElementById('kurir-koor')?.remove();
    root.append(s);
  }

  let sibuk = false;
  new MutationObserver(() => {
    document.querySelectorAll('[data-kurir]:not([data-siap])').forEach(b => {
      b.dataset.siap = '1';
      if (b.dataset.kurir === 'tombol') tombol(b);
      else if (typeof myVendorPin !== 'undefined' && myVendorPin) kartu(b);
    });
    const root = document.getElementById('app');
    if (root && location.pathname.includes('koordinator') && document.getElementById('gf') && !document.getElementById('kurir-koor') && !sibuk) {
      sibuk = true; koor(root, 'list').finally(() => setTimeout(() => { sibuk = false; }, 1500));
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
