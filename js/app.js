// ============================================
// JajanDekat — app.js
// Biaya nol: Leaflet+OpenStreetMap (peta) + Supabase free tier (data & realtime)
// ============================================

// Identitas pembeli/pedagang sederhana tanpa login (device id disimpan di localStorage).
// Dihitung SEBELUM membuat client Supabase supaya bisa dikirim sebagai header di setiap
// request — header ini dipakai oleh RLS di server untuk membatasi akses chat cuma ke
// pemiliknya (lihat migration step2_scope_chat_rls_to_device_owner).
function getDeviceId() {
  let id = localStorage.getItem('jd_device_id');
  if (!id) {
    id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('jd_device_id', id);
  }
  return id;
}
const deviceId = getDeviceId();

const isConfigured = !SUPABASE_URL.includes("ISI-PROJECT-ID");
let sb = null;
let initError = null;
try {
  if (isConfigured) {
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { 'x-device-id': deviceId } },
    });
  }
} catch (e) {
  initError = e;
  console.error('Gagal membuat koneksi Supabase:', e);
}

// Server kini membalas HTTP 401 (tanpa isi pesan) saat PIN salah supaya percobaan gagal
// tercatat permanen (lockout). Isi pesannya di sini agar semua layar tetap menampilkan "PIN salah".
if (sb && typeof sb.rpc === 'function') {
  const _origRpc = sb.rpc.bind(sb);
  sb.rpc = function (...args) {
    const builder = _origRpc(...args);
    if (builder && typeof builder.then === 'function') {
      const _origThen = builder.then.bind(builder);
      builder.then = function (onOk, onFail) {
        return _origThen((res) => {
          try {
            if (res && res.error && res.status === 401 && !res.error.message) {
              res.error.message = 'PIN salah';
            }
          } catch (e) {}
          return res;
        }).then(onOk, onFail);
      };
    }
    return builder;
  };
}
let referralCodeFromLink = null;

// ---------- PENCATATAN EVENT (ringan; server yang menyaring duplikat & membatasi laju) ----------
// device di-hash di server (md5), jadi tidak ada data pribadi yang tersimpan di tabel event.
function jdTrack(type, opts = {}) {
  try {
    if (!sb) return;
    const r = sb.rpc('jd_log_event', {
      p_type: type,
      p_region_id: opts.regionId || null,
      p_ojek_id: opts.ojekId || null,
      p_group_id: opts.groupId || null,
    });
    if (r && r.then) r.then(() => {}, () => {});
  } catch (e) {}
}
// kind: 'view' | 'wa' | 'chat' | 'route' (RPC jd_track_vendor_event sudah ada di server)
function jdTrackVendor(vendorId, kind) {
  try {
    if (!sb || !vendorId) return;
    const r = sb.rpc('jd_track_vendor_event', { p_vendor_id: vendorId, p_kind: kind });
    if (r && r.then) r.then(() => {}, () => {});
  } catch (e) {}
}
window.__jdTrackVendor = jdTrackVendor; // dipakai onclick di HTML string

// Saklar fitur chat dalam app. false = disembunyikan dari tampilan (fokus ke chat WhatsApp).
// Ubah ke true untuk menghidupkannya lagi. Di server (RLS Supabase) chat tetap dibatasi khusus pedagang Premium.
const CHAT_DALAM_APP_AKTIF = false;

// Versi Ketentuan Layanan & Kebijakan Privasi yang berlaku saat ini. Dikirim ke RPC register_vendor
// dan dicatat di tabel vendor_consents supaya ada jejak persetujuan per pedagang. Naikkan nilai ini
// (mis. jadi tanggal revisi terbaru) kalau isi terms.html/privacy.html berubah signifikan.
const CONSENT_VERSION = '1.0';

// ---------- WEB PUSH: minta izin & simpan langganan ----------
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

let pushAsked = false;

// Wilayah kasar pembeli (NAMA kabupaten/kecamatan/provinsi, bukan koordinat) untuk menarget notifikasi per wilayah.
// Di-cache di perangkat supaya layanan geocoding tidak dipanggil tiap app dibuka.
const BUYER_REGION_CACHE_KEY = 'jd_buyer_region';
let buyerRegionId = null;

function readBuyerRegionCache() {
  try {
    const c = JSON.parse(localStorage.getItem(BUYER_REGION_CACHE_KEY) || 'null');
    if (!c || !c.ts) return null;
    const ttl = (c.names && c.names.length) ? 6 * 3600 * 1000 : 30 * 60 * 1000; // hasil kosong dicoba lagi lebih cepat
    return (Date.now() - c.ts < ttl) ? c : null;
  } catch (e) { return null; }
}

async function getBuyerRegion() {
  const cached = readBuyerRegionCache();
  if (cached) { buyerRegionId = cached.region_id || null; return cached; }
  if (!buyerLoc) return { names: null, region_id: buyerRegionId };
  let names = null;
  let regionId = null;
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${buyerLoc.lat}&lon=${buyerLoc.lng}&zoom=12&addressdetails=1`);
    const json = await res.json();
    const a = json.address || {};
    const found = [a.city_district, a.suburb, a.municipality, a.county, a.city, a.state_district, a.state].filter(Boolean);
    if (found.length) {
      names = found;
      const { data } = await sb.rpc('resolve_region_ids', { p_names: found });
      regionId = data || null;
    }
  } catch (e) {
    console.error('Gagal deteksi wilayah pembeli:', e);
  }
  const result = { names, region_id: regionId, ts: Date.now() };
  try { localStorage.setItem(BUYER_REGION_CACHE_KEY, JSON.stringify(result)); } catch (e) {}
  buyerRegionId = regionId;
  return result;
}

function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

// opts.silent = true -> tidak pernah memunculkan dialog izin; hanya menyegarkan langganan
// (dan wilayahnya) kalau izin sudah diberikan sebelumnya.
async function ensurePushSubscription(opts = {}) {
  const silent = !!opts.silent;
  if (!silent) {
    if (pushAsked) return;
    pushAsked = true;
  }
  if (!pushSupported()) return;
  try {
    if (silent && Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      // Izin notifikasi browser sudah 'granted', tapi langganan push-nya sendiri hilang/kedaluwarsa
      // (biasa terjadi setelah Service Worker diperbarui, cache/data situs dibersihkan sebagian, dst).
      // Ini penyebab paling umum notifikasi "mati sendiri": kalau baris ini di-skip begitu saja saat
      // silent=true, device itu TIDAK PERNAH langganan ulang secara otomatis — makanya harus tetap
      // dicoba di sini. requestPermission() aman dipanggil lagi di sini: kalau izin sudah 'granted'
      // (termasuk saat silent), browser langsung mengembalikan 'granted' tanpa memunculkan dialog apa pun.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return;
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
    }
    const json = sub.toJSON();
    const region = await getBuyerRegion();
    const { error } = await sb.rpc('upsert_push_subscription', {
      p_device_id: deviceId,
      p_endpoint: json.endpoint,
      p_p256dh: json.keys.p256dh,
      p_auth: json.keys.auth,
      p_region_names: region && region.names ? region.names : null,
    });
    if (error) throw error;
  } catch (e) {
    console.error('Gagal langganan push:', e);
  }
}

// Ajakan aktifkan notifikasi (tanpa harus follow dulu). Muncul di beranda pembeli selama izin belum diputuskan.
function renderPushPromptBanner() {
  if (!pushSupported() || Notification.permission !== 'default') return '';
  const until = Number(localStorage.getItem('jd_push_prompt_until') || 0);
  if (Date.now() < until) return '';
  return `
    <div class="vendor-hero" style="text-align:left;margin-bottom:10px;">
      <div style="display:flex;gap:8px;align-items:flex-start;">
        <span style="font-size:18px;">🔔</span>
        <div style="flex:1;">
          <div style="font-size:12.5px;line-height:1.5;">Aktifkan notifikasi supaya tahu saat pedagang favoritmu mulai jualan, plus promo &amp; info dari JajanDekat.</div>
          <div style="display:flex;gap:8px;margin-top:8px;">
            <button class="follow-btn" style="background:var(--brand);color:#fff;" onclick="window.__enablePush()">Aktifkan</button>
            <button class="follow-btn" onclick="window.__dismissPushPrompt()">Nanti saja</button>
          </div>
        </div>
      </div>
    </div>`;
}

window.__enablePush = async function () {
  try {
    const perm = await Notification.requestPermission(); // dipanggil langsung dari ketukan pengguna
    if (perm === 'granted') {
      pushAsked = false;
      await ensurePushSubscription();
      showToast('Notifikasi aktif 🔔');
    }
  } catch (e) {
    console.error('Gagal mengaktifkan notifikasi:', e);
  }
  refreshBell();
  if (mode === 'pembeli') renderPembeli();
};

window.__dismissPushPrompt = function () {
  localStorage.setItem('jd_push_prompt_until', String(Date.now() + 7 * 24 * 3600 * 1000));
  if (mode === 'pembeli') renderPembeli();
};

let vendors = [];
let followedIds = new Set();
let mode = 'pembeli';
let activeCat = 'semua';
let map = null;
let markers = {};
let mapDidInitialFit = false;

const main = document.getElementById('main');
const btnPembeli = document.getElementById('btn-pembeli');
const btnPedagang = document.getElementById('btn-pedagang');

// Pasang tombol menu PALING AWAL, sebelum kode lain yang mungkin gagal —
// supaya menu tetap bisa diklik walau ada masalah koneksi/data.
btnPembeli.onclick = () => {
  mode = 'pembeli';
  btnPembeli.classList.add('active'); btnPedagang.classList.remove('active');
  refreshMyChatThreads(); // ganti mode -> daftar thread yang "punya kita" ikut ganti
  renderPembeli();
};
btnPedagang.onclick = () => {
  mode = 'pedagang';
  btnPedagang.classList.add('active'); btnPembeli.classList.remove('active');
  refreshMyChatThreads();
  renderPedagang();
};

// Pasang tombol nav bawah (Beranda / Peta / Cari / Favorit / Akun) — hanya berlaku di mode Pembeli.
// Kunci internal Beranda tetap 'status' (dipakai banyak tempat). Sub-tampilan tanpa tombol sendiri
// ikut menyalakan tombol induknya: 'artikel' -> Akun, 'terdekat' -> Beranda.
let bottomView = 'status';
function setNavActive(view) {
  document.body.setAttribute('data-jd-tab', view); // dipakai CSS: widget instal disembunyikan di tab Peta
  const navView = view === 'artikel' ? 'akun' : ((view === 'terdekat' || view === 'kategori') ? 'status' : view);
  document.querySelectorAll('nav.bottom .nav-item').forEach(n => {
    const on = n.dataset.view === navView;
    n.classList.toggle('active', on);
    if (on) n.setAttribute('aria-current', 'page'); else n.removeAttribute('aria-current');
  });
}
document.querySelectorAll('nav.bottom .nav-item').forEach(el => {
  el.onclick = () => {
    const prevView = bottomView;
    bottomView = el.dataset.view;
    if (bottomView === 'peta') { window.__jdAutoFull = true; if (prevView !== 'peta') window.__jdPetaFrom = prevView; }
    setNavActive(bottomView);
    // Nav bawah selalu membawa ke mode Pembeli
    if (mode !== 'pembeli') {
      mode = 'pembeli';
      btnPembeli.classList.add('active'); btnPedagang.classList.remove('active');
    }
    renderPembeli();
  };
});

// ---------- LONCENG NOTIFIKASI DI HEADER ----------
// Titik merah muncul selama izin notifikasi belum diputuskan. Disembunyikan kalau browser tidak mendukung push.
const bellBtn = document.getElementById('btn-bell');
function refreshBell() {
  if (!bellBtn) return;
  if (!pushSupported()) { bellBtn.hidden = true; return; }
  bellBtn.hidden = false;
  bellBtn.classList.toggle('needs-attention', Notification.permission === 'default');
}
// Dipakai lonceng di header dan baris Notifikasi di tab Akun
window.__notifTap = async function () {
  if (!pushSupported()) return;
  if (Notification.permission === 'granted') {
    // Perbaikan sendiri: izin browser sudah aktif, tapi langganan push bisa saja sudah kedaluwarsa
    // tanpa sepengetahuan pengguna (lihat catatan di ensurePushSubscription). Ketukan lonceng jadi
    // kesempatan untuk diam-diam membuat ulang langganannya kalau memang sudah hilang.
    showToast('Notifikasi sudah aktif 🔔');
    ensurePushSubscription({ silent: true });
  } else if (Notification.permission === 'denied') {
    showToast('Notifikasi diblokir. Aktifkan lewat pengaturan situs di browser.');
  } else {
    await window.__enablePush();
  }
  refreshBell();
};
if (bellBtn) {
  bellBtn.onclick = () => window.__notifTap();
  refreshBell();
}

function toastSoundFor(text) {
  const x = String(text || '').toLowerCase();
  if (/gagal|tidak |nggak|maksimal|harus |diblokir|belum |ditolak|dihapus|coba lagi/.test(x)) return 'peringatan';
  if (/berhasil|disimpan|terkirim|ditambahkan|diterbitkan|dibuat|sudah aktif|notifikasi aktif|ditandai|✅|✓/.test(x)) return 'sukses';
  return null;
}
function showToast(text) {
  const snd = toastSoundFor(text);
  if (snd) playSound(snd);
  const t = document.getElementById('toast');
  document.getElementById('toast-text').textContent = text;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 3200);
}

// ---------- PANDUAN PENGGUNAAN (popup, muncul otomatis di kunjungan pertama) ----------
let guideActiveTab = mode;

// Aksi navigasi nyata dari langkah panduan — tiap step yang punya "action" bisa ditekan
// dan langsung membawa pengguna ke menu terkait, bukan cuma teks.
function goToBottomView(view) {
  if (view === 'peta' && bottomView !== 'peta') { window.__jdAutoFull = true; window.__jdPetaFrom = bottomView; }
  bottomView = view;
  setNavActive(view);
  if (mode !== 'pembeli') {
    mode = 'pembeli';
    btnPembeli.classList.add('active'); btnPedagang.classList.remove('active');
  }
  renderPembeli();
}

function goToPedagangDashboard() {
  mode = 'pedagang';
  btnPedagang.classList.add('active'); btnPembeli.classList.remove('active');
  renderPedagang();
}

const GUIDE_STEPS = {
  pembeli: {
    title: '👤 Panduan untuk Pembeli',
    steps: [
      { icon: '🗺️', text: 'Buka <b>Peta</b> untuk melihat pedagang keliling yang sedang jualan di sekitarmu, lengkap dengan jaraknya.', action: () => goToBottomView('peta') },
      { icon: '🔍', text: 'Pakai <b>Cari</b> untuk menemukan pedagang tertentu berdasarkan nama atau kategori jualan.', action: () => goToBottomView('cari') },
      { icon: '⭐', text: 'Di <b>Beranda</b>, ketuk ♥ pada kartu pedagang untuk mengikuti — kamu akan tahu kapan mereka mulai jualan lagi. Semua pedagang yang kamu ikuti ada di tab <b>Favorit</b>.', action: () => goToBottomView('favorit') },
      { icon: '💬', text: 'Ketuk kartu pedagang di <b>Beranda</b> untuk melihat detailnya, lalu hubungi pedagang langsung lewat WhatsApp.', action: () => goToBottomView('status') },
      { icon: '🍽️', text: 'Di detail pedagang, tekan <b>Lihat menu</b> untuk melihat menu/produk yang mereka jual, sebelum datang.', action: () => goToBottomView('status') },
      { icon: '📰', text: 'Buka tab <b>Akun</b> lalu pilih <b>Artikel</b> untuk tips, rekomendasi kuliner, dan info seputar JajanDekat.', action: () => goToBottomView('akun') },
      { icon: '📖', text: 'Punya pengalaman jajan seru? Buka tab <b>Akun</b> lalu pilih <b>Ajukan Cerita</b> untuk membagikannya — bisa tayang di halaman Artikel setelah ditinjau admin.', action: () => { goToBottomView('akun'); window.__openBuyerStoryForm(); } },
    ],
  },
  pedagang: {
    title: '🛒 Panduan untuk Pedagang',
    steps: [
      { icon: '📝', text: 'Daftar sebagai pedagang atau masuk ke akun lama lewat menu <b>Pedagang</b>.', action: () => goToPedagangDashboard() },
      { icon: '🟢', text: 'Tekan <b>"Saya Jualan"</b> dan aktifkan GPS supaya lokasimu otomatis muncul di peta pembeli.', action: () => goToPedagangDashboard() },
      { icon: '✏️', text: 'Ubah nama toko, mode jualan, kategori, atau nomor WhatsApp lewat <b>Edit Profil Toko</b>.', action: () => { if (myVendorId) { goToPedagangDashboard(); window.__openEditProfile(myVendorId); } else { goToPedagangDashboard(); } } },
      { icon: '📦', text: 'Tambahkan menu/dagangan lewat <b>Kelola Produk</b> supaya pembeli bisa lihat sebelum datang.', action: () => { if (myVendorId) { goToPedagangDashboard(); window.__openProductManager(myVendorId); } else { goToPedagangDashboard(); } } },
      { icon: '✅', text: 'Ajukan <b>Verifikasi Toko</b> (unggah foto KTP) supaya tokomu tampil dengan badge terpercaya.', action: () => goToPedagangDashboard() },
      { icon: '🏪', text: 'Punya lapak di tempat lain? Buka tab <b>Toko</b>, cari kartu <b>Lapak Cabang</b>, lalu tekan <b>Tambah lapak cabang</b>. Nomor WhatsApp dan PIN sama dengan lapak utama, jadi tidak perlu daftar ulang (maksimal 3 cabang).', action: () => { goToPedagangDashboard(); const v = myVendorId ? vendors.find(x => x.id === myVendorId) : null; if (v && v.claim_status !== 'unclaimed' && lapakKeluarga(v).length - 1 < CABANG_MAKS) window.__openCabangForm(v.cabang_dari || v.id); } },
      { icon: '📍', text: 'Saat menambah cabang, <b>geser peta</b> sampai pin tepat di lapaknya (atau tekan 🎯 kalau sedang berdiri di sana), isi nama, hari, dan jam buka, lalu <b>Simpan</b>. Tiap cabang tampil sendiri di peta dan pencarian. Pindah antar lapak lewat daftar di kartu Lapak Cabang, lalu tekan <b>Mulai Jualan</b> di lapak yang sedang Anda buka.', action: () => goToPedagangDashboard() },
      { icon: '⭐', text: 'Aktifkan <b>Premium</b> dari dashboard pedagang untuk tampil lebih menonjol.', action: () => goToPedagangDashboard() },
      { icon: '🔥', text: 'Pasang <b>Promosi Lokal</b> harian untuk menyorot kartu tokomu ke posisi atas.', action: () => goToPedagangDashboard() },
      { icon: '🔗', text: 'Bagikan <b>QR/link referral</b> di bagian atas dashboard untuk mengajak pembeli & pedagang baru.', action: () => goToPedagangDashboard() },
      { icon: '📖', text: 'Punya kisah, perjuangan, atau momen berkesan selama berjualan? Tekan <b>Ajukan Cerita Dagangan</b> di dashboard tokomu — bisa tayang di halaman Artikel JajanDekat setelah ditinjau admin.', action: () => { if (myVendorId) { goToPedagangDashboard(); window.__openVendorStoryForm(myVendorId); } else { goToPedagangDashboard(); } } },
      { icon: '❓', text: 'Ada pertanyaan lain? Cek <b>Bantuan & FAQ</b>.', action: () => window.__openFaqModal() },
    ],
  },
};

function guideStepsHtml(tabKey) {
  return GUIDE_STEPS[tabKey].steps.map((s, i) => `
    <div onclick="window.__runGuideStepAction('${tabKey}',${i})" style="display:flex;gap:10px;align-items:flex-start;margin-bottom:14px;${s.action ? 'cursor:pointer;' : ''}">
      <div style="font-size:18px;flex-shrink:0;">${s.icon}</div>
      <div style="flex:1;font-size:12.5px;line-height:1.55;color:var(--text-dim);">${s.text}</div>
      ${s.action ? '<div style="flex-shrink:0;color:var(--brand);font-size:13px;margin-top:1px;">→</div>' : ''}
    </div>
  `).join('');
}

window.__runGuideStepAction = function (tabKey, stepIndex) {
  const step = GUIDE_STEPS[tabKey]?.steps?.[stepIndex];
  if (!step || !step.action) return;
  document.getElementById('guide-modal-overlay')?.remove();
  step.action();
};

window.__switchGuideTab = function (tabKey) {
  guideActiveTab = tabKey;
  const modal = document.getElementById('guide-modal-overlay');
  if (!modal) return;
  modal.querySelector('#guide-title').textContent = GUIDE_STEPS[tabKey].title;
  modal.querySelector('#guide-steps').innerHTML = guideStepsHtml(tabKey);
  modal.querySelectorAll('.guide-tab-btn').forEach(btn => {
    const active = btn.dataset.tab === tabKey;
    btn.style.background = active ? 'var(--brand)' : 'transparent';
    btn.style.color = active ? '#fff' : 'var(--text-dim)';
  });
};

window.__openGuideModal = function (preferredTab) {
  document.getElementById('guide-modal-overlay')?.remove();
  guideActiveTab = preferredTab || mode || 'pembeli';
  const overlay = document.createElement('div');
  overlay.id = 'guide-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:250;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:80vh;overflow-y:auto;box-sizing:border-box;">
      <div style="display:flex;gap:8px;margin-bottom:16px;">
        <button class="guide-tab-btn" data-tab="pembeli" onclick="window.__switchGuideTab('pembeli')" style="flex:1;padding:9px;border-radius:10px;border:1px solid var(--stroke);font-weight:700;font-size:12.5px;cursor:pointer;">👤 Pembeli</button>
        <button class="guide-tab-btn" data-tab="pedagang" onclick="window.__switchGuideTab('pedagang')" style="flex:1;padding:9px;border-radius:10px;border:1px solid var(--stroke);font-weight:700;font-size:12.5px;cursor:pointer;">🛒 Pedagang</button>
      </div>
      <div id="guide-title" style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:14px;"></div>
      <div id="guide-steps"></div>
      <button onclick="document.getElementById('guide-modal-overlay').remove()" style="width:100%;margin-top:6px;padding:12px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;font-size:13px;">Mengerti, tutup</button>
    </div>
  `;
  document.body.appendChild(overlay);
  window.__switchGuideTab(guideActiveTab);
};

// Dulu ada tombol ❓ mengambang di kiri-bawah, tapi posisinya numpuk di atas kartu
// "Pilihan JajanDekat" pas discroll (nutupin nama/rating pedagang). Panduan tetap bisa
// dibuka lewat tab Akun ("❓ Bantuan & FAQ") atau sheet detail pedagang, jadi tombol
// mengambangnya dihapus saja — cukup tampil otomatis sekali di kunjungan pertama.
function maybeShowGuideOnFirstVisit() {
  if (localStorage.getItem('jd_guide_seen')) return;
  localStorage.setItem('jd_guide_seen', '1');
  window.__openGuideModal(mode);
}

// ---------- ONBOARDING (layar perkenalan pertama kali pakai app) ----------
// Ditampilkan sekali di atas view yang sudah dirender (mirip modal panduan),
// lalu menandai jd_guide_seen juga supaya modal "Panduan Penggunaan" otomatis
// tidak numpuk muncul lagi setelah ini (isinya sudah tercakup di sini).
const OB_ICON_MAP = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path fill-rule="evenodd" d="M12 21s7-6.2 7-11.5a7 7 0 0 0-14 0C5 14.8 12 21 12 21Zm0-8.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5Z"/></svg>`;
const OB_ICON_SEARCH = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>`;
const OB_ICON_HEART = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 9.5 5 4h14l1.5 5.5M3.5 9.5a2.8 2.8 0 0 0 5.5 0 2.8 2.8 0 0 0 6 0 2.8 2.8 0 0 0 5.5 0M5 12.5V20h14v-7.5M10 20v-4.5h4V20"/></svg>`;
const OB_ICON_BELL = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9Z"/><path d="M10 20a2.2 2.2 0 0 0 4 0"/></svg>`;

// slide[0] = layar "Selamat datang" (tanpa nomor), slide[1..3] = 1/3, 2/3, 3/3
function obSlidesFor(role) {
  if (role === 'pedagang') {
    return [
      { badge: null, mascot: 'icons/onboarding-wave.png', big: true,
        title: 'Selamat datang di JajanDekat!', desc: 'Promosikan daganganmu dan ditemukan pembeli di sekitarmu dengan mudah.' },
      { badge: '1/3', mascot: 'icons/onboarding-point.png',
        title: 'Aktifkan status jualan', desc: 'Nyalakan status "Sedang Jualan" saat mulai berjualan, pembeli di sekitar langsung bisa melihat lokasimu.', icon: OB_ICON_MAP, iconLabel: 'Muncul otomatis di Peta pembeli terdekat' },
      { badge: '2/3', mascot: 'icons/onboarding-point.png',
        title: 'Lengkapi profil dagangan', desc: 'Tambahkan foto, kategori, dan jam buka supaya lebih mudah ditemukan lewat Cari.', icon: OB_ICON_SEARCH, iconLabel: 'Tampil saat pembeli mencari kategori kamu' },
      { badge: '3/3', mascot: 'icons/onboarding-thumbsup.png',
        title: 'Pantau pembeli yang mengikuti', desc: 'Kirim pengumuman ke pembeli yang follow supaya mereka tidak ketinggalan info dagangan kamu.', icon: OB_ICON_BELL, iconLabel: 'Kelola dari tab Akun kapan saja' },
    ];
  }
  return [
    { badge: null, mascot: 'icons/onboarding-wave.png', big: true,
      title: 'Selamat datang di JajanDekat!', desc: 'Temukan jajanan dan pedagang di sekitarmu dengan mudah.' },
    { badge: '1/3', mascot: 'icons/onboarding-point.png',
      title: 'Temukan pedagang di sekitarmu', desc: 'Buka Peta untuk melihat pedagang yang sedang berjualan di dekat kamu.', icon: OB_ICON_MAP, iconLabel: 'Pedagang Terdekat' },
    { badge: '2/3', mascot: 'icons/onboarding-point.png',
      title: 'Cari jajanan favoritmu', desc: 'Gunakan Cari untuk menemukan makanan, minuman, atau pedagang berdasarkan nama dan kategori.', icon: OB_ICON_SEARCH, iconLabel: 'Cari jajanan, minuman, toko…' },
    { badge: '3/3', mascot: 'icons/onboarding-thumbsup.png',
      title: 'Jangan sampai ketinggalan', desc: 'Tekan ❤️ pada pedagang untuk mengikutinya. Kamu bisa melihatnya kembali di Favorit.', icon: OB_ICON_HEART, iconLabel: 'Tersimpan di tab Favorit' },
  ];
}

function maybeShowOnboarding() {
  if (localStorage.getItem('jd_onboarding_seen')) return;

  let step = 'role';   // 'role' -> 'name' (khusus pembeli) -> 'slides' -> 'final'
  let chosenRole = null;
  let slideIdx = 0;

  const overlay = document.createElement('div');
  overlay.className = 'ob-overlay';
  document.body.appendChild(overlay);

  function finish() {
    localStorage.setItem('jd_onboarding_seen', '1');
    localStorage.setItem('jd_guide_seen', '1'); // isinya sudah tercakup di onboarding ini
    if (chosenRole === 'pedagang' && mode !== 'pedagang') {
      mode = 'pedagang';
      btnPedagang.classList.add('active');
      btnPembeli.classList.remove('active');
      renderPedagang();
    } else if (mode === 'pembeli') {
      renderPembeli(); // refresh biar nama baru langsung kepakai di tab Akun
    }
    overlay.remove();
  }

  function renderRole() {
    overlay.innerHTML = `
      <button class="ob-skip" id="ob-skip-role">Lewati</button>
      <div class="ob-screen">
        <div class="ob-role-title">Kamu mau menggunakan<br>JajanDekat sebagai apa?</div>
        <div class="ob-role-list">
          <button class="ob-role-card" data-role="pembeli">
            <span class="ob-role-icon"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7Z"/></svg></span>
            <span><span class="ob-role-name">Pembeli</span><br><span class="ob-role-desc">Temukan jajanan &amp; pedagang di sekitar</span></span>
            <span class="ob-role-chev">›</span>
          </button>
          <button class="ob-role-card" data-role="pedagang">
            <span class="ob-role-icon"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3.5 9.5 5 4h14l1.5 5.5M3.5 9.5a2.8 2.8 0 0 0 5.5 0 2.8 2.8 0 0 0 6 0 2.8 2.8 0 0 0 5.5 0M5 12.5V20h14v-7.5M10 20v-4.5h4V20"/></svg></span>
            <span><span class="ob-role-name">Pedagang</span><br><span class="ob-role-desc">Promosikan jualan &amp; temukan pembeli</span></span>
            <span class="ob-role-chev">›</span>
          </button>
        </div>
      </div>
      <div class="ob-footer">
        <button class="ob-btn-primary" id="ob-role-next" disabled>Lanjut</button>
      </div>
    `;
    document.getElementById('ob-skip-role').onclick = finish;
    overlay.querySelectorAll('.ob-role-card').forEach(card => {
      card.onclick = () => {
        overlay.querySelectorAll('.ob-role-card').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        chosenRole = card.dataset.role;
        document.getElementById('ob-role-next').disabled = false;
      };
    });
    document.getElementById('ob-role-next').onclick = () => {
      if (!chosenRole) return;
      if (chosenRole === 'pembeli') { step = 'name'; renderName(); }
      else { step = 'slides'; slideIdx = 0; renderSlide(); }
    };
  }

  function renderName() {
    overlay.innerHTML = `
      <button class="ob-skip" id="ob-skip-name">Lewati</button>
      <div class="ob-screen">
        <img class="ob-mascot lg" src="icons/onboarding-wave.png" alt="" width="210" height="320">
        <div class="ob-title">Siapa nama kamu?</div>
        <div class="ob-desc">Biar terasa lebih akrab, tampilan JajanDekat kamu nanti disapa pakai nama ini.</div>
        <input type="text" id="ob-name-input" class="ob-name-input" placeholder="Nama panggilan kamu" maxlength="30" autocomplete="given-name">
        <div class="ob-name-hint">Nama ini cuma tersimpan di HP kamu, tidak perlu akun</div>
      </div>
      <div class="ob-footer">
        <button class="ob-btn-back" id="ob-name-later">Isi nanti saja</button>
        <button class="ob-btn-primary" id="ob-name-next">Lanjut</button>
      </div>
    `;
    document.getElementById('ob-skip-name').onclick = finish;
    const input = document.getElementById('ob-name-input');
    input.focus();
    function saveNameIfFilled() {
      const val = input.value.trim();
      if (val) localStorage.setItem('jd_buyer_name', val.slice(0, 30));
    }
    document.getElementById('ob-name-later').onclick = () => { step = 'slides'; slideIdx = 0; renderSlide(); };
    document.getElementById('ob-name-next').onclick = () => { saveNameIfFilled(); step = 'slides'; slideIdx = 0; renderSlide(); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('ob-name-next').click(); });
  }

  function renderSlide() {
    const slides = obSlidesFor(chosenRole);
    const s = slides[slideIdx];
    overlay.innerHTML = `
      <button class="ob-skip" id="ob-skip-slide">Lewati</button>
      <div class="ob-screen">
        ${s.badge ? `<div class="ob-badge">${s.badge}</div>` : ''}
        <img class="ob-mascot${s.big ? ' lg' : ''}" src="${s.mascot}" alt="" width="210" height="480">
        <div class="ob-title">${s.title}</div>
        <div class="ob-desc">${s.desc}</div>
        ${s.icon ? `<div class="ob-feature-preview">${s.icon}<span>${s.iconLabel}</span></div>` : ''}
        <div class="ob-dots">${slides.map((_, i) => `<span class="ob-dot${i === slideIdx ? ' active' : ''}"></span>`).join('')}</div>
      </div>
      <div class="ob-footer">
        ${slideIdx > 0 ? `<button class="ob-btn-back" id="ob-slide-back">‹ Kembali</button>` : ''}
        <button class="ob-btn-primary" id="ob-slide-next">${slideIdx === slides.length - 1 ? 'Lanjut' : 'Berikutnya →'}</button>
      </div>
    `;
    document.getElementById('ob-skip-slide').onclick = finish;
    if (slideIdx > 0) document.getElementById('ob-slide-back').onclick = () => { slideIdx--; renderSlide(); };
    document.getElementById('ob-slide-next').onclick = () => {
      if (slideIdx < slides.length - 1) { slideIdx++; renderSlide(); }
      else { step = 'final'; renderFinal(); }
    };
  }

  function renderFinal() {
    overlay.innerHTML = `
      <div class="ob-screen ob-final">
        <img class="ob-mascot lg" src="icons/onboarding-thumbsup.png" alt="" width="210" height="480">
        <div class="ob-title">Siap menjelajah?</div>
        <div class="ob-desc">Sekarang kamu sudah siap menemukan jajanan terdekat di sekitarmu!</div>
      </div>
      <div class="ob-footer">
        <button class="ob-btn-primary" id="ob-final-start">Mulai Sekarang 🎉</button>
      </div>
    `;
    document.getElementById('ob-final-start').onclick = finish;
  }

  renderRole();
}

// ---------- FAQ PEDAGANG (dari tabel `faq`, diisi via admin) ----------
let faqOpenId = null;

window.__openFaqModal = async function () {
  document.getElementById('faq-modal-overlay')?.remove();
  faqOpenId = null;
  const overlay = document.createElement('div');
  overlay.id = 'faq-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:250;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:80vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:14px;">❓ Bantuan & FAQ</div>
      <div id="faq-list">${'<div style="color:var(--text-faint);font-size:12.5px;">Memuat FAQ...</div>'}</div>
      <button onclick="document.getElementById('faq-modal-overlay').remove()" style="width:100%;margin-top:14px;padding:12px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;font-size:13px;">Tutup</button>
    </div>
  `;
  document.body.appendChild(overlay);

  const el = document.getElementById('faq-list');
  try {
    const { data, error } = await sb.from('faq').select('id,question,answer,category').eq('active', true).order('sort_order', { ascending: true });
    if (error) throw error;
    if (!el) return; // modal sudah ditutup sebelum data selesai dimuat
    if (!data || data.length === 0) {
      el.innerHTML = '<div style="color:var(--text-faint);font-size:12.5px;">Belum ada FAQ tersedia.</div>';
      return;
    }
    el.innerHTML = data.map(f => `
      <div style="border:1px solid var(--stroke);border-radius:12px;margin-bottom:8px;overflow:hidden;">
        <button onclick="window.__toggleFaqItem('${f.id}')" style="width:100%;text-align:left;padding:12px;background:var(--bg);border:none;color:var(--text);font-weight:600;font-size:12.5px;display:flex;justify-content:space-between;align-items:center;gap:8px;cursor:pointer;">
          <span>${escapeHtml(f.question)}</span>
          <span id="faq-caret-${f.id}" style="flex-shrink:0;color:var(--text-faint);">▾</span>
        </button>
        <div id="faq-answer-${f.id}" style="display:none;padding:0 12px 12px;font-size:12px;color:var(--text-dim);line-height:1.55;">${escapeHtml(f.answer)}</div>
      </div>
    `).join('');
  } catch (e) {
    if (el) el.innerHTML = `<div style="color:#f87171;font-size:12.5px;">Gagal memuat FAQ: ${e.message}</div>`;
  }
};

window.__toggleFaqItem = function (id) {
  const answerEl = document.getElementById(`faq-answer-${id}`);
  const caretEl = document.getElementById(`faq-caret-${id}`);
  if (!answerEl) return;
  const isOpen = faqOpenId === id;
  // Tutup jawaban yang sedang terbuka sebelumnya (satu jawaban terbuka dalam satu waktu)
  if (faqOpenId && faqOpenId !== id) {
    const prevAnswer = document.getElementById(`faq-answer-${faqOpenId}`);
    const prevCaret = document.getElementById(`faq-caret-${faqOpenId}`);
    if (prevAnswer) prevAnswer.style.display = 'none';
    if (prevCaret) prevCaret.textContent = '▾';
  }
  answerEl.style.display = isOpen ? 'none' : 'block';
  if (caretEl) caretEl.textContent = isOpen ? '▾' : '▴';
  faqOpenId = isOpen ? null : id;
};

// ---------- KATALOG PRODUK (PUBLIK, dilihat pembeli) ----------
window.__openProductCatalog = async function (vendorId, vendorName) {
  document.getElementById('product-catalog-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'product-catalog-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:230;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:80vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:14px;">🍽️ Menu ${escapeHtml(vendorName)}</div>
      <div id="product-catalog-list"><div style="color:var(--text-faint);font-size:12.5px;">Memuat menu...</div></div>
      <button onclick="document.getElementById('product-catalog-overlay').remove()" style="width:100%;margin-top:14px;padding:12px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;font-size:13px;">Tutup</button>
    </div>
  `;
  document.body.appendChild(overlay);

  const el = document.getElementById('product-catalog-list');
  try {
    const { data, error } = await sb.from('products').select('id,name,price,description,photo_url').eq('vendor_id', vendorId).eq('active', true).order('sort_order', { ascending: true });
    if (error) throw error;
    if (!el) return;
    if (!data || data.length === 0) {
      el.innerHTML = '<div style="color:var(--text-faint);font-size:12.5px;">Pedagang ini belum menambahkan menu.</div>';
      return;
    }
    el.innerHTML = data.map(p => `
      <div style="display:flex;gap:10px;border:1px solid var(--stroke);border-radius:12px;padding:10px;margin-bottom:8px;align-items:center;">
        ${p.photo_url ? `<img src="${p.photo_url}" style="width:54px;height:54px;border-radius:10px;object-fit:cover;flex-shrink:0;" />` : `<div style="width:54px;height:54px;border-radius:10px;background:var(--bg);display:flex;align-items:center;justify-content:center;font-size:22px;flex-shrink:0;">🍽️</div>`}
        <div style="flex:1;min-width:0;">
          <div style="font-weight:700;font-size:12.5px;">${escapeHtml(p.name)}</div>
          ${p.price != null ? `<div style="font-size:12px;color:var(--brand);font-weight:700;margin-top:2px;">Rp${Number(p.price).toLocaleString('id-ID')}</div>` : ''}
          ${p.description ? `<div style="font-size:11px;color:var(--text-faint);margin-top:2px;">${escapeHtml(p.description)}</div>` : ''}
        </div>
      </div>
    `).join('');
  } catch (e) {
    if (el) el.innerHTML = `<div style="color:#f87171;font-size:12.5px;">Gagal memuat menu: ${e.message}</div>`;
  }
};

// ---------- KELOLA PRODUK (PEDAGANG) ----------
let myProductsData = [];
let pendingProductPhotoFile = null;
let pendingProductPhotoPreview = null;
let editingProductId = null;

window.__openProductManager = async function (vendorId) {
  document.getElementById('product-manager-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'product-manager-overlay';
  overlay.dataset.vendorId = vendorId;
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:230;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:82vh;overflow-y:auto;box-sizing:border-box;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
        <div style="font-family:'Poppins';font-weight:700;font-size:15px;">📦 Kelola Produk</div>
        <button onclick="window.__openProductForm(null)" style="padding:8px 12px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;font-size:12px;">+ Tambah</button>
      </div>
      <div id="product-manager-list"><div style="color:var(--text-faint);font-size:12.5px;">Memuat produk...</div></div>
      <button onclick="document.getElementById('product-manager-overlay').remove()" style="width:100%;margin-top:14px;padding:12px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;font-size:13px;">Tutup</button>
    </div>
  `;
  document.body.appendChild(overlay);
  await loadMyProducts(vendorId);
};

async function loadMyProducts(vendorId) {
  const el = document.getElementById('product-manager-list');
  if (!el) return;
  try {
    const { data, error } = await sb.from('products').select('*').eq('vendor_id', vendorId).order('sort_order', { ascending: true });
    if (error) throw error;
    myProductsData = data || [];
    if (!el) return;
    if (myProductsData.length === 0) {
      el.innerHTML = '<div style="color:var(--text-faint);font-size:12.5px;">Belum ada produk. Tekan "+ Tambah" untuk mulai.</div>';
      return;
    }
    el.innerHTML = myProductsData.map(p => `
      <div style="display:flex;gap:10px;border:1px solid var(--stroke);border-radius:12px;padding:10px;margin-bottom:8px;align-items:center;${!p.active ? 'opacity:.5;' : ''}">
        ${p.photo_url ? `<img src="${p.photo_url}" style="width:50px;height:50px;border-radius:10px;object-fit:cover;flex-shrink:0;" />` : `<div style="width:50px;height:50px;border-radius:10px;background:var(--bg);display:flex;align-items:center;justify-content:center;font-size:20px;flex-shrink:0;">🍽️</div>`}
        <div style="flex:1;min-width:0;">
          <div style="font-weight:700;font-size:12.5px;">${escapeHtml(p.name)}${!p.active ? ' <span style="color:var(--text-faint);font-weight:400;">(nonaktif)</span>' : ''}</div>
          ${p.price != null ? `<div style="font-size:11.5px;color:var(--brand);font-weight:700;">Rp${Number(p.price).toLocaleString('id-ID')}</div>` : ''}
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0;">
          <button class="icon-btn" title="Edit" onclick="window.__openProductForm('${p.id}')">✏️</button>
          <button class="icon-btn" title="${p.active ? 'Sembunyikan' : 'Tampilkan'}" onclick="window.__toggleProductActive('${p.id}',${!p.active})">${p.active ? '🙈' : '👁️'}</button>
          <button class="icon-btn danger" title="Hapus" onclick="window.__deleteProduct('${p.id}','${p.name.replace(/'/g, "\\'")}')">🗑️</button>
        </div>
      </div>
    `).join('');
  } catch (e) {
    if (el) el.innerHTML = `<div style="color:#f87171;font-size:12.5px;">Gagal memuat produk: ${e.message}</div>`;
  }
}

window.__openProductForm = function (productId) {
  const vendorId = document.getElementById('product-manager-overlay')?.dataset.vendorId;
  const existing = productId ? myProductsData.find(p => p.id === productId) : null;
  editingProductId = existing ? existing.id : null;
  pendingProductPhotoFile = null;
  pendingProductPhotoPreview = existing?.photo_url || null;

  document.getElementById('product-form-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'product-form-overlay';
  overlay.dataset.vendorId = vendorId;
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:240;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:88vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:12px;">${existing ? '✏️ Edit Produk' : '➕ Tambah Produk'}</div>

      <label style="font-size:11px;color:var(--text-faint);">Nama produk</label>
      <input id="prod-name" type="text" value="${existing ? escapeHtml(existing.name) : ''}" placeholder="Misal: Bakso Urat Jumbo" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin:4px 0 10px;" />

      <label style="font-size:11px;color:var(--text-faint);">Harga (Rp, opsional)</label>
      <input id="prod-price" type="number" inputmode="numeric" value="${existing && existing.price != null ? existing.price : ''}" placeholder="Misal: 15000" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin:4px 0 10px;" />

      <label style="font-size:11px;color:var(--text-faint);">Deskripsi (opsional)</label>
      <textarea id="prod-desc" rows="2" placeholder="Deskripsi singkat..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:12.5px;resize:vertical;margin:4px 0 10px;">${existing ? escapeHtml(existing.description || '') : ''}</textarea>

      <label style="font-size:11px;color:var(--text-faint);">Foto produk (opsional)</label>
      <input type="file" id="prod-photo-input" accept="image/*" style="display:none" onchange="window.__onProductPhotoSelected(event)" />
      <div id="prod-photo-zone" onclick="window.__openPhotoChooser('prod-photo-input')" style="margin:4px 0 6px;border:1.5px dashed var(--stroke);border-radius:12px;padding:12px;text-align:center;color:var(--text-dim);font-size:12px;cursor:pointer;">
        ${pendingProductPhotoPreview ? `<img src="${pendingProductPhotoPreview}" style="width:100%;max-width:160px;border-radius:10px;margin-bottom:6px;" /><span style="color:var(--brand);">Ganti foto</span>` : '📷 Tambah foto produk'}
      </div>
      <div style="font-size:11px;color:var(--text-faint);margin:0 0 10px;">Gunakan foto produk milik sendiri. Anda bertanggung jawab penuh atas foto yang diunggah, termasuk memastikan tidak melanggar privasi orang lain.</div>
      <label id="prod-photo-consent-wrap" style="display:none;align-items:flex-start;gap:8px;font-size:11px;color:var(--text-dim);margin:0 0 12px;cursor:pointer;">
        <input id="prod-photo-consent" type="checkbox" style="width:16px;height:16px;flex-shrink:0;margin-top:1px;" />
        <span>Saya konfirmasi foto ini milik saya sendiri dan saya bertanggung jawab penuh atas foto yang saya unggah.</span>
      </label>

      <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600;margin-bottom:14px;cursor:pointer;">
        <input id="prod-active" type="checkbox" ${!existing || existing.active ? 'checked' : ''} style="width:17px;height:17px;" />
        Tampilkan ke pembeli
      </label>

      <div id="prod-error" style="color:#f87171;font-size:12px;margin-bottom:10px;"></div>

      <div style="display:flex;gap:10px;">
        <button onclick="document.getElementById('product-form-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__saveProduct()" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">${existing ? 'Simpan Perubahan' : 'Simpan Produk'}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
};

window.__onProductPhotoSelected = function (event) {
  const file = event.target.files[0];
  if (!file) return;
  pendingProductPhotoFile = file;
  const reader = new FileReader();
  reader.onload = e => {
    pendingProductPhotoPreview = e.target.result;
    const zone = document.getElementById('prod-photo-zone');
    if (zone) zone.innerHTML = `<img src="${pendingProductPhotoPreview}" style="width:100%;max-width:160px;border-radius:10px;margin-bottom:6px;" /><span style="color:var(--brand);">Ganti foto</span>`;
    const consentWrap = document.getElementById('prod-photo-consent-wrap');
    if (consentWrap) consentWrap.style.display = 'flex';
    const consentBox = document.getElementById('prod-photo-consent');
    if (consentBox) consentBox.checked = false;
  };
  reader.readAsDataURL(file);
};

window.__saveProduct = async function () {
  const errEl = document.getElementById('prod-error');
  const vendorId = document.getElementById('product-form-overlay')?.dataset.vendorId;
  const name = document.getElementById('prod-name').value.trim();
  const priceRaw = document.getElementById('prod-price').value.trim();
  const description = document.getElementById('prod-desc').value.trim();
  const active = document.getElementById('prod-active').checked;

  if (!name) { errEl.textContent = 'Nama produk wajib diisi.'; return; }
  if (!vendorId) { errEl.textContent = 'Sesi toko tidak ditemukan, coba buka ulang.'; return; }
  if (pendingProductPhotoFile && !document.getElementById('prod-photo-consent')?.checked) {
    errEl.textContent = 'Centang dulu konfirmasi tanggung jawab foto sebelum menyimpan.';
    return;
  }

  errEl.textContent = 'Menyimpan...';
  try {
    let photoUrl = pendingProductPhotoPreview && pendingProductPhotoFile ? null : (editingProductId ? myProductsData.find(p => p.id === editingProductId)?.photo_url : null);
    if (pendingProductPhotoFile) {
      photoUrl = await uploadProductImage(vendorId, pendingProductPhotoFile);
    }
    const payload = {
      vendor_id: vendorId, name, price: priceRaw ? Number(priceRaw) : null,
      description: description || null, photo_url: photoUrl || null, active,
      updated_at: new Date().toISOString(),
    };

    let error;
    if (editingProductId) {
      ({ error } = await sb.from('products').update(payload).eq('id', editingProductId));
    } else {
      ({ error } = await sb.from('products').insert(payload));
    }
    if (error) throw error;

    document.getElementById('product-form-overlay').remove();
    pendingProductPhotoFile = null; pendingProductPhotoPreview = null; editingProductId = null;
    showToast('Produk berhasil disimpan! 📦');
    await loadMyProducts(vendorId);
  } catch (e) {
    errEl.textContent = 'Gagal menyimpan: ' + e.message;
  }
};

window.__toggleProductActive = async function (id, newState) {
  const vendorId = document.getElementById('product-manager-overlay')?.dataset.vendorId;
  try {
    await sb.from('products').update({ active: newState, updated_at: new Date().toISOString() }).eq('id', id);
    if (vendorId) await loadMyProducts(vendorId);
  } catch (e) {
    alert('Gagal mengubah status: ' + e.message);
  }
};

window.__deleteProduct = async function (id, name) {
  if (!confirm(`Hapus produk "${name}"? Tindakan ini tidak bisa dibatalkan.`)) return;
  const vendorId = document.getElementById('product-manager-overlay')?.dataset.vendorId;
  try {
    await sb.from('products').delete().eq('id', id);
    showToast('Produk dihapus.');
    if (vendorId) await loadMyProducts(vendorId);
  } catch (e) {
    alert('Gagal menghapus: ' + e.message);
  }
};

// ---------- VERIFIKASI TOKO (upload KTP, ditinjau admin) ----------
window.__openVerificationForm = async function (vendorId) {
  document.getElementById('verify-form-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'verify-form-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:230;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:85vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:6px;">✅ Ajukan Verifikasi Toko</div>
      <div style="font-size:11.5px;color:var(--text-faint);margin-bottom:14px;">Verifikasi ditinjau manual oleh admin, biasanya selesai 1-2 hari kerja setelah diajukan.</div>

      <label style="font-size:11px;color:var(--text-faint);">Nama usaha resmi (opsional, kalau beda dari nama toko)</label>
      <input id="verify-business-name" type="text" placeholder="Nama usaha resmi..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin:4px 0 10px;" />

      <label style="font-size:11px;color:var(--text-faint);">Nomor NIB (opsional)</label>
      <input id="verify-nib" type="text" placeholder="Nomor Induk Berusaha..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin:4px 0 10px;" />

      <label style="font-size:11px;color:var(--text-faint);">Foto KTP (wajib)</label>
      <input type="file" id="verify-ktp-input" accept="image/*" capture="environment" style="display:none" onchange="window.__onKtpPhotoSelected(event)" />
      <div id="verify-ktp-zone" onclick="window.__triggerKtpCamera()" style="margin:4px 0 10px;border:1.5px dashed var(--stroke);border-radius:12px;padding:12px;text-align:center;color:var(--text-dim);font-size:12px;cursor:pointer;">
        📸 Ambil foto KTP (langsung dari kamera)
      </div>
      <div style="font-size:11px;color:var(--text-faint);margin:-6px 0 10px;">Wajib foto langsung pakai kamera (nggak bisa dari galeri) untuk mencegah pemalsuan identitas. Foto KTP hanya dilihat admin untuk verifikasi, tidak ditampilkan ke publik.</div>

      <div id="verify-error" style="color:#f87171;font-size:12px;margin-bottom:10px;"></div>

      <div style="display:flex;gap:10px;">
        <button onclick="document.getElementById('verify-form-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__submitVerification('${vendorId}')" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">Ajukan Verifikasi</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
};

let pendingKtpFile = null;
let pendingKtpMeta = null; // { capturedAt, lat, lng } — identitas digital dari HP, dicatat saat foto diambil

// KTP WAJIB langsung dari kamera — sengaja TIDAK lewat window.__openPhotoChooser (yang kasih pilihan
// galeri), supaya orang nggak bisa unggah foto KTP lama/hasil edit/scan orang lain. Ditambah metadata
// perangkat (device_id) + waktu + lokasi saat pengambilan, buat jejak audit kalau ada yang berusaha
// memalsukan identitas — bukan bukti hukum yang kuat, tapi bahan pertimbangan admin saat review manual.
window.__triggerKtpCamera = function () {
  const input = document.getElementById('verify-ktp-input');
  if (!input) return;
  input.setAttribute('capture', 'environment'); // dipaksa tiap kali, jaga-jaga kalau atribut sempat kehapus
  input.click();
};

window.__onKtpPhotoSelected = function (event) {
  const file = event.target.files[0];
  if (!file) return;
  pendingKtpFile = file;
  pendingKtpMeta = { capturedAt: new Date().toISOString(), lat: null, lng: null };
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      (pos) => { if (pendingKtpMeta) { pendingKtpMeta.lat = pos.coords.latitude; pendingKtpMeta.lng = pos.coords.longitude; } },
      () => {}, // lokasi opsional — kalau ditolak/gagal, tetap lanjut tanpa lokasi
      { enableHighAccuracy: true, timeout: 8000 }
    );
  }
  const zone = document.getElementById('verify-ktp-zone');
  if (zone) zone.innerHTML = `<span style="color:var(--brand);">✅ Foto KTP terpilih — tap untuk ambil ulang</span>`;
};

window.__submitVerification = async function (vendorId) {
  const errEl = document.getElementById('verify-error');
  const businessName = document.getElementById('verify-business-name').value.trim();
  const nib = document.getElementById('verify-nib').value.trim();

  if (!pendingKtpFile) { errEl.textContent = 'Foto KTP wajib diunggah.'; return; }

  if (myVendorPin === null) {
    const enteredPin = prompt('Masukkan PIN akun Anda untuk konfirmasi:');
    if (enteredPin === null) return;
    const { data: ok } = await sb.rpc('verify_vendor_pin', { p_vendor_id: vendorId, p_pin: enteredPin.trim() });
    if (!ok) { errEl.textContent = 'PIN salah.'; return; }
    myVendorPin = enteredPin.trim();
  }

  errEl.textContent = 'Mengunggah & mengirim pengajuan...';
  try {
    const ktpUrl = await uploadKtpImage(vendorId, pendingKtpFile);
    const { error } = await sb.rpc('submit_vendor_verification', {
      p_vendor_id: vendorId, p_pin: myVendorPin || '',
      p_business_name: businessName, p_business_nib: nib, p_ktp_photo_url: ktpUrl,
      p_ktp_capture_device_id: deviceId,
      p_ktp_captured_at: pendingKtpMeta ? pendingKtpMeta.capturedAt : new Date().toISOString(),
      p_ktp_capture_lat: pendingKtpMeta ? pendingKtpMeta.lat : null,
      p_ktp_capture_lng: pendingKtpMeta ? pendingKtpMeta.lng : null,
    });
    if (error) throw error;

    const v = vendors.find(v => v.id === vendorId);
    if (v) v.verification_status = 'pending';
    document.getElementById('verify-form-overlay').remove();
    pendingKtpFile = null;
    pendingKtpMeta = null;
    showToast('Pengajuan verifikasi terkirim! ✅');
    renderPedagang();
  } catch (e) {
    errEl.textContent = 'Gagal mengirim: ' + e.message;
  }
};

// ---------- SETUP SCREEN (kalau config.js belum diisi) ----------
function renderSetupNeeded() {
  main.innerHTML = `
    <div class="vendor-hero" style="margin-top:24px;">
      <div class="vendor-hero-emoji">🛠️</div>
      <div class="vendor-hero-name">Belum terhubung ke Supabase</div>
      <div class="vendor-hero-status" style="margin-top:10px; line-height:1.6;">
        Buka file <b class="mono">js/config.js</b>, isi <b>SUPABASE_URL</b> dan
        <b>SUPABASE_ANON_KEY</b> sesuai project Supabase Anda, lalu simpan &amp;
        refresh halaman ini. Lihat README.md untuk langkah lengkapnya.
      </div>
    </div>
  `;
}

// ---------- DATA LAYER ----------
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`Waktu habis: ${label} tidak merespons dalam ${ms/1000} detik.`)), ms))
  ]);
}

async function fetchVendors(retry = 1) {
  try {
    const { data, error } = await withTimeout(sb.from('vendors').select('id,name,slug,category,categories,custom_tags,emoji,mode_icon,whatsapp,show_whatsapp,active,active_until,lat,lng,photo_url,is_premium,premium_until,promo_until,promo_text,reminder_time,created_at,region,region_id,wilayah_kode,wilayah_label,rating_avg,rating_count,verification_status,fixed_lat,fixed_lng,schedule_text,location_note,default_open,jam_buka,jam_tutup,buka_24jam,hari_buka,tutup_libur_nasional,claim_status,cabang_dari').order('name'), 10000, 'Ambil data pedagang');
    if (error) { console.error(error); throw error; }
    return data;
  } catch (e) {
    // Jaringan putus-nyambung (mis. "Failed to fetch"): coba sekali lagi sebelum menyerah.
    if (retry > 0 && /Failed to fetch|NetworkError|Load failed/i.test((e && e.message) || '')) {
      await new Promise(r => setTimeout(r, 1500));
      return fetchVendors(retry - 1);
    }
    throw e;
  }
}

async function fetchFollows() {
  const { data, error } = await withTimeout(sb.rpc('jd_get_my_follows', { p_device_id: deviceId }), 10000, 'Ambil data pengikut');
  if (error) { console.error(error); throw error; }
  return data.map(f => f.vendor_id);
}

async function toggleFollowDb(vendorId, isFollowing, viaReferral = false) {
  if (isFollowing) {
    await sb.rpc('jd_unfollow_vendor', { p_device_id: deviceId, p_vendor_id: vendorId });
  } else {
    await sb.rpc('jd_follow_vendor', { p_device_id: deviceId, p_vendor_id: vendorId, p_via_referral: viaReferral });
  }
}

async function setVendorStatus(vendorId, active, untilMinutes, lat, lng, photoUrl) {
  const { error } = await sb.rpc('set_vendor_status', {
    p_vendor_id: vendorId,
    p_pin: myVendorPin || '',
    p_active: active,
    p_duration_minutes: untilMinutes || null,
    p_lat: lat,
    p_lng: lng,
    p_photo_url: photoUrl,
  });
  if (error) { console.error(error); throw error; }
}

// ---------- FOTO DAGANGAN (sementara, ikut terhapus saat selesai jualan) ----------
// ---------- PEMILIH FOTO: KAMERA ATAU GALERI ----------
// Dipakai semua tombol "pilih foto" di app (produk, verifikasi KTP, tambah toko, edit profil, dst).
// Nggak ubah logika proses foto yang sudah ada sama sekali — cuma ganti cara MEMICU input file
// aslinya: begitu pembeli/pedagang pilih "Ambil Foto" atau "Pilih dari Galeri", atribut `capture`
// diset/dilepas dulu di input yang sudah ada, baru di-klik — jadi onchange handler-nya tetap sama persis.
let __photoChooserTargetInput = null;

window.__openPhotoChooser = function (inputId, opts = {}) {
  __photoChooserTargetInput = inputId;
  document.getElementById('photo-chooser-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'photo-chooser-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:260;display:flex;align-items:center;justify-content:center;padding:20px;';
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:380px;border-radius:22px;padding:26px 20px 20px;text-align:center;">
      <div style="font-size:38px;margin-bottom:8px;">📷</div>
      <div style="font-family:'Poppins';font-weight:700;font-size:16.5px;margin-bottom:4px;">Pilih Kamera atau Foto</div>
      <div style="font-size:11.5px;color:var(--text-faint);margin-bottom:18px;">${escapeHtml(opts.subtitle || 'Silakan pilih cara untuk menambahkan foto.')}</div>
      <div style="display:flex;gap:10px;margin-bottom:14px;">
        <button type="button" onclick="window.__photoChooserPick('camera')" style="flex:1;padding:16px 8px;border-radius:14px;border:none;background:linear-gradient(135deg,#FFE8D6,#FFD3B0);display:flex;flex-direction:column;align-items:center;gap:6px;">
          <span style="font-size:24px;">📸</span>
          <span style="font-weight:700;font-size:12px;color:#7A3E00;">Ambil Foto</span>
          <span style="font-size:11px;color:#8A5A28;">Pakai kamera</span>
        </button>
        <button type="button" onclick="window.__photoChooserPick('gallery')" style="flex:1;padding:16px 8px;border-radius:14px;border:none;background:linear-gradient(135deg,#DCEBFF,#C3DBFF);display:flex;flex-direction:column;align-items:center;gap:6px;">
          <span style="font-size:24px;">🖼️</span>
          <span style="font-weight:700;font-size:12px;color:#1E4E8C;">Pilih dari Galeri</span>
          <span style="font-size:11px;color:#3E6BA8;">Foto yang sudah ada</span>
        </button>
      </div>
      <button type="button" onclick="document.getElementById('photo-chooser-overlay').remove()" style="width:100%;padding:12px;border-radius:12px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:700;font-size:13px;">Batal</button>
    </div>
  `;
  document.body.appendChild(overlay);
};

window.__photoChooserPick = function (mode) {
  const input = __photoChooserTargetInput ? document.getElementById(__photoChooserTargetInput) : null;
  document.getElementById('photo-chooser-overlay')?.remove();
  if (!input) return;
  if (mode === 'camera') input.setAttribute('capture', 'environment');
  else input.removeAttribute('capture');
  input.click();
};


function compressImage(file, targetSize = 800, quality = 0.75, squareCrop = true) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = (e) => { img.src = e.target.result; };
    reader.onerror = reject;
    img.onload = () => {
      const canvas = document.createElement('canvas');
      if (squareCrop) {
        // Crop tengah jadi persegi (1:1) dulu, baru resize — supaya semua foto pedagang
        // tampil rapi & seragam di kartu, peta, dan ikon bundar, apa pun orientasi aslinya.
        const side = Math.min(img.width, img.height);
        const sx = (img.width - side) / 2;
        const sy = (img.height - side) / 2;
        const outSize = Math.min(targetSize, side);
        canvas.width = outSize;
        canvas.height = outSize;
        canvas.getContext('2d').drawImage(img, sx, sy, side, side, 0, 0, outSize, outSize);
      } else {
        // Cuma resize, pertahankan rasio asli (dipakai untuk gambar pengumuman/poster).
        const scale = Math.min(1, targetSize / img.width);
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      }
      canvas.toBlob(blob => resolve(blob), 'image/jpeg', quality);
    };
    img.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function uploadVendorPhoto(vendorId, file) {
  const blob = await compressImage(file);
  // Nama file tetap (bukan pakai timestamp) + upsert:true supaya tiap kali pedagang
  // ganti foto, file lama di Supabase Storage langsung ketimpa (bukan menumpuk file baru).
  // Jadi tiap pedagang cuma makan storage untuk 1 foto, seberapa pun sering mereka ganti.
  const path = `${vendorId}/foto.jpg`;
  const { error } = await sb.storage.from('vendor-photos').upload(path, blob, {
    contentType: 'image/jpeg', upsert: true
  });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-photos').getPublicUrl(path);
  // ?t= di belakang URL cuma buat mematahkan cache browser/CDN (nama filenya sama persis),
  // supaya foto baru langsung kelihatan, bukan foto lama yang ke-cache.
  return `${data.publicUrl}?t=${Date.now()}`;
}

async function uploadAnnouncementImage(file) {
  // Reuse bucket 'vendor-photos' dengan folder terpisah — hindari bikin bucket baru di Supabase.
  const blob = await compressImage(file, 1000, 0.75, false);
  const path = `announcements/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const { error } = await sb.storage.from('vendor-photos').upload(path, blob, {
    contentType: 'image/jpeg', upsert: true
  });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-photos').getPublicUrl(path);
  return data.publicUrl;
}

async function uploadArticleCoverImage(file) {
  // Reuse bucket 'vendor-photos' dengan folder terpisah — hindari bikin bucket baru di Supabase.
  const blob = await compressImage(file, 1000, 0.75, false);
  const path = `artikel-admin/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const { error } = await sb.storage.from('vendor-photos').upload(path, blob, {
    contentType: 'image/jpeg', upsert: true
  });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-photos').getPublicUrl(path);
  return data.publicUrl;
}

async function uploadVendorStoryPhoto(vendorId, file) {
  // Foto cerita pedagang — folder terpisah per pedagang, nama file pakai timestamp
  // (bukan ditimpa seperti foto profil) karena satu pedagang bisa kirim beberapa cerita.
  const blob = await compressImage(file, 1000, 0.75, false);
  const path = `stories/${vendorId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const { error } = await sb.storage.from('vendor-photos').upload(path, blob, {
    contentType: 'image/jpeg', upsert: true
  });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-photos').getPublicUrl(path);
  return data.publicUrl;
}

async function uploadBuyerStoryPhoto(deviceId, file) {
  // Foto cerita dari pembeli — folder terpisah dari cerita pedagang, dikelompokkan per device_id.
  const blob = await compressImage(file, 1000, 0.75, false);
  const path = `stories-pembeli/${deviceId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const { error } = await sb.storage.from('vendor-photos').upload(path, blob, {
    contentType: 'image/jpeg', upsert: true
  });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-photos').getPublicUrl(path);
  return data.publicUrl;
}

async function uploadProductImage(vendorId, file) {
  const blob = await compressImage(file, 800, 0.75, true);
  const path = `products/${vendorId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const { error } = await sb.storage.from('vendor-photos').upload(path, blob, {
    contentType: 'image/jpeg', upsert: true
  });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-photos').getPublicUrl(path);
  return data.publicUrl;
}

async function uploadKtpImage(vendorId, file) {
  // KTP tidak perlu dicrop persegi & kualitas cukup ringan — cukup jelas terbaca admin.
  // PENTING: KTP adalah dokumen identitas, jadi harus masuk bucket privat 'vendor-verifications',
  // BUKAN 'vendor-photos' yang publik. getPublicUrl() di sini sengaja tetap dipakai supaya format
  // string URL yang disimpan konsisten dengan kolom ktp_photo_url yang sudah ada; URL ini tidak
  // bisa diakses langsung dari luar (bucket privat, tanpa policy SELECT publik) — untuk melihat
  // isinya, admin perlu buka lewat Supabase Studio (pakai service role) atau signed URL.
  const blob = await compressImage(file, 1200, 0.75, false);
  const path = `${vendorId}/${Date.now()}-ktp.jpg`;
  const { error } = await sb.storage.from('vendor-verifications').upload(path, blob, {
    contentType: 'image/jpeg', upsert: true
  });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-verifications').getPublicUrl(path);
  return data.publicUrl;
}

function slugifyArticle(title) {
  return String(title || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80);
}

async function deleteVendorPhotoByUrl(photoUrl) {
  if (!photoUrl) return;
  try {
    const path = photoUrl.split('/vendor-photos/')[1];
    if (path) await sb.storage.from('vendor-photos').remove([path]);
  } catch (e) { console.error('Gagal hapus foto lama:', e); }
}
// ---------- EXPIRY (lapisan pengaman di sisi aplikasi, cron server jalan tiap 5 menit) ----------
function normalizeExpiry(v) {
  if (v.active && v.active_until && new Date(v.active_until) < new Date()) {
    // Foto asli terakhir dibiarkan (tidak di-null-kan) supaya jadi default berikutnya.
    v.active = false; v.active_until = null;
  }
  return v;
}

function checkAllExpiry() {
  let changed = false;
  vendors.forEach(v => {
    const wasActive = v.active;
    normalizeExpiry(v);
    if (wasActive && !v.active) changed = true;
  });
  if (changed && mode === 'pembeli') renderPembeli();
}
setInterval(checkAllExpiry, 30000); // cek tiap 30 detik selagi app terbuka

// ---------- REALTIME ----------
function subscribeRealtime() {
  sb.channel('public:vendors')
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'vendors' }, (payload) => {
      const updated = normalizeExpiry(payload.new);
      delete updated.pin; // lapisan pertahanan tambahan — jangan sampai PIN ikut tersebar lewat realtime
      const idx = vendors.findIndex(v => v.id === updated.id);
      if (idx > -1) {
        const wasActive = vendors[idx].active;
        vendors[idx] = updated;
        if (!wasActive && updated.active && followedIds.has(updated.id)) {
          playSound('pedagang-buka');
          showToast(`${updated.name} baru saja mulai jualan!`);
        }
      }
      if (mode === 'pembeli') renderPembeli();
    })
    .subscribe();
}

// ---------- BUYER VIEW ----------
let artikelDetailSlug = null;

// Ikon "Semua" di baris kategori (mengikuti warna teks tile: putih di tile oranye, oranye di tile aktif)
const CAT_ALL_ICON_SVG = '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="2.2"/><rect x="13" y="3" width="8" height="8" rx="2.2"/><rect x="3" y="13" width="8" height="8" rx="2.2"/><rect x="13" y="13" width="8" height="8" rx="2.2"/></svg>';

const HM_SEARCH_HTML = `
  <div class="home-search-row">
    <button type="button" class="home-search-bar" onclick="window.__goView('cari')" aria-label="Cari jajanan, warung, atau toko terdekat">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
      <span>Cari jajanan, warung, atau toko terdekat...</span>
    </button>
    <button type="button" class="home-search-filter" onclick="window.__goView('cari')" aria-label="Filter pencarian">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M8 12h8M11 18h2"/></svg>
    </button>
  </div>`;
// 12 kategori beranda -> dipetakan ke kategori pedagang yang sudah ada (per grup / label / kata kunci)
// ===== Kategori JajanDekat: 5 kategori makanan + Lain-lain =====
const FOOD_MAIN = [
  { k:'jajanan', label:'Jajanan & Cemilan', img:'icons/kat-jajanan.webp', e:'🍢', items:['Gorengan','Bakwan','Tempe Goreng','Tahu Isi','Pisang Goreng','Cireng','Cilok','Cimol','Cilor','Cirambay','Batagor','Siomay','Pempek','Otak-Otak','Telur Gulung','Sosis Bakar','Sosis Goreng','Bakso Bakar','Tempura','Sempol','Takoyaki','Corndog','Kebab Mini','Lumpia','Risol','Martabak Telur','Tahu Walik','Tahu Crispy','Kentang Goreng','Kerupuk','Keripik','Makaroni','Basreng','Usus Crispy','Ceker','Seblak Kering','Jagung Bakar','Jagung Manis','Kacang Rebus','Kue Tradisional'] },
  { k:'berat', label:'Makanan Berat', img:'icons/kat-berat.webp', e:'🍛', items:['Nasi Goreng','Nasi Ayam','Nasi Bebek','Nasi Padang','Nasi Campur','Nasi Kuning','Nasi Uduk','Nasi Liwet','Nasi Pecel','Nasi Lalapan','Nasi Bakar','Nasi Kebuli','Ayam Geprek','Ayam Penyet','Ayam Bakar','Ayam Goreng','Bebek Goreng','Bebek Bakar','Bakso','Mie Ayam','Mie Goreng','Mie Rebus','Kwetiau','Bihun','Seblak','Soto','Rawon','Sop','Gudeg','Gado-Gado','Pecel','Ketoprak','Lontong Sayur','Lontong Balap','Sate','Ikan Bakar','Ikan Goreng','Seafood','Masakan Rumahan'] },
  { k:'minuman', label:'Minuman', img:'icons/kat-minuman.webp', e:'🥤', items:['Es Teh','Teh Hangat','Teh Manis','Teh Tarik','Lemon Tea','Thai Tea','Milk Tea','Jus Alpukat','Jus Mangga','Jus Jeruk','Jus Melon','Jus Semangka','Jus Apel','Jus Nanas','Jus Buah Naga','Es Jeruk','Es Lemon','Es Cendol','Es Dawet','Es Campur','Es Teler','Es Doger','Es Selendang Mayang','Es Kelapa Muda','Es Buah','Kopi Hitam','Kopi Susu','Es Kopi Susu','Kopi Gula Aren','Cappuccino','Latte','Americano','Boba','Cheese Tea','Matcha','Cokelat','Milkshake','Smoothie','Yakult Drink','Soda','Mojito Non-Alkohol'] },
  { k:'manis', label:'Manis & Dessert', img:'icons/kat-manis.webp', e:'🍰', items:['Martabak Manis','Terang Bulan','Pancake','Waffle','Crepes','Donat','Brownies','Bolu','Cake','Cupcake','Muffin','Puding','Agar-Agar','Es Krim','Gelato','Dessert Box','Salad Buah','Puding Buah','Pisang Cokelat','Pisang Keju','Pisang Nugget','Roti Bakar','Roti Kukus','Roti Maryam','Klepon','Onde-Onde','Dadar Gulung','Kue Lumpur','Kue Lapis','Putu','Serabi','Lupis','Cenil','Getuk','Tape','Kolak'] },
  { k:'fast', label:'Fast Food & Modern', img:'icons/kat-fast.webp', e:'🍔', items:['Burger','Chicken Burger','Cheese Burger','Hot Dog','Pizza','Pizza Mini','Kebab','Shawarma','Sandwich','Toast','Chicken Wings','Fried Chicken','Chicken Strip','Popcorn Chicken','French Fries','Potato Wedges','Hash Brown','Mozzarella Stick','Nachos','Pasta','Spaghetti','Mac & Cheese','Rice Bowl','Chicken Rice Bowl','Beef Rice Bowl','Korean Chicken','Korean Street Food','Corndog','Toast Kekinian','Croffle','Donat Kekinian','Dessert Kekinian'] },
];
// label lama (data pedagang sebelum perubahan) -> kategori baru
const FOOD_LEGACY = { 'nasi':'berat', 'ayam & daging':'berat', 'ikan & seafood':'berat', 'minuman':'minuman', 'kopi':'minuman', 'es':'minuman', 'roti & kue':'manis', 'jajanan':'jajanan', 'snack & camilan':'jajanan', 'kebab':'fast' };
const foodNorm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
// Lima kategori kuliner (stiker) + tambahan jenis
FOOD_MAIN.forEach(m => { m.kul = true; m.short = m.label; });
FOOD_MAIN.find(m => m.k === 'berat').items.push('Warung Makan', 'Bebek');
FOOD_MAIN.find(m => m.k === 'minuman').items.push('Kopi', 'Jus Buah', 'Minuman Herbal', 'Es Kelapa');
FOOD_MAIN.find(m => m.k === 'fast').items.push('Korean Food', 'Japanese Street Food');
// Kategori non-kuliner: [kunci, nama lengkap, nama pendek, emoji, {sub-kelompok: 'jenis|jenis|...'}]
const CAT_DEFS = [
  ['kebutuhan','Kebutuhan Harian','Kebutuhan Harian','🛒',{'Warung & Sembako':'Warung Kelontong|Toko Sembako|Toko Beras|Toko Minyak & Kebutuhan Dapur|Toko Bahan Pokok','Air & Gas':'Depot Air Minum|Air Galon|Agen LPG|Gas Rumah Tangga','Kebutuhan Pribadi':'Toko Perlengkapan Mandi|Toko Kosmetik Harian|Toko Kebutuhan Bayi|Toko Alat Tulis','Kebutuhan Rumah':'Toko Plastik|Toko Peralatan Dapur|Toko Kebutuhan Rumah Tangga|Toko Perlengkapan Kebersihan'}],
  ['segar','Sayur, Buah, Ikan & Daging Segar','Bahan Segar','🥬',{'Sayur & Buah':'Sayur Keliling|Sayuran|Buah|Sayur Organik|Bumbu Dapur','Ikan & Seafood':'Ikan Segar|Udang|Cumi|Kepiting|Ikan Asin','Daging & Ayam':'Daging Sapi|Ayam Potong|Daging Kambing|Bebek Potong','Bahan Segar Lain':'Telur|Tahu & Tempe'}],
  ['fashion','Fashion','Fashion','👕',{'Pakaian':'Toko Baju|Pakaian Pria|Pakaian Wanita|Pakaian Anak|Pakaian Bayi|Baju Muslim|Batik|Kaos|Seragam','Muslim & Hijab':'Hijab|Gamis|Mukena|Sarung|Peci|Aksesoris Hijab','Fashion Pelengkap':'Sepatu|Sandal|Tas|Dompet|Topi|Ikat Pinggang|Aksesoris','Jasa Fashion':'Jahit|Permak Pakaian|Bordir|Sablon Pakaian'}],
  ['servis','Servis & Perbaikan','Servis','🔧',{'Elektronik':'Servis TV|Servis Kulkas|Servis Mesin Cuci|Servis Elektronik|Servis Kipas','HP & Gadget':'Servis HP|Servis Laptop|Servis Komputer|Ganti Layar|Ganti Baterai|Instalasi Software','Peralatan Rumah':'Servis Pompa Air|Servis Mesin|Perbaikan Peralatan Rumah','Teknisi':'Tukang Listrik|Tukang Las|Tukang Kayu|Tukang Bangunan|Tukang Cat|Tukang Plafon'}],
  ['kecantikan','Kecantikan & Perawatan','Kecantikan','💇',{'Rambut':'Salon|Barbershop|Pangkas Rambut|Hair Stylist|Hair Coloring','Perawatan':'Facial|Skincare|Spa|Perawatan Tubuh|Massage','Kecantikan':'Makeup Artist|Nail Art|Eyelash|Brow Treatment','Produk':'Kosmetik|Parfum|Produk Perawatan Rambut'}],
  ['rumah','Rumah & Perlengkapan','Rumah','🏠',{'Perabot':'Furniture|Meja|Kursi|Lemari|Rak|Kasur','Dapur':'Peralatan Masak|Peralatan Makan|Panci|Wajan|Peralatan Dapur','Dekorasi':'Dekorasi Rumah|Hiasan Dinding|Tanaman Hias|Pot|Lampu|Tirai','Kebutuhan Rumah':'Perlengkapan Kamar|Perlengkapan Kamar Mandi|Perlengkapan Kebersihan|Peralatan Rumah Tangga'}],
  ['otomotif','Otomotif','Otomotif','🏍️',{'Bengkel':'Bengkel Motor|Bengkel Mobil|Servis Mesin|Servis Rem|Servis AC Mobil','Ban':'Tambal Ban|Ganti Ban|Ban Motor|Ban Mobil|Vulkanisir','Cuci & Perawatan':'Cuci Motor|Cuci Mobil|Detailing|Poles Kendaraan','Suku Cadang':'Sparepart Motor|Sparepart Mobil|Oli|Aki|Aksesoris Kendaraan'}],
  ['digital','Digital & Percetakan','Digital & Cetak','🖨️',{'Percetakan':'Print|Fotokopi|Scan|Laminasi|Jilid|Cetak Foto','Desain':'Desain Grafis|Desain Logo|Desain Undangan|Desain Poster|Desain Banner','Cetak Promosi':'Brosur|Flyer|Banner|Spanduk|Sticker|Kartu Nama|Undangan','Digital':'Pulsa|Paket Data|Token Listrik|Top Up|Pembayaran Digital|Jasa Komputer|Jasa Mengetik'}],
  ['pertanian','Pertanian & Hewan','Tani & Hewan','🌱',{'Pertanian':'Bibit Tanaman|Tanaman Hias|Sayuran|Buah|Pupuk|Pestisida|Media Tanam|Peralatan Berkebun','Peternakan':'Pakan Ternak|Bibit Ternak|Telur|Hewan Ternak','Hewan Peliharaan':'Pet Shop|Pakan Kucing|Pakan Anjing|Aksesoris Hewan|Grooming Hewan|Jasa Penitipan Hewan'}],
  ['kado','Kado & Kreatif','Kado & Kreatif','🎁',{'Hadiah':'Toko Kado|Hampers|Parcel|Buket Bunga|Buket Uang|Buket Snack','Handmade':'Kerajinan Tangan|Crochet|Rajut|Souvenir|Aksesoris Handmade','Custom':'Mug Custom|Kaos Custom|Tumbler Custom|Gantungan Kunci|Undangan Custom|Plakat|Merchandise'}],
  ['jasa_rumah','Jasa Rumah','Jasa Rumah','🧹',{'Laundry':'Laundry Kiloan|Laundry Sepatu|Laundry Karpet|Cuci Sofa|Cuci Kasur','Kebersihan & Taman':'Cleaning Service|Tukang Kebun|Potong Rumput','Angkut & Renovasi':'Jasa Pindahan|Jasa Angkut Barang|Jasa Renovasi|Jasa Tukang|Perbaikan Atap|Pengecatan Rumah','Instalasi & Servis':'Instalasi Listrik|Instalasi Air|Servis AC|Jasa Keliling'}],
  ['pendidikan','Pendidikan','Pendidikan','🎓',{'Les & Bimbingan':'Les Privat|Bimbingan Belajar|Les Matematika|Les Bahasa Inggris|Les Membaca|Les Menulis|Les Mengaji','Kursus':'Kursus Komputer|Kursus Bahasa|Kursus Musik|Kursus Menggambar|Kursus Keterampilan','Jasa Pendidikan':'Jasa Mengetik|Jasa Print Tugas|Jasa Desain Tugas|Tutor Online|Konsultasi Pendidikan'}],
  ['kreatif','Jasa Kreatif','Jasa Kreatif','🎨',{'Foto & Video':'Fotografi|Videografi|Foto Produk|Video Produk|Editing Foto|Editing Video','Desain & Konten':'Desain Grafis|Desain Logo|Ilustrasi|Jasa Konten Media Sosial|Admin Media Sosial|Copywriting|Voice Over','Acara & Digital':'MC|Dekorasi Acara|Event Organizer|Undangan Digital|Website Sederhana|Jasa Digital Marketing'}],
  ['kesehatan','Kesehatan','Kesehatan','❤️',{'Obat & Alat':'Apotek|Toko Obat|Alat Kesehatan|Optik','Layanan':'Klinik|Bidan|Dokter Praktik|Pijat & Refleksi|Bekam|Terapi Herbal','Herbal':'Jamu|Madu|Produk Herbal'}],
  ['lain','Lain-lain','Lain-lain','✨',{'Lain-lain':'Toko HP & Aksesoris|Elektronik|Alat Olahraga|Mainan|Hobi & Koleksi|Buku|Barang Bekas'}],
];
CAT_DEFS.forEach(([k, label, short, e, subs]) => {
  const sub = Object.entries(subs).map(([n, s]) => ({ n, items: s.split('|') }));
  const seen = new Set(), items = [];
  sub.forEach(g => g.items.forEach(i => { const n = foodNorm(i); if (!seen.has(n)) { seen.add(n); items.push(i); } }));
  FOOD_MAIN.push({ k, label, short, img: `icons/kat-${k}.webp`, e, items, sub });
});
Object.assign(FOOD_LEGACY, { 'mi ayam':'berat', 'lainnya':'lain', 'desain gambar':'kreatif', 'warung':'kebutuhan', 'toko kelontong':'kebutuhan', 'sembako':'kebutuhan', 'sayur & buah':'segar', 'daging & ikan':'segar', 'pakaian':'fashion', 'apotek':'kesehatan', 'laundry':'jasa_rumah', 'bengkel':'otomotif', 'elektronik':'lain' });
const FOOD_INDEX = {};
FOOD_MAIN.forEach(m => m.items.forEach(i => { const n = foodNorm(i); const arr = (FOOD_INDEX[n] = FOOD_INDEX[n] || []); if (!arr.includes(m.k)) arr.push(m.k); }));
FOOD_MAIN.forEach(m => { FOOD_INDEX[foodNorm(m.label)] = [m.k]; });
Object.keys(FOOD_LEGACY).forEach(l => { if (!FOOD_INDEX[l]) FOOD_INDEX[l] = [FOOD_LEGACY[l]]; });
let foodDbMains = {}; // jenis buatan pedagang (dari database) -> kategori utama
function foodMainsOfLabel(l) { const n = foodNorm(l); return FOOD_INDEX[n] || (foodDbMains[n] ? [foodDbMains[n]] : null); }
// Kategori utama pedagang: diturunkan dari jenis jualan (categories + custom_tags). Tidak ada yang cocok -> Lain-lain.
function vendorMainCats(v) {
  const set = new Set();
  // label lama "Lainnya" hanya berarti Lain-lain kalau tidak ada jenis jualan lain yang dikenal
  [...(v.categories || []), ...(v.custom_tags || [])].forEach(l => { if (foodNorm(l) === 'lainnya') return; const m = foodMainsOfLabel(l); if (m) m.forEach(x => set.add(x)); });
  if (!set.size) set.add('lain');
  return [...set];
}
function foodItems(k) {
  const m = FOOD_MAIN.find(x => x.k === k);
  if (k !== 'lain') return m.items;
  return [...m.items, ...CATEGORY_OPTIONS.map(c => c.label).filter(l => !foodMainsOfLabel(l))];
}
let homeType = null;
// ----- Pemilih jenis jualan (pendaftaran) -----
let foodMainSel = [];
let foodQuery = '';
const foodArg = l => `decodeURIComponent('${encodeURIComponent(l)}')`;
let foodScope = 'reg';
let editMainSel = [];
let editTagsList = [];
// Satu pemilih dipakai di Pendaftaran ('reg') dan Edit Profil ('edit'); state-nya dipilih lewat scope.
const foodS = () => foodScope === 'edit'
  ? { cats: () => editCategories, setCats: v => { editCategories = v; }, tags: () => editTagsList, setTags: t => { editTagsList = t; }, mains: () => editMainSel, setMains: v => { editMainSel = v; } }
  : { cats: () => selectedCategories, setCats: v => { selectedCategories = v; }, tags: () => parseTagsInput(regTagsValue), setTags: t => { regTagsValue = t.join(', '); }, mains: () => foodMainSel, setMains: v => { foodMainSel = v; } };
function foodTags() { return foodS().tags(); }
function foodSelectedAll() { return [...foodS().cats(), ...foodTags()]; }
function foodAllPool() {
  const seen = new Set(), out = [];
  const add = l => { const n = foodNorm(l); if (n && !seen.has(n)) { seen.add(n); out.push(l); } };
  foodS().mains().forEach(k => foodItems(k).forEach(add));
  FOOD_MAIN.forEach(m => foodItems(m.k).forEach(add));
  (knownTagSuggestions || []).forEach(add);
  return out;
}
function foodTidy(s) { return String(s).trim().replace(/\s+/g, ' ').slice(0, 40).replace(/(^|[\s\-\/])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()); }
function foodIsListed(n) { return !!FOOD_INDEX[n] || CATEGORY_OPTIONS.some(c => foodNorm(c.label) === n); }
function foodMainsHtml() {
  const on = k => foodS().mains().includes(k);
  const kul = FOOD_MAIN.filter(m => m.kul).map(m => `<button type="button" class="food-main ${NEW_KAT_ICONS.has(m.k) ? 'sq' : ''} ${on(m.k) ? 'picked' : ''}" onclick="window.__foodMain('${m.k}')" aria-pressed="${on(m.k)}"><img src="${m.img}" alt="${m.label}" loading="lazy" />${NEW_KAT_ICONS.has(m.k) ? `<span class="food-main-lb">${m.short || m.label}</span>` : ''}<span class="food-check">✓</span></button>`).join('');
  const oth = FOOD_MAIN.filter(m => !m.kul).map(m => `<button type="button" class="food-sq ${on(m.k) ? 'picked' : ''}" onclick="window.__foodMain('${m.k}')" aria-pressed="${on(m.k)}"><img src="${m.img}" alt="" loading="lazy" /><span>${m.short}</span><i class="food-check">✓</i></button>`).join('');
  return `<div class="food-sub-lbl">Kuliner</div><div class="food-mains">${kul}</div><div class="food-sub-lbl">Lainnya</div><div class="fm-sqgrid">${oth}</div>`;
}
function foodSelectedHtml() {
  const all = foodSelectedAll();
  if (!all.length) return '<div class="food-empty">Belum ada jenis jualan dipilih</div>';
  return all.map(l => `<span class="selected-cat-pill">${escapeHtml(l)} <button type="button" aria-label="Hapus ${escapeHtml(l)}" onclick="window.__foodToggle(${foodArg(l)})">✕</button></span>`).join('');
}
function foodSuggestHtml() {
  const q = foodNorm(foodQuery);
  const sel = new Set(foodSelectedAll().map(foodNorm));
  const chip = l => `<button type="button" class="food-chip ${sel.has(foodNorm(l)) ? 'picked' : ''}" onclick="window.__foodToggle(${foodArg(l)})">${escapeHtml(l)}</button>`;
  const mains = foodS().mains();
  let body = '';
  if (q) {
    const pool = foodAllPool().filter(l => foodNorm(l).includes(q));
    pool.sort((x, y) => (foodNorm(y).startsWith(q) - foodNorm(x).startsWith(q)));
    body = pool.slice(0, 16).map(chip).join('');
  } else if (mains.length) {
    const seen = new Set();
    mains.forEach(k => {
      const m = FOOD_MAIN.find(x => x.k === k);
      const groups = m.sub || [{ n: m.label, items: foodItems(k) }];
      groups.forEach(g => {
        const its = g.items.filter(l => !seen.has(foodNorm(l)));
        its.forEach(l => seen.add(foodNorm(l)));
        if (its.length) body += `<div class="food-sub-lbl">${escapeHtml(g.n)}</div>` + its.map(chip).join('');
      });
    });
  } else {
    return '<div class="food-empty">Pilih kategori di atas, atau ketik jenis jualanmu.</div>';
  }
  const exact = q && foodAllPool().some(l => foodNorm(l) === q);
  const add = (q && !exact) ? `<button type="button" class="food-chip add" onclick="window.__foodAdd()">＋ Tambah “${escapeHtml(foodTidy(foodQuery))}”</button>` : '';
  return (body || add) ? add + body : '<div class="food-empty">Tidak ada yang cocok.</div>';
}
function foodRefresh() {
  const set = (id, h) => { const el = document.getElementById(id); if (el) el.innerHTML = h; };
  set('food-mains', foodMainsHtml()); set('food-selected', foodSelectedHtml()); set('food-suggest', foodSuggestHtml());
}
function foodPickerHtml(scope) {
  if (scope) foodScope = scope;
  return `<div id="food-picker">
    <div class="food-lbl">1. Pilih kategori</div>
    <div id="food-mains">${foodMainsHtml()}</div>
    <div class="food-lbl">2. Ketik atau pilih jenis jualanmu</div>
    <div id="food-selected" class="food-selected">${foodSelectedHtml()}</div>
    <div class="cari-bar food-search"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg><input id="food-q" type="text" value="${escapeHtml(foodQuery)}" oninput="window.__foodQuery(this.value)" placeholder="Ketik jenis jualan, misal: cilok" autocomplete="off" enterkeyhint="done" /></div>
    <div id="food-suggest" class="food-suggest">${foodSuggestHtml()}</div>
    <div class="food-hint">Belum ada di daftar? Ketik namanya lalu tekan “＋ Tambah”, otomatis tersimpan.</div>
  </div>`;
}
window.__foodMain = function (k) { const s = foodS(); s.setMains(s.mains().includes(k) ? s.mains().filter(x => x !== k) : [...s.mains(), k]); foodRefresh(); };
window.__foodQuery = function (v) { foodQuery = v; const el = document.getElementById('food-suggest'); if (el) el.innerHTML = foodSuggestHtml(); };
window.__foodToggle = function (label) {
  const clean = foodTidy(label); if (!clean) return;
  const s = foodS();
  const n = foodNorm(clean);
  const canon = foodAllPool().find(l => foodNorm(l) === n) || clean;
  const cn = foodNorm(canon);
  const listed = foodIsListed(cn);
  const list = listed ? s.cats() : s.tags();
  const has = list.some(x => foodNorm(x) === cn);
  let next;
  if (has) next = list.filter(x => foodNorm(x) !== cn);
  else if (foodSelectedAll().length >= 8) { showToast('Maksimal 8 jenis jualan.'); return; }
  else next = [...list, canon];
  if (listed) s.setCats(next); else s.setTags(next);
  foodQuery = ''; const q = document.getElementById('food-q'); if (q) q.value = '';
  foodRefresh();
};
window.__foodAdd = function () {
  const q = foodTidy(foodQuery); if (q.length < 2) return;
  const n = foodNorm(q);
  if (foodSelectedAll().some(x => foodNorm(x) === n)) { foodQuery = ''; const el = document.getElementById('food-q'); if (el) el.value = ''; foodRefresh(); return; }
  window.__foodToggle(q);
};
function foodFinalCategories() {
  const s = foodS();
  const cats = [...s.cats()];
  s.mains().forEach(k => {
    if (!cats.some(l => (foodMainsOfLabel(l) || []).includes(k))) cats.push(FOOD_MAIN.find(m => m.k === k).label);
  });
  if (!cats.length && !s.tags().length) cats.push('Lain-lain');
  return cats;
}
function hmVendorPhoto(v) { const s = vendorPhotoStyle(v); return s ? `style="${s}"` : ''; }
function hmVendorEmoji(v) { return (v.photo_url || v.mode_icon) ? '' : (v.emoji || '🍜'); }
function hmRating(v) { return v.rating_count > 0 ? `<span style="color:#F5A800">★</span> ${v.rating_avg} <span style="color:var(--text-dim);font-weight:500">(${v.rating_count})</span>` : ''; }
// Status buka disamakan dengan lembar detail pedagang: aktif, atau punya lokasi & tidak tutup hari ini.
function hmIsOpen(v) { return !!(v.active || (!vendorClosedTodayNote(v) && vendorIsShowable(v))); }
// Status ringkas kartu: Buka / Tutup, plus petunjuk "Segera tutup" (sisa <= 60 menit) dan
// "Segera buka" (buka <= 60 menit lagi). Hanya untuk toko berjadwal jam; pedagang dengan mode jualan aktif tidak dihitung.
const HM_SOON_MIN = 60;
function hmStatus(v) {
  const open = hmIsOpen(v);
  const base = { open, label: open ? 'Buka' : 'Tutup', cls: open ? '' : 'off', rank: open ? 0 : 2, title: '' };
  if (v.active || v.buka_24jam || !v.jam_buka || !v.jam_tutup) return base;
  const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const openMin = toMin(v.jam_buka), closeMin = toMin(v.jam_tutup);
  if (openMin === closeMin) return base;
  const now = new Date(), cur = now.getHours() * 60 + now.getMinutes();
  const diff = (t) => (t - cur + 1440) % 1440;
  if (open) {
    const left = diff(closeMin);
    if (left > 0 && left <= HM_SOON_MIN) return { ...base, label: 'Segera tutup', cls: 'soon', title: `Tutup pukul ${v.jam_tutup.slice(0, 5)} (${left} menit lagi)` };
    return base;
  }
  const note = vendorClosedTodayNote(v) || '';
  if (!note.startsWith('Tutup sekarang')) return base; // tutup karena hari/libur, bukan jam
  const wait = diff(openMin);
  if (wait > 0 && wait <= HM_SOON_MIN) return { ...base, label: 'Segera buka', cls: 'soon', rank: 1, title: `Buka pukul ${v.jam_buka.slice(0, 5)} (${wait} menit lagi)` };
  return base;
}
// Subjudul kartu: jenis jualan yang dikenal; label lama "Lainnya" diganti nama kategori utamanya.
function hmCatLabel(v) {
  const labels = [...(v.categories || []), ...(v.custom_tags || [])];
  const good = labels.find(l => foodMainsOfLabel(l) && foodNorm(l) !== 'lainnya');
  if (good) return good;
  if ((v.custom_tags || [])[0]) return v.custom_tags[0];
  const m = FOOD_MAIN.find(x => x.k === vendorMainCats(v)[0]);
  return m ? m.short : '';
}
function renderHmNearVCard(v) {
  const d = vendorDistanceLabel(v), st = hmStatus(v), rt = hmRating(v);
  return `<button type="button" class="hm-vc${st.rank === 2 ? ' closed' : ''}" onclick="window.__openVendorSheet('${v.id}')">
    <span class="hm-vc-ph" ${hmVendorPhoto(v)}>${hmVendorEmoji(v)}<span class="hm-vc-st ${st.cls}" ${st.title ? `title="${st.title}"` : ''}>${st.label}</span></span>
    <span class="hm-vc-name">${escapeHtml(v.name)}</span>
    <span class="hm-vc-meta">${escapeHtml(hmCatLabel(v))}</span>
    <span class="hm-vc-foot"><span class="hm-vc-km">${d ? '📍 ' + d : ''}</span><span class="hm-vc-rt">${rt}</span></span>
  </button>`;
}
window.__scrollNear = function () { setTimeout(() => { const el = document.getElementById('hm-near-anchor'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 60); };
function renderHmNearCard(v) {
  const d = vendorDistanceLabel(v);
  return `<button class="hm-nc" onclick="window.__openVendorSheet('${v.id}')">
    <span class="hm-nc-ph" ${hmVendorPhoto(v)}>${hmVendorEmoji(v)}</span>
    <span class="hm-nc-b"><span class="hm-nc-top"><span class="hm-nc-name">${escapeHtml(v.name)}</span><span class="hm-pill ${hmIsOpen(v) ? '' : 'off'}">${hmIsOpen(v) ? (d || 'Buka') : 'Tutup'}</span></span>
      <span class="hm-nc-cat">${escapeHtml(hmCatLabel(v))}${v.claim_status === 'unclaimed' ? ' · <span style="color:#9CA3AF;">Belum diklaim</span>' : ''}</span><span class="hm-nc-rt">${hmRating(v)}</span></span>
  </button>`;
}
function renderHmRecCard(v) {
  const d = vendorDistanceLabel(v);
  return `<div class="hm-rc" role="button" tabindex="0" onclick="window.__openVendorSheet('${v.id}')">
    <div class="hm-rc-ph" ${hmVendorPhoto(v)}>${hmVendorEmoji(v)}${d ? `<span class="hm-rc-km">${d}</span>` : ''}
      <button class="hm-rc-heart ${followedIds.has(v.id) ? 'on' : ''}" aria-label="Ikuti ${escapeHtml(v.name)}" onclick="event.stopPropagation();window.__toggleFollow('${v.id}')">${followedIds.has(v.id) ? '♥' : '♡'}</button></div>
    <div class="hm-rc-name">${escapeHtml(v.name)}</div><div class="hm-rc-cat">${escapeHtml(hmCatLabel(v))}</div><div class="hm-rc-rt">${hmRating(v)}</div>
  </div>`;
}

// Warna pita promo mengikuti warna dominan foto (hijau → pita hijau, biru → pita biru, dst).
// Hue dihitung di perangkat dari foto 24x24 px, disimpan di localStorage supaya render berikutnya tidak berkedip oranye dulu.
// Foto tanpa izin CORS / foto abu-abu, putih, atau gelap → pita tetap oranye bawaan.
const HM_DOM_KEY = 'jd_dom_hue';
let hmDomCache = {};
try { hmDomCache = JSON.parse(localStorage.getItem(HM_DOM_KEY) || '{}') || {}; } catch (e) { hmDomCache = {}; }
function hmTintVars(h) { return `--rb1:hsl(${h},78%,40%);--rb2:hsl(${(h + 14) % 360},85%,47%);--rb3:hsl(${(h + 28) % 360},90%,52%);`; }
function hmTintStyle(v) { const h = v.photo_url ? hmDomCache[v.photo_url] : null; return (h === undefined || h === null) ? '' : `style="${hmTintVars(h)}"`; }
function hmDominantHue(img) {
  try {
    const c = document.createElement('canvas'); c.width = c.height = 24;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(img, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data;
    const bw = new Array(12).fill(0), bx = bw.slice(), by = bw.slice();
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
      if (mx === mn) continue;
      const s = (mx - mn) / (1 - Math.abs(2 * l - 1));
      if (s < 0.25 || l < 0.15 || l > 0.9) continue;
      let h = mx === r ? ((g - b) / (mx - mn)) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
      h = ((h * 60) + 360) % 360;
      const w = s * (1 - Math.abs(2 * l - 1)), k = Math.floor(h / 30) % 12, rad = h * Math.PI / 180;
      bw[k] += w; bx[k] += w * Math.cos(rad); by[k] += w * Math.sin(rad);
    }
    let best = 0; for (let k = 1; k < 12; k++) if (bw[k] > bw[best]) best = k;
    if (bw[best] < 2) return null;
    return Math.round(((Math.atan2(by[best], bx[best]) * 180 / Math.PI) + 360) % 360);
  } catch (e) { return null; }
}
window.__hmTint = function (img) {
  const card = img.closest('.hm-gc'); if (!card) return;
  const src = img.dataset.src || img.getAttribute('src');
  const h = hmDominantHue(img);
  if (h === null) return;
  card.style.cssText += hmTintVars(h);
  if (hmDomCache[src] !== h) {
    hmDomCache[src] = h;
    const keys = Object.keys(hmDomCache);
    if (keys.length > 200) delete hmDomCache[keys[0]];
    try { localStorage.setItem(HM_DOM_KEY, JSON.stringify(hmDomCache)); } catch (e) {}
  }
};
window.__hmImgErr = function (img) {
  if (!img.dataset.r) { img.dataset.r = '1'; img.removeAttribute('crossorigin'); const s = img.src; img.src = ''; img.src = s; }
  else img.remove();
};
// Kartu grid 2 kolom (gaya aplikasi pesan-antar): foto 4:3 + lencana, nama maks 2 baris, rating · jarak.
// Foto pakai <img loading="lazy"> supaya grid panjang tidak berat di WebView; tanpa foto → placeholder emoji.
function renderHmGridCard(v) {
  const d = vendorDistanceLabel(v), open = hmIsOpen(v), rt = hmRating(v), promo = isPromoActive(v);
  const hasPhoto = !!v.photo_url;
  const modeBg = (!hasPhoto && v.mode_icon) ? `style="background-image:url('mode_icons/${v.mode_icon}.png');"` : '';
  const ph = hasPhoto
    ? `<img class="hm-gc-img" crossorigin="anonymous" data-src="${escapeHtml(v.photo_url)}" src="${escapeHtml(v.photo_url)}" alt="" loading="lazy" decoding="async" onload="window.__hmTint(this)" onerror="window.__hmImgErr(this)">`
    : '';
  const fav = followedIds.has(v.id);
  return `<div class="hm-gc ${promo ? 'promo' : ''}" ${hmTintStyle(v)} role="button" tabindex="0" onclick="if(!event.target.closest('button')) window.__vendorTap('${v.id}')">
    <div class="hm-gc-ph ${hasPhoto || v.mode_icon ? '' : 'noimg'} ${open ? '' : 'closed'}" ${modeBg}>
      ${ph}${hasPhoto || v.mode_icon ? '' : `<span class="hm-gc-emoji">${v.emoji || '🍜'}</span>`}
      ${v.is_premium ? '<span class="hm-gc-tag">Unggulan</span>' : ''}
      <button type="button" class="hm-gc-heart ${fav ? 'on' : ''}" aria-label="${fav ? 'Berhenti mengikuti' : 'Ikuti'} ${escapeHtml(v.name)}" aria-pressed="${fav}" onclick="event.stopPropagation();window.__toggleFollow('${v.id}')">${fav ? '♥' : '♡'}</button>
      ${promo ? `<span class="hm-gc-promo">🔥 ${v.promo_text ? escapeHtml(v.promo_text) : 'Promo'}</span>` : ''}
      <span class="hm-gc-st ${open ? '' : 'off'}">${open ? 'Buka' : 'Tutup'}</span>
    </div>
    <div class="hm-gc-name">${escapeHtml(v.name)}</div>
    <div class="hm-gc-cat">${escapeHtml(hmCatLabel(v))}${v.claim_status === 'unclaimed' ? ' · <span style="color:#9CA3AF;">Belum diklaim</span>' : ''}</div>
    <div class="hm-gc-foot"><span class="hm-gc-rt">${rt || '<span class="hm-gc-new">Baru</span>'}</span>${d ? `<span class="hm-gc-km">📍 ${d}</span>` : ''}</div>
  </div>`;
}
function hmGridHtml(list) { return `<div class="hm-grid">${list.map(renderHmGridCard).join('')}</div>`; }

function hmSearchHtml() {
  const n = window.__regionName || 'Di sekitar kamu';
  return HM_SEARCH_HTML + `<button type="button" class="hm-locrow" onclick="window.__enableLocation && window.__enableLocation()" aria-label="Lokasi"><svg viewBox="0 0 24 24" width="16" height="16" fill="#fff" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5.2 6.2 12.2 6.5 12.5.3.3.7.3 1 0C12.8 21.2 19 14.2 19 9a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5Z"/></svg><span id="loc-pill-text">${escapeHtml(n)}</span><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>`;
}
function renderPembeli() {
  { const tg = document.querySelector('header .tagline'); if (tg) tg.textContent = 'Jajan Enak, Dekat di Sekitar Kamu'; }
  { const hs = document.getElementById('hero-search'); if (hs) hs.innerHTML = (bottomView === 'status') ? hmSearchHtml() : ''; }
  if (bottomView === 'peta') return renderPetaView();
  if (bottomView === 'cari') return renderCariView();
  if (bottomView === 'favorit') return renderFavoritView();
  if (bottomView === 'akun') return renderAkunView();
  if (bottomView === 'terdekat') return renderTerdekatView();
  if (bottomView === 'kategori') return renderKategoriView();
  if (bottomView === 'artikel') return artikelDetailSlug ? renderArtikelDetailView(artikelDetailSlug) : renderArtikelListView();

  const hmActive = FOOD_MAIN.find(c => 'grp:' + c.k === activeCat);
  let filteredVendors = hmActive ? vendors.filter(v => vendorMainCats(v).includes(hmActive.k)) : vendors;
  if (hmActive && homeType) filteredVendors = filteredVendors.filter(v => [...(v.categories || []), ...(v.custom_tags || [])].some(l => foodNorm(l) === foodNorm(homeType)));
  const tileK = c => `
    <button class="fm-tile ${c.k === 'jajanan' ? 'hero' : ''} ${hmActive === c ? 'active' : ''}" onclick="window.__setCat('${hmActive === c ? 'semua' : 'grp:' + c.k}');window.__scrollNear()" aria-label="${c.label}" aria-pressed="${hmActive === c}">
      <img src="${c.img}" alt="${c.label}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" /><span style="display:none;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:10px 6px;font-size:12px;font-weight:700;line-height:1.2;text-align:center;"><span style="font-size:30px;">${c.e}</span>${c.short}</span>
    </button>`;
  const tileO = c => `
    <button class="fm-sq ${hmActive === c ? 'active' : ''}" onclick="window.__setCat('${hmActive === c ? 'semua' : 'grp:' + c.k}');window.__scrollNear()" aria-label="${c.label}" aria-pressed="${hmActive === c}">
      <img src="${c.img}" alt="" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'" /><span style="display:none;align-items:center;justify-content:center;font-size:34px;line-height:1;height:64px;">${c.e}</span><span>${c.short}</span>
    </button>`;
  const kulGridHtml = FOOD_MAIN.filter(c => c.kul).map(tileK).join('');
  const othGridHtml = FOOD_MAIN.filter(c => !c.kul).map(tileO).join('');
  const typeChipsHtml = hmActive && foodItems(hmActive.k).length ? `<div class="map-chip-row" style="margin-top:10px;">${foodItems(hmActive.k).slice(0, 16).map(l => `<button type="button" class="map-chip ${homeType && foodNorm(homeType) === foodNorm(l) ? 'active' : ''}" onclick="window.__setType(${foodArg(l)});window.__scrollNear()">${escapeHtml(l)}</button>`).join('')}</div>` : '';
  const bn = getRelevantBannersForBuyer();
  const bannerHtml = bn.length ? renderBannerSlider(bn) : `
    <div class="hm-banner"><div><h2>Dukung Pedagang<br>Lokal di Sekitarmu</h2><p>Temukan kuliner, toko, dan jasa terdekat dengan mudah.</p><button onclick="window.__goView('cari')">Cari Sekarang →</button></div><div class="hm-banner-art">🧑‍🍳</div></div>`;
  const near = buyerLoc ? nearbyVendors(filteredVendors).slice(0, 8) : [];
  // Semua pedagang terdekat sedang tutup: beri tahu, supaya pembeli tidak mengira aplikasinya kosong/rusak.
  const nearStatuses = near.map(hmStatus);
  const nearSoon = nearStatuses.filter(x => x.rank === 1).length;
  const nearClosedNote = (near.length && nearStatuses.every(x => x.rank !== 0))
    ? `<div class="hm-allclosed" role="status"><span aria-hidden="true">🌙</span><span><b>Semua pedagang di sekitarmu sedang tutup.</b> ${nearSoon ? `${nearSoon} akan segera buka.` : 'Cek lagi nanti, atau ketuk ♥ untuk memfavoritkan pedagang dan lihat kapan mereka buka.'}</span></div>`
    : '';
  const filterPill = hmActive ? `<div class="hm-filterpill"><span>Menampilkan: <b>${hmActive.short}${homeType ? ' · ' + escapeHtml(homeType) : ''}</b></span><button type="button" onclick="window.__setCat('semua')" aria-label="Hapus filter">✕</button></div>` : '';
  const recs = recommendVendors(filteredVendors).map((v, i) => ({ v, i })).sort((a, b) => (hmStatus(a.v).rank - hmStatus(b.v).rank) || (a.i - b.i)).map(x => x.v).slice(0, 8);

  const homeCats = [['jajanan', 'Jajanan'], ['berat', 'Makanan'], ['minuman', 'Minuman'], ['kebutuhan', 'Sembako']].map(([k, n]) => {
    const c = FOOD_MAIN.find(x => x.k === k); if (!c) return '';
    const on = hmActive === c;
    return `<button type="button" class="hm-cat ${on ? 'active' : ''}" onclick="window.__setCat('${on ? 'semua' : 'grp:' + k}');window.__scrollNear()" aria-pressed="${on}"><span class="hm-cat-i"><img src="${c.img}" alt="" loading="lazy" onerror="this.replaceWith(document.createTextNode('${c.e || '🏪'}'))"></span>${n}</button>`;
  }).join('');
  const allCatsHtml = window.__allCats ? `<div class="fm-row" style="margin-top:12px;">${kulGridHtml}</div><div class="sec-head" style="margin-top:12px;"><h2>Kategori Lainnya</h2></div><div class="fm-sqgrid compact">${othGridHtml}</div>` : '';
  const actsHtml = `<div class="hm-acts">
    <button type="button" class="hm-act pk" onclick="window.__goView('peta')"><span class="hm-act-i"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 6 6-2 6 2 6-2v14l-6 2-6-2-6 2zM9 4v14M15 6v14"/></svg></span><span>Lihat Peta<small>Temukan penjual terdekat</small></span></button>
    <button type="button" class="hm-act dt" onclick="window.__goView('terdekat')"><span class="hm-act-i"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9 5.500 4h13L20 9M4 9h16v1a3 3 0 0 1-5.300 1.900A3 3 0 0 1 12 13a3 3 0 0 1-2.700-1.100A3 3 0 0 1 4 10zM5 13v7h14v-7"/></svg></span><span>Daftar Toko<small>Jelajahi semua kategori</small></span></button>
  </div>`;

  main.innerHTML = `
    ${renderPushPromptBanner()}
    ${renderAnnouncementBanner(getRelevantAnnouncementsForBuyer())}
    <div class="sec-head hm-sec-first"><h2>Kategori Pilihan</h2><button class="lihat" onclick="window.__goView('kategori')">Lihat Semua →</button></div>
    <div class="hm-cats">${homeCats}</div>${hmActive ? typeChipsHtml : ''}
    <div id="hm-near-anchor"></div>
    ${filterPill}
    <div class="sec-head"><h2>📍 Pedagang di Sekitar Kamu</h2>${near.length ? '<button class="lihat" onclick="window.__goView(\'terdekat\')">Lihat Semua →</button>' : ''}</div>
    ${nearClosedNote}
    ${near.length ? `<div class="hm-vrow three">${near.slice(0, 3).map(renderHmNearVCard).join('')}</div>` : nearbyEmptyHtml(hmActive ? hmActive.short : '')}
    <div class="sec-head"><h2>👍 Rekomendasi Untuk Kamu</h2><button class="lihat" onclick="window.__goView('cari')">Lihat Semua →</button></div>
    ${recs.length ? `<div class="hm-vgrid">${recs.slice(0, 6).map(renderHmNearVCard).join('')}</div>` : (buyerLoc ? '<div class="nb-empty">Belum ada rekomendasi dalam radius 50 km.</div>' : '<div class="nb-empty">Tidak ada pedagang.</div>')}
    <div style="margin-top:16px;">${bannerHtml}</div>
  `;
  initAnnSlider();
}

// Chat dalam app KHUSUS pedagang Premium yang masih aktif.
// Aturan yang sama juga dipaksa di server (RLS Supabase: jd_vendor_premium_aktif), jadi ini hanya untuk tampilan.
function vendorChatEnabled(v) {
  if (!CHAT_DALAM_APP_AKTIF) return false;
  return !!(v && v.is_premium && (!v.premium_until || new Date(v.premium_until) > new Date()));
}

// Link WhatsApp pedagang (kosong kalau nomor tidak ada atau disembunyikan pedagang).
function vendorWaUrl(v) {
  if (!v || v.show_whatsapp === false || !v.whatsapp) return '';
  return `https://wa.me/${v.whatsapp}?text=${encodeURIComponent(`Halo ${v.name}, saya lihat di JajanDekat. Apakah masih buka? Saya mau pesan.\nhttps://jajandekat.my.id`)}`;
}

function isPromoActive(v) {
  return v.promo_until && new Date(v.promo_until) > new Date();
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Konversi markdown sederhana (##, **, *, list, paragraf) ke HTML aman (escape dulu, baru format)
function renderMarkdownSafe(raw) {
  const escaped = escapeHtml(raw || '');
  const lines = escaped.split(/\r?\n/);
  const htmlParts = [];
  let listBuffer = [];
  const flushList = () => {
    if (listBuffer.length) { htmlParts.push(`<ul style="margin:6px 0 12px;padding-left:20px;">${listBuffer.join('')}</ul>`); listBuffer = []; }
  };
  const inlineFormat = (text) => text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<em>$1</em>');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) { flushList(); continue; }
    const h3 = trimmed.match(/^###\s+(.*)/);
    const h2 = trimmed.match(/^##\s+(.*)/);
    const h1 = trimmed.match(/^#\s+(.*)/);
    const li = trimmed.match(/^[-*]\s+(.*)/);
    if (h3) { flushList(); htmlParts.push(`<h4 style="font-family:'Poppins';font-weight:700;font-size:14.5px;margin:14px 0 6px;">${inlineFormat(h3[1])}</h4>`); }
    else if (h2) { flushList(); htmlParts.push(`<h3 style="font-family:'Poppins';font-weight:700;font-size:15.5px;margin:16px 0 6px;">${inlineFormat(h2[1])}</h3>`); }
    else if (h1) { flushList(); htmlParts.push(`<h2 style="font-family:'Poppins';font-weight:800;font-size:17px;margin:16px 0 8px;">${inlineFormat(h1[1])}</h2>`); }
    else if (li) { listBuffer.push(`<li style="margin-bottom:4px;">${inlineFormat(li[1])}</li>`); }
    else { flushList(); htmlParts.push(`<p style="margin:0 0 12px;">${inlineFormat(trimmed)}</p>`); }
  }
  flushList();
  return htmlParts.join('');
}

// ---------- ARTIKEL (PUBLIK) ----------
async function renderArtikelListView() {
  main.innerHTML = `<div class="section-label">📰 Artikel</div>
    <a href="https://whatsapp.com/channel/0029Vb8okwd4inorfK4UCQ3Z" target="_blank" style="display:flex;align-items:center;gap:10px;background:#25D366;color:#fff;border-radius:14px;padding:12px 14px;margin-bottom:14px;text-decoration:none;box-shadow:var(--shadow);">
      <span style="font-size:22px;flex-shrink:0;">📢</span>
      <div style="flex:1;">
        <div style="font-family:'Poppins';font-weight:700;font-size:12.5px;">Ikuti Channel WhatsApp JajanDekat</div>
        <div style="font-size:11px;opacity:.9;">Info promo, tips, & update terbaru langsung di WhatsApp-mu</div>
      </div>
      <span style="font-size:16px;flex-shrink:0;">›</span>
    </a>
    <div class="vendor-list" id="artikel-list"><div style="color:var(--text-faint);font-size:12.5px;">Memuat artikel...</div></div>`;
  const el = document.getElementById('artikel-list');
  try {
    const { data, error } = await sb.from('articles').select('id,title,slug,excerpt,cover_image,created_at').eq('status', 'published').order('created_at', { ascending: false });
    if (error) throw error;
    if (!data || data.length === 0) { el.innerHTML = '<div style="color:var(--text-faint);font-size:12.5px;padding:12px 0;">Belum ada artikel.</div>'; return; }
    el.innerHTML = data.map(a => `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:8px;cursor:pointer;" onclick="window.__openArtikel('${a.slug}')">
        ${a.cover_image ? `<img src="${a.cover_image}" style="width:100%;border-radius:10px;" />` : ''}
        <div style="font-family:'Poppins';font-weight:700;font-size:13.5px;">${escapeHtml(a.title)}</div>
        ${a.excerpt ? `<div style="font-size:12px;color:var(--text-dim);">${escapeHtml(a.excerpt)}</div>` : ''}
        <div style="font-size:11px;color:var(--text-faint);">${new Date(a.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
      </div>
    `).join('');
  } catch (e) {
    el.innerHTML = `<div style="color:#f87171;font-size:12.5px;">Gagal memuat artikel: ${e.message}</div>`;
  }
}

window.__openArtikel = function (slug) {
  artikelDetailSlug = slug;
  renderPembeli();
  window.scrollTo(0, 0);
};

async function renderArtikelDetailView(slug) {
  main.innerHTML = `<div style="color:var(--text-faint);font-size:12.5px;">Memuat artikel...</div>`;
  try {
    const { data, error } = await sb.from('articles').select('*').eq('slug', slug).eq('status', 'published').single();
    if (error || !data) throw error || new Error('Artikel tidak ditemukan.');
    main.innerHTML = `
      <button class="follow-btn" style="margin-bottom:12px;" onclick="window.__backFromArtikel()">← Kembali ke Artikel</button>
      ${data.cover_image ? `<img src="${data.cover_image}" style="width:100%;border-radius:12px;margin-bottom:12px;" />` : ''}
      <div style="font-family:'Poppins';font-weight:800;font-size:18px;margin-bottom:6px;">${escapeHtml(data.title)}</div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;">${new Date(data.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}</div>
      <button id="art-share-inline" class="follow-btn" style="margin-bottom:14px;" onclick="window.__shareArtikel()">📤 Bagikan artikel</button>
      <div style="font-size:13.5px;line-height:1.7;">${renderMarkdownSafe(data.content)}</div>
      ${artikelJoinCardHtml()}
    `;
    window.__currentArtikel = { slug: data.slug, title: data.title };
    jdCekStatis(data.slug);
    mountShareFab();
  } catch (e) {
    main.innerHTML = `
      <button class="follow-btn" style="margin-bottom:12px;" onclick="window.__backFromArtikel()">← Kembali ke Artikel</button>
      <div style="color:#f87171;font-size:12.5px;">Artikel tidak ditemukan.</div>
    `;
  }
}

// Kartu ajakan di akhir artikel (untuk pembaca yang datang dari tautan bagikan)
function artikelJoinCardHtml() {
  const canInstall = !isStandaloneApp;
  return `
    <div style="margin-top:22px;border:1.5px solid var(--brand);border-radius:16px;padding:14px;background:var(--surface-2);display:flex;gap:12px;align-items:center;">
      <img src="icons/install-wave.webp" alt="" style="height:84px;width:auto;flex-shrink:0;" onerror="this.style.display='none'" />
      <div style="min-width:0;">
        <div style="font-family:'Poppins';font-weight:800;font-size:14.5px;">Cari jajanan di sekitarmu</div>
        <div style="font-size:12px;color:var(--text-dim);margin:2px 0 10px;line-height:1.45;">Gratis. Cek dulu pedagang yang sedang buka, baru jalan.</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${canInstall ? `<button class="follow-btn" style="background:var(--brand);color:#fff;border-color:var(--brand);" onclick="window.__installFromArtikel()">Instal aplikasi</button>` : ''}
          <button class="follow-btn" onclick="window.__backFromArtikel()">Buka JajanDekat</button>
        </div>
      </div>
    </div>`;
}

// Tombol "BAGIKAN" melayang di halaman detail artikel (hilang sendiri saat pindah halaman)
function mountShareFab() {
  if (document.getElementById('share-fab')) return;
  if (!document.getElementById('share-fab-style')) {
    const st = document.createElement('style');
    st.id = 'share-fab-style';
    st.textContent = `
      #share-fab { position:fixed; z-index:80; right:max(14px, calc((100vw - 440px) / 2 + 14px));
        bottom:calc(84px + env(safe-area-inset-bottom, 0px)); display:flex; align-items:center; gap:8px;
        padding:12px 20px 12px 22px; border:0; border-radius:999px; background:#E4561A !important; color:#fff !important; overflow:hidden; -webkit-appearance:none; appearance:none;
        font:800 15px/1 'Poppins','Inter',sans-serif; letter-spacing:.07em; text-transform:uppercase; cursor:pointer;
        box-shadow: inset 0 0 0 3px rgba(255,255,255,.88), 0 5px 0 #A93C0E, 0 12px 20px rgba(0,0,0,.32);
        -webkit-tap-highlight-color:transparent; animation: jdFabFloat 2.4s ease-in-out infinite; }
      #share-fab:active { transform:translateY(3px); box-shadow: inset 0 0 0 3px rgba(255,255,255,.88), 0 2px 0 #A93C0E, 0 6px 12px rgba(0,0,0,.3); animation:none; }
      #share-fab svg { width:22px; height:22px; flex:none; animation: jdFabArrow 1.2s ease-in-out infinite; }
      #share-fab::after { content:""; position:absolute; top:-20%; bottom:-20%; width:34%; left:-50%;
        background:rgba(255,255,255,.45); transform:skewX(-22deg); animation: jdFabShine 3.4s ease-in-out infinite; }
      @keyframes jdFabFloat { 0%,100% { transform:translateY(0); } 50% { transform:translateY(-7px); } }
      @keyframes jdFabArrow { 0%,100% { transform:translateX(0); } 50% { transform:translateX(4px); } }
      @keyframes jdFabShine { 0%,55% { left:-50%; } 85%,100% { left:130%; } }
      @media (prefers-reduced-motion: reduce) { #share-fab, #share-fab svg, #share-fab::after { animation:none; } }
    `;
    document.head.appendChild(st);
  }
  const fab = document.createElement('button');
  fab.id = 'share-fab';
  fab.type = 'button';
  fab.setAttribute('aria-label', 'Bagikan artikel');
  fab.innerHTML = `Bagikan <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 18c0-6 4-10 11-10h5"/><path d="M15 3l5 5-5 5"/></svg>`;
  fab.onclick = () => window.__shareArtikel();
  document.body.appendChild(fab);

  // Hapus tombol begitu halaman artikel tidak lagi tampil (ditandai tombol bagikan di dalam halaman)
  const host = document.getElementById('art-share-inline') ? document.getElementById('art-share-inline').parentNode : null;
  if (host) {
    const mo = new MutationObserver(() => {
      if (!document.getElementById('art-share-inline')) { fab.remove(); mo.disconnect(); }
    });
    mo.observe(host, { childList: true });
  }
}

const jdStatisAda = {};
function jdCekStatis(slug) {
  if (!slug || slug in jdStatisAda) return;
  jdStatisAda[slug] = false;
  fetch(`/artikel/${encodeURIComponent(slug)}/`, { method: 'HEAD' })
    .then(r => { jdStatisAda[slug] = r.ok; }).catch(() => { delete jdStatisAda[slug]; });
}

window.__shareArtikel = function () {
  const a = window.__currentArtikel;
  if (!a) return;
  // Halaman statis punya gambar pratinjau sendiri; kalau belum dibuat, pakai link lama
  const link = jdStatisAda[a.slug]
    ? `${location.origin}/artikel/${encodeURIComponent(a.slug)}/`
    : `${location.origin}${location.pathname}?artikel=${encodeURIComponent(a.slug)}`;
  const text = `Baca "${a.title}" di JajanDekat: ${link}`;
  if (navigator.share) {
    navigator.share({ title: a.title, text }).catch(() => {});
  } else {
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
  }
};

window.__installFromArtikel = async function () {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    if (choice && choice.outcome === 'accepted') { showInstallSuccess(); showToast('Mantap! JajanDekat sudah terpasang.'); }
  } else if (isIOSDevice) {
    alert('Ketuk tombol Bagikan di Safari, lalu pilih "Tambahkan ke Layar Utama".');
  } else {
    showToast('Buka menu browser, lalu pilih "Instal aplikasi" atau "Tambahkan ke layar utama".');
  }
};

window.__backFromArtikel = function () {
  artikelDetailSlug = null;
  renderPembeli();
};

// ---------- PENGUMUMAN ADMIN ----------
async function fetchAnnouncements() {
  const { data, error } = await sb.from('announcements').select('*').eq('active', true).order('created_at', { ascending: false });
  if (error) { console.error('Gagal ambil pengumuman:', error); return []; }
  return data || [];
}

// ---------- WILAYAH (tabel regions: provinsi → kabupaten/kota → kecamatan) ----------
let regionsById = new Map();
async function fetchRegions() {
  try {
    const { data, error } = await sb.from('regions').select('id,name,level,parent_id');
    if (error) throw error;
    regionsById = new Map((data || []).map(r => [r.id, r]));
  } catch (e) {
    console.error('Gagal ambil daftar wilayah:', e);
  }
}

function regionChain(regionId) { // wilayah itu + semua induknya sampai provinsi
  const chain = [];
  let cur = regionId ? regionsById.get(regionId) : null;
  let guard = 0;
  while (cur && guard++ < 6) {
    chain.push(cur);
    cur = cur.parent_id ? regionsById.get(cur.parent_id) : null;
  }
  return chain;
}
function regionIsWithin(regionId, rootId) {
  return regionChain(regionId).some(r => r.id === rootId);
}

// Pengumuman zona hanya cocok kalau wilayah perangkat DIKETAHUI dan berada di dalam zona itu (sama dengan aturan pengiriman push di server).
function announcementMatchesRegion(a, regionId, fallbackText) {
  if (!a.zone_level || a.zone_level === 'nasional') return true;
  if (a.region_id) return !!regionId && regionIsWithin(regionId, a.region_id);
  if (!a.zone_value) return true;
  // Pengumuman lama (belum punya region_id): cocokkan nama zona dengan SEMUA tingkat wilayah, bukan hanya kabupaten
  const zv = String(a.zone_value).toLowerCase();
  const names = regionChain(regionId).map(r => r.name.toLowerCase());
  if (fallbackText) names.push(String(fallbackText).toLowerCase());
  return names.some(n => n.includes(zv));
}

function regionOptionsHtml(rootLabel, selectedId = '') {
  const all = [...regionsById.values()];
  const kids = (pid) => all.filter(r => (r.parent_id || null) === pid).sort((a, b) => a.name.localeCompare(b.name, 'id'));
  const walk = (pid, depth) => kids(pid).map(r =>
    `<option value="${r.id}" ${r.id === selectedId ? 'selected' : ''}>${'— '.repeat(depth)}${escapeHtml(r.name)}</option>` + walk(r.id, depth + 1)
  ).join('');
  return `<option value="">${rootLabel}</option>` + walk(null, 0);
}

function getRelevantAnnouncementsForVendor(v) {
  const audienceType = v.is_premium ? 'premium' : 'biasa';
  return announcements.filter(a => {
    if (a.audience !== 'semua' && a.audience !== audienceType) return false;
    return announcementMatchesRegion(a, v.region_id, v.region);
  });
}

function getRelevantAnnouncementsForBuyer() {
  return announcements.filter(a =>
    (a.audience === 'semua' || a.audience === 'pembeli') && announcementMatchesRegion(a, buyerRegionId, null)
  );
}

function renderAnnouncementBanner(list) {
  const dismissed = JSON.parse(localStorage.getItem('jd_dismissed_ann') || '[]');
  const visible = list.filter(a => !dismissed.includes(a.id));
  if (!visible.length) return '';
  return visible.map(a => `
    <div class="vendor-hero" style="text-align:left;border-color:#3DDC97;position:relative;margin-bottom:10px;">
      <button onclick="window.__dismissAnnouncement('${a.id}')" style="position:absolute;top:6px;right:6px;background:none;border:none;color:var(--text-faint);font-size:15px;cursor:pointer;padding:4px 8px;">✕</button>
      <div style="display:flex;gap:8px;align-items:flex-start;">
        <span style="font-size:18px;">📢</span>
        <div style="flex:1;padding-right:18px;">
          ${a.image_url ? `<img src="${a.image_url}" style="width:100%;max-height:min(280px,42vh);object-fit:cover;border-radius:10px;margin-bottom:8px;display:block;" />` : ''}
          <div style="font-size:12.5px;line-height:1.5;white-space:pre-wrap;">${escapeHtml(a.message)}</div>
          ${a.link && /^https?:\/\//.test(a.link) ? `<a href="${escapeHtml(a.link)}" target="_blank" rel="noopener" style="display:inline-block;margin-top:6px;font-size:11.5px;color:var(--brand);font-weight:700;">Selengkapnya →</a>` : ''}
          ${a.link && /^\?(vendor|artikel)=[A-Za-z0-9_%.-]+$/.test(a.link) ? `<button class="follow-btn" style="margin-top:6px;" onclick="window.__openInternalLink('${a.link}')">Selengkapnya →</button>` : ''}
        </div>
      </div>
    </div>
  `).join('');
}

window.__dismissAnnouncement = function (id) {
  const dismissed = JSON.parse(localStorage.getItem('jd_dismissed_ann') || '[]');
  dismissed.push(id);
  localStorage.setItem('jd_dismissed_ann', JSON.stringify(dismissed));
  if (mode === 'pedagang') renderPedagang(); else renderPembeli();
};

// ---------- SLIDER BANNER BERANDA ----------
// Sumber data: tabel `banners` (dikelola dari Dashboard Admin lewat Edge Function admin-banners).
// RLS di server sudah menyaring banner aktif & dalam jadwal tayang (start_at/end_at); urutan mengikuti sort_order.
// Maks. ANN_SLIDER_MAX slide, rasio 8:3, geser manual + auto-slide. Pengumuman (tabel `announcements`) tetap kartu teks seperti biasa.
const ANN_SLIDER_MAX = 4;
const ANN_SLIDER_INTERVAL_MS = 5500;
let banners = [];
let bannersFetchedAt = 0;
let annSliderIdx = 0;
let annSliderTimer = null;
let annSliderPausedUntil = 0;
const bannerViewed = new Set(); // tayangan dihitung sekali per banner per sesi/perangkat

// null = gagal ambil (jangan timpa daftar yang sudah ada)
async function fetchBanners() {
  try {
    const { data, error } = await sb.from('banners')
      .select('id,title,image_url,link,audience,zone_level,zone_value,region_id,sort_order,start_at,end_at,created_at')
      .order('sort_order', { ascending: true }).order('created_at', { ascending: true });
    if (error) { console.error('Gagal ambil banner:', error); return null; }
    return data || [];
  } catch (e) { console.error('Gagal ambil banner:', e); return null; }
}

function bannerIsLive(b) {
  const now = Date.now();
  return (!b.start_at || new Date(b.start_at).getTime() <= now) && (!b.end_at || new Date(b.end_at).getTime() > now);
}
function getRelevantBannersForBuyer() {
  return banners.filter(b => (b.audience === 'semua' || b.audience === 'pembeli') && bannerIsLive(b) && announcementMatchesRegion(b, buyerRegionId, null));
}
function getRelevantBannersForVendor(v) {
  return banners.filter(b => (b.audience === 'semua' || b.audience === 'pedagang') && bannerIsLive(b) && announcementMatchesRegion(b, v.region_id, v.region));
}

function trackBanner(id, kind) {
  try {
    if (kind === 'view') { if (bannerViewed.has(id)) return; bannerViewed.add(id); }
    const r = sb.rpc('track_banner', { p_id: id, p_kind: kind });
    if (r && r.then) r.then(() => {}, () => {});
  } catch (e) {}
}

function renderBannerSlider(list) {
  const slides = list.slice(0, ANN_SLIDER_MAX);
  if (!slides.length) return '';
  const slideHtml = slides.map((b, i) => `
    <button type="button" class="ann-slide" data-banner-id="${escapeHtml(String(b.id))}" onclick="window.__bannerTap('${b.id}')"
      aria-label="${escapeHtml((b.title || 'Banner').slice(0, 120))}" ${b.link ? '' : 'style="cursor:default"'}>
      <img src="${escapeHtml(b.image_url)}" alt="" ${i === 0 ? '' : 'loading="lazy"'} decoding="async" draggable="false" />
    </button>`).join('');
  const dotsHtml = slides.length > 1
    ? `<div class="ann-dots">${slides.map((_, i) => `<button type="button" class="ann-dot ${i === 0 ? 'on' : ''}" aria-label="Slide ${i + 1}" onclick="window.__annSlideGo(${i})"></button>`).join('')}</div>`
    : '';
  return `<div class="ann-slider" id="ann-slider"><div class="ann-track" id="ann-track">${slideHtml}</div>${dotsHtml}</div>`;
}

window.__bannerTap = function (id) {
  const b = banners.find(x => String(x.id) === String(id));
  if (!b) return;
  trackBanner(b.id, 'click');
  if (!b.link) return;
  if (/^https:\/\//i.test(b.link)) window.open(b.link, '_blank', 'noopener');
  else openInternalLink(b.link);
};

function annSliderGoTo(i, smooth = true) {
  const track = document.getElementById('ann-track');
  if (!track) return;
  const slides = track.querySelectorAll('.ann-slide');
  if (!slides.length) return;
  annSliderIdx = ((i % slides.length) + slides.length) % slides.length;
  track.scrollTo({ left: slides[annSliderIdx].offsetLeft, behavior: smooth ? 'smooth' : 'auto' });
  annSliderSyncDots();
}

function annSliderSyncDots() {
  document.querySelectorAll('#ann-slider .ann-dot').forEach((d, i) => d.classList.toggle('on', i === annSliderIdx));
  const slide = document.querySelectorAll('#ann-track .ann-slide')[annSliderIdx];
  if (slide && slide.dataset.bannerId && !document.hidden) trackBanner(slide.dataset.bannerId, 'view');
}

window.__annSlideGo = function (i) {
  annSliderPausedUntil = Date.now() + ANN_SLIDER_INTERVAL_MS * 2; // setelah disentuh, jeda dulu
  annSliderGoTo(i);
};

function initAnnSlider() {
  if (annSliderTimer) { clearInterval(annSliderTimer); annSliderTimer = null; }
  const track = document.getElementById('ann-track');
  if (!track) return;
  const slides = track.querySelectorAll('.ann-slide');
  if (annSliderIdx >= slides.length) annSliderIdx = 0;
  annSliderGoTo(annSliderIdx, false); // render ulang (realtime) tidak melempar pengguna balik ke slide 1
  if (slides.length < 2) return;

  // Sinkronkan titik saat digeser manual
  let scrollRaf = null;
  track.addEventListener('scroll', () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      let best = 0, bestDist = Infinity;
      slides.forEach((sl, i) => {
        const d = Math.abs(sl.offsetLeft - track.scrollLeft);
        if (d < bestDist) { bestDist = d; best = i; }
      });
      if (best !== annSliderIdx) { annSliderIdx = best; annSliderSyncDots(); }
    });
  }, { passive: true });

  // Jeda saat disentuh / kursor di atas slider
  const pause = () => { annSliderPausedUntil = Date.now() + ANN_SLIDER_INTERVAL_MS * 2; };
  track.addEventListener('touchstart', pause, { passive: true });
  track.addEventListener('pointerdown', pause, { passive: true });
  track.addEventListener('mouseenter', pause);

  // Auto-slide: dimatikan kalau pengguna memilih "kurangi gerakan"
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  annSliderTimer = setInterval(() => {
    if (!document.getElementById('ann-track')) { clearInterval(annSliderTimer); annSliderTimer = null; return; }
    if (document.hidden || Date.now() < annSliderPausedUntil) return;
    annSliderGoTo(annSliderIdx + 1);
  }, ANN_SLIDER_INTERVAL_MS);
}

// Segarkan daftar banner berkala (banner baru / sudah berakhir / diubah urutannya) tanpa mengganggu halaman lain
async function refreshBanners(force = false) {
  if (!sb || (!force && Date.now() - bannersFetchedAt < 3 * 60 * 1000)) return;
  bannersFetchedAt = Date.now();
  const fresh = await fetchBanners();
  if (fresh === null) return;
  const sig = (l) => l.map(b => [b.id, b.image_url, b.sort_order, b.link, b.audience, b.region_id, b.start_at, b.end_at].join('|')).join(',');
  if (sig(fresh) === sig(banners)) return;
  banners = fresh;
  if (document.querySelector('.admin-panel')) return; // Dashboard Admin sedang terbuka: jangan ganti layarnya
  if (mode === 'pembeli' && !['peta', 'cari', 'favorit', 'akun', 'terdekat', 'artikel'].includes(bottomView)) renderPembeli();
}
function scheduleBannerRefresh() {
  setInterval(() => refreshBanners(), 10 * 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshBanners(); });
}

// ---------- CHAT DALAM APP (pedagang <-> pembeli, gratis lewat Supabase Realtime) ----------
const QUICK_REPLIES_BUYER = ['Masih jualan? 🙋', 'Ready berapa banyak?', 'Ongkir ke sini berapa?', 'Boleh COD?', 'Lokasi tepatnya di mana?'];
const QUICK_REPLIES_VENDOR = ['Iya masih, silakan 🙏', 'Otw ke lokasi', 'Sebentar ya, masih disiapin', 'Stok habis, besok lagi ya', 'Boleh, langsung datang aja'];

let currentChatThreadId = null;
let currentChatChannel = null;
let currentChatIsVendor = false;
let chatPollTimer = null;
let chatSeenMessageIds = new Set();

// ---------- NOTIFIKASI CHAT GLOBAL (bukan cuma pas modal chat lagi kebuka) ----------
// Sebelumnya bunyi/toast pesan baru CUMA jalan selagi modal chat thread itu terbuka —
// jadi kalau lagi di Beranda/Peta/tab lain, pesan baru nggak kerasa sama sekali.
// Ini nyimpen daftar thread_id milik kita sendiri (sebagai pembeli/perangkat ini, atau
// sebagai pedagang yang lagi login), lalu dengar INSERT baru di seluruh tabel chat_messages
// dan cocokkan sendiri di sisi klien (server sudah membolehkan baca bebas per thread yang
// sama seperti dipakai polling chat yang sudah ada, jadi tidak menambah celah baru).
let myThreadIds = new Set();
let myThreadVendorName = {};
let globalChatChannel = null;
let globalChatPollTimer = null;
let lastGlobalChatCheckAt = null;
let globalChatNotifiedIds = new Set();

async function refreshMyChatThreads() {
  if (!CHAT_DALAM_APP_AKTIF) return;
  try {
    if (mode === 'pedagang' && myVendorId) {
      const { data } = await sb.from('chat_threads').select('id').eq('vendor_id', myVendorId);
      myThreadIds = new Set((data || []).map(t => t.id));
    } else {
      const { data } = await sb.from('chat_threads').select('id,vendor_id').eq('buyer_device_id', deviceId);
      myThreadIds = new Set((data || []).map(t => t.id));
      (data || []).forEach(t => {
        const v = vendors.find(x => x.id === t.vendor_id);
        if (v) myThreadVendorName[t.id] = v.name;
      });
    }
  } catch (e) { console.error('Gagal ambil daftar thread chat sendiri:', e); }
}

function handleGlobalIncomingChat(m) {
  if (!myThreadIds.has(m.thread_id)) return; // bukan thread kita, abaikan
  if (globalChatNotifiedIds.has(m.id)) return; // sudah pernah diproses (realtime & polling bisa dobel)
  globalChatNotifiedIds.add(m.id);
  if (currentChatThreadId === m.thread_id) return; // sudah ditangani listener modal yang lagi kebuka
  const asVendor = mode === 'pedagang';
  const fromOther = (asVendor && m.sender === 'buyer') || (!asVendor && m.sender === 'vendor');
  if (!fromOther) return;
  playChatDing();
  const label = asVendor ? 'Ada pesan baru dari pembeli' : `Pesan baru dari ${myThreadVendorName[m.thread_id] || 'pedagang'}`;
  showToast(`💬 ${label}`);
  // Kalau tab lagi tidak aktif/di-minimize dan izin notifikasi browser sudah ada,
  // tampilkan juga sebagai notifikasi sistem (mirip pengingat "saatnya buka lapak").
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    try { new Notification('JajanDekat', { body: label + (m.message ? ': ' + m.message.slice(0, 60) : ''), icon: 'icons/lainnya.png' }); } catch (e) {}
  }
}

function startGlobalChatWatch() {
  if (!CHAT_DALAM_APP_AKTIF) return; // chat disembunyikan: tidak perlu Realtime & polling
  if (globalChatChannel) { sb.removeChannel(globalChatChannel); globalChatChannel = null; }
  if (globalChatPollTimer) { clearInterval(globalChatPollTimer); globalChatPollTimer = null; }
  lastGlobalChatCheckAt = new Date().toISOString(); // jangan bunyi buat pesan LAMA yang sudah ada
  refreshMyChatThreads();
  globalChatChannel = sb.channel('global_chat_watch')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages' }, (payload) => {
      handleGlobalIncomingChat(payload.new);
    })
    .subscribe();

  // Cadangan kalau Realtime tidak sampai ke kunci anon (RLS Supabase kadang memblokir jalur
  // postgres_changes untuk anon tanpa sesi auth asli — persis seperti dicatat di modal chat
  // per-thread yang sudah pakai fallback serupa). Tanpa ini, kalaupun logika di atas benar,
  // notifnya bisa TIDAK PERNAH bunyi sama sekali karena event realtime-nya sendiri tidak sampai.
  globalChatPollTimer = setInterval(async () => {
    // Refresh daftar thread di TIAP siklus (bukan cuma pas ganti mode/login) — supaya
    // otomatis pulih sendiri kalau sempat ke-refresh lebih dulu daripada link_owner_device
    // kelar (race condition login pedagang), dan langsung nangkep thread baru dari
    // pembeli lain yang belum pernah chat sebelumnya.
    await refreshMyChatThreads();
    if (!myThreadIds.size) return;
    try {
      const { data, error } = await sb.from('chat_messages').select('*')
        .in('thread_id', Array.from(myThreadIds))
        .gt('created_at', lastGlobalChatCheckAt)
        .order('created_at', { ascending: true });
      if (error || !data || !data.length) return;
      data.forEach(m => { lastGlobalChatCheckAt = m.created_at; handleGlobalIncomingChat(m); });
    } catch (e) { /* koneksi sempat gagal, coba lagi siklus berikutnya */ }
  }, 8000);
}

// ---------- SUARA (file mp3 di root situs) ----------
// Autoplay policy: audio baru boleh bunyi setelah ada interaksi pengguna. Semua file
// "dibuka kuncinya" sekali di sentuhan pertama, supaya suara yang dipicu timer/realtime
// (chat masuk, pedagang buka, dst.) tetap bisa bunyi. Mute: localStorage jd_sound_off = '1'.
const JD_SOUND_FILES = {
  'klik': 'klik.mp3',
  'sukses': 'sukses.mp3',
  'peringatan': 'peringatan.mp3',
  'pesan-chat': 'pesan-chat.mp3',
  'pedagang-buka': 'pedagang-buka.mp3',
  'bel-mangkuk': 'bel-mangkuk.mp3',
  'pesanan-masuk': 'pesanan-masuk.mp3',
};
const JD_SOUND_VOLUME = { 'klik': 0.4 };
const jdSoundEls = {};
let jdSoundUnlocked = false;
let jdLastSoundAt = {};

function jdSoundMuted() {
  try { return localStorage.getItem('jd_sound_off') === '1'; } catch (e) { return false; }
}
function jdGetSound(name) {
  if (!jdSoundEls[name] && JD_SOUND_FILES[name]) {
    const el = new Audio(JD_SOUND_FILES[name]);
    el.preload = 'auto';
    el.volume = JD_SOUND_VOLUME[name] != null ? JD_SOUND_VOLUME[name] : 1;
    jdSoundEls[name] = el;
  }
  return jdSoundEls[name];
}
function playSound(name) {
  try {
    if (jdSoundMuted()) return;
    const now = Date.now();
    if (now - (jdLastSoundAt[name] || 0) < 250) return; // cegah bunyi dobel beruntun
    jdLastSoundAt[name] = now;
    const el = jdGetSound(name);
    if (!el) return;
    el.currentTime = 0;
    const pr = el.play();
    if (pr && pr.catch) pr.catch(() => { /* diblokir browser / file belum ada, diamkan */ });
  } catch (e) {}
}
window.__playSound = playSound;
window.__setSoundOn = function (on) {
  try { localStorage.setItem('jd_sound_off', on ? '0' : '1'); } catch (e) {}
};

function unlockSoundsOnce() {
  if (jdSoundUnlocked) return;
  jdSoundUnlocked = true;
  Object.keys(JD_SOUND_FILES).forEach((name) => {
    const el = jdGetSound(name);
    if (!el) return;
    const v = el.volume;
    el.volume = 0;
    const pr = el.play();
    if (pr && pr.then) {
      pr.then(() => { el.pause(); el.currentTime = 0; el.volume = v; })
        .catch(() => { el.volume = v; });
    } else { el.volume = v; }
  });
  document.removeEventListener('pointerdown', unlockSoundsOnce);
  document.removeEventListener('touchstart', unlockSoundsOnce);
}
document.addEventListener('pointerdown', unlockSoundsOnce, { once: true });
document.addEventListener('touchstart', unlockSoundsOnce, { once: true });

// Bunyi klik untuk tombol/tautan/elemen yang bisa diketuk
document.addEventListener('click', (e) => {
  const t = e.target && e.target.closest && e.target.closest('button, a, [onclick], [role="button"], label.chip, .nav-item');
  if (t && !t.disabled) playSound('klik');
}, true);

// Nama lama dipertahankan supaya pemanggil di chat tidak perlu diubah
function playChatDing() { playSound('pesan-chat'); }

async function getOrCreateChatThread(vendorId, buyerDeviceId) {
  const { data: existing } = await sb.from('chat_threads').select('id').eq('vendor_id', vendorId).eq('buyer_device_id', buyerDeviceId).maybeSingle();
  if (existing) { myThreadIds.add(existing.id); return existing.id; }
  const { data, error } = await sb.from('chat_threads').insert({ vendor_id: vendorId, buyer_device_id: buyerDeviceId }).select('id').single();
  if (error) throw error;
  myThreadIds.add(data.id);
  return data.id;
}

window.__openChatModal = async function (vendorId, vendorName) {
  if (!CHAT_DALAM_APP_AKTIF) { showToast('Chat dalam app belum tersedia. Hubungi pedagang lewat WhatsApp ya.'); return; }
  const vObj = vendors.find(x => x.id === vendorId);
  if (vObj && !vendorChatEnabled(vObj)) { showToast('Chat dalam app khusus untuk pedagang Premium.'); return; }
  try {
    const threadId = await getOrCreateChatThread(vendorId, deviceId);
    openChatUI(threadId, { asVendor: false, title: vendorName, quickReplies: QUICK_REPLIES_BUYER });
  } catch (e) {
    const rls = /row-level security/i.test(e.message || '');
    alert(rls ? 'Chat dalam app khusus untuk pedagang Premium.' : 'Gagal membuka chat: ' + e.message);
  }
};

window.__openVendorChatThread = function (threadId, buyerLabel) {
  if (!CHAT_DALAM_APP_AKTIF) return;
  openChatUI(threadId, { asVendor: true, title: buyerLabel, quickReplies: QUICK_REPLIES_VENDOR });
};

window.__closeChatModal = function () {
  if (currentChatChannel) { sb.removeChannel(currentChatChannel); currentChatChannel = null; }
  if (chatPollTimer) { clearInterval(chatPollTimer); chatPollTimer = null; }
  currentChatThreadId = null;
  chatSeenMessageIds = new Set();
  document.getElementById('chat-modal-overlay')?.remove();
};

async function openChatUI(threadId, opts) {
  document.getElementById('chat-modal-overlay')?.remove();
  if (currentChatChannel) { sb.removeChannel(currentChatChannel); currentChatChannel = null; }
  if (chatPollTimer) { clearInterval(chatPollTimer); chatPollTimer = null; }
  currentChatThreadId = threadId;
  currentChatIsVendor = opts.asVendor;
  chatSeenMessageIds = new Set();

  const overlay = document.createElement('div');
  overlay.id = 'chat-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:220;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;height:78vh;border-radius:20px 20px 0 0;display:flex;flex-direction:column;overflow:hidden;">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid var(--stroke);flex-shrink:0;">
        <div style="font-family:'Poppins';font-weight:700;font-size:14px;">💬 ${escapeHtml(opts.title || 'Chat')}</div>
        <button onclick="window.__closeChatModal()" style="background:none;border:none;color:var(--text-faint);font-size:18px;cursor:pointer;padding:4px 8px;">✕</button>
      </div>
      <div id="chat-msg-list" style="flex:1;overflow-y:auto;padding:12px 14px;display:flex;flex-direction:column;gap:8px;"></div>
      <div id="chat-quick-replies" style="display:flex;gap:6px;padding:8px 10px 0;overflow-x:auto;flex-shrink:0;"></div>
      <div style="display:flex;gap:8px;padding:10px 12px;border-top:1px solid var(--stroke);flex-shrink:0;">
        <input id="chat-input" type="text" placeholder="Tulis pesan..." style="flex:1;min-width:0;background:var(--bg);border:1px solid var(--stroke);border-radius:20px;padding:10px 14px;color:var(--text);font-family:inherit;font-size:13px;" />
        <button onclick="window.__sendChatMessage()" style="background:var(--brand);color:#fff;border:none;border-radius:20px;padding:0 16px;font-weight:700;flex-shrink:0;">Kirim</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') window.__sendChatMessage();
  });

  document.getElementById('chat-quick-replies').innerHTML = (opts.quickReplies || []).map(t => `
    <button onclick="window.__useQuickReply('${t.replace(/'/g, "\\'")}')" style="flex-shrink:0;background:var(--bg);border:1px solid var(--stroke);border-radius:14px;padding:6px 10px;font-size:11px;color:var(--text-dim);white-space:nowrap;">${t}</button>
  `).join('');

  await loadAndRenderChatMessages(threadId, opts.asVendor);
  markThreadRead(threadId, opts.asVendor);

  currentChatChannel = sb.channel('chat_thread_' + threadId)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages', filter: `thread_id=eq.${threadId}` }, (payload) => {
      if (currentChatThreadId !== threadId) return;
      handleIncomingChatMessage(payload.new, threadId, opts.asVendor);
    })
    .subscribe();

  // Cadangan kalau Realtime tidak sampai (mis. RLS memblokir jalur postgres_changes untuk
  // anon tanpa sesi auth asli): cek pesan baru tiap 3 detik selagi modal chat terbuka.
  chatPollTimer = setInterval(async () => {
    if (currentChatThreadId !== threadId) return;
    try {
      const { data, error } = await sb.from('chat_messages').select('*').eq('thread_id', threadId).order('created_at', { ascending: true });
      if (error || !data) return;
      data.forEach(m => handleIncomingChatMessage(m, threadId, opts.asVendor));
    } catch (e) { /* koneksi sempat gagal, coba lagi di siklus berikutnya */ }
  }, 3000);
}

function handleIncomingChatMessage(m, threadId, asVendor) {
  if (chatSeenMessageIds.has(m.id)) return; // sudah pernah dirender (dari realtime atau polling), jangan dobel
  appendChatMessage(m, asVendor);
  const fromOther = (asVendor && m.sender === 'buyer') || (!asVendor && m.sender === 'vendor');
  if (fromOther) {
    markThreadRead(threadId, asVendor);
    playChatDing();
  }
}

async function loadAndRenderChatMessages(threadId, asVendor) {
  const { data, error } = await sb.from('chat_messages').select('*').eq('thread_id', threadId).order('created_at', { ascending: true });
  const list = document.getElementById('chat-msg-list');
  if (!list) return;
  if (error) { list.innerHTML = `<div style="color:#f87171;font-size:11.5px;text-align:center;">Gagal memuat pesan.</div>`; return; }
  if (!data || !data.length) { list.innerHTML = `<div style="text-align:center;color:var(--text-faint);font-size:11.5px;">Belum ada pesan. Mulai percakapan di bawah 👇</div>`; return; }
  list.innerHTML = '';
  data.forEach(m => appendChatMessage(m, asVendor));
}

function appendChatMessage(m, asVendor) {
  chatSeenMessageIds.add(m.id);
  const list = document.getElementById('chat-msg-list');
  if (!list) return;
  if (list.children.length === 1 && (list.children[0].textContent || '').includes('Belum ada pesan')) list.innerHTML = '';
  const isMine = asVendor ? m.sender === 'vendor' : m.sender === 'buyer';
  const bubble = document.createElement('div');
  bubble.style.cssText = `align-self:${isMine ? 'flex-end' : 'flex-start'};max-width:78%;background:${isMine ? 'var(--brand)' : 'var(--bg)'};color:${isMine ? '#fff' : 'var(--text)'};border:1px solid ${isMine ? 'transparent' : 'var(--stroke)'};border-radius:14px;padding:8px 12px;font-size:12.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;`;
  bubble.textContent = m.message;
  list.appendChild(bubble);
  list.scrollTop = list.scrollHeight;
}

window.__useQuickReply = function (text) {
  const input = document.getElementById('chat-input');
  if (input) { input.value = text; input.focus(); }
};

window.__sendChatMessage = async function () {
  const input = document.getElementById('chat-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text || !currentChatThreadId) return;
  input.value = '';
  const sender = currentChatIsVendor ? 'vendor' : 'buyer';
  const threadId = currentChatThreadId;
  try {
    // Ambil kembali baris yang baru diinsert (pakai .select().single()) supaya bisa langsung
    // dirender di layar sendiri saat itu juga — tidak usah nunggu giliran poll/realtime, yang
    // ternyata tidak selalu memantulkan balik pesan milik si pengirim sendiri dengan mulus.
    const { data, error } = await sb.from('chat_messages')
      .insert({ thread_id: threadId, sender, message: text })
      .select('*')
      .single();
    if (error) throw error;
    if (currentChatThreadId === threadId && data) appendChatMessage(data, currentChatIsVendor);
    await sb.from('chat_threads').update({ last_message_at: new Date().toISOString(), last_message_preview: text.slice(0, 80) }).eq('id', threadId);
    sendChatPushNotification(threadId, sender, text); // best-effort: sampai ke HP lawan bicara walau app-nya lagi ditutup
  } catch (e) {
    input.value = text; // kembalikan teksnya, jangan sampai hilang kalau gagal terkirim
    alert('Gagal mengirim pesan: ' + e.message);
  }
};

async function markThreadRead(threadId, asVendor) {
  const otherSender = asVendor ? 'buyer' : 'vendor';
  try {
    await sb.from('chat_messages').update({ read_at: new Date().toISOString() }).eq('thread_id', threadId).eq('sender', otherSender).is('read_at', null);
  } catch (e) { /* tidak kritis, diamkan */ }
}

function sortVendorsForDisplay(list) {
  return [...list].sort((a, b) => {
    // Aktif jualan selalu di atas; di antara yang aktif, premium/promo diprioritaskan.
    if (!!vendorIsShowable(b) !== !!vendorIsShowable(a)) return (vendorIsShowable(b) ? 1 : 0) - (vendorIsShowable(a) ? 1 : 0);
    const scoreA = (a.is_premium ? 2 : 0) + (isPromoActive(a) ? 1 : 0);
    const scoreB = (b.is_premium ? 2 : 0) + (isPromoActive(b) ? 1 : 0);
    return scoreB - scoreA;
  });
}

// ---------- LOKASI EFEKTIF PEDAGANG (live GPS vs lokasi mangkal tetap) ----------
// Sebelumnya "kelihatan di peta/daftar" = HARUS v.active (toggle "mulai jualan" nyala +
// GPS live). Sekarang toko yang sudah simpan lokasi mangkal tetap (fixed_lat/fixed_lng)
// tetap kelihatan walau lagi tidak live, SELAMA belum ditutup sendiri (default_open
// false). Semua tempat yang dulu ngecek "v.active && v.lat && v.lng" ganti pakai ini,
// biar satu sumber kebenaran.
function vendorDisplayLatLng(v) {
  if (v.active && v.lat && v.lng) return { lat: v.lat, lng: v.lng, live: true };
  if (v.default_open !== false && v.fixed_lat && v.fixed_lng) return { lat: v.fixed_lat, lng: v.fixed_lng, live: false };
  return null;
}
function vendorIsShowable(v) {
  return !!vendorDisplayLatLng(v);
}

// ---------- HARI BUKA & TANGGAL MERAH ----------
// hari_buka: array angka 0=Minggu .. 6=Sabtu (NULL/kosong/7 hari penuh = buka setiap hari).
// tutup_libur_nasional: true = toko tutup di tanggal merah (libur nasional, cuti bersama TIDAK dihitung).
const HARI_SINGKAT = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const HARI_PANJANG = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const HARI_URUTAN = [1, 2, 3, 4, 5, 6, 0]; // tampilan mulai dari Senin
let liburNasionalMap = {}; // { 'YYYY-MM-DD': 'Nama hari libur' }, diisi dari tabel libur_nasional

function normalizeHariBuka(days) {
  if (!Array.isArray(days)) return null;
  const set = [...new Set(days.map(Number).filter(d => d >= 0 && d <= 6))].sort((a, b) => a - b);
  return set.length && set.length < 7 ? set : null; // null = setiap hari
}
function formatHariBuka(days) {
  const set = normalizeHariBuka(days);
  if (!set) return null;
  const order = HARI_URUTAN.filter(d => set.includes(d));
  const runs = [];
  let run = [order[0]];
  for (let i = 1; i < order.length; i++) {
    if (HARI_URUTAN.indexOf(order[i]) === HARI_URUTAN.indexOf(order[i - 1]) + 1) run.push(order[i]);
    else { runs.push(run); run = [order[i]]; }
  }
  runs.push(run);
  return runs.map(r => r.length >= 3
    ? `${HARI_SINGKAT[r[0]]}–${HARI_SINGKAT[r[r.length - 1]]}`
    : r.map(d => HARI_SINGKAT[d]).join(', ')).join(', ');
}
function localDateKey(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
async function loadLiburNasional() {
  try {
    const { data, error } = await sb.from('libur_nasional').select('tanggal,nama');
    if (error) throw error;
    liburNasionalMap = Object.fromEntries((data || []).map(r => [r.tanggal, r.nama]));
  } catch (e) { console.error('Gagal memuat libur nasional:', e); } // fitur pelengkap, jangan blokir aplikasi
}
// Catatan "tutup hari ini" untuk pembeli. Pedagang yang menyalakan mode jualan (v.active) dianggap buka,
// apa pun jadwalnya. Tanggal memakai jam perangkat pembeli.
function vendorClosedTodayNote(v) {
  if (v.active) return null;
  const now = new Date();
  if (v.tutup_libur_nasional) {
    const nama = liburNasionalMap[localDateKey(now)];
    if (nama) return `Tutup hari ini · ${nama}`;
  }
  const hari = normalizeHariBuka(v.hari_buka);
  if (hari && !hari.includes(now.getDay())) return `Tutup hari ini · libur hari ${HARI_PANJANG[now.getDay()]}`;
  if (vendorOutsideJamOperasional(v)) return `Tutup sekarang · buka ${v.jam_buka.slice(0, 5)}–${v.jam_tutup.slice(0, 5)}`;
  return null;
}

// Cek apakah waktu sekarang berada DI LUAR rentang jam_buka–jam_tutup toko (untuk toko lokasi tetap
// yang isi jadwal jam spesifik, bukan buka_24jam). Menangani jadwal yang melewati tengah malam
// (misal 18:00–02:00). Kalau jam belum diisi sama sekali, jangan batasi (anggap tidak ada jadwal jam).
function vendorOutsideJamOperasional(v) {
  if (v.buka_24jam) return false;
  if (!v.jam_buka || !v.jam_tutup) return false;
  const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  const openMin = toMin(v.jam_buka);
  const closeMin = toMin(v.jam_tutup);
  if (openMin === closeMin) return false; // jam sama dianggap buka penuh, bukan tutup penuh
  const now = new Date();
  const curMin = now.getHours() * 60 + now.getMinutes();
  if (openMin < closeMin) return curMin < openMin || curMin >= closeMin;
  return curMin >= closeMin && curMin < openMin; // lewat tengah malam
}

// Label jadwal siap-tampil: hari buka · jam (24 jam / jam_buka–jam_tutup) · tanggal merah · schedule_text lama
// (schedule_text bebas teks dijaga tetap tampil untuk toko yang belum isi ulang).
function vendorScheduleLabel(v) {
  const jam = v.buka_24jam
    ? 'Buka 24 Jam'
    : (v.jam_buka && v.jam_tutup ? `${v.jam_buka.slice(0, 5)} – ${v.jam_tutup.slice(0, 5)}` : null);
  const parts = [formatHariBuka(v.hari_buka), jam, v.tutup_libur_nasional ? 'Tutup tanggal merah' : null, v.schedule_text].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

// ---------- JARAK PEMBELI <-> PEDAGANG ----------
let buyerLoc = null; // { lat, lng } — diisi kalau pembeli izinkan lokasi
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function formatDistance(meters) {
  if (meters < 950) return Math.round(meters / 10) * 10 + ' m';
  return (meters / 1000).toFixed(1) + ' km';
}
function tryLocateBuyer(onFail) {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      buyerLoc = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      if (mode === 'pembeli') renderPembeli();
      const regionBefore = buyerRegionId;
      getBuyerRegion().then((info) => {
        renderBuyerRegionLabel(info && info.names); // label "📍 <wilayah>" di header, sesuai lokasi terdeteksi
        ensurePushSubscription({ silent: true }); // kalau notifikasi sudah aktif, perbarui wilayah langganan
        if (buyerRegionId !== regionBefore && mode === 'pembeli') renderPembeli(); // filter pengumuman per zona
      }).catch(() => {});
    },
    (err) => { if (onFail) onFail(err); /* tanpa onFail: pembeli menolak/gagal lokasi — diamkan, jarak cukup disembunyikan */ },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
  );
}

// Isi label "📍 <wilayah>" di header dengan nama wilayah pembeli yang sudah terdeteksi otomatis (tidak minta izin baru).
function renderBuyerRegionLabel(names) {
  const wrap = document.getElementById('buyer-region-label');
  const text = document.getElementById('buyer-region-text');
  if (!wrap || !text) return;
  const name = names && names.length ? names[0] : null;
  window.__regionName = name || ''; const lp = document.getElementById('loc-pill-text'); if (lp) lp.textContent = name || 'Di sekitar kamu';
  if (!name) { wrap.hidden = true; return; }
  text.textContent = name;
  wrap.hidden = false;
}

// Ikon kecil untuk kartu & sheet (inline SVG supaya ikut warna teks)
const VP_ICON_CROWN = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5L3 8Z"/></svg>';
const VP_ICON_PIN = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5.2 6.2 12.2 6.5 12.5.3.3.7.3 1 0C12.8 21.2 19 14.2 19 9a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5Z"/></svg>';
const VP_ICON_CHAT = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-5 4v-4H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/></svg>';
const VP_ICON_HEART = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>';

function vendorPhotoStyle(v) {
  if (v.photo_url) return `background-image:url('${v.photo_url}');`;
  if (v.mode_icon) return `background-image:url('mode_icons/${v.mode_icon}.png');`;
  return '';
}
function vendorDistanceLabel(v) {
  const p = vendorDisplayLatLng(v);
  return (buyerLoc && p) ? formatDistance(haversineMeters(buyerLoc.lat, buyerLoc.lng, p.lat, p.lng)) : null;
}

// Kartu pedagang: foto + lencana, nama, rating · kategori, jarak + tombol Chat.
// Aksi lain (menu, WhatsApp, peta, ulasan) ada di sheet detail: window.__openVendorSheet.
function renderVendorCardHtml(v, opts = {}) {
  const compact = !!opts.compact;
  const following = followedIds.has(v.id);
  const hasPhoto = !!v.photo_url;
  const distanceLabel = vendorDistanceLabel(v);
  const showable = vendorIsShowable(v);
  const cats = v.categories || [];
  const catLabel = cats.length ? escapeHtml(cats[0]) + (cats.length > 1 ? ` +${cats.length - 1}` : '') : '';
  const locLabel = distanceLabel || (v.wilayah_label ? escapeHtml(v.wilayah_label) : (v.region ? escapeHtml(v.region) : ''));
  const nameJs = v.name.replace(/'/g, "\\'");
  return `
    <div class="vp-card ${compact ? 'vp-card-compact' : ''} ${isPromoActive(v) ? 'vp-card-promo' : ''}" onclick="if(!event.target.closest('button,a')) window.__openVendorSheet('${v.id}')">
      <div class="vp-photo-wrap">
        <div class="vp-photo ${!showable ? 'inactive' : ''}" style="${vendorPhotoStyle(v)}">${hasPhoto || v.mode_icon ? '' : (v.emoji || '🍜')}</div>
        <div class="vp-badges-top">
          ${v.is_premium ? `<span class="vp-pill vp-pill-premium">${VP_ICON_CROWN}Unggulan</span>` : ''}
          ${isPromoActive(v) ? '<span class="vp-pill vp-pill-promo">🔥 Promo</span>' : ''}
          ${v.verification_status === 'verified' ? '<span class="vp-verified" title="Toko Terverifikasi">✓</span>' : ''}
        </div>
        <button class="vp-heart ${following ? 'on' : ''}" aria-label="${following ? 'Berhenti mengikuti' : 'Ikuti'} ${escapeHtml(v.name)}" aria-pressed="${following}" onclick="window.__toggleFollow('${v.id}')">${VP_ICON_HEART}</button>
        <div class="vp-status-pill ${showable ? 'on' : 'off'}">${showable ? '<span class="vp-status-dot"></span>Sedang buka' : 'Belum buka'}</div>
      </div>
      <div class="vp-body">
        <div class="vp-name">${escapeHtml(v.name)}</div>
        <div class="vp-rating-line">
          ${v.rating_count > 0 ? `<span class="vp-rating">⭐ ${v.rating_avg} <span class="vp-rating-count">(${v.rating_count})</span></span>` : ''}
          ${catLabel ? `<span class="vp-cat">${catLabel}</span>` : ''}
        </div>
        ${isPromoActive(v) && v.promo_text ? `<div class="vp-promo-text">🔥 ${escapeHtml(v.promo_text)}</div>` : ''}
        ${vendorScheduleLabel(v) ? `<div class="vp-schedule" style="font-size:11px;color:var(--text-faint);margin-top:2px;">🕐 ${escapeHtml(vendorScheduleLabel(v))}</div>` : ''}
        ${vendorClosedTodayNote(v) ? `<div class="vp-closed">${escapeHtml(vendorClosedTodayNote(v))}</div>` : ''}
        <div class="vp-foot">
          ${locLabel ? `<span class="vp-loc">${VP_ICON_PIN}<span>${locLabel}</span></span>` : ''}
          ${vendorChatEnabled(v) ? `<button class="vp-chat-btn" onclick="window.__openChatModal('${v.id}','${nameJs}')">${VP_ICON_CHAT}Chat</button>` : (vendorWaUrl(v) ? `<a class="vp-chat-btn" href="${vendorWaUrl(v)}" target="_blank" rel="noopener" onclick="window.__jdTrackVendor('${v.id}','wa')" style="text-decoration:none;background:#25D366;box-shadow:0 6px 12px -6px rgba(37,211,102,.7);"><img src="icons/icon_chat_wa.png" alt="" style="width:16px;height:16px;">WhatsApp</a>` : '')}
        </div>
      </div>
    </div>
  `;
}

function renderVendorListHtml(list) {
  if (!list.length) return '<div style="color:var(--text-faint);font-size:13px;">Tidak ada pedagang.</div>';
  const sorted = sortVendorsForDisplay(list);
  return `<div class="vp-list">${sorted.map(v => renderVendorCardHtml(v)).join('')}</div>`;
}

// Baris atas beranda: carousel horizontal, maksimal 7 pedagang unggulan (aktif + premium/promo diprioritaskan)
function renderVendorCarouselHtml(list) {
  const top7 = sortVendorsForDisplay(list).slice(0, 7);
  if (!top7.length) return '';
  return `<div class="vp-carousel">${top7.map(v => `<div class="vp-carousel-item">${renderVendorCardHtml(v, { compact: true })}</div>`).join('')}</div>`;
}

// Bagian bawah beranda: grid 2 kolom untuk semua pedagang, scroll ke bawah bebas
function renderVendorGridHtml(list) {
  if (!list.length) return '<div style="color:var(--text-faint);font-size:13px;">Tidak ada pedagang.</div>';
  const sorted = sortVendorsForDisplay(list);
  return `<div class="vp-grid">${sorted.map(v => renderVendorCardHtml(v, { compact: true })).join('')}</div>`;
}


// ---------- PEDAGANG TERDEKAT (beranda) + halaman "Lihat semua" ----------
// "Rekomendasi Untuk Kamu": dulu urutannya se-Indonesia (aktif > premium > promo), jadi pedagang premium
// dari kota lain (mis. Jakarta) bisa nongol di atas untuk pembeli di Kutai Timur. Sekarang dibatasi ke sekitar pembeli.
const REC_MAX_M = 50000; // radius rekomendasi 50 km dari lokasi pembeli
function recommendVendors(list) {
  const base = sortVendorsForDisplay(list); // urutan lama tetap dipakai: aktif, premium, promo
  if (buyerLoc) {
    const near = base.filter(v => {
      const p = vendorDisplayLatLng(v);
      return p && haversineMeters(buyerLoc.lat, buyerLoc.lng, p.lat, p.lng) <= REC_MAX_M;
    });
    // pedagang tanpa titik lokasi hanya ikut kalau wilayahnya sama dengan wilayah pembeli
    const sameRegion = buyerRegionId ? base.filter(v => !vendorDisplayLatLng(v) && v.region_id === buyerRegionId) : [];
    return near.concat(sameRegion);
  }
  if (buyerRegionId) {
    const inRegion = base.filter(v => v.region_id === buyerRegionId);
    if (inRegion.length) return inRegion;
  }
  return base; // lokasi & wilayah pembeli belum diketahui: tampilan seperti biasa
}

const NEARBY_MAX_M = 10000; // hanya pedagang aktif dalam radius 10 km yang dianggap "terdekat"

function nearbyVendors(list) {
  if (!buyerLoc) return [];
  return list
    .filter(vendorIsShowable)
    .map(v => { const p = vendorDisplayLatLng(v); return { v, d: haversineMeters(buyerLoc.lat, buyerLoc.lng, p.lat, p.lng) }; })
    .filter(x => x.d <= NEARBY_MAX_M)
    .sort((a, b) => (hmStatus(a.v).rank - hmStatus(b.v).rank) || (a.d - b.d)) // buka dulu, lalu segera buka, lalu tutup; di tiap kelompok yang terdekat
    .map(x => x.v);
}

window.__enableLocation = function () {
  if (!navigator.geolocation) { showToast('Browser ini tidak mendukung lokasi.'); return; }
  tryLocateBuyer(() => showToast('Lokasi tidak bisa diakses. Izinkan lokasi di pengaturan browser.'));
};

window.__goView = function (view) { goToBottomView(view); window.scrollTo(0, 0); };

function nearbyEmptyHtml(label) {
  if (!buyerLoc) {
    return `<div class="near-empty">
      <div class="near-empty-text">Aktifkan lokasi untuk melihat pedagang yang sedang jualan di dekatmu.</div>
      <button class="near-btn" onclick="window.__enableLocation()">Aktifkan lokasi</button>
    </div>`;
  }
  if (label) {   // ada filter kategori aktif: jangan menyalahkan lokasi
    return `<div class="near-empty sk-empty">
    <div class="sk-emo">🍢</div>
    <div class="sk-title">Belum ada ${escapeHtml(label)} yang buka di dekatmu</div>
    <div class="near-empty-text">Coba kategori lain dulu, atau daftarin toko langgananmu yuk!</div>
    ${addStoreBtn()}
    <button type="button" class="sk-link" onclick="window.__setCat('semua')">Tampilkan semua kategori</button>
  </div>`;
  }
  return `<div class="near-empty sk-empty">
    <div class="sk-emo">🍢</div>
    <div class="sk-title">Belum ada yang buka di dekatmu nih</div>
    <div class="near-empty-text">Mungkin lagi libur, atau belum terdaftar. Daftarin toko langgananmu yuk!</div>
    ${addStoreBtn()}
  </div>`;
}

function renderVendorMiniCardHtml(v) {
  const cats = v.categories || [];
  return `
    <button class="vm-card" onclick="window.__openVendorSheet('${v.id}')">
      <span class="vm-photo" style="${vendorPhotoStyle(v)}">${v.photo_url || v.mode_icon ? '' : (v.emoji || '🍜')}
        <span class="vp-status-pill on vm-pill"><span class="vp-status-dot"></span>Sedang buka</span>
      </span>
      <span class="vm-name">${escapeHtml(v.name)}</span>
      <span class="vm-rating">${v.rating_count > 0 ? `⭐ ${v.rating_avg} <span class="vp-rating-count">(${v.rating_count})</span>` : escapeHtml(cats[0] || '')}</span>
      <span class="vm-loc">${VP_ICON_PIN}${vendorDistanceLabel(v) || ''}</span>
    </button>`;
}

function renderNearbyHtml(list) {
  const near = nearbyVendors(list);
  const more = near.length > 3 ? '<button onclick="window.__goView(\'terdekat\')">Lihat semua ›</button>' : '';
  return `
    <div class="sec-head"><h2>Pedagang terdekat</h2>${more}</div>
    ${near.length ? `<div class="vm-row ${near.length > 3 ? 'scroll' : ''}">${near.slice(0, 6).map(renderVendorMiniCardHtml).join('')}</div>` : nearbyEmptyHtml(hmActive ? hmActive.short : '')}
  `;
}

// ---------- DAFTAR TOKO: daftar semua pedagang + kolom cari ----------
let tokoQuery = '', tokoOnlyOpen = false, tokoLimit = 30;
function renderTokoRow(v) {
  const d = vendorDistanceLabel(v), st = hmStatus(v), rt = hmRating(v);
  return `<button type="button" class="tk-row" onclick="window.__openVendorSheet('${v.id}')">
    <span class="tk-ph" ${hmVendorPhoto(v)}>${hmVendorEmoji(v)}</span>
    <span class="tk-b">
      <span class="tk-top"><span class="tk-name">${escapeHtml(v.name)}</span><span class="hm-pill ${st.cls}">${st.label}</span></span>
      <span class="tk-cat">${escapeHtml(hmCatLabel(v))}${v.claim_status === 'unclaimed' ? ' · <span style="color:#9CA3AF;">Belum diklaim</span>' : ''}</span>
      <span class="tk-foot"><span>${d ? '📍 ' + d : ''}</span><span>${rt}</span></span>
    </span>
  </button>`;
}
function tokoFiltered() {
  const q = foodNorm(tokoQuery);
  let list = vendors.filter(v => (!tokoOnlyOpen || hmIsOpen(v)) &&
    (!q || foodNorm([v.name, hmCatLabel(v), ...(v.categories || []), ...(v.custom_tags || [])].join(' ')).includes(q)));
  if (buyerLoc) {
    if (!q) list = jdNearList(list);   // tanpa kata kunci: hanya yang dekat; mengetik = cari ke semua toko
    const dist = v => { const p = vendorDisplayLatLng(v); return p ? haversineMeters(buyerLoc.lat, buyerLoc.lng, p.lat, p.lng) : 1e12; };
    return list.map(v => ({ v, d: dist(v) })).sort((a, b) => (hmIsOpen(b.v) - hmIsOpen(a.v)) || (a.d - b.d)).map(x => x.v);
  }
  return sortVendorsForDisplay(list);
}
function tokoRefresh() {
  const box = document.getElementById('toko-list'); if (!box) return;
  const list = tokoFiltered();
  const cnt = document.getElementById('toko-count');
  if (cnt) cnt.textContent = list.length ? `${list.length} toko` : '';
  if (list.length) {
    box.innerHTML = list.slice(0, tokoLimit).map(renderTokoRow).join('') + (list.length > tokoLimit ? '<button type="button" class="near-btn tk-more" onclick="window.__tokoMore()">Tampilkan lebih banyak</button>' : '') + (buyerLoc && !tokoQuery.trim() ? sekitarAjakHtml() : '');
  } else if (buyerLoc && !tokoQuery.trim() && !tokoOnlyOpen) {
    const far = window.__farOn ? jdFarList(vendors, 12) : [];
    box.innerHTML = sekitarKosongHtml(true) + (far.length ? `<div class="sec-head"><h2 style="font-size:14px;">Di tempat lain (yang paling dekat dari kamu)</h2></div>` + far.map(renderTokoRow).join('') : '');
  } else {
    box.innerHTML = '<div class="nb-empty">Tidak ada toko yang cocok. Coba kata kunci lain.</div>';
  }
}
window.__tokoMore = function () { tokoLimit += 30; tokoRefresh(); };
function renderTerdekatView() {
  main.innerHTML = `
    <div class="sec-head"><button class="sec-back" onclick="window.__goView('status')">‹ Beranda</button></div>
    <div class="sec-head" style="margin-top:6px;"><h2>Daftar Toko</h2><span class="sec-count" id="toko-count"></span></div>
    <div class="jd-pt-search">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="toko-search" type="search" placeholder="Cari nama toko..." value="${escapeHtml(tokoQuery)}" autocomplete="off" />
      <button type="button" class="jd-pt-filter ${tokoOnlyOpen ? 'on' : ''}" id="toko-filter" aria-label="Tampilkan yang buka saja" aria-pressed="${tokoOnlyOpen}"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg></button>
    </div>
    <div id="toko-list" class="tk-list"></div>
  `;
  tokoRefresh();
  let t = null;
  const input = document.getElementById('toko-search');
  input.oninput = () => { tokoQuery = input.value; tokoLimit = 30; clearTimeout(t); t = setTimeout(tokoRefresh, 150); };
  document.getElementById('toko-filter').onclick = (e) => {
    tokoOnlyOpen = !tokoOnlyOpen; tokoLimit = 30;
    e.currentTarget.classList.toggle('on', tokoOnlyOpen);
    e.currentTarget.setAttribute('aria-pressed', String(tokoOnlyOpen));
    showToast(tokoOnlyOpen ? 'Menampilkan yang sedang buka' : 'Menampilkan semua toko');
    tokoRefresh();
  };
}

// ---------- FAVORIT (tab "Favorit" = pedagang yang diikuti) ----------
function renderFavoritView() {
  const favs = sortVendorsForDisplay(vendors.filter(v => followedIds.has(v.id)));
  const openCount = favs.filter(v => hmStatus(v).rank === 0).length;
  main.innerHTML = `
    <div class="sec-head"><h2>❤️ Pedagang Favoritmu</h2>${favs.length ? `<span class="sec-count">${openCount} sedang buka</span>` : ''}</div>
    ${favs.length
      ? hmGridHtml(favs)
      : `<div class="empty-state">
           <div class="empty-title">Belum ada favorit</div>
           <div class="empty-text">Ketuk ♥ di kartu pedagang untuk mengikutinya. Kamu akan tahu saat mereka mulai jualan.</div>
           <button class="near-btn" onclick="window.__goView('status')">Lihat pedagang</button>
         </div>`}
  `;
}

// ---------- AKUN (tab "Akun": pembeli tidak punya login, jadi ini pusat pengaturan & bantuan) ----------
window.__openArtikelList = function () { artikelDetailSlug = null; window.__goView('artikel'); };
window.__goPedagang = function () { goToPedagangDashboard(); window.scrollTo(0, 0); };

window.__editBuyerName = function () {
  document.getElementById('edit-name-modal-overlay')?.remove();
  const current = localStorage.getItem('jd_buyer_name') || '';
  const overlay = document.createElement('div');
  overlay.id = 'edit-name-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:250;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:12px;">✏️ Nama Panggilan Kamu</div>
      <input type="text" id="edit-name-input" class="ob-name-input" style="max-width:100%;" placeholder="Nama panggilan kamu" maxlength="30" value="${current.replace(/"/g, '&quot;')}">
      <button onclick="window.__saveBuyerName()" style="width:100%;margin-top:10px;padding:12px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;font-size:13px;">Simpan</button>
      <button onclick="document.getElementById('edit-name-modal-overlay').remove()" style="width:100%;margin-top:8px;padding:12px;border-radius:10px;border:none;background:none;color:var(--text-dim);font-weight:600;font-size:13px;">Batal</button>
    </div>`;
  document.body.appendChild(overlay);
  document.getElementById('edit-name-input').focus();
};
window.__saveBuyerName = function () {
  const val = document.getElementById('edit-name-input').value.trim();
  if (val) localStorage.setItem('jd_buyer_name', val.slice(0, 30));
  else localStorage.removeItem('jd_buyer_name');
  document.getElementById('edit-name-modal-overlay')?.remove();
  renderAkunView();
};

function renderAkunView() {
  const perm = pushSupported() ? Notification.permission : null;
  const row = (icon, colorClass, title, sub, onclick) => `
    <button class="acc-row" onclick="${onclick}">
      <span class="acc-ico ${colorClass}">${icon}</span>
      <span class="acc-text"><span class="acc-title">${title}</span>${sub ? `<span class="acc-sub">${sub}</span>` : ''}</span>
      <span class="acc-chev">›</span>
    </button>`;
  const notifSub = perm === 'granted' ? 'Aktif' : perm === 'denied' ? 'Diblokir di browser' : 'Belum aktif · ketuk untuk mengaktifkan';
  // Ilustrasi kios kecil di hero, diadaptasi dari grafis header utama (atap bergaris, pin lokasi)
  const heroIllus = `
    <svg class="acc-hero-illus" viewBox="0 0 120 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="90" cy="30" r="22" fill="rgba(255,255,255,.14)"/>
      <rect x="18" y="46" width="52" height="34" rx="3" fill="rgba(255,255,255,.16)"/>
      <path d="M14 46h60l-5-14H19l-5 14Z" fill="rgba(255,255,255,.24)"/>
      <path d="M14 46h12v6a6 6 0 0 1-12 0v-6Zm12 0h12v6a6 6 0 0 1-12 0v-6Zm12 0h12v6a6 6 0 0 1-12 0v-6Zm12 0h12v6a6 6 0 0 1-12 0v-6Zm12 0h12v6a6 6 0 0 1-12 0v-6Z" fill="rgba(255,255,255,.32)"/>
      <path d="M100 58a9 9 0 0 0-9 9c0 7 9 16 9 16s9-9 9-16a9 9 0 0 0-9-9Z" fill="rgba(255,255,255,.5)"/>
      <circle cx="100" cy="67" r="3.4" fill="rgba(255,107,74,.9)"/>
    </svg>`;
  const buyerName = (localStorage.getItem('jd_buyer_name') || '').trim();
  main.innerHTML = `
    <div class="acc-hero">
      ${heroIllus}
      <div class="acc-avatar"><img src="icons/avatar-pembeli.png" width="52" height="52" alt="" /></div>
      <div class="acc-hero-main">
        <div class="acc-name-row">
          <div class="acc-name">${buyerName ? `Halo, ${escapeHtml(buyerName)} 👋` : 'Pembeli JajanDekat'}</div>
          <button class="acc-name-edit" onclick="window.__editBuyerName()" aria-label="Ubah nama">✏️</button>
        </div>
        <div class="acc-note">${followedIds.size ? `Mengikuti ${followedIds.size} pedagang` : 'Belum mengikuti pedagang'} · tanpa perlu akun</div>
        ${followedIds.size ? `<button class="acc-pill" onclick="goToBottomView('favorit')">👥 ${followedIds.size} Pedagang Diikuti →</button>` : ''}
      </div>
    </div>

    <div class="acc-section-label">Aktivitas</div>
    <div class="acc-list">
      ${perm ? row('🔔', 'acc-ico-orange', 'Notifikasi', notifSub, 'window.__notifTap()') : ''}
      ${row('❤️', 'acc-ico-pink', 'Pedagang Diikuti', `${followedIds.size} pedagang`, "goToBottomView('favorit')")}
    </div>

    <div class="acc-section-label">Jelajah</div>
    <div class="acc-list">
      ${row('📰', 'acc-ico-blue', 'Artikel', 'Tips dan info kuliner', 'window.__openArtikelList()')}
      ${row('📖', 'acc-ico-purple', 'Ajukan Cerita', 'Bagikan pengalaman jajan Anda', "window.__openBuyerStoryForm()")}
    </div>

    <div class="acc-section-label">Bantuan</div>
    <div class="acc-list">
      ${row('🧭', 'acc-ico-green', 'Panduan Penggunaan', 'Pelajari cara pakai aplikasi', "window.__openGuideModal('pembeli')")}
      ${row('❓', 'acc-ico-yellow', 'Bantuan &amp; FAQ', 'Jawaban untuk pertanyaan Anda', 'window.__openFaqModal()')}
    </div>

    <div class="acc-section-label">Lainnya</div>
    <div class="acc-list">
      ${row('📤', 'acc-ico-teal', 'Bagikan JajanDekat', 'Ajak teman dan keluarga', 'window.__shareApp()')}
      ${row('🤝', 'acc-ico-orange', 'Jadi Mitra Ojek', 'RT, RW, grup ojek, atau lainnya', 'window.__openMitraInfo()')}
      ${row('🛒', 'acc-ico-pink', 'Ingin Berjualan?', 'Buka mode Pedagang', 'window.__goPedagang()')}
    </div>
  `;
}

// ---------- JADI MITRA OJEK (halaman info + tombol hubungi admin; belum ada pendaftaran mandiri) ----------
const MITRA_ADMIN_WHATSAPP = '628134271001'; // nomor admin untuk calon mitra (terpisah dari ADMIN_WHATSAPP untuk Premium)
window.__openMitraInfo = function () {
  document.getElementById('mitra-info-overlay')?.remove();
  const region = (document.getElementById('buyer-region-text')?.textContent || '').trim();
  const msg = 'Halo admin JajanDekat, saya tertarik menjadi mitra ojek' + (region ? ' di wilayah ' + region : '') + '. Mohon info lebih lanjut.';
  const waUrl = `https://wa.me/${MITRA_ADMIN_WHATSAPP}?text=${encodeURIComponent(msg)}`;
  const steps = [
    ['Buat mitra', 'Admin mendata mitra: jenisnya (RT, RW, grup ojek, atau lainnya), nama, dan wilayahnya.', 'Admin'],
    ['Terima akun pengelola', 'Admin membuat akun pengelola (maksimal 3 orang per mitra). Nomor WhatsApp dan PIN dikirim lewat chat pribadi.', 'Admin'],
    ['Masuk dan setujui ketentuan', 'Pengelola masuk dengan nomor WhatsApp dan PIN, menyetujui ketentuan, lalu mengganti PIN.', 'Pengelola'],
    ['Daftarkan ojek', 'Pengelola mengisi nama, nomor WhatsApp, dan plat ojek yang sendiri setuju tampil, serta mencatat cara persetujuannya.', 'Pengelola'],
    ['Diperiksa admin', 'Admin memeriksa dan menyetujui. Ojek yang belum diperiksa tidak tampil ke pembeli.', 'Admin'],
    ['Tampil ke pembeli', 'Ojek yang disetujui muncul bagi pembeli di wilayah mitra, lengkap dengan tombol WhatsApp.', 'Pembeli'],
  ];
  const tagColor = { Admin: '#534AB7', Pengelola: '#0F6E56', Pembeli: '#5F5E5A' };
  const overlay = document.createElement('div');
  overlay.id = 'mitra-info-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:250;display:flex;align-items:flex-end;justify-content:center;';
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:88vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:6px;">\U0001F91D Jadi Mitra Ojek</div>
      <div style="font-size:12px;color:var(--text-dim);line-height:1.55;margin-bottom:14px;">JajanDekat membantu warga menemukan pedagang dan ojek di sekitar mereka. Mitra (RT, RW, grup ojek, atau lainnya) membantu mendaftarkan ojek warga di wilayahnya dan menjaga kualitasnya.</div>
      ${steps.map((st, i) => `
        <div style="display:flex;gap:10px;align-items:flex-start;margin-bottom:10px;">
          <div style="flex-shrink:0;width:24px;height:24px;border-radius:50%;background:${tagColor[st[2]]};color:#fff;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;">${i + 1}</div>
          <div style="min-width:0;">
            <div style="font-size:12.5px;font-weight:700;">${st[0]} <span style="font-size:11px;font-weight:600;padding:2px 7px;border-radius:99px;background:${tagColor[st[2]]};color:#fff;vertical-align:1px;">${st[2]}</span></div>
            <div style="font-size:11.5px;color:var(--text-dim);line-height:1.5;margin-top:2px;">${st[1]}</div>
          </div>
        </div>`).join('')}
      <div style="border:1px solid var(--stroke);border-radius:12px;padding:12px;margin:14px 0;font-size:11.5px;color:var(--text-dim);line-height:1.6;">
        <div style="font-weight:700;color:var(--text);margin-bottom:4px;">Yang perlu diperhatikan</div>
        &bull; Hanya ojek yang sendiri setuju nama dan nomor WhatsApp-nya tampil yang didaftarkan.<br>
        &bull; JajanDekat hanya menyediakan tautan. Ongkos dan pembayaran disepakati langsung dengan ojek.<br>
        &bull; Laporan masalah ditindak pengelola dan admin; mitra atau ojek bermasalah bisa ditangguhkan.<br>
        &bull; PIN rahasia dan tidak dibagikan. Admin tidak pernah meminta PIN.
      </div>
      <a href="${waUrl}" target="_blank" rel="noopener" style="display:block;text-align:center;text-decoration:none;padding:12px;border-radius:10px;background:var(--brand);color:#fff;font-weight:700;font-size:13px;">Hubungi admin lewat WhatsApp</a>
      <button onclick="document.getElementById('mitra-info-overlay').remove()" style="width:100%;margin-top:8px;padding:12px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text);font-weight:600;font-size:13px;cursor:pointer;">Tutup</button>
    </div>
  `;
  document.body.appendChild(overlay);
};

// ---------- SHEET DETAIL PEDAGANG ----------
window.__closeVendorSheet = function () {
  document.getElementById('vendor-sheet-overlay')?.remove();
};

window.__openVendorSheet = function (vendorId, opts = {}) {
  const v = vendors.find(x => x.id === vendorId);
  if (!v) return;
  if (!opts.still) jdTrackVendor(v.id, 'view');
  document.getElementById('vendor-sheet-overlay')?.remove();

  const following = followedIds.has(v.id);
  const untilStr = v.active_until
    ? new Date(v.active_until).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
    : null;
  const distanceLabel = vendorDistanceLabel(v);
  const cats = (v.categories || []).map(escapeHtml).join(' · ');
  const canMap = vendorIsShowable(v);
  const canWa = v.show_whatsapp !== false && v.whatsapp;
  const waUrl = canWa ? `https://wa.me/${v.whatsapp}?text=${encodeURIComponent(`Halo ${v.name}, saya lihat di JajanDekat. Apakah masih buka? Saya mau pesan.\nhttps://jajandekat.my.id`)}` : '';

  const overlay = document.createElement('div');
  overlay.id = 'vendor-sheet-overlay';
  overlay.className = 'vs-overlay';
  overlay.onclick = (e) => { if (e.target === overlay) window.__closeVendorSheet(); };
  overlay.innerHTML = `
    <div class="vs-sheet ${opts.still ? 'still' : ''}" role="dialog" aria-modal="true" aria-label="${escapeHtml(v.name)}">
      <div class="vs-photo-wrap">
        <div class="vs-photo ${!canMap ? 'inactive' : ''}" style="${vendorPhotoStyle(v)}">${v.photo_url || v.mode_icon ? '' : (v.emoji || '🍜')}</div>
        <button class="vs-close" aria-label="Tutup" onclick="window.__closeVendorSheet()">✕</button>
        <div class="vp-badges-top">
          ${v.is_premium ? `<span class="vp-pill vp-pill-premium">${VP_ICON_CROWN}Unggulan</span>` : ''}
          ${isPromoActive(v) ? '<span class="vp-pill vp-pill-promo">🔥 Promo</span>' : ''}
          ${v.verification_status === 'verified' ? '<span class="vp-verified" title="Toko Terverifikasi">✓</span>' : ''}
        </div>
      </div>
      <div class="vs-body">
        <div class="vs-title">${escapeHtml(v.name)}</div>
        ${v.claim_status === 'unclaimed' ? '<div class="vs-line" style="color:#9CA3AF;">ℹ️ Toko ini didaftarkan pembeli, belum dikonfirmasi pemiliknya.</div>' : ''}
        <div class="vs-meta">
          ${v.rating_count > 0 ? `<span class="vp-rating">⭐ ${v.rating_avg} <span class="vp-rating-count">(${v.rating_count} ulasan)</span></span>` : '<span class="vs-muted">Belum ada ulasan</span>'}
          ${cats ? `<span class="vs-muted">${cats}</span>` : ''}
        </div>
        <div class="vs-status ${canMap && !vendorClosedTodayNote(v) ? 'on' : ''}">
          <span class="vs-status-dot"></span>${v.active ? 'Sedang buka' + (untilStr ? ' · sampai ' + untilStr : '') : (vendorClosedTodayNote(v) ? (vendorClosedTodayNote(v).startsWith('Tutup sekarang') ? 'Tutup sekarang' : 'Tutup hari ini') : (canMap ? 'Sedang buka' : 'Belum buka'))}
        </div>
        ${vendorScheduleLabel(v) ? `<div class="vs-line">🕐 <span>${escapeHtml(vendorScheduleLabel(v))}</span></div>` : ''}
        ${vendorClosedTodayNote(v) ? `<div class="vs-line vs-closed">${escapeHtml(vendorClosedTodayNote(v))}</div>` : ''}
        ${distanceLabel ? `<div class="vs-line">${VP_ICON_PIN}<span>${distanceLabel} dari kamu</span></div>` : ''}
        ${(v.wilayah_label || v.region) ? `<div class="vs-line">${VP_ICON_PIN}<span>${escapeHtml(v.wilayah_label || v.region)}</span></div>` : ''}
        ${v.location_note ? `<div class="vs-line vs-muted">📍 ${escapeHtml(v.location_note)}</div>` : ''}
        ${!canMap ? '<div class="vs-line vs-muted">Lokasi belum tersedia</div>' : ''}
        ${isPromoActive(v) && v.promo_text ? `<div class="vs-promo">🔥 ${escapeHtml(v.promo_text)}</div>` : ''}
        <div class="vs-actions">
          ${vendorChatEnabled(v) ? `<button class="vs-btn primary wide" onclick="window.__vsAct('chat','${v.id}')">${VP_ICON_CHAT}Chat di JajanDekat</button>` : ''}
          ${canWa ? `<a class="vs-btn wa${vendorChatEnabled(v) ? '' : ' wide'}" href="${waUrl}" target="_blank" rel="noopener" onclick="window.__jdTrackVendor('${v.id}','wa')"><img class="vs-ic" src="icons/icon_chat_wa.png" alt="">WhatsApp</a>` : ''}
          <button class="vs-btn" onclick="window.__vsAct('menu','${v.id}')"><span class="vs-emoji">🍽️</span>Lihat menu</button>
          ${canMap ? `<button class="vs-btn" onclick="window.__vsAct('map','${v.id}')"><img class="vs-ic" src="icons/icon_map.png" alt="">Lihat di peta</button>` : ''}
          <button class="vs-btn ${following ? 'on' : ''}" onclick="window.__vsAct('follow','${v.id}')">${following ? '<img class="vs-ic" src="icons/icon_check.png" alt="">Mengikuti' : '<span class="vs-emoji">➕</span>Ikuti'}</button>
          ${!v.whatsapp ? `<div class="vs-line" style="color:#9CA3AF;">Nomor belum tersedia.</div><a class="vs-btn ghost wide" target="_blank" rel="noopener" href="https://wa.me/${ADMIN_WHATSAPP}?text=${encodeURIComponent('Halo Admin, saya mau tanya lapak ' + v.name)}">💬 Tanya Admin</a>` : ''}
          <div data-kurir="tombol" data-v="${v.id}" data-n="${escapeHtml(v.name)}"></div>
          ${v.claim_status === 'unclaimed' ? `<button class="vs-btn ghost wide" onclick="window.__openClaimVendorModal('${v.id}')">🙋 Ini toko saya — Klaim</button>` : ''}
          ${ojekAvailable() ? `<button class="vs-btn ghost wide" onclick="window.__openOjekSheet('${v.id}')">🛵 Titip beli via ojek</button>` : ''}
          <button class="vs-btn ghost wide" onclick="window.__vsAct('review','${v.id}')">💬 Beri ulasan atau masukan</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
};

window.__vsAct = async function (kind, id) {
  const v = vendors.find(x => x.id === id);
  if (!v) return;
  if (kind === 'follow') {
    await window.__toggleFollow(id);
    window.__openVendorSheet(id, { still: true }); // segarkan tombol Ikuti tanpa animasi ulang
    return;
  }
  window.__closeVendorSheet();
  if (kind === 'chat') jdTrackVendor(id, 'chat');
  if (kind === 'map') jdTrackVendor(id, 'route');
  if (kind === 'chat') window.__openChatModal(id, v.name);
  else if (kind === 'menu') window.__openProductCatalog(id, v.name);
  else if (kind === 'review') window.__openReviewModal(id, v.name);
  else if (kind === 'map') window.__goToVendorOnMap(id);
};

window.__goToVendorOnMap = function (id) {
  const v = vendors.find(x => x.id === id);
  const p = v && vendorDisplayLatLng(v);
  bottomView = 'peta';
  setNavActive('peta');
  if (mode !== 'pembeli') {
    mode = 'pembeli';
    btnPembeli.classList.add('active'); btnPedagang.classList.remove('active');
  }
  renderPembeli();
  setTimeout(() => {
    if (map && p) window.__jdPickOnMap(id, true);
  }, 200);
};

// ---------- LINK DARI NOTIFIKASI / PENGUMUMAN (?vendor= / ?artikel= / ?ann=) ----------
function openVendorFromLink(vendorId) {
  const key = String(vendorId).toLowerCase();
  const v = vendors.find(x => String(x.id).toLowerCase() === key);
  if (!v) { renderPembeli(); showToast('Pedagang tidak ditemukan.'); return; }
  // Posisi diambil dari data terbaru (sudah di-fetch saat app dibuka), bukan dari isi notifikasi
  if (v.active && v.lat && v.lng) {
    window.__goToVendorOnMap(v.id, v.lat, v.lng);
  } else {
    goToBottomView('status');
    showToast(`${v.name} sedang tidak berjualan.`);
    window.__openReviewModal(v.id, v.name);
  }
}

// Tautan toko yang bisa dibaca: ?toko=bakso-pak-ali (slug dibuat sekali di database, tidak berubah walau nama toko diganti)
function openTokoFromLink(slug) {
  const key = String(slug).toLowerCase();
  const v = vendors.find(x => String(x.slug || '').toLowerCase() === key);
  if (!v) { renderPembeli(); showToast('Toko tidak ditemukan.'); return; }
  openVendorFromLink(v.id);
}

function openArtikelFromLink(slug) {
  artikelDetailSlug = String(slug); // kalau slug tidak ada, halaman detail menampilkan "Artikel tidak ditemukan"
  goToBottomView('artikel');
}

function openAnnouncementFromLink(id) {
  const ann = announcements.find(a => a.id === id);
  if (!ann) { goToBottomView('status'); showToast('Pengumuman ini sudah tidak aktif.'); return; }
  try { // tampilkan lagi walau sebelumnya pernah ditutup
    const dismissed = JSON.parse(localStorage.getItem('jd_dismissed_ann') || '[]').filter(x => x !== id);
    localStorage.setItem('jd_dismissed_ann', JSON.stringify(dismissed));
  } catch (e) {}
  if (ann.audience === 'premium' || ann.audience === 'biasa') goToPedagangDashboard();
  else goToBottomView('status');
}

function openInternalLink(link) {
  const raw = String(link);
  if (/^app:/.test(raw)) { // tujuan halaman aplikasi (dipakai banner): app:daftar | promo | peta | cari | favorit | terdekat | artikel
    const page = raw.slice(4);
    if (page === 'daftar') { goToPedagangDashboard(); return true; }
    if (page === 'promo') { // halaman pedagang, langsung sorot kartu "Promosi Lokal Harian" (kalau sudah login)
      goToPedagangDashboard();
      const focus = () => {
        if (window.__pdTab && document.getElementById('pd-tabs')) window.__pdTab('promosi', true);
        const el = document.getElementById('vendor-promo-card');
        if (!el) return false;
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('promo-pulse');
        setTimeout(() => el.classList.remove('promo-pulse'), 2600);
        return true;
      };
      setTimeout(() => { if (!focus()) setTimeout(focus, 500); }, 200);
      return true;
    }
    if (['peta', 'cari', 'favorit', 'terdekat', 'artikel'].includes(page)) { goToBottomView(page); window.scrollTo(0, 0); return true; }
    return false;
  }
  const p = new URLSearchParams(String(link).replace(/^\?/, ''));
  if (p.get('vendor')) { openVendorFromLink(p.get('vendor')); return true; }
  if (p.get('artikel')) { openArtikelFromLink(p.get('artikel')); return true; }
  if (p.get('ann')) { openAnnouncementFromLink(p.get('ann')); return true; }
  return false;
}
window.__openInternalLink = function (link) { openInternalLink(link); };

// ---------- PETA VIEW (tab "Peta") ----------
let mapQuery = '';
let mapCat = null;       // kunci sektor (kuliner / kebutuhan / fashion / ...) atau null = semua
let mapOnlyOpen = false; // tombol filter: hanya yang buka
let jdMeMarker = null;
let jdMapFull = false;

const jdSvg = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const JD_ICONS = {
  kuliner: jdSvg('<path d="M7 3v8M5 3v5a2 2 0 0 0 4 0V3M7 11v10M17 21V3c-2.5 1.5-3.5 4-3.5 7v3H17"/>'),
  kebutuhan: jdSvg('<circle cx="9" cy="20" r="1.5"/><circle cx="18" cy="20" r="1.5"/><path d="M2 3h3l2.4 11.2a1 1 0 0 0 1 .8H18a1 1 0 0 0 1-.8L20.5 7H6"/>'),
  fashion: jdSvg('<path d="M12 7a2.5 2.5 0 1 0-2.5-2.5M12 7v2L3 16a1.5 1.5 0 0 0 1 2.6h16A1.5 1.5 0 0 0 21 16l-9-7"/>'),
  servis: jdSvg('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.1L3 17.7 6.3 21l6.3-6.3a4 4 0 0 0 5.1-5.4l-2.6 2.6-2.4-.6-.6-2.4Z"/>'),
  kecantikan: jdSvg('<path d="M10 3h4v3h-4zM8.5 6h7l1.5 15H7z"/>'),
  rumah: jdSvg('<path d="M3 11 12 3l9 8M5 10v10h14V10M10 20v-6h4v6"/>'),
};
// Sektor di baris chip: "Kuliner" (gabungan 5 kategori makanan) + kategori non-kuliner.
function jdSectors() {
  const kul = FOOD_MAIN.filter(m => m.kul).map(m => m.k);
  return [{ k: 'kuliner', label: 'Kuliner', ks: kul, icon: JD_ICONS.kuliner }].concat(
    FOOD_MAIN.filter(m => !m.kul).map(m => ({ k: m.k, label: m.short || m.label, ks: [m.k], icon: JD_ICONS[m.k] || `<span style="font-size:16px;line-height:1">${m.e}</span>` }))
  );
}

// Pedagang yang tampil (peta + daftar): punya lokasi, sesuai kata kunci, sektor, dan filter "buka".
function jdMapVendors() {
  const q = mapQuery.trim().toLowerCase();
  const sec = jdSectors().find(x => x.k === mapCat);
  return vendors.filter(v =>
    vendorIsShowable(v) &&
    (!mapOnlyOpen || hmIsOpen(v)) &&
    (!q || v.name.toLowerCase().includes(q) || (v.categories || []).some(c => c.toLowerCase().includes(q)) || (v.custom_tags || []).some(t => t.toLowerCase().includes(q))) &&
    (!sec || vendorMainCats(v).some(x => sec.ks.includes(x)))
  );
}

function jdSetMapInteractive(on) {
  if (!map) return;
  ['dragging', 'touchZoom', 'doubleClickZoom', 'scrollWheelZoom', 'boxZoom', 'keyboard'].forEach(h => { if (map[h]) map[h][on ? 'enable' : 'disable'](); });
}

// Buka/tutup peta layar penuh. Elemen dipindah ke <body> supaya tidak terjebak container induk.
// ---------- KARTU GESER TERSINKRON DENGAN PIN (peta layar penuh) ----------
let jdSelId = null, jdCrLock = false, jdCrTimer = null, jdMapAuto = false;
const jdWalkMin = (m) => Math.max(1, Math.round(m * 1.25 / 80));   // ±5 km/jam + jalan berkelok
function vendorDistM(v) {
  if (!buyerLoc) return null;
  const p = vendorDisplayLatLng(v);
  return p ? haversineMeters(buyerLoc.lat, buyerLoc.lng, p.lat, p.lng) : null;
}
function jdPinIcon(v, sel) {
  const html = jdPinHtml(v).replace('width="34" height="43"', sel ? 'width="46" height="58"' : 'width="34" height="43"');
  return L.divIcon({ html, className: sel ? 'jd-pin-sel' : '', iconSize: sel ? [46, 58] : [34, 43], iconAnchor: sel ? [23, 58] : [17, 43] });
}
function jdSetSelected(id, o) {
  o = o || {};
  if (jdSelId && markers[jdSelId]) {
    const pv = vendors.find(x => x.id === jdSelId);
    if (pv) markers[jdSelId].setIcon(jdPinIcon(pv, false)).setZIndexOffset(hmIsOpen(pv) ? 1000 : 0);
  }
  jdSelId = id;
  const v = vendors.find(x => x.id === id), mk = markers[id];
  if (v && mk) {
    mk.setIcon(jdPinIcon(v, true)); mk.setZIndexOffset(5000);
    const p = vendorDisplayLatLng(v);
    if (o.pan && p && map) map.panTo([p.lat, p.lng], { animate: true });
  }
  const cr = document.getElementById('jd-cr'); if (!cr) return;
  let target = null;
  cr.querySelectorAll('.jd-cr-c').forEach(c => { const on = c.dataset.id === id; c.classList.toggle('sel', on); if (on) target = c; });
  if (o.scroll && target) {
    jdCrLock = true; clearTimeout(jdCrTimer); jdCrTimer = setTimeout(() => { jdCrLock = false; }, 500);
    cr.scrollTo({ left: target.offsetLeft - (cr.clientWidth - target.clientWidth) / 2, behavior: 'smooth' });
  }
}
function jdCarouselCard(v) {
  const d = vendorDistM(v), open = hmIsOpen(v);
  return `<div class="jd-cr-c" data-id="${v.id}" role="button" tabindex="0" onclick="window.__openVendorSheet('${v.id}')">
    <span class="jd-cr-ph" ${hmVendorPhoto(v)}>${hmVendorEmoji(v)}</span>
    <span class="jd-cr-b">
      <span class="jd-cr-n">${escapeHtml(v.name)}</span>
      <span class="jd-cr-m">${escapeHtml(hmCatLabel(v))}</span>
      <span class="jd-cr-t"><b class="${open ? 'ok' : 'off'}">${open ? 'Buka' : 'Tutup'}</b>${d != null ? ` · ${formatDistance(d)} · ±${jdWalkMin(d)} mnt jalan` : ''}</span>
      <span class="jd-cr-a"><button type="button" onclick="event.stopPropagation();window.__jdPickOnMap('${v.id}')">Rute</button></span>
    </span>
  </div>`;
}
function jdBuildCarousel() {
  const wrap = document.getElementById('jd-pt-map');
  let cr = document.getElementById('jd-cr');
  if (!wrap || !jdMapFull) { if (cr) cr.remove(); return; }
  const all = jdMapVendors();
  const list = (buyerLoc ? jdNearList(all) : sortVendorsForDisplay(all)).slice(0, 15);
  if (!cr) {
    cr = document.createElement('div'); cr.id = 'jd-cr'; cr.className = 'jd-cr';
    cr.addEventListener('scroll', () => {
      if (jdCrLock) return;
      clearTimeout(jdCrTimer);
      jdCrTimer = setTimeout(() => {
        const mid = cr.scrollLeft + cr.clientWidth / 2; let best = null, bd = 1e9;
        cr.querySelectorAll('.jd-cr-c').forEach(c => { const dd = Math.abs(c.offsetLeft + c.clientWidth / 2 - mid); if (dd < bd) { bd = dd; best = c; } });
        if (best && best.dataset.id !== jdSelId) jdSetSelected(best.dataset.id, { pan: true });
      }, 120);
    }, { passive: true });
    wrap.appendChild(cr);
  }
  cr.innerHTML = list.map(jdCarouselCard).join('');
  cr.style.display = list.length ? '' : 'none';
  const keep = (jdSelId && list.some(v => v.id === jdSelId)) ? jdSelId : (list[0] && list[0].id);
  jdSelId = null;
  if (keep) jdSetSelected(keep, { scroll: false });
}
window.__jdSelectPin = function (id) {
  if (!jdMapFull) jdToggleMapFull(true);   // membangun kartu geser
  if (!document.querySelector(`#jd-cr .jd-cr-c[data-id="${id}"]`)) { window.__jdPickOnMap(id); return; }  // pin jauh di luar daftar kartu: perilaku lama (rute)
  jdSetSelected(id, { scroll: true, pan: true });
};

function jdToggleMapFull(on) {
  const wrap = document.getElementById('jd-pt-map');
  if (!wrap || !map) return;
  jdMapFull = on;
  const btn = document.getElementById('map-expand');
  if (on) {
    const ph = document.createElement('div');
    ph.id = 'jd-pt-ph'; ph.style.height = '200px';
    wrap.parentNode.insertBefore(ph, wrap);
    document.body.appendChild(wrap);
    wrap.classList.add('full');
    if (btn) btn.innerHTML = jdSvg(jdMapAuto ? '<path d="M19 12H5M11 6l-6 6 6 6"/>' : '<path d="M6 6l12 12M18 6 6 18"/>');
    if (jdMapAuto && !document.getElementById('jd-fs-list')) {
      const b = document.createElement('button'); b.type = 'button'; b.id = 'jd-fs-list'; b.className = 'jd-fs-list';
      b.innerHTML = jdSvg('<path d="M4 6h16M4 12h16M4 18h10"/>') + '<span>Daftar &amp; filter</span>';
      b.onclick = () => { jdMapAuto = false; jdToggleMapFull(false); };
      wrap.appendChild(b);
    }
  } else {
    const ph = document.getElementById('jd-pt-ph');
    if (ph) { ph.parentNode.insertBefore(wrap, ph); ph.remove(); }
    wrap.classList.remove('full');
    if (btn) btn.innerHTML = jdSvg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>');
    const fl = document.getElementById('jd-fs-list'); if (fl) fl.remove();
  }
  jdSetMapInteractive(on);
  if (on) jdBuildCarousel();
  else { const c = document.getElementById('jd-cr'); if (c) c.remove(); if (jdSelId && markers[jdSelId]) { const pv = vendors.find(x => x.id === jdSelId); if (pv) markers[jdSelId].setIcon(jdPinIcon(pv, false)); } jdSelId = null; }
  [30, 250].forEach(ms => setTimeout(() => { if (map) map.invalidateSize({ pan: false }); }, ms));
}

function jdPlaceMe(lat, lng) {
  if (!map) return;
  if (jdMeMarker) map.removeLayer(jdMeMarker);
  jdMeMarker = L.marker([lat, lng], { icon: L.divIcon({ html: '<div class="jd-me-wrap"><div class="jd-me-halo"></div><div class="jd-me"></div></div>', className: '', iconSize: [64, 64], iconAnchor: [32, 32] }), interactive: false, keyboard: false, zIndexOffset: -500 }).addTo(map);
  const lbl = document.getElementById('jd-pt-youare');
  if (lbl) lbl.style.display = 'flex';
}

function jdLocateMe() {
  const go = (lat, lng) => { if (!map) return; jdPlaceMe(lat, lng); map.setView([lat, lng], 16); };
  if (buyerLoc) { go(buyerLoc.lat, buyerLoc.lng); return; }
  if (!navigator.geolocation) { showToast('Browser ini tidak mendukung lokasi.'); return; }
  navigator.geolocation.getCurrentPosition(
    (pos) => go(pos.coords.latitude, pos.coords.longitude),
    () => showToast('Gagal mengambil lokasi. Izinkan akses lokasi dulu ya.'),
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

// Fokuskan peta setelah filter berubah: ke hasil pencarian, atau balik ke sekitar pembeli kalau filter kosong.
function jdRefocus() {
  if (!map) return;
  if (!mapQuery.trim() && !mapCat && !mapOnlyOpen && buyerLoc) { map.setView([buyerLoc.lat, buyerLoc.lng], 15); return; }
  let list = Object.values(markers);
  if (buyerLoc) {   // jangan zoom-out sampai pedagang di kota lain ikut masuk
    const nl = list.filter(mk => { const ll = mk.getLatLng(); return haversineMeters(buyerLoc.lat, buyerLoc.lng, ll.lat, ll.lng) <= REC_MAX_M; });
    if (!nl.length) { map.setView([buyerLoc.lat, buyerLoc.lng], 14); return; }
    list = nl;
  }
  if (list.length) map.fitBounds(L.featureGroup(list).getBounds(), { padding: [30, 30], maxZoom: 16 });
}

// ---------- Sistem hybrid jarak: terdekat dulu; kalau radius kosong -> ajakan ramah + opsi intip kota lain ----------
window.__farOn = false;
function jdFarList(list, n) {
  if (!buyerLoc) return [];
  return list.map(v => { const p = vendorDisplayLatLng(v); return { v, d: p ? haversineMeters(buyerLoc.lat, buyerLoc.lng, p.lat, p.lng) : null }; })
    .filter(x => x.d !== null).sort((a, b) => a.d - b.d).slice(0, n || 12).map(x => x.v);
}
function sekitarKosongHtml(withFar) {
  return `<div class="near-empty sk-empty">
    <div class="sk-emo">🍢</div>
    <div class="sk-title">Yah, di dekatmu belum ada yang jualan nih</div>
    <div class="near-empty-text">Toko langgananmu belum nongol di sini? Yuk daftarin, gampang kok, cuma beberapa menit. Tetanggamu juga jadi bisa ikut jajan!</div>
    ${addStoreBtn()}
    ${withFar ? `<button type="button" class="sk-link" onclick="window.__toggleFar()">${window.__farOn ? 'Sembunyikan pedagang kota lain' : 'Intip pedagang di kota lain, yuk'}</button>` : ''}
  </div>`;
}
// ---------- Satu komponen "Tambah toko" untuk semua tempat (kartu & tombol) ----------
const ADD_STORE_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9 5.5 4h13L20 9M4 9h16v1a3 3 0 0 1-5.3 1.9A3 3 0 0 1 12 13a3 3 0 0 1-2.7-1.1A3 3 0 0 1 4 10zM5 13v7h9"/><path d="M18 15v6M15 18h6"/></svg>';
function addStoreCard() {
  return `<button type="button" class="as-card" onclick="window.__openAddVendorModal()">
    <span class="as-ic">${ADD_STORE_ICON}</span>
    <span class="as-tx"><b>Toko langgananmu belum ada?</b><small>Daftarin sendiri, cuma beberapa menit. Tetanggamu jadi ikut kebantu!</small></span>
    <span class="as-go" aria-hidden="true">›</span>
  </button>`;
}
function addStoreBtn() {
  return `<button type="button" class="near-btn as-btn" onclick="window.__openAddVendorModal()">${ADD_STORE_ICON.replace('width="22" height="22"', 'width="18" height="18"')}<span>Daftarin toko langgananmu</span></button>`;
}
function sekitarAjakHtml() { return addStoreCard(); }
window.__toggleFar = function () {
  window.__farOn = !window.__farOn;
  if (bottomView === 'peta') jdRenderPetaList(); else if (bottomView === 'terdekat') tokoRefresh(); else if (bottomView === 'cari' && window.__cariRun) window.__cariRun();
};
// Pedagang yang pantas disebut "sekitar": dalam radius REC_MAX_M dari pembeli, terdekat dulu.
// Pedagang tanpa titik lokasi ikut hanya bila satu wilayah dengan pembeli. Lokasi mati -> pakai wilayah (recommendVendors).
function jdNearList(list) {
  if (!buyerLoc) return recommendVendors(list);
  const near = list.map(v => { const p = vendorDisplayLatLng(v); return { v, d: p ? haversineMeters(buyerLoc.lat, buyerLoc.lng, p.lat, p.lng) : null }; })
    .filter(x => x.d !== null && x.d <= REC_MAX_M)
    .sort((a, b) => (hmIsOpen(b.v) - hmIsOpen(a.v)) || (a.d - b.d)).map(x => x.v);
  const same = buyerRegionId ? list.filter(v => !vendorDisplayLatLng(v) && v.region_id === buyerRegionId) : [];
  return near.concat(same);
}
// ---------- Chip kategori Peta: 3 utama + "Lainnya" -> lembar kotak berwarna (tanpa ikon) ----------
// Ikon 3D baru (persegi, tanpa teks di gambar) -> label ditampilkan oleh kode. Kategori lain masih ikon lama berteks.
const NEW_KAT_ICONS = new Set(['jajanan','berat','minuman','kebutuhan','segar','fashion','servis','kecantikan','rumah','jasa_rumah','otomotif','kado','kreatif','pendidikan','kesehatan','lain']);
const JD_CAT_COLORS = { kuliner: '#F4511E', jajanan: '#F4511E', berat: '#B45309', minuman: '#0284C7', manis: '#DB2777', fast: '#BE123C', kebutuhan: '#D97706', segar: '#16A34A', fashion: '#7C3AED', servis: '#2563EB',
  kecantikan: '#C026D3', rumah: '#0891B2', otomotif: '#475569', digital: '#4F46E5', pertanian: '#65A30D',
  kado: '#E11D48', pendidikan: '#0284C7', kreatif: '#EA580C', kesehatan: '#0D9488', lain: '#78716C' };
const JD_CAT_FALLBACK = ['#7C3AED', '#0D9488', '#E11D48', '#4F46E5', '#CA8A04'];
function jdChipsHtml() {
  const sec = jdSectors(), main = sec.slice(0, 3), picked = sec.slice(3).find(c => c.k === mapCat);
  const chip = c => `<button type="button" class="${mapCat === c.k ? 'active' : ''}" data-k="${c.k}">${c.icon}<span>${escapeHtml(c.label)}</span></button>`;
  const chev = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  return main.map(chip).join('') + (picked ? chip(picked) : '') + (sec.length > 3 ? `<button type="button" id="map-more" class="more" aria-haspopup="dialog">Lainnya ${chev}</button>` : '');
}
function jdOpenCatSheet(onPick, opts) {
  opts = opts || {};
  document.getElementById('jd-cs')?.remove();
  const sec = opts.items || jdSectors().map(c => ({ k: c.k, label: c.label }));
  const cur = opts.current !== undefined ? opts.current : mapCat;
  const wrap = document.createElement('div');
  wrap.id = 'jd-cs'; wrap.className = 'jd-cs';
  const close = () => { wrap.classList.add('out'); setTimeout(() => wrap.remove(), 180); };
  wrap.innerHTML = `<div class="jd-cs-panel" role="dialog" aria-label="Pilih kategori">
    <div class="jd-cs-grip"></div>
    <div class="jd-cs-title">Lagi cari apa nih?</div>
    <div class="jd-cs-sub">Pilih satu, daftar langsung ikut menyesuaikan.</div>
    <div class="jd-cs-grid">${sec.map((c, i) => `<button type="button" class="jd-cs-tile ${cur === c.k ? 'on' : ''}" data-k="${c.k}" style="--c:${JD_CAT_COLORS[c.k] || JD_CAT_FALLBACK[i % JD_CAT_FALLBACK.length]}"><span>${escapeHtml(c.label)}</span></button>`).join('')}</div>
    <button type="button" class="jd-cs-all">Tampilkan semua kategori</button>
  </div>`;
  wrap.onclick = (e) => { if (e.target === wrap) close(); };
  wrap.querySelectorAll('.jd-cs-tile').forEach(b => { b.onclick = () => { onPick(cur === b.dataset.k ? null : b.dataset.k); close(); }; });
  wrap.querySelector('.jd-cs-all').onclick = () => { onPick(null); close(); };
  document.body.appendChild(wrap);
}

// ---------- SEMUA KATEGORI: panel Pilihan (hijau) + Lainnya (oranye), kartu ikon 4 kolom ----------
window.__pickKategori = function (k) { activeCat = 'grp:' + k; homeType = null; goToBottomView('status'); window.scrollTo(0, 0); window.__scrollNear(); };
function renderKategoriView() {
  const PIL = ['jajanan', 'berat', 'minuman', 'kebutuhan', 'segar', 'fashion', 'servis', 'kecantikan'];
  const NAMA = { jajanan: 'Jajanan', berat: 'Makanan', minuman: 'Minuman', kebutuhan: 'Kebutuhan Harian' };
  const nama = c => NAMA[c.k] || c.short || c.label;
  const tile = c => `<button type="button" class="kt-tile" data-n="${escapeHtml((nama(c) + ' ' + c.label).toLowerCase())}" onclick="window.__pickKategori('${c.k}')"><span class="kt-img"><img src="${c.img}" alt="" loading="lazy" onerror="this.replaceWith(document.createTextNode('${c.e || '🏪'}'))"></span><span>${escapeHtml(nama(c))}</span></button>`;
  const pil = PIL.map(k => FOOD_MAIN.find(c => c.k === k)).filter(Boolean);
  const lain = FOOD_MAIN.filter(c => !PIL.includes(c.k));
  main.innerHTML = `
    <div class="kt-top"><button type="button" class="kt-back" onclick="window.__goView('status')" aria-label="Kembali">←</button><h1>Semua Kategori</h1></div>
    <label class="kt-search">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="kt-q" type="search" placeholder="Cari kategori atau nama penjual..." autocomplete="off" enterkeyhint="search">
    </label>
    <div class="kt-hint" id="kt-hint" hidden></div>
    <section class="kt-panel g"><h2>🌿 Kategori Pilihan</h2><div class="kt-grid">${pil.map(tile).join('')}</div></section>
    <section class="kt-panel o"><h2>🧩 Kategori Lainnya</h2><div class="kt-grid">${lain.map(tile).join('')}</div></section>
    <div class="kt-empty" id="kt-empty" hidden>Tidak ada kategori yang cocok.</div>
  `;
  const q = document.getElementById('kt-q'), hint = document.getElementById('kt-hint');
  q.oninput = () => {
    const t = q.value.trim().toLowerCase();
    let any = false;
    document.querySelectorAll('.kt-panel').forEach(pn => {
      let vis = 0;
      pn.querySelectorAll('.kt-tile').forEach(b => { const ok = !t || b.dataset.n.includes(t); b.hidden = !ok; if (ok) vis++; });
      pn.hidden = vis === 0; if (vis) any = true;
    });
    document.getElementById('kt-empty').hidden = any;
    hint.hidden = !t; hint.textContent = t ? `Tekan Enter untuk mencari "${q.value.trim()}" di semua penjual` : '';
  };
  q.onkeydown = (e) => { if (e.key === 'Enter' && q.value.trim()) { window.__cariPrefill = q.value.trim(); window.__goView('cari'); } };
}

function jdRenderPetaList() {
  const box = document.getElementById('peta-list');
  if (!box) return;
  const all = jdMapVendors();
  const searching = !!mapQuery.trim();      // saat mencari, tampilkan semua hasil walau jauh
  if (searching) { box.innerHTML = all.length ? hmGridHtml(sortVendorsForDisplay(all)) : '<div class="nb-empty">Tidak ada pedagang yang cocok.</div>'; return; }
  const list = jdNearList(all);
  if (list.length) { box.innerHTML = hmGridHtml(list) + (buyerLoc ? sekitarAjakHtml() : ''); return; }
  if (!buyerLoc) { box.innerHTML = '<div class="nb-empty">Tidak ada pedagang yang cocok.</div>'; return; }
  const far = window.__farOn ? jdFarList(all, 12) : [];
  box.innerHTML = sekitarKosongHtml(true) + (far.length ? `<div class="sec-head"><h2 style="font-size:14px;">Di tempat lain (yang paling dekat dari kamu)</h2></div>${hmGridHtml(far)}` : '');
}

function renderPetaView() {
  document.querySelectorAll('body > #jd-pt-map').forEach(n => n.remove()); // sisa peta layar penuh dari render sebelumnya
  jdMapFull = false;
  main.innerHTML = `
    <div class="jd-pt-search">
      <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="map-search" type="text" placeholder="Cari jajanan di sekitar..." value="${escapeHtml(mapQuery)}" autocomplete="off" />
      <button type="button" class="jd-pt-filter ${mapOnlyOpen ? 'on' : ''}" id="map-filter" aria-label="Tampilkan yang buka saja" aria-pressed="${mapOnlyOpen}">${jdSvg('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>')}</button>
    </div>
    <div class="jd-pt-chips" id="map-chips">${jdChipsHtml()}</div>
    <div class="jd-pt-map" id="jd-pt-map">
      <div id="map" style="position:absolute;inset:0;width:100%;height:100%;min-height:0;border-radius:0;margin:0"></div>
      <button type="button" class="jd-pt-btn jd-pt-locate" id="map-locate" aria-label="Lokasi saya">${jdSvg('<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>')}</button>
      <button type="button" class="jd-pt-btn jd-pt-expand" id="map-expand" aria-label="Perbesar peta">${jdSvg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>')}</button>
      <div class="jd-pt-youare" id="jd-pt-youare"><i></i>Lokasi Anda</div>
      <div class="jd-map-empty" id="map-empty">Tidak ada pedagang yang cocok</div>
    </div>
    <div class="sec-head" style="margin-top:14px;"><h2>Pedagang di Sekitar</h2><button type="button" class="jd-pt-all" id="map-all">Lihat Semua ›</button></div>
    <div id="peta-list"></div>
  `;
  jdRenderPetaList();
  renderMap();

  const refresh = () => { renderMap(); jdRenderPetaList(); jdRefocus(); };
  const input = document.getElementById('map-search');
  let t = null;
  input.oninput = () => { mapQuery = input.value; clearTimeout(t); t = setTimeout(refresh, 150); };
  const bindChips = () => {
    const box = document.getElementById('map-chips'); if (!box) return;
    box.innerHTML = jdChipsHtml();
    box.querySelectorAll('button[data-k]').forEach(btn => {
      btn.onclick = () => { mapCat = mapCat === btn.dataset.k ? null : btn.dataset.k; bindChips(); refresh(); };
    });
    const more = document.getElementById('map-more');
    if (more) more.onclick = () => jdOpenCatSheet(k => { mapCat = k; bindChips(); refresh(); });
  };
  bindChips();
  document.getElementById('map-filter').onclick = (e) => {
    mapOnlyOpen = !mapOnlyOpen;
    e.currentTarget.classList.toggle('on', mapOnlyOpen);
    e.currentTarget.setAttribute('aria-pressed', String(mapOnlyOpen));
    showToast(mapOnlyOpen ? 'Menampilkan yang sedang buka' : 'Menampilkan semua pedagang');
    refresh();
  };
  document.getElementById('map-locate').onclick = jdLocateMe;
  document.getElementById('map-expand').onclick = () => {
    if (jdMapFull && jdMapAuto) { jdMapAuto = false; jdToggleMapFull(false); window.__goView(window.__jdPetaFrom || 'status'); return; }  // seperti Grab: panah = kembali
    jdToggleMapFull(!jdMapFull);
  };
  document.getElementById('map-all').onclick = () => { const n = document.querySelector('.nav-item[data-view="cari"]'); if (n) n.click(); };
  // Dari tab Peta / tombol Lihat Peta: langsung layar penuh + kartu geser (seperti Grab)
  if (window.__jdAutoFull) { window.__jdAutoFull = false; jdMapAuto = true; jdToggleMapFull(true); }
}

// ---------- CARI VIEW (tab "Cari") ----------
let cariCat = null;
// ---------- SARAN PENCARIAN (autocomplete) ----------
// Sumber saran: (1) kategori & jenis jualan di katalog aplikasi, walau belum ada pedagangnya,
// (2) jenis/tag buatan pedagang dari database, (3) nama toko di database.
// Tiap saran menampilkan jumlah pedagang yang ada ("Belum ada pedagang" kalau 0).
const CARI_RECENT_KEY = 'jd_recent_search';
function cariRecentGet() { try { const a = JSON.parse(localStorage.getItem(CARI_RECENT_KEY) || '[]'); return Array.isArray(a) ? a.filter(x => typeof x === 'string').slice(0, 6) : []; } catch (e) { return []; } }
function cariRecentAdd(t) { t = String(t || '').trim(); if (t.length < 2) return; try { const n = foodNorm(t); const a = cariRecentGet().filter(x => foodNorm(x) !== n); a.unshift(t.slice(0, 40)); localStorage.setItem(CARI_RECENT_KEY, JSON.stringify(a.slice(0, 6))); } catch (e) {} }
function cariRecentClear() { try { localStorage.removeItem(CARI_RECENT_KEY); } catch (e) {} }
function cariLev(a, b) { // jarak edit + huruf bertukar (untuk menebak salah ketik: "bakos" -> "bakso")
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = [];
  for (let i = 0; i <= a.length; i++) { d[i] = [i]; }
  for (let j = 0; j <= b.length; j++) { d[0][j] = j; }
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
function cariBuildIndex() {
  const mainOf = k => FOOD_MAIN.find(m => m.k === k);
  const jenisMap = new Map();
  const add = (label, emoji) => {
    const n = foodNorm(label);
    if (!n || n === 'lainnya' || n === 'lain-lain') return;
    if (!jenisMap.has(n)) jenisMap.set(n, { type: 'jenis', label: String(label).trim(), n, e: emoji || '🔎', count: 0 });
  };
  FOOD_MAIN.forEach(m => m.items.forEach(i => add(i, m.e)));
  vendors.forEach(v => [...(v.categories || []), ...(v.custom_tags || [])].forEach(l => {
    const mm = foodMainsOfLabel(l);
    add(l, mm && mainOf(mm[0]) ? mainOf(mm[0]).e : '🔎');
  }));
  const kats = FOOD_MAIN.filter(m => m.k !== 'lain').map(m => ({ type: 'kat', k: m.k, label: m.label, n: foodNorm(m.label), e: m.e, count: 0 }));
  const katNames = new Set(kats.map(k => k.n));
  const tokoList = [];
  vendors.forEach(v => {
    const seen = new Set();
    [...(v.categories || []), ...(v.custom_tags || [])].forEach(l => {
      const n = foodNorm(l); const it = jenisMap.get(n);
      if (it && !seen.has(n)) { seen.add(n); it.count++; }
    });
    vendorMainCats(v).forEach(k => { const kk = kats.find(x => x.k === k); if (kk) kk.count++; });
    if (v.name) tokoList.push({ type: 'toko', label: v.name, n: foodNorm(v.name), e: v.emoji || '🏪', meta: v.wilayah_label || v.region || '', count: 1 });
  });
  return { jenis: [...jenisMap.values()].filter(x => !katNames.has(x.n)), kats, tokoList };
}
function cariScore(n, nq, toks) { // makin kecil makin cocok; -1 = tidak cocok
  if (n === nq) return 0;
  if (n.startsWith(nq)) return 1;
  const words = n.split(' ');
  if (words.some(w => w.startsWith(nq))) return 2;
  if (toks.length > 1 && toks.every(t => words.some(w => w.startsWith(t)))) return 2;
  if (nq.length >= 3 && n.includes(nq)) return 3; // cocok di tengah kata hanya untuk ketikan 3 huruf ke atas
  return -1;
}
function cariSuggestions(idx, q) {
  const nq = foodNorm(q), toks = nq.split(' ');
  const pick = (arr, limit) => arr
    .map(x => ({ x, s: cariScore(x.n, nq, toks) })).filter(o => o.s >= 0)
    .sort((a, b) => a.s - b.s || (b.x.count > 0) - (a.x.count > 0) || b.x.count - a.x.count || a.x.label.length - b.x.label.length)
    .slice(0, limit).map(o => o.x);
  const tail = pick(idx.tokoList, 3);
  const head = [...pick(idx.kats, 2), ...pick(idx.jenis, 6)].slice(0, 8 - tail.length);
  const list = head.concat(tail);
  if (list.length || nq.length < 3) return { list, fuzzy: false };
  // tidak ada yang cocok: tebak salah ketik ("bakos" -> "bakso")
  const maxD = nq.length <= 5 ? 1 : 2;
  const near = [...idx.kats, ...idx.jenis, ...idx.tokoList]
    .filter(x => x.n[0] === nq[0]) // salah ketik jarang mengubah huruf pertama
    .map(x => ({ x, d: Math.min(cariLev(nq, x.n), ...x.n.split(' ').map(w => cariLev(nq, w))) }))
    .filter(o => o.d <= maxD)
    .sort((a, b) => a.d - b.d || b.x.count - a.x.count)
    .slice(0, 4).map(o => o.x);
  return { list: near, fuzzy: near.length > 0 };
}
function cariHl(label, nq) {
  const i = nq ? label.toLowerCase().indexOf(nq) : -1;
  return i < 0 ? escapeHtml(label) : escapeHtml(label.slice(0, i)) + '<b>' + escapeHtml(label.slice(i, i + nq.length)) + '</b>' + escapeHtml(label.slice(i + nq.length));
}
function cariSuggestStyle() {
  if (document.getElementById('cari-suggest-style')) return;
  const st = document.createElement('style');
  st.id = 'cari-suggest-style';
  st.textContent = `
.cari-wrap{position:relative}
.cari-suggest{position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:60;background:var(--surface);border:1px solid var(--stroke);border-radius:18px;box-shadow:0 12px 32px rgba(0,0,0,.14);max-height:min(62vh,430px);overflow-y:auto;padding:6px;-webkit-overflow-scrolling:touch}
.cari-suggest[hidden]{display:none}
.cs-h{display:flex;justify-content:space-between;align-items:center;padding:8px 10px 4px;font-size:11px;font-weight:700;letter-spacing:.02em;color:var(--text-faint);text-transform:uppercase}
.cs-h button{border:none;background:none;color:var(--brand);font-size:11px;font-weight:700;cursor:pointer;padding:2px 4px;text-transform:none}
.cs-item{display:flex;align-items:center;gap:10px;width:100%;min-height:44px;padding:6px 10px;border:none;background:transparent;border-radius:12px;color:var(--text);font-family:'Inter',sans-serif;font-size:13.5px;text-align:left;cursor:pointer}
.cs-item:hover,.cs-item.on{background:var(--brand-dim)}
.cs-ic{flex:0 0 24px;text-align:center;font-size:17px}
.cs-tx{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-tx b{color:var(--brand);font-weight:700}
.cs-meta{flex:0 0 auto;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--text-faint)}
.cs-meta.cs-none{font-style:italic}
.cs-empty{padding:12px;font-size:12.5px;color:var(--text-dim)}`;
  document.head.appendChild(st);
}
function initCariSuggest(input, runSearch) {
  const box = document.getElementById('cari-suggest');
  if (!box) return;
  cariSuggestStyle();
  const idx = cariBuildIndex();
  let items = [], active = -1, ready = false;
  setTimeout(() => { ready = true; }, 0); // fokus otomatis saat tab Cari dibuka tidak langsung menampilkan saran
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('spellcheck', 'false');
  input.setAttribute('enterkeyhint', 'search');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-controls', 'cari-suggest');
  input.setAttribute('aria-expanded', 'false');

  const close = () => { box.hidden = true; active = -1; input.setAttribute('aria-expanded', 'false'); };
  const metaOf = it => {
    if (it.type === 'toko') return it.meta || 'Toko';
    if (it.type === 'recent') return '';
    if (it.type === 'kat') return it.count ? `Kategori · ${it.count} pedagang` : 'Kategori';
    return it.count ? `${it.count} pedagang` : 'Belum ada pedagang';
  };
  const row = (it, i, nq) => `<button type="button" class="cs-item" role="option" data-i="${i}"><span class="cs-ic">${escapeHtml(it.e || '🔎')}</span><span class="cs-tx">${cariHl(it.label, nq)}</span><span class="cs-meta${it.type === 'jenis' && !it.count ? ' cs-none' : ''}">${escapeHtml(metaOf(it))}</span></button>`;
  const render = () => {
    if (!ready) return;
    const q = input.value.trim(), nq = foodNorm(q);
    let html = '';
    items = [];
    const push = arr => arr.map(it => { items.push(it); return row(it, items.length - 1, nq); }).join('');
    if (!nq) {
      const rec = cariRecentGet().map(t => ({ type: 'recent', label: t, e: '🕘' }));
      const pop = idx.jenis.filter(x => x.count > 0).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'id')).slice(0, 6);
      if (rec.length) html += '<div class="cs-h"><span>Terakhir dicari</span><button type="button" data-clear="1">Hapus</button></div>' + push(rec);
      if (pop.length) html += '<div class="cs-h"><span>Populer di JajanDekat</span></div>' + push(pop);
    } else {
      const r = cariSuggestions(idx, q);
      if (r.fuzzy) html += '<div class="cs-h"><span>Maksud kamu?</span></div>';
      html += push(r.list);
      if (!r.list.length) html = `<div class="cs-empty">Belum ada saran untuk “${escapeHtml(q)}”. Tekan Cari di keyboard untuk melihat hasilnya.</div>`;
    }
    if (!html) { close(); return; }
    box.innerHTML = html;
    box.hidden = false;
    active = -1;
    input.setAttribute('aria-expanded', 'true');
  };
  const choose = it => {
    if (!it) return;
    if (it.type === 'kat') {
      cariCat = it.k;
      input.value = '';
      if (window.__cariChips) window.__cariChips();
    } else {
      input.value = it.label;
      cariRecentAdd(it.label);
    }
    runSearch();
    close();
    input.blur();
  };
  const setActive = i => {
    const btns = box.querySelectorAll('.cs-item');
    if (!btns.length) return;
    active = (i + btns.length) % btns.length;
    btns.forEach((b, k) => b.classList.toggle('on', k === active));
    btns[active].scrollIntoView({ block: 'nearest' });
  };

  box.onmousedown = e => e.preventDefault(); // jaga fokus input supaya ketukan saran tidak menutup kotak lebih dulu
  box.onclick = e => {
    if (e.target.closest('[data-clear]')) { cariRecentClear(); render(); return; }
    const b = e.target.closest('[data-i]');
    if (b) choose(items[+b.dataset.i]);
  };
  input.addEventListener('input', render);
  input.addEventListener('focus', render);
  input.addEventListener('click', render);
  input.addEventListener('blur', () => setTimeout(close, 120));
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (box.hidden) render(); setActive(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
    else if (e.key === 'Escape') { close(); }
    else if (e.key === 'Enter') {
      if (!box.hidden && active >= 0) { e.preventDefault(); choose(items[active]); }
      else { cariRecentAdd(input.value); close(); input.blur(); }
    }
  });
}

function cariChipsHtml() {
  const main = FOOD_MAIN.slice(0, 3), picked = FOOD_MAIN.slice(3).find(c => c.k === cariCat);
  const chip = c => `<button type="button" class="map-chip ${cariCat === c.k ? 'active' : ''}" data-k="${c.k}">${c.e} ${c.short || c.label}</button>`;
  const chev = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  return main.map(chip).join('') + (picked ? chip(picked) : '') + `<button type="button" id="cari-more" class="map-chip more" aria-haspopup="dialog">Lainnya ${chev}</button>`;
}
function renderCariView() {
  main.innerHTML = `
    <div class="cari-wrap">
      <div class="cari-bar">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
        <input id="search-input" type="text" placeholder="Cari makanan, minuman, toko, atau jasa..." />
      </div>
      <div id="cari-suggest" class="cari-suggest" role="listbox" hidden></div>
    </div>
    <div class="map-chip-row" id="cari-chips" style="margin-top:10px;">${cariChipsHtml()}</div>
    <div id="offline-queue-banner"></div>
    <div id="search-results" style="margin-top:8px;"></div>

    <div class="vendor-hero" style="margin-top:20px;text-align:left;">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
        <span style="font-size:20px;">📢</span>
        <div>
          <div style="font-family:'Poppins';font-weight:700;font-size:13.5px;">Ajak Teman Pakai JajanDekat</div>
          <div style="font-size:11px;color:var(--text-faint);margin-top:1px;">Makin banyak yang pakai, makin banyak pedagang mau daftar</div>
        </div>
      </div>
      <button class="follow-btn" style="display:block;text-align:center;width:100%;padding:10px;background:var(--brand);color:#fff;" onclick="window.__shareApp()">
        📤 Bagikan Aplikasi
      </button>
      <button class="follow-btn" style="display:block;text-align:center;width:100%;padding:10px;margin-top:8px;background:var(--brand-dim);color:var(--brand);" onclick="window.__shareAppImage()">
        🖼️ Bagikan dengan Gambar
      </button>
    </div>
  `;
  const input = document.getElementById('search-input');
  const results = document.getElementById('search-results');

  function runSearch() {
    const q = input.value.trim().toLowerCase();
    const cat = FOOD_MAIN.find(c => c.k === cariCat);
    const filtered = vendors.filter(v =>
      (!q || v.name.toLowerCase().includes(q) || (v.categories || []).some(c => c.toLowerCase().includes(q)) || (v.custom_tags || []).some(t => t.toLowerCase().includes(q))) &&
      (!cat || vendorMainCats(v).includes(cat.k))
    );
    const browsing = !q && !!buyerLoc;   // tanpa kata kunci: terdekat dulu; mengetik = cari ke semua pedagang
    const ordered = browsing ? jdNearList(filtered) : sortVendorsForDisplay(filtered);
    if (browsing && filtered.length && !ordered.length) {
      const far = window.__farOn ? jdFarList(filtered, 12) : [];
      results.innerHTML = sekitarKosongHtml(true) + (far.length ? `<div class="sec-head"><h2 style="font-size:14px;">Di tempat lain (yang paling dekat dari kamu)</h2></div>${hmGridHtml(far)}` : '');
      return;
    }
    results.innerHTML = filtered.length
      ? hmGridHtml(ordered) + addStoreCard()
      : `<div class="nb-empty">Belum ketemu yang kamu cari.</div>${addStoreCard()}`;
  }
  const bindCariChips = () => {
    const box = document.getElementById('cari-chips'); if (!box) return;
    box.innerHTML = cariChipsHtml();
    box.querySelectorAll('button[data-k]').forEach(btn => {
      btn.onclick = () => { cariCat = cariCat === btn.dataset.k ? null : btn.dataset.k; bindCariChips(); runSearch(); };
    });
    const more = document.getElementById('cari-more');
    if (more) more.onclick = () => jdOpenCatSheet(k => { cariCat = k; bindCariChips(); runSearch(); }, { items: FOOD_MAIN.map(c => ({ k: c.k, label: c.short || c.label })), current: cariCat });
  };
  window.__cariChips = bindCariChips;
  bindCariChips();
  window.__cariRun = runSearch;
  input.oninput = runSearch;
  initCariSuggest(input, runSearch);
  if (window.__cariPrefill) { input.value = window.__cariPrefill; window.__cariPrefill = ''; runSearch(); }
  input.focus();
  runSearch();
  updateOfflineQueueBanner();
  if (navigator.onLine) flushVendorQueue(true);
}

window.__shareApp = function () {
  const link = `${location.origin}${location.pathname}`;
  const text = `Cari pedagang keliling (bakso, sate, gorengan, dll) yang sedang jualan di sekitarmu — cek dulu, baru jalan! Coba JajanDekat: ${link}`;
  if (navigator.share) {
    navigator.share({ title: 'JajanDekat', text, url: link }).catch(() => {});
  } else {
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
  }
};


// ---------- ANTREAN OFFLINE: TAMBAH TOKO ----------
// Kalau submit gagal karena nggak ada sinyal (bukan gagal validasi dari server), data disimpan
// dulu di IndexedDB lokal HP, lalu otomatis dicoba kirim lagi begitu ada sinyal (event 'online')
// atau pas buka tab Cari lagi. Foto (kalau ada) ikut disimpan sebagai Blob di IndexedDB.
// Catatan: ini jalan selama tab/app-nya masih kebuka; kalau app-nya ditutup total sebelum sempat
// terkirim, baru dicoba lagi pas dibuka ulang — bukan Background Sync penuh (nggak semua browser,
// terutama Safari/iOS, mendukungnya).
const OFFLINE_DB_NAME = 'jajandekat-offline';
const OFFLINE_DB_VERSION = 1;
const OFFLINE_STORE = 'vendor-queue';
let offlineFlushInProgress = false;

function openOfflineDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OFFLINE_STORE)) {
        db.createObjectStore(OFFLINE_STORE, { keyPath: 'localId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function offlineQueueAdd(item) {
  const db = await openOfflineDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_STORE, 'readwrite');
    tx.objectStore(OFFLINE_STORE).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function offlineQueueRemove(localId) {
  const db = await openOfflineDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_STORE, 'readwrite');
    tx.objectStore(OFFLINE_STORE).delete(localId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function offlineQueueList() {
  const db = await openOfflineDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_STORE, 'readonly');
    const req = tx.objectStore(OFFLINE_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

// Error jaringan (gagal konek sama sekali) dibedakan dari error validasi (server sempat merespons,
// misal nomor WA dobel) — cuma yang jaringan yang boleh masuk antrean, error validasi harus langsung
// kelihatan ke pembeli supaya bisa diperbaiki, bukan diam-diam tersimpan lalu gagal lagi belakangan.
function isLikelyNetworkError(e) {
  if (!navigator.onLine) return true;
  if (!e) return false;
  if (e.code || e.details || e.hint) return false; // ada respons dari Postgres/PostgREST = bukan soal jaringan
  const msg = (e.message || '').toLowerCase();
  return msg.includes('fetch') || msg.includes('network') || msg.includes('failed to fetch');
}

async function updateOfflineQueueBanner() {
  const el = document.getElementById('offline-queue-banner');
  if (!el) return;
  const items = await offlineQueueList().catch(() => []);
  if (items.length === 0) { el.innerHTML = ''; return; }
  const errCount = items.filter(i => i.lastError).length;
  el.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px;padding:9px 12px;border-radius:10px;background:#FEF3C7;color:#92400E;font-size:11px;margin-bottom:8px;">
      <span>📦</span>
      <span style="flex:1;">${items.length} toko menunggu dikirim${errCount ? ` (${errCount} gagal, perlu dicek)` : ' — nggak ada sinyal saat disimpan'}</span>
      <button type="button" onclick="window.__retryOfflineQueue()" style="border:none;background:#92400E;color:#fff;font-weight:700;font-size:11px;padding:5px 10px;border-radius:8px;">Coba Lagi</button>
    </div>
  `;
}

async function flushVendorQueue(silent) {
  if (offlineFlushInProgress) return;
  offlineFlushInProgress = true;
  try {
    const items = await offlineQueueList();
    for (const item of items) {
      try {
        const { data: rows, error } = await sb.rpc('register_vendor_unclaimed', {
          p_name: item.name, p_category: item.category, p_categories: item.categories, p_emoji: item.emoji,
          p_whatsapp: item.whatsapp, p_fixed_lat: item.lat, p_fixed_lng: item.lng,
          p_location_note: item.locationNote || null, p_device_id: item.deviceId,
        });
        if (error) throw error;
        const newId = rows && rows[0] && rows[0].id;
        if (item.photoBlob && newId) {
          try {
            const path = `${newId}/foto.jpg`;
            await sb.storage.from('vendor-photos').upload(path, item.photoBlob, { contentType: 'image/jpeg', upsert: true });
            const { data: pub } = sb.storage.from('vendor-photos').getPublicUrl(path);
            await sb.rpc('set_unclaimed_vendor_photo', { p_vendor_id: newId, p_photo_url: `${pub.publicUrl}?t=${Date.now()}` });
          } catch (photoErr) { console.error('Foto dari antrean offline gagal diupload:', photoErr); }
        }
        if (item.details && newId) {
          try { await baSaveDetails(newId, item.deviceId, item.details); }
          catch (detErr) { console.error('Jam buka/menu dari antrean offline gagal disimpan:', detErr); }
        }
        await offlineQueueRemove(item.localId);
        vendors = (await fetchVendors()).map(normalizeExpiry);
        if (!silent) showToast(`"${item.name}" dari antrean offline berhasil terkirim! 🎉`);
      } catch (e) {
        if (isLikelyNetworkError(e)) {
          break; // masih belum ada sinyal beneran — hentikan, coba lagi nanti, sisa antrean jangan dicoba dulu
        }
        // Error validasi (misal WA dobel) — tandai supaya kelihatan di banner, tapi jangan dihapus dari antrean
        // (data yang sudah diisi pembeli jangan hilang begitu saja, biar admin/pembeli bisa cek manual).
        item.lastError = e && e.message ? e.message : 'Gagal mengirim.';
        await offlineQueueAdd(item);
      }
    }
  } finally {
    offlineFlushInProgress = false;
    updateOfflineQueueBanner();
  }
}

window.__retryOfflineQueue = function () { flushVendorQueue(false); };

window.addEventListener('online', () => flushVendorQueue(true));


// Pembeli bisa daftarkan toko yang belum ada di JajanDekat. Beda dari __registerVendor:
// tanpa PIN, tanpa auto-link_owner_device — pakai RPC register_vendor_unclaimed yang
// nyimpan claim_status='unclaimed' + submitted_by_device_id. Pemilik asli baru bisa
// login/kelola toko ini setelah klaim disetujui admin (alur terpisah, belum dibuat).
// ---------- TAMBAH TOKO OLEH PEMBELI (belum diklaim) ----------
// Pembeli bisa daftarkan toko yang belum ada di JajanDekat. Beda dari __registerVendor:
// tanpa PIN, tanpa auto-link_owner_device — pakai RPC register_vendor_unclaimed yang
// nyimpan claim_status='unclaimed' + submitted_by_device_id. Pemilik asli baru bisa
// login/kelola toko ini setelah klaim disetujui admin (alur terpisah, belum dibuat).
let baName = '';
let baWhatsapp = '';
let baCategoryKey = null;
let baLat = null;
let baLng = null;
let baLocationNote = '';
let baAdmin = false;
let baPhotoFile = null;
let baBusy = false;
let baMenu = [{ name: '', price: '' }];

// ---------- Form tambah toko oleh pembeli: jam operasional & menu (gaya mandiri, tidak bergantung style.css) ----------
const BH_CSS = `
.bh-card{background:var(--surface);border:1px solid var(--stroke);border-radius:14px;padding:14px;margin:0 0 14px}
.bh-head{display:flex;align-items:center;gap:10px;margin-bottom:6px}
.bh-ico{width:32px;height:32px;border-radius:50%;background:var(--brand);color:#fff;display:flex;align-items:center;justify-content:center;font-size:15px;flex-shrink:0}
.bh-title{font-size:14px;font-weight:800;line-height:1.2}
.bh-help{font-size:11px;color:var(--text-dim);margin-top:2px;line-height:1.4}
.bh-sub{font-size:12px;font-weight:700;margin:12px 0 6px}
.bh-days{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}
.bh-day{padding:11px 0;border-radius:9px;border:1.5px solid var(--stroke);background:var(--bg);color:var(--text-dim);font-weight:700;font-size:12px;font-family:inherit;cursor:pointer;-webkit-tap-highlight-color:transparent}
.bh-day[aria-pressed="true"]{background:var(--brand);border-color:var(--brand);color:#fff}
.bh-presets{display:flex;gap:6px;flex-wrap:wrap}
.bh-preset{padding:8px 13px;border-radius:99px;border:1.5px solid var(--stroke);background:var(--bg);color:var(--text);font-size:12px;font-weight:600;font-family:inherit;cursor:pointer}
.bh-preset.on{border-color:var(--brand);color:var(--brand);background:transparent}
.bh-sw{display:flex;align-items:center;justify-content:space-between;gap:10px;border:1px solid var(--stroke);border-radius:12px;padding:10px 12px;margin-top:10px;cursor:pointer}
.bh-sw b{font-size:12.5px;display:block}
.bh-sw small{font-size:11px;color:var(--text-dim)}
.bh-sw input{-webkit-appearance:none;appearance:none;width:46px;height:27px;border-radius:99px;background:#c9c4bc;position:relative;flex-shrink:0;transition:background .15s;border:none;margin:0;cursor:pointer}
.bh-sw input::after{content:'';position:absolute;top:3px;left:3px;width:21px;height:21px;border-radius:50%;background:#fff;transition:left .15s;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.bh-sw input:checked{background:var(--brand)}
.bh-sw input:checked::after{left:22px}
.bh-sw input:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.bh-times{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px}
.bh-times label{font-size:11.5px;font-weight:700;display:block;margin-bottom:4px}
.bh-times input{width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid var(--stroke);background:var(--bg);color:var(--text);font-family:inherit;font-size:13px}
.bh-menu{display:grid;grid-template-columns:24px minmax(0,1fr) 104px auto;gap:6px;align-items:end;margin-top:10px}
.bh-num{width:22px;height:22px;border-radius:50%;background:var(--brand);color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;margin-bottom:9px}
.bh-mf label{display:block;font-size:11px;color:var(--text-dim);margin-bottom:3px}
.bh-mf input{width:100%;box-sizing:border-box;padding:10px;border-radius:10px;border:1px solid var(--stroke);background:var(--bg);color:var(--text);font-family:inherit;font-size:12.5px;min-width:0}
.bh-del{border:none;background:transparent;color:#DC2626;font-size:11.5px;font-weight:700;padding:10px 2px;cursor:pointer;font-family:inherit}
.bh-add{width:100%;margin-top:12px;padding:11px;border-radius:10px;border:1px dashed var(--brand);background:transparent;color:var(--brand);font-weight:700;font-size:12.5px;font-family:inherit;cursor:pointer}
.bh-quota{border:1px solid var(--stroke);background:var(--bg);border-radius:10px;padding:9px 11px;font-size:11.5px;color:var(--text-dim);line-height:1.5;margin-bottom:12px}
.bh-quota.full{border-color:#DC2626;color:#DC2626}
`;
(function () {
  if (document.getElementById('bh-style')) return;
  const st = document.createElement('style');
  st.id = 'bh-style';
  st.textContent = BH_CSS;
  document.head.appendChild(st);
})();

const BH_PRESETS = { 'sen-jum': [1, 2, 3, 4, 5], 'sen-sab': [1, 2, 3, 4, 5, 6], 'semua': [0, 1, 2, 3, 4, 5, 6] };
let baHari = []; // kosong = hari buka belum diisi (tidak ada hari yang terpilih sejak awal)
function baSyncHari() {
  document.querySelectorAll('#ba-hari-row .bh-day').forEach(b => b.setAttribute('aria-pressed', baHari.includes(Number(b.dataset.d)) ? 'true' : 'false'));
  document.querySelectorAll('#ba-presets .bh-preset').forEach(b => {
    const want = BH_PRESETS[b.dataset.k] || [];
    b.classList.toggle('on', want.length === baHari.length && want.every(x => baHari.includes(x)));
  });
}
window.__baToggleHari = function (d) {
  baHari = baHari.includes(d) ? baHari.filter(x => x !== d) : [...baHari, d].sort((a, b) => a - b);
  baSyncHari();
};
window.__baPreset = function (k) {
  const want = BH_PRESETS[k] || [];
  const same = want.length === baHari.length && want.every(x => baHari.includes(x));
  baHari = same ? [] : want.slice(); // ketuk lagi untuk membatalkan
  baSyncHari();
};
function baFmtRp(d) { return String(d).replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
window.__baMenuPrice = function (i, el) {
  const digits = el.value.replace(/\D/g, '').slice(0, 8);
  if (baMenu[i]) baMenu[i].price = digits;
  el.value = digits ? 'Rp ' + baFmtRp(digits) : '';
};
// Kuota pendaftaran toko oleh pembeli per hari (batas total, sementara). Hanya info; server yang menolak kalau penuh.
async function baLoadQuota() {
  const box = document.getElementById('ba-quota');
  if (!box) return;
  try {
    const { data, error } = await sb.rpc('jd_buyer_add_quota');
    if (error) throw error;
    const left = Number(data && data.remaining), cap = Number(data && data.cap);
    if (!Number.isFinite(left) || !Number.isFinite(cap)) return;
    const btn = document.getElementById('ba-submit-btn');
    if (left <= 0) {
      box.innerHTML = `<div class="bh-quota full">Pendaftaran toko oleh pembeli hari ini sudah penuh (maksimal ${cap} toko per hari). Coba lagi besok.</div>`;
      if (btn) { btn.disabled = true; btn.style.opacity = '.5'; }
    } else if (left <= 10) {
      box.innerHTML = `<div class="bh-quota">Sisa kuota pendaftaran toko hari ini: ${left} dari ${cap}.</div>`;
    }
  } catch (e) { /* abaikan */ }
}

// ---------- ADMIN: isi lapak dari kiriman WhatsApp pedagang ----------
function jdBacaKoordinat(teks) {
  let t = String(teks || '');
  try { t = decodeURIComponent(t); } catch (e) {}
  const n = '(-?\\d{1,3}\\.\\d+)';
  const pola = [
    new RegExp('!3d' + n + '!4d' + n),
    new RegExp('[?&](?:q|query|ll|destination)=(?:loc:)?' + n + ',\\s*\\+?' + n),
    new RegExp('@' + n + ',' + n),
    new RegExp('^\\s*' + n + '\\s*,\\s*' + n + '\\s*$'),
    new RegExp('/(?:search|place)/' + n + ',\\s*\\+?' + n),
  ];
  for (const re of pola) {
    const m = t.match(re);
    if (m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180) return [+m[1], +m[2]];
  }
  return null;
}

async function jdKoordinatDariTeks(teks) {
  const k = jdBacaKoordinat(teks);
  const pendek = String(teks || '').match(/https:\/\/(?:maps\.app\.goo\.gl|goo\.gl)\/[^\s]+/);
  if (k || !pendek) return k;
  try {
    const { data } = await sb.functions.invoke('resolve-map-link', { body: { url: pendek[0] } });
    if (data && data.lat != null) return [data.lat, data.lng];
  } catch (e) { console.error(e); }
  return null;
}

// Kotak tempel link di semua form lokasi: ba (tambah toko), reg (daftar), edit, cb (cabang)
window.__jdLink = async function (target, teks) {
  const info = document.getElementById('jd-link-info-' + target);
  const isian = document.getElementById('jd-link-' + target);
  if (!teks) { info.textContent = ''; return; }
  info.textContent = 'Membaca link…';
  const k = await jdKoordinatDariTeks(teks);
  if (isian?.value !== teks) return; // isian sudah berubah
  if (!k) { info.textContent = 'Koordinat belum terbaca. Pakai tombol lokasi saya, geser pin, atau tempel angka koordinat.'; return; }
  const [lat, lng] = k;
  if (target === 'ba' && baMap) { baTouched = true; baMap.setView(k, 17); }
  else if (target === 'cb' && cabangMap) { cabangTouched = true; cabangFixedLat = lat; cabangFixedLng = lng; cabangMap.setView(k, 17); cbReverse(lat, lng); }
  else if (target === 'reg' || target === 'edit') {
    if (target === 'reg') { regFixedLat = lat; regFixedLng = lng; } else { editFixedLat = lat; editFixedLng = lng; }
    document.getElementById(target + '-location-box')?.classList.add('is-set');
    const st = document.getElementById(target + '-location-status');
    if (st) st.textContent = 'Lokasi dari link dipakai';
  } else return;
  info.textContent = 'Lokasi: ' + lat + ', ' + lng + '. Cek dulu titiknya.';
};

window.__adminTambahDariWA = function () {
  window.__openAddVendorModal();
  const peta = document.getElementById('ba-map-wrap');
  const kirim = document.getElementById('ba-submit-btn');
  if (!peta || !kirim) return;
  kirim.parentElement.insertAdjacentHTML('beforebegin',
    '<label style="display:flex;gap:8px;align-items:flex-start;font-size:12px;margin:10px 0;"><input id="ba-setuju" type="checkbox"> Pedagang sudah setuju data, foto, nomor, dan lokasinya ditampilkan di JajanDekat.</label>');
  kirim.disabled = true;
  baAdmin = true;
  document.getElementById('ba-whatsapp').placeholder = 'Nomor WhatsApp (boleh kosong kalau belum ada)';
  kirim.parentElement.previousElementSibling.insertAdjacentHTML('beforebegin',
    '<input id="ba-telp" type="tel" placeholder="Nomor telepon lain (opsional)" style="width:100%;box-sizing:border-box;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;margin:8px 0;">' +
    '<div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;">' +
    ['Makan di tempat', 'Bawa pulang', 'Antar', 'Parkir'].map(x => `<label><input type="checkbox" class="ba-layanan" value="${x}"> ${x}</label>`).join('') + '</div>');
  document.getElementById('ba-setuju').onchange = (e) => { kirim.disabled = !e.target.checked; };
};

window.__openAddVendorModal = function () {
  baAdmin = false;
  baName = ''; baWhatsapp = ''; baCategoryKey = null; baLat = null; baLng = null; baLocationNote = ''; baPhotoFile = null; baBusy = false; baMenu = [{ name: '', price: '' }]; baHari = [];
  document.getElementById('addvendor-modal-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'addvendor-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;max-height:88vh;overflow-y:auto;border-radius:20px 20px 0 0;padding:20px;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:4px;">➕ Tambahkan Toko</div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:14px;">Nemu pedagang/toko yang belum ada di JajanDekat? Daftarkan di sini. Toko ini akan tampil dengan status <b>"Belum diklaim"</b> sampai pemiliknya konfirmasi lewat WhatsApp ke admin.</div>

      <div id="ba-quota"></div>
      <input id="ba-name" type="text" value="" oninput="window.__baUpdate('name', this.value)" placeholder="Nama toko, misal: Bakso Pak Slamet" style="width:100%;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:11px;color:var(--text);font-family:inherit;font-size:13px;margin-bottom:10px;box-sizing:border-box;" />

      <div style="font-size:11.5px;font-weight:700;margin-bottom:6px;">Jenis dagangan</div>
      <div id="ba-cat-row" style="display:flex;gap:8px;overflow-x:auto;padding-bottom:8px;margin-bottom:6px;">
        ${FOOD_MAIN.map(m => `<button type="button" class="map-chip" data-k="${m.k}" onclick="window.__baSelectCategory('${m.k}')">${m.e} ${m.short || m.label}</button>`).join('')}
      </div>

      <input id="ba-whatsapp" type="tel" value="" oninput="window.__baUpdate('whatsapp', this.value)" placeholder="Nomor WhatsApp toko (contoh: 6281234567890)" style="width:100%;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:11px;color:var(--text);font-family:inherit;font-size:13px;margin-bottom:6px;box-sizing:border-box;" />
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;">Nggak yakin nomornya? Isi saja nomor WhatsApp kamu sendiri sementara — pemilik toko bisa menggantinya lewat menu Edit Profil setelah klaim disetujui.</div>

      <style>
        #ba-pin-svg{position:absolute;left:-18px;top:-46px;transition:transform .18s ease;filter:drop-shadow(0 3px 3px rgba(0,0,0,.35));}
        #ba-pin-shadow{position:absolute;left:-7px;top:-3px;width:14px;height:6px;border-radius:50%;background:rgba(0,0,0,.28);transition:transform .18s ease,opacity .18s;}
        #ba-pin.lift #ba-pin-svg{transform:translateY(-12px);}
        #ba-pin.lift #ba-pin-shadow{transform:scale(.6);opacity:.6;}
        @media (prefers-reduced-motion:reduce){#ba-pin-svg,#ba-pin-shadow{transition:none;}}
      </style>
      <div style="font-size:11.5px;font-weight:700;margin-bottom:2px;">Lokasi toko</div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:8px;">Geser peta sampai pin tepat di lokasi toko/lapaknya. Cubit atau tekan + / − untuk memperbesar.</div>
      <input id="jd-link-ba" type="text" aria-label="Link lokasi atau koordinat" placeholder="Atau tempel link lokasi / koordinat" oninput="window.__jdLink('ba', this.value)" style="width:100%;box-sizing:border-box;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;margin:8px 0 4px;"><div id="jd-link-info-ba" role="status" style="font-size:11px;color:var(--text-faint);margin-bottom:8px;"></div>
      <div id="ba-map-wrap" style="position:relative;isolation:isolate;height:240px;border-radius:12px;overflow:hidden;border:1px solid var(--stroke);margin-bottom:6px;">
        <div id="ba-map" style="position:absolute;inset:0;"></div>
        <div id="ba-pin" aria-hidden="true" style="position:absolute;left:50%;top:50%;width:0;height:0;z-index:500;pointer-events:none;">
          <div id="ba-pin-shadow"></div>
          <svg id="ba-pin-svg" width="36" height="46" viewBox="0 0 36 46"><path d="M18 45C18 45 3 28 3 17a15 15 0 1 1 30 0c0 11-15 28-15 28z" style="fill:var(--brand,#FF6B35);stroke:#fff;stroke-width:2;"/><circle cx="18" cy="17" r="6" fill="#fff"/></svg>
        </div>
        <button type="button" id="ba-loc-btn" aria-label="Pakai lokasi saya" onclick="window.__baCaptureLocation()" style="position:absolute;right:8px;bottom:8px;z-index:600;width:40px;height:40px;border-radius:50%;border:none;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,.3);font-size:19px;cursor:pointer;">🎯</button>
      </div>
      <div id="ba-loc-status" style="font-size:11px;color:var(--text-faint);margin-bottom:10px;min-height:14px;">Mencari lokasimu… atau geser peta ke lokasi toko.</div>


      <input id="ba-note" type="text" value="" oninput="window.__baUpdate('note', this.value)" placeholder="Catatan lokasi (opsional), misal: sebelah warung Bu Siti" style="width:100%;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:11px;color:var(--text);font-family:inherit;font-size:13px;margin-bottom:10px;box-sizing:border-box;" />

      <section class="bh-card">
        <div class="bh-head"><div class="bh-ico">🕒</div><div><div class="bh-title">Jam operasional</div><div class="bh-help">Opsional. Isi kalau kamu tahu. Pemilik toko bisa memperbaikinya nanti.</div></div></div>
        <div class="bh-sub">Hari buka</div>
        <div class="bh-days" id="ba-hari-row" role="group" aria-label="Hari buka">
          ${HARI_URUTAN.map(d => `<button type="button" class="bh-day" data-d="${d}" aria-pressed="false" onclick="window.__baToggleHari(${d})">${HARI_SINGKAT[d]}</button>`).join('')}
        </div>
        <div class="bh-sub">Preset cepat</div>
        <div class="bh-presets" id="ba-presets">
          <button type="button" class="bh-preset" data-k="sen-jum" onclick="window.__baPreset('sen-jum')">Sen–Jum</button>
          <button type="button" class="bh-preset" data-k="sen-sab" onclick="window.__baPreset('sen-sab')">Sen–Sab</button>
          <button type="button" class="bh-preset" data-k="semua" onclick="window.__baPreset('semua')">Setiap hari</button>
        </div>
        <label class="bh-sw">
          <span><b>Buka 24 jam</b><small>Tanpa jam tutup</small></span>
          <input id="ba-buka24" type="checkbox" role="switch" onchange="window.__baToggle24(this.checked)" />
        </label>
        <div class="bh-times" id="ba-jam-wrap">
          <div><label for="ba-jam-buka">Jam buka</label><input id="ba-jam-buka" type="time" /></div>
          <div><label for="ba-jam-tutup">Jam tutup</label><input id="ba-jam-tutup" type="time" /></div>
        </div>
        <label class="bh-sw">
          <span><b>Tutup saat tanggal merah</b><small>Libur nasional saja</small></span>
          <input id="ba-libur" type="checkbox" role="switch" />
        </label>
      </section>

      <section class="bh-card">
        <div class="bh-head"><div class="bh-ico">🍴</div><div><div class="bh-title">Menu unggulan</div><div class="bh-help">Opsional. Tambahkan maksimal 10 menu yang paling dicari pelanggan.</div></div></div>
        <div id="ba-menu-list"></div>
        <button type="button" id="ba-menu-add" class="bh-add" onclick="window.__baMenuAdd()">+ Tambah menu</button>
      </section>

      <div style="font-size:11.5px;font-weight:700;margin-bottom:6px;">Foto toko (opsional)</div>
      <input type="file" id="ba-photo-input" accept="image/*" style="display:none;" onchange="window.__baPhotoPick(this)" />
      <div id="ba-photo-preview-wrap" style="margin-bottom:10px;">
        <button type="button" id="ba-photo-btn" onclick="window.__openPhotoChooser('ba-photo-input')" style="width:100%;padding:11px;border-radius:10px;border:1px dashed var(--stroke);background:transparent;color:var(--brand);font-weight:700;font-size:12.5px;">📷 Pilih Foto Toko</button>
      </div>

      <div id="ba-error" style="color:#f87171;font-size:11.5px;min-height:14px;margin-bottom:8px;"></div>
      <div style="display:flex;gap:8px;">
        <button type="button" onclick="document.getElementById('addvendor-modal-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button type="button" id="ba-submit-btn" onclick="window.__submitAddVendor()" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">Tambahkan Toko</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  baRenderMenu();
  baInitMap();
  baLoadQuota();
};

window.__baUpdate = function (field, value) {
  if (field === 'name') baName = value;
  if (field === 'whatsapp') baWhatsapp = value;
  if (field === 'note') baLocationNote = value;
};

function baRenderMenu() {
  const list = document.getElementById('ba-menu-list');
  if (!list) return;
  list.innerHTML = baMenu.map((m, i) => `
    <div class="bh-menu">
      <div class="bh-num">${i + 1}</div>
      <div class="bh-mf"><label>Nama menu</label><input type="text" maxlength="80" value="${escapeHtml(m.name)}" placeholder="Contoh: Mie ayam" oninput="window.__baMenuSet(${i}, 'name', this.value)" /></div>
      <div class="bh-mf"><label>Harga</label><input type="text" inputmode="numeric" value="${m.price ? 'Rp ' + baFmtRp(m.price) : ''}" placeholder="Rp 12.000" oninput="window.__baMenuPrice(${i}, this)" /></div>
      <button type="button" class="bh-del" aria-label="Hapus menu ${i + 1}" onclick="window.__baMenuRemove(${i})">Hapus</button>
    </div>`).join('');
  const add = document.getElementById('ba-menu-add');
  if (add) add.style.display = baMenu.length >= 10 ? 'none' : '';
}
window.__baMenuAdd = function () { if (baMenu.length < 10) { baMenu.push({ name: '', price: '' }); baRenderMenu(); } };
window.__baMenuRemove = function (i) { baMenu.splice(i, 1); if (!baMenu.length) baMenu.push({ name: '', price: '' }); baRenderMenu(); };
window.__baMenuSet = function (i, field, value) { if (baMenu[i]) baMenu[i][field] = value; };
window.__baToggle24 = function (checked) {
  const wrap = document.getElementById('ba-jam-wrap');
  if (wrap) wrap.style.display = checked ? 'none' : '';
};
function baCollectDetails() {
  const buka24 = !!document.getElementById('ba-buka24')?.checked;
  const jb = document.getElementById('ba-jam-buka')?.value || '';
  const jt = document.getElementById('ba-jam-tutup')?.value || '';
  const libur = !!document.getElementById('ba-libur')?.checked;
  const hari = baHari.slice();
  if (!buka24 && ((jb && !jt) || (!jb && jt))) return { error: 'Isi jam buka dan jam tutup keduanya, atau kosongkan dua-duanya.' };
  const products = baMenu.map(m => ({ name: String(m.name || '').trim(), price: String(m.price || '').trim() })).filter(m => m.name);
  for (const m of products) {
    if (m.price && !/^\d{1,8}$/.test(m.price)) return { error: `Harga "${m.name}" tidak valid. Isi angka saja, misal 15000.` };
  }
  const hasSchedule = buka24 || !!(jb && jt);
  if (hasSchedule && !hari.length) return { error: 'Pilih hari buka dulu, atau kosongkan jam bukanya.' };
  if (!hasSchedule && hari.length) return { error: 'Isi jam buka dan jam tutup (atau aktifkan Buka 24 jam), atau kosongkan hari buka.' };
  return { hasAny: hasSchedule || products.length > 0, buka24, jamBuka: hasSchedule && !buka24 ? jb : null, jamTutup: hasSchedule && !buka24 ? jt : null, hari: hasSchedule ? hari : null, libur, products };
}
async function baSaveDetails(vendorId, deviceIdVal, det) {
  const { error } = await sb.rpc('set_unclaimed_vendor_details', {
    p_vendor_id: vendorId, p_device_id: deviceIdVal,
    p_buka_24jam: det.buka24, p_jam_buka: det.jamBuka, p_jam_tutup: det.jamTutup,
    p_hari_buka: det.hari, p_tutup_libur_nasional: det.libur, p_products: det.products,
  });
  if (error) throw error;
}

window.__baSelectCategory = function (k) {
  baCategoryKey = baCategoryKey === k ? null : k;
  document.querySelectorAll('#ba-cat-row .map-chip').forEach(b => b.classList.toggle('active', b.dataset.k === baCategoryKey));
};

window.__baPhotoPick = function (input) {
  const file = input.files && input.files[0];
  if (!file) return;
  baPhotoFile = file;
  const wrap = document.getElementById('ba-photo-preview-wrap');
  if (!wrap) return;
  const url = URL.createObjectURL(file);
  wrap.innerHTML = `
    <div style="position:relative;width:100%;">
      <img src="${url}" style="width:100%;max-height:160px;object-fit:cover;border-radius:10px;display:block;" />
      <button type="button" onclick="window.__baRemovePhoto()" style="position:absolute;top:6px;right:6px;width:26px;height:26px;border-radius:50%;border:none;background:rgba(0,0,0,.6);color:#fff;font-weight:700;">✕</button>
    </div>
  `;
};

window.__baRemovePhoto = function () {
  baPhotoFile = null;
  const input = document.getElementById('ba-photo-input');
  if (input) input.value = '';
  const wrap = document.getElementById('ba-photo-preview-wrap');
  if (wrap) wrap.innerHTML = `<button type="button" id="ba-photo-btn" onclick="window.__openPhotoChooser('ba-photo-input')" style="width:100%;padding:11px;border-radius:10px;border:1px dashed var(--stroke);background:transparent;color:var(--brand);font-weight:700;font-size:12.5px;">📷 Pilih Foto Toko</button>`;
};

let baMap = null;
let baGeoTimer = null;
let baTouched = false; // pin baru dianggap dipilih setelah peta digeser/di-zoom pembeli atau GPS berhasil

function baSetStatus(t) { const el = document.getElementById('ba-loc-status'); if (el) el.textContent = t; }

// Alamat perkiraan dari titik pin (layanan gratis OpenStreetMap); gagal = tampilkan koordinat saja.
function baReverse(lat, lng) {
  clearTimeout(baGeoTimer);
  baSetStatus('📍 Lokasi dipilih…');
  baGeoTimer = setTimeout(async () => {
    try {
      const res = await withTimeout(fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`), 8000, 'timeout');
      const j = await res.json();
      const a = j.address || {};
      const parts = [a.road || a.pedestrian || a.neighbourhood, a.suburb || a.village || a.city_district, a.city || a.county || a.town].filter(Boolean);
      if (baLat === lat && baLng === lng) baSetStatus('📍 ' + (parts.length ? parts.join(', ') : `${lat.toFixed(5)}, ${lng.toFixed(5)}`));
    } catch (_) {
      if (baLat === lat && baLng === lng) baSetStatus(`📍 ${lat.toFixed(5)}, ${lng.toFixed(5)}`);
    }
  }, 700);
}

function baInitMap() {
  if (baMap) { try { baMap.remove(); } catch (_) {} baMap = null; }
  const el = document.getElementById('ba-map');
  if (!el) return;
  if (typeof L === 'undefined') { baSetStatus('Peta belum termuat. Periksa sinyal lalu buka lagi form ini.'); return; }
  const hasBuyer = typeof buyerLoc !== 'undefined' && buyerLoc && buyerLoc.lat != null;
  const center = hasBuyer ? [buyerLoc.lat, buyerLoc.lng] : (typeof DEFAULT_MAP_CENTER !== 'undefined' ? DEFAULT_MAP_CENTER : [-2.5, 118]);
  const zoom = hasBuyer ? 17 : (typeof DEFAULT_MAP_ZOOM !== 'undefined' ? DEFAULT_MAP_ZOOM : 14);
  baTouched = hasBuyer;
  jdInjectMapCss();
  baMap = L.map(el, { zoomControl: false, maxZoom: 19 }).setView(center, zoom);
  L.control.zoom({ position: 'topright' }).addTo(baMap);
  jdAddBaseLayer(baMap);
  setTimeout(() => { if (baMap) baMap.invalidateSize({ pan: false }); }, 60);
  const pin = document.getElementById('ba-pin');
  baMap.on('dragstart zoomstart', () => { baTouched = true; });
  baMap.on('movestart', () => pin && pin.classList.add('lift'));
  baMap.on('moveend', () => {
    pin && pin.classList.remove('lift');
    if (!baTouched) return;
    const c = baMap.getCenter();
    baLat = c.lat; baLng = c.lng;
    baReverse(baLat, baLng);
  });
  if (hasBuyer) { baLat = buyerLoc.lat; baLng = buyerLoc.lng; baReverse(baLat, baLng); }
  else window.__baCaptureLocation(true);
}

window.__baCaptureLocation = function (silent) {
  if (!navigator.geolocation) { baSetStatus('Browser ini tidak mendukung lokasi. Geser peta ke lokasi toko.'); return; }
  if (!silent) baSetStatus('Mengambil lokasi…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      if (!baMap) return;
      baTouched = true;
      baMap.setView([pos.coords.latitude, pos.coords.longitude], 17); // moveend akan mengisi baLat/baLng
    },
    () => baSetStatus(silent ? 'Geser peta ke lokasi toko sampai pin tepat.' : 'Gagal mengambil lokasi. Izinkan akses lokasi, atau geser peta ke lokasi toko.'),
    { enableHighAccuracy: true, timeout: 10000 }
  );
};

window.__submitAddVendor = async function () {
  const errEl = document.getElementById('ba-error');
  const name = (document.getElementById('ba-name')?.value ?? baName).trim();
  const whatsapp = normalizeWhatsapp((document.getElementById('ba-whatsapp')?.value ?? baWhatsapp).trim());
  let note = (document.getElementById('ba-note')?.value ?? baLocationNote).trim();
  const telp = (document.getElementById('ba-telp')?.value || '').trim();
  const layanan = [...document.querySelectorAll('.ba-layanan:checked')].map(c => c.value).join(', ');
  note = [note, telp && 'Telp: ' + telp, layanan && 'Layanan: ' + layanan].filter(Boolean).join(' · ');
  const cat = FOOD_MAIN.find(m => m.k === baCategoryKey);

  if (!name || name.length < 2) { errEl.textContent = 'Nama toko wajib diisi.'; return; }
  if (!cat) { errEl.textContent = 'Pilih jenis dagangan dulu.'; return; }
  if ((!whatsapp && !baAdmin) || (whatsapp && whatsapp.length < 8)) { errEl.textContent = 'Nomor WhatsApp wajib diisi.'; return; }
  if (baLat == null || baLng == null) { errEl.textContent = 'Tentukan lokasi dulu — geser peta sampai pin tepat di lokasi toko.'; return; }

  const dupe = vendors.find(v => whatsapp && v.whatsapp === whatsapp && !v.cabang_dari);
  if (dupe) { errEl.textContent = `Nomor ini sudah terdaftar sebagai "${dupe.name}".`; return; }
  const det = baCollectDetails();
  if (det.error) { errEl.textContent = det.error; return; }

  if (baBusy) return;
  baBusy = true;
  errEl.textContent = 'Menyimpan...';
  const btn = document.getElementById('ba-submit-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Menyimpan…'; }
  try {
    const { data: rows, error } = await sb.rpc('register_vendor_unclaimed', {
      p_name: name, p_category: cat.label, p_categories: [cat.label], p_emoji: cat.e,
      p_whatsapp: whatsapp || null, p_fixed_lat: baLat, p_fixed_lng: baLng,
      p_location_note: note || null, p_device_id: deviceId,
    });
    if (error) throw error;
    const newId = rows && rows[0] && rows[0].id;
    if (!newId) throw new Error('Gagal membaca data toko baru.');

    // Ambil ulang baris lengkap (kolom sama seperti loadVendors) supaya field lain
    // (rating, is_premium, dst) konsisten dengan default kolomnya, bukan cuma yang dikembalikan RPC.
    const { data: fullRow } = await sb.from('vendors').select('id,name,slug,category,categories,custom_tags,emoji,mode_icon,whatsapp,show_whatsapp,active,active_until,lat,lng,photo_url,is_premium,premium_until,promo_until,promo_text,reminder_time,created_at,region,region_id,wilayah_kode,wilayah_label,rating_avg,rating_count,verification_status,fixed_lat,fixed_lng,schedule_text,location_note,default_open,jam_buka,jam_tutup,buka_24jam,hari_buka,tutup_libur_nasional,claim_status,cabang_dari').eq('id', newId).single();

    vendors.push(fullRow || rows[0]);

    if (det.hasAny) {
      try {
        await baSaveDetails(newId, deviceId, det);
        vendors = (await fetchVendors()).map(normalizeExpiry);
      } catch (detErr) {
        console.error('Gagal simpan jam buka/menu:', detErr);
        showToast('Toko tersimpan, tapi jam buka/menu belum masuk. Pemilik bisa melengkapinya nanti.');
      }
    }

    if (baPhotoFile) {
      try {
        const photoUrl = await uploadVendorPhoto(newId, baPhotoFile);
        await sb.rpc('set_unclaimed_vendor_photo', { p_vendor_id: newId, p_photo_url: photoUrl });
        const pushed = vendors.find(x => x.id === newId);
        if (pushed) pushed.photo_url = photoUrl;
      } catch (photoErr) {
        // Toko tetap berhasil ditambahkan meski foto gagal — jangan gagalkan seluruh proses karena ini.
        console.error('Gagal upload foto toko:', photoErr);
      }
    }

    document.getElementById('addvendor-modal-overlay')?.remove();
    showToast('Toko berhasil ditambahkan! Menunggu konfirmasi pemilik. 🙏');
    if (bottomView === 'cari') renderCariView();
    window.__openVendorSheet(newId);
  } catch (e) {
    if (isLikelyNetworkError(e)) {
      try {
        const photoBlob = baPhotoFile ? await compressImage(baPhotoFile) : null;
        await offlineQueueAdd({
          localId: (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`),
          name, category: cat.label, categories: [cat.label], emoji: cat.e,
          whatsapp, lat: baLat, lng: baLng, locationNote: note || null,
          photoBlob, deviceId, savedAt: Date.now(), details: det.hasAny ? det : null,
        });
        document.getElementById('addvendor-modal-overlay')?.remove();
        showToast('Nggak ada sinyal — toko disimpan dulu di HP, otomatis terkirim begitu ada sinyal. 📦');
        updateOfflineQueueBanner();
      } catch (queueErr) {
        errEl.textContent = 'Gagal menyimpan offline: ' + (queueErr && queueErr.message ? queueErr.message : 'terjadi kesalahan.');
      }
      baBusy = false;
      const b0 = document.getElementById('ba-submit-btn');
      if (b0) { b0.disabled = false; b0.textContent = 'Tambahkan Toko'; }
      return;
    }
    const friendly = e && e.message && e.message.includes('vendors_whatsapp_unique')
      ? 'Nomor WhatsApp ini sudah terdaftar untuk toko lain.'
      : 'Gagal menyimpan: ' + (e && e.message ? e.message : 'terjadi kesalahan tidak diketahui');
    errEl.textContent = friendly;
  } finally {
    baBusy = false;
    const b = document.getElementById('ba-submit-btn');
    if (b) { b.disabled = false; b.textContent = 'Tambahkan Toko'; }
  }
};

// ---------- KLAIM TOKO OLEH PEMILIK ASLI (untuk toko berstatus unclaimed) ----------
let cvWhatsapp = '';
let cvNote = '';
let cvBusy = false;

window.__openClaimVendorModal = function (vendorId) {
  const v = vendors.find(x => x.id === vendorId);
  if (!v) return;
  cvWhatsapp = ''; cvNote = ''; cvBusy = false;
  document.getElementById('claimvendor-modal-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'claimvendor-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;max-height:88vh;overflow-y:auto;border-radius:20px 20px 0 0;padding:20px;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:4px;">🙋 Klaim "${escapeHtml(v.name)}"</div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:14px;">Toko ini didaftarkan pembeli lain dan belum ada pemiliknya. Kalau ini toko/dagangan kamu, isi nomor WhatsApp aktif untuk verifikasi. Admin akan mengecek dan menghubungi lewat WhatsApp itu dalam 1-2 hari.</div>

      <input id="cv-whatsapp" type="tel" value="" oninput="window.__cvUpdate('whatsapp', this.value)" placeholder="Nomor WhatsApp kamu (contoh: 6281234567890)" style="width:100%;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:11px;color:var(--text);font-family:inherit;font-size:13px;margin-bottom:10px;box-sizing:border-box;" />

      <textarea id="cv-note" rows="2" oninput="window.__cvUpdate('note', this.value)" placeholder="Catatan tambahan (opsional), misal: nama pemilik, ciri toko, dll" style="width:100%;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:11px;color:var(--text);font-family:inherit;font-size:13px;margin-bottom:10px;box-sizing:border-box;resize:vertical;"></textarea>

      <div id="cv-error" style="color:#f87171;font-size:11.5px;min-height:14px;margin-bottom:8px;"></div>
      <div style="display:flex;gap:8px;">
        <button type="button" onclick="document.getElementById('claimvendor-modal-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button type="button" id="cv-submit-btn" onclick="window.__submitClaimVendor('${vendorId}')" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">Kirim Klaim</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
};

window.__cvUpdate = function (field, value) {
  if (field === 'whatsapp') cvWhatsapp = value;
  if (field === 'note') cvNote = value;
};

window.__submitClaimVendor = async function (vendorId) {
  const errEl = document.getElementById('cv-error');
  const whatsapp = normalizeWhatsapp((document.getElementById('cv-whatsapp')?.value ?? cvWhatsapp).trim());
  const note = (document.getElementById('cv-note')?.value ?? cvNote).trim();

  if (!whatsapp || whatsapp.length < 8) { errEl.textContent = 'Nomor WhatsApp wajib diisi.'; return; }
  if (cvBusy) return;
  cvBusy = true;
  errEl.textContent = 'Mengirim...';
  const btn = document.getElementById('cv-submit-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Mengirim…'; }
  try {
    const { error } = await sb.rpc('submit_vendor_claim', {
      p_vendor_id: vendorId, p_device_id: deviceId, p_whatsapp: whatsapp, p_note: note || null,
    });
    if (error) throw error;
    document.getElementById('claimvendor-modal-overlay')?.remove();
    window.__closeVendorSheet();
    showToast('Klaim terkirim! Admin akan menghubungi WhatsApp kamu dalam 1-2 hari. 🙏');
  } catch (e) {
    errEl.textContent = 'Gagal mengirim klaim: ' + (e && e.message ? e.message : 'terjadi kesalahan tidak diketahui');
  } finally {
    cvBusy = false;
    const b = document.getElementById('cv-submit-btn');
    if (b) { b.disabled = false; b.textContent = 'Kirim Klaim'; }
  }
};

// ---------- GAYA PETA JAJANDEKAT ----------
// Leaflet + MapLibre GL (vektor) + OpenFreeMap: gratis, tanpa API key. Warna diganti lewat JD_MAP_COLORS.
// Kalau MapLibre/WebGL tidak tersedia atau gagal dimuat, otomatis kembali ke tile OSM biasa.
const JD_MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const JD_MAP_COLORS = {
  bg: '#F6F3EE', water: '#CDE7F4', park: '#DCEFD3', building: '#ECE7DE',
  road: '#FFFFFF', roadCasing: '#E6E0D6', major: '#FFE9C2', majorCasing: '#F3CB8E',
  label: '#566070', labelHalo: '#FFFFFF',
};
let jdMapStylePromise = null;

function jdRecolorStyle(style) {
  const C = JD_MAP_COLORS;
  const set = (l, prop, val) => { l.paint = l.paint || {}; l.paint[prop] = val; };
  (style.layers || []).forEach((l) => {
    const sl = l['source-layer'] || '';
    const id = l.id || '';
    if (l.type === 'background') set(l, 'background-color', C.bg);
    else if (l.type === 'fill') {
      if (sl === 'water') set(l, 'fill-color', C.water);
      else if (sl === 'park' || sl === 'landcover' || /park|wood|grass|forest|green/i.test(id)) set(l, 'fill-color', C.park);
      else if (sl === 'building') set(l, 'fill-color', C.building);
    } else if (l.type === 'line') {
      if (sl === 'waterway') set(l, 'line-color', C.water);
      else if (sl === 'transportation' && !/rail|ferry|aerial|transit|path|pedestrian/i.test(id)) {
        const casing = /casing/i.test(id);
        const major = /motorway|trunk|primary|secondary/i.test(id);
        set(l, 'line-color', casing ? (major ? C.majorCasing : C.roadCasing) : (major ? C.major : C.road));
      }
    } else if (l.type === 'symbol') {
      set(l, 'text-color', C.label);
      set(l, 'text-halo-color', C.labelHalo);
    }
  });
  return style;
}

function jdLoadMapStyle() {
  if (!jdMapStylePromise) {
    jdMapStylePromise = withTimeout(fetch(JD_MAP_STYLE_URL), 8000, 'timeout')
      .then((r) => { if (!r.ok) throw new Error('style ' + r.status); return r.json(); })
      .then(jdRecolorStyle)
      .catch((e) => { jdMapStylePromise = null; throw e; });
  }
  return jdMapStylePromise;
}

// Pasang peta dasar ke map Leaflet: vektor bergaya JajanDekat, atau tile OSM sebagai cadangan.
function jdAddBaseLayer(mapObj) {
  const fallback = () => {
    if (!mapObj._container || !mapObj._container.isConnected) return;
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap contributors', maxZoom: 19 }).addTo(mapObj);
  };
  if (typeof L === 'undefined') return;
  if (typeof L.maplibreGL !== 'function' || !('WebGLRenderingContext' in window)) { fallback(); return; }
  jdLoadMapStyle().then((style) => {
    if (!mapObj._container || !mapObj._container.isConnected) return;
    L.maplibreGL({
      style: JSON.parse(JSON.stringify(style)),
      attribution: '&copy; <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> &copy; OpenMapTiles, data <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    }).addTo(mapObj);
  }).catch(fallback);
}

// Pin pedagang ala aplikasi ojol: lingkaran foto/emoji + ujung runcing. Hijau = sedang jualan, emas = unggulan.
function jdInjectMapCss() {
  if (document.getElementById('jd-map-css')) return;
  const st = document.createElement('style');
  st.id = 'jd-map-css';
  st.textContent = `
    body[data-jd-tab="peta"] #install-widget{display:none!important}
    .jd-route-card{position:absolute;left:10px;right:10px;max-width:420px;margin:0 auto;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:1100;background:#fff;border-radius:18px;padding:12px 14px;box-shadow:0 6px 20px rgba(0,0,0,.25);font-family:'Poppins',sans-serif}
    .jd-route-card .rc-top{display:flex;align-items:center;gap:8px}
    .jd-route-card .rc-name{flex:1;min-width:0;font:700 14px 'Poppins',sans-serif;color:#111827;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .jd-route-card .rc-x{flex:0 0 auto;width:28px;height:28px;border:none;border-radius:50%;background:#F3F4F6;color:#6B7280;font-size:14px;cursor:pointer}
    .jd-route-card .rc-info{font:500 12.5px 'Poppins',sans-serif;color:#4B5563;margin:4px 0 10px}
    .jd-route-card .rc-actions{display:flex;gap:8px}
    .jd-route-card .rc-btn{flex:1;display:flex;align-items:center;justify-content:center;text-align:center;text-decoration:none;border:none;border-radius:12px;padding:10px 8px;font:700 13px 'Poppins',sans-serif;cursor:pointer;background:#F3F4F6;color:#374151}
    .jd-route-card .rc-btn.primary{background:#FF6B4A;color:#fff}
    .jd-route-card .rc-btn.big{padding:13px 8px;font-size:14px}
    .jd-route-card .rc-actions.col{flex-direction:column}
    .jd-route-card .rc-actions.col .rc-actions{display:flex;gap:8px}
    .jd-pt-map:not(.full) .jd-route-card{display:none}
    .jd-pt-map.has-route .jd-pt-youare{display:none!important}
    .jd-pin{display:block;filter:drop-shadow(0 3px 4px rgba(0,0,0,.28));cursor:pointer;transition:transform .15s}
    .jd-pin:active{transform:scale(.92)}
    .jd-cluster{width:38px;height:38px;border-radius:50%;background:#FF6B4A;color:#fff;border:3px solid #fff;box-shadow:0 3px 8px rgba(0,0,0,.28);display:flex;align-items:center;justify-content:center;font:700 13px 'Poppins',sans-serif;box-sizing:border-box}
    .jd-me-wrap{position:relative;width:64px;height:64px}
    .jd-me-halo{position:absolute;inset:0;border-radius:50%;background:rgba(37,99,235,.15);border:1px solid rgba(37,99,235,.28)}
    .jd-me{position:absolute;left:50%;top:50%;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:50%;background:#2563EB;border:3px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.35);box-sizing:border-box}
    .leaflet-container{font-family:'Poppins',sans-serif;background:#F6F3EE}
    .leaflet-control-attribution{font-size:11px;background:rgba(255,255,255,.75)!important;border-radius:8px 0 0 0}

    .jd-pt-search{display:flex;align-items:center;gap:10px;background:#fff;border-radius:16px;padding:0 8px 0 14px;height:48px;box-shadow:0 2px 10px rgba(0,0,0,.08);border:1px solid rgba(0,0,0,.05);color:#6B7280}
    .jd-pt-search input{flex:1;min-width:0;border:none;outline:none;background:transparent;font:500 14px 'Poppins',sans-serif;color:#111827}
    .jd-pt-filter{width:34px;height:34px;border-radius:10px;border:none;background:transparent;color:#4B5563;display:flex;align-items:center;justify-content:center;cursor:pointer;flex:0 0 auto}
    .jd-pt-filter.on{background:#FFEDE7;color:#FF6B4A}
    .jd-pt-chips{display:flex;flex-wrap:wrap;gap:8px;padding:12px 2px 8px;margin:0 -2px}
    .jd-pt-chips::-webkit-scrollbar{display:none}
    .jd-pt-chips button{flex:0 0 auto;display:flex;align-items:center;gap:7px;border:none;background:#fff;color:#374151;font:600 12.5px 'Poppins',sans-serif;padding:9px 14px;border-radius:999px;box-shadow:0 2px 8px rgba(0,0,0,.08);cursor:pointer;white-space:nowrap}
    .jd-pt-chips button svg{color:#FF6B4A;flex:0 0 auto}
    .jd-pt-chips button.active{background:#FF6B4A;color:#fff}
    .jd-pt-chips button.active svg{color:#fff}

    .jd-pt-map{position:relative;height:200px;margin:6px 0 4px;border-radius:18px;overflow:hidden;background:#F6F3EE;border:1px solid rgba(0,0,0,.06);box-shadow:0 2px 10px rgba(0,0,0,.08)}
    .jd-pt-map #map{position:absolute!important;inset:0!important;width:100%!important;height:100%!important;min-height:0!important;margin:0!important;border-radius:0!important}
    .jd-pt-btn{position:absolute;z-index:1000;width:40px;height:40px;border-radius:50%;border:none;background:#fff;color:#374151;box-shadow:0 2px 8px rgba(0,0,0,.2);display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
    .jd-pt-locate{top:10px;right:10px}
    .jd-pt-expand{top:58px;right:10px}
    .jd-pt-youare{position:absolute;left:10px;bottom:10px;z-index:1000;display:none;align-items:center;gap:6px;background:#fff;border-radius:999px;padding:6px 12px;font:600 12px 'Poppins',sans-serif;color:#1F2937;box-shadow:0 2px 8px rgba(0,0,0,.16)}
    .jd-pt-youare i{width:8px;height:8px;border-radius:50%;background:#22C55E;display:inline-block}
    .jd-map-empty{position:absolute;left:50%;top:12px;transform:translateX(-50%);z-index:1000;background:#fff;border-radius:12px;padding:8px 14px;font:600 12px 'Poppins',sans-serif;color:#6B7280;box-shadow:0 3px 10px rgba(0,0,0,.18);display:none;white-space:nowrap}
    .jd-pt-map.full{position:fixed;inset:0;z-index:3000;height:100vh;height:100dvh;margin:0;border-radius:0;border:none;box-shadow:none}
    .jd-pt-map.full .jd-pt-expand{top:calc(10px + env(safe-area-inset-top,0px));left:10px;right:auto}
    .jd-pt-map.full .jd-pt-locate{top:calc(10px + env(safe-area-inset-top,0px))}
    .jd-pt-map.full .jd-pt-youare{bottom:calc(28px + env(safe-area-inset-bottom,0px))}
    .jd-pt-all{border:none;background:none;color:var(--brand,#FF6B4A);font:700 13px 'Poppins',sans-serif;cursor:pointer;padding:4px 0}
  `;
  document.head.appendChild(st);
}

// Pin pedagang: tetes oranye + ikon toko. Abu-abu = tutup, emas = unggulan.
function jdPinHtml(v) {
  const c = hmIsOpen(v) ? (v.is_premium ? '#F5B301' : '#FF6B4A') : '#9CA3AF';
  return `<svg class="jd-pin" viewBox="0 0 36 46" width="34" height="43" aria-hidden="true"><path d="M18 1C9 1 2 8 2 16.7 2 28 15 42.5 17 44.6c.6.6 1.4.6 2 0C21 42.5 34 28 34 16.7 34 8 27 1 18 1Z" fill="${c}" stroke="#fff" stroke-width="2"/><g transform="translate(9.5 8.2)" fill="none" stroke="#fff" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="M2 7 3.4 2.5h10.2L15 7"/><path d="M2 7a2 2 0 0 0 4.2 0 2 2 0 0 0 4.3 0 2 2 0 0 0 4.5 0"/><path d="M3.5 9.8V15h10V9.8M7.5 15v-3h2v3"/></g></svg>`;
}

let jdCluster = null;
let jdMapRO = null;
// Pin yang berdekatan/di titik sama digabung jadi angka (klik untuk zoom atau sebar). Butuh leaflet.markercluster; tanpa itu pin tampil biasa.
function jdMarkerHost() {
  if (typeof L.markerClusterGroup !== 'function') return map;
  if (!jdCluster) {
    jdCluster = L.markerClusterGroup({
      showCoverageOnHover: false, maxClusterRadius: 36, spiderfyOnMaxZoom: true, disableClusteringAtZoom: 15,
      iconCreateFunction: (c) => L.divIcon({ html: `<div class="jd-cluster">${c.getChildCount()}</div>`, className: '', iconSize: [38, 38] }),
    });
    map.addLayer(jdCluster);
  }
  return jdCluster;
}

// ---------- JALUR TERBAIK KE PEDAGANG ----------
// Jalur dihitung di Supabase Edge Function "route" (OpenRouteService jalan kaki + cache + penghitung kuota harian).
// Kalau jalur tidak tersedia (kuota habis, fitur dimatikan, terlalu jauh, lokasi mati, atau gagal), kartu rute
// menampilkan satu tombol besar ke Google Maps. Tidak ada garis lurus pengganti.
const JD_ROUTE_FN = String(SUPABASE_URL).replace(/\/+$/, '') + '/functions/v1/route';
const JD_ROUTE_MAX_KM = 15;
let jdRouteLayer = null;
let jdRoute = null; // { vendorId, from, to }
let jdRouteSeq = 0;
let jdRouteBlockedUntil = 0; // server bilang penuh/mati -> jangan tanya lagi beberapa menit
const jdRouteCache = new Map();

function jdFmtDuration(sec) {
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return m + ' mnt';
  const h = Math.floor(m / 60), r = m % 60;
  return h + ' jam' + (r ? ' ' + r + ' mnt' : '');
}

function jdGetBuyerPosition() {
  return new Promise((resolve) => {
    if (buyerLoc) { resolve(buyerLoc); return; }
    if (!navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => { buyerLoc = { lat: pos.coords.latitude, lng: pos.coords.longitude }; resolve(buyerLoc); },
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
    );
  });
}

// Tautan Google Maps mode jalan kaki. Tanpa titik asal, Google Maps memakai lokasi pengguna sendiri.
function jdGmapsUrl(from, to) {
  return 'https://www.google.com/maps/dir/?api=1' +
    (from ? `&origin=${from.lat},${from.lng}` : '') +
    `&destination=${to.lat},${to.lng}&travelmode=walking`;
}

// Hasil: { status: 'ok', route: { coords:[[lat,lng],...], distance, duration } }
//     atau { status: 'quota' | 'off' | 'device' | 'noroute' | 'error' }
async function jdFetchBestRoute(from, to) {
  if (Date.now() < jdRouteBlockedUntil) return { status: 'quota' };
  const ck = `${from.lat.toFixed(3)},${from.lng.toFixed(3)}|${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;
  const hit = jdRouteCache.get(ck);
  if (hit && hit.exp > Date.now()) return { status: 'ok', route: hit.route };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const headers = { 'Content-Type': 'application/json', 'x-device-id': deviceId };
    if (typeof SUPABASE_ANON_KEY === 'string' && SUPABASE_ANON_KEY) {
      headers.apikey = SUPABASE_ANON_KEY;
      if (SUPABASE_ANON_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + SUPABASE_ANON_KEY;
    }
    const res = await fetch(JD_ROUTE_FN, { method: 'POST', headers, body: JSON.stringify({ from, to }), signal: ctrl.signal });
    const data = await res.json().catch(() => null);
    if (!data || !data.status) return { status: 'error' };
    if (data.status === 'ok' && data.route && Array.isArray(data.route.coords) && data.route.coords.length > 1) {
      jdRouteCache.set(ck, { route: data.route, exp: Date.now() + 10 * 60 * 1000 });
      return { status: 'ok', route: data.route };
    }
    if (data.status === 'quota' || data.status === 'off' || data.status === 'device') {
      jdRouteBlockedUntil = Date.now() + 5 * 60 * 1000;
    }
    return { status: data.status === 'ok' ? 'error' : data.status };
  } catch (e) {
    console.warn('Layanan jalur gagal:', e);
    return { status: 'error' };
  } finally { clearTimeout(timer); }
}

function jdRouteCardEl() {
  const wrap = document.getElementById('jd-pt-map');
  if (!wrap) return null;
  let el = document.getElementById('jd-route-card');
  if (el && el.parentNode !== wrap) { el.remove(); el = null; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'jd-route-card';
    el.className = 'jd-route-card';
    wrap.appendChild(el);
  }
  wrap.classList.add('has-route');
  return el;
}

const JD_ROUTE_REASON = {
  quota: 'Jalur di aplikasi sedang penuh. Rute lengkapnya tetap bisa dibuka di Google Maps.',
  off: 'Jalur di aplikasi sedang tidak aktif. Rute lengkapnya tetap bisa dibuka di Google Maps.',
  device: 'Terlalu banyak permintaan jalur dari perangkat ini. Buka rutenya di Google Maps.',
  noroute: 'Jalur jalan kaki ke titik ini belum terbaca di peta. Coba buka di Google Maps.',
  far: 'Pedagang ini cukup jauh dari posisimu. Buka rutenya di Google Maps.',
  noloc: 'Lokasimu belum terbaca. Izinkan akses lokasi, atau langsung buka Google Maps.',
  error: 'Jalur belum bisa dimuat. Coba lagi, atau buka rutenya di Google Maps.',
};

// st: { mode:'loading' } | { mode:'ok', dist, dur } | { mode:'fallback', reason, dist? }
function jdRenderRouteCard(v, st) {
  const el = jdRouteCardEl();
  if (!el) return;
  const from = jdRoute && jdRoute.from;
  const to = jdRoute && jdRoute.to;
  const gmaps = to ? jdGmapsUrl(from, to) : '';
  let info = '', actions = '';
  if (st.mode === 'loading') {
    info = 'Mencari jalur terbaik…';
  } else if (st.mode === 'ok') {
    info = `🚶 ${formatDistance(st.dist)} · ±${jdFmtDuration(st.dur)} jalan kaki`;
    actions = `<div class="rc-actions">
      <a class="rc-btn primary" href="${gmaps}" target="_blank" rel="noopener">Mulai navigasi</a>
      <button type="button" class="rc-btn" onclick="window.__jdRouteDetail('${v.id}')">Lihat detail</button>
    </div>`;
  } else {
    info = escapeHtml(JD_ROUTE_REASON[st.reason] || JD_ROUTE_REASON.error);
    if (st.dist != null) info += `<br><span style="color:#9CA3AF">📍 ±${formatDistance(st.dist)} dari kamu (jarak lurus)</span>`;
    actions = `<div class="rc-actions col">
      <a class="rc-btn primary big" href="${gmaps}" target="_blank" rel="noopener">Buka rute di Google Maps</a>
      <div class="rc-actions">
        ${st.reason === 'error' || st.reason === 'noloc' ? `<button type="button" class="rc-btn" onclick="window.__jdRetryRoute('${v.id}')">Coba lagi</button>` : ''}
        <button type="button" class="rc-btn" onclick="window.__jdRouteDetail('${v.id}')">Lihat detail</button>
      </div>
    </div>`;
  }
  el.innerHTML = `
    <div class="rc-top"><div class="rc-name">${escapeHtml(v.name)}</div><button type="button" class="rc-x" aria-label="Tutup jalur" onclick="window.__jdClearRoute()">✕</button></div>
    <div class="rc-info">${info}</div>
    ${actions}`;
}

function jdClearRouteLayer() {
  if (jdRouteLayer && map) map.removeLayer(jdRouteLayer);
  jdRouteLayer = null;
}

function jdFitPoints(points) {
  if (!map || !points.length) return;
  map.invalidateSize({ pan: false });
  if (points.length === 1) { map.setView(points[0], 17); return; }
  map.fitBounds(L.latLngBounds(points), { paddingTopLeft: [40, 80], paddingBottomRight: [40, 220], maxZoom: 18 });
}

async function jdDrawRoute(v) {
  const p = vendorDisplayLatLng(v);
  if (!p || !map) return;
  const seq = ++jdRouteSeq;
  jdRoute = { vendorId: v.id, from: null, to: { lat: p.lat, lng: p.lng } };
  jdClearRouteLayer();
  jdRenderRouteCard(v, { mode: 'loading' });

  const from = await jdGetBuyerPosition();
  if (seq !== jdRouteSeq || !map) return;
  if (!from) {
    jdRenderRouteCard(v, { mode: 'fallback', reason: 'noloc' });
    jdFitPoints([[p.lat, p.lng]]);
    if (jdCluster && markers[v.id]) jdCluster.zoomToShowLayer(markers[v.id], () => {});
    return;
  }
  jdRoute.from = from;
  jdPlaceMe(from.lat, from.lng);
  const straight = haversineMeters(from.lat, from.lng, p.lat, p.lng);
  const fail = (reason) => {
    jdRenderRouteCard(v, { mode: 'fallback', reason, dist: straight });
    jdFitPoints([[from.lat, from.lng], [p.lat, p.lng]]);
  };

  if (straight / 1000 > JD_ROUTE_MAX_KM) { fail('far'); return; }
  const r = await jdFetchBestRoute(from, jdRoute.to);
  if (seq !== jdRouteSeq || !map) return;
  if (r.status !== 'ok') { fail(r.status); return; }

  const latlngs = r.route.coords;
  jdRouteLayer = L.layerGroup().addTo(map);
  L.polyline(latlngs, { color: '#fff', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(jdRouteLayer);
  L.polyline(latlngs, { color: '#2563EB', weight: 5, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(jdRouteLayer);
  jdRenderRouteCard(v, { mode: 'ok', dist: r.route.distance, dur: r.route.duration });
  jdFitPoints(latlngs);
}

// Pembeli memilih pedagang di peta (pin atau kartu): buka peta layar penuh lalu gambar jalur terbaik.
window.__jdPickOnMap = function (id, noTrack) {
  const v = vendors.find(x => x.id === id);
  if (!v || !map || !vendorIsShowable(v)) { window.__openVendorSheet(id); return; }
  if (!jdMapFull) jdToggleMapFull(true);
  if (!noTrack) jdTrackVendor(id, 'route');
  setTimeout(() => jdDrawRoute(v), 60);
};

window.__vendorTap = function (id) {
  if (bottomView === 'peta' && map) window.__jdPickOnMap(id);
  else window.__openVendorSheet(id);
};

window.__jdRetryRoute = function (id) {
  const v = vendors.find(x => x.id === id);
  if (v) jdDrawRoute(v);
};

window.__jdClearRoute = function () {
  jdRouteSeq++; jdRoute = null; jdClearRouteLayer();
  const el = document.getElementById('jd-route-card'); if (el) el.remove();
  const wrap = document.getElementById('jd-pt-map'); if (wrap) wrap.classList.remove('has-route');
};

window.__jdRouteDetail = function (id) {
  if (jdMapFull) jdToggleMapFull(false);
  window.__openVendorSheet(id);
};

function renderMap() {
  const el = document.getElementById('map');
  if (!el) return;
  if (map && map.getContainer() !== el) { // tab Peta dirender ulang -> container lama sudah hilang
    try { map.remove(); } catch (_) {}
    map = null; markers = {}; jdMeMarker = null; jdCluster = null; jdMapFull = false; mapDidInitialFit = false;
    jdRouteLayer = null; jdRoute = null; jdRouteSeq++;
    if (jdMapRO) { jdMapRO.disconnect(); jdMapRO = null; }
  }
  if (!map) {
    jdInjectMapCss();
    map = L.map('map', { zoomControl: false, maxZoom: 19 }).setView(DEFAULT_MAP_CENTER, DEFAULT_MAP_ZOOM);
    jdAddBaseLayer(map);
    jdSetMapInteractive(false); // peta kecil hanya pratinjau: ketuk untuk membuka layar penuh
    map.on('click', () => { if (!jdMapFull) jdToggleMapFull(true); });
    if (typeof ResizeObserver === 'function') { jdMapRO = new ResizeObserver(() => { if (map) map.invalidateSize({ pan: false }); }); jdMapRO.observe(el); }
    [80, 400, 1200].forEach(ms => setTimeout(() => { if (map && map.getContainer() === el) map.invalidateSize({ pan: false }); }, ms));
  } else {
    map.invalidateSize();
  }
  if (jdCluster) jdCluster.clearLayers(); else Object.values(markers).forEach(m => map.removeLayer(m));
  markers = {};
  const shown = jdMapVendors();
  const emptyEl = document.getElementById('map-empty');
  if (emptyEl) emptyEl.style.display = shown.length ? 'none' : 'block';
  const countEl = document.getElementById('map-count');
  if (countEl) countEl.textContent = shown.filter(hmIsOpen).length + ' sedang buka';
  shown.forEach(v => {
    const p = vendorDisplayLatLng(v);
    const icon = L.divIcon({ html: jdPinHtml(v), className: '', iconSize: [34, 43], iconAnchor: [17, 43] });
    // Ketuk pin -> sheet detail pedagang (chat, WhatsApp, menu, ikuti, ulasan sudah ada di sheet)
    markers[v.id] = L.marker([p.lat, p.lng], { icon, title: v.name, zIndexOffset: hmIsOpen(v) ? 1000 : 0 })
      .on('click', () => window.__jdSelectPin(v.id));
    jdMarkerHost().addLayer(markers[v.id]);
  });
  jdBuildCarousel();

  if (jdRoute && jdRoute.from) {
    const rv = vendors.find(x => x.id === jdRoute.vendorId);
    const np = rv && vendorDisplayLatLng(rv);
    if (!np) window.__jdClearRoute();
    else if (haversineMeters(np.lat, np.lng, jdRoute.to.lat, jdRoute.to.lng) > 40) jdDrawRoute(rv);
  }

  // Peta dulu selalu diam di lokasi/zoom default (kadang jauh dari pedagang/pembeli),
  // jadi marker yang ada bisa kelewat kalau di luar area yang kelihatan. Sekali saja,
  // begitu datanya sudah ada, fokuskan ke marker pedagang (atau ke lokasi pembeli kalau
  // belum ada pedagang aktif) — supaya sesudah itu pembeli bebas geser/zoom sendiri.
  if (buyerLoc && !jdMeMarker) jdPlaceMe(buyerLoc.lat, buyerLoc.lng);
  if (!mapDidInitialFit) {
    const markerList = Object.values(markers);
    if (buyerLoc) {
      map.setView([buyerLoc.lat, buyerLoc.lng], 15);
      mapDidInitialFit = true;
    } else if (markerList.length) {
      map.fitBounds(L.featureGroup(markerList).getBounds(), { padding: [40, 40], maxZoom: 16 });
      mapDidInitialFit = true;
    } else if (buyerLoc) {
      map.setView([buyerLoc.lat, buyerLoc.lng], 14);
      mapDidInitialFit = true;
    }
  }
}

// ---------- VENDOR VIEW ----------
let myVendorId = localStorage.getItem('jd_my_vendor_id') || null;
let myVendorPin = null; // hanya di memori (tidak disimpan permanen), diminta ulang tiap buka app baru
let pickedDuration = 120;
let selectedEmoji = '🍜';
let selectedModeIcon = null;
let regNameValue = '';
let regWhatsappValue = '';
let pickWhatsappValue = '';
let announcements = [];
let regPinValue = '';
let regPhotoFile = null;
let regPhotoPreview = null;
let regReminderValue = '';
let regTagsValue = '';
let regScheduleValue = '';
let regLocationNoteValue = '';
let regWilProv = '', regWilKota = '', regWilKec = '', regWilKel = '';
let regFixedLat = null;
let regFixedLng = null;
let regJamBukaValue = '08:00';
let regJamTutupValue = '21:00';
let regBuka24Value = false;
let regHariBukaValue = [0, 1, 2, 3, 4, 5, 6];
let regTutupLiburValue = false;
let catPickerQuery = '';
let regStep = 0;
let knownTagSuggestions = [];

// ---------- Bagian form bersama: pengingat, lokasi mangkal, jam operasional, catatan ----------
// Dipakai di langkah 5 pendaftaran (p:'reg') dan Edit Profil Toko (p:'edit') supaya tampilannya
// selalu sama. ID elemen mengikuti pola `${p}-...` (reg-reminder, edit-jam-buka, dst).
const JD_ICON_PATHS = {
  bell: '<path d="M6 9a6 6 0 1 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9Z"/><path d="M10 19a2 2 0 0 0 4 0"/>',
  pin: '<path d="M12 21s7-5.6 7-11a7 7 0 1 0-14 0c0 5.4 7 11 7 11Z"/><circle cx="12" cy="10" r="2.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  note: '<path d="M6 4h12v16H6z"/><path d="M9 9h6M9 13h6M9 17h3"/>',
};
function jdIcon(name) {
  return `<span class="jd-sec-ico" aria-hidden="true"><svg viewBox="0 0 24 24">${JD_ICON_PATHS[name]}</svg></span>`;
}
function jdEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}
// Pilihan jam pengingat tiap 30 menit (03.00–23.30). Nilai lama di luar kelipatan 30 menit tetap ditampilkan.
function jdReminderOptions(current) {
  const times = [];
  for (let m = 3 * 60; m <= 23 * 60 + 30; m += 30) {
    times.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));
  }
  if (current && !times.includes(current)) { times.push(current); times.sort(); }
  return '<option value="">Tanpa pengingat</option>' +
    times.map(t => `<option value="${t}"${t === current ? ' selected' : ''}>${t.replace(':', '.')}</option>`).join('');
}
function readHariFromDom(p) {
  const row = document.getElementById(p + '-hari-row');
  if (!row) return null;
  return [...row.querySelectorAll('.jd-day[aria-pressed="true"]')].map(b => Number(b.dataset.d)).sort((a, b) => a - b);
}
function applyHariToDom(p, days) {
  const row = document.getElementById(p + '-hari-row');
  if (row) row.querySelectorAll('.jd-day').forEach(b => b.setAttribute('aria-pressed', days.includes(Number(b.dataset.d)) ? 'true' : 'false'));
  if (p === 'reg') regHariBukaValue = days.slice(); // simpan agar tidak hilang saat wizard dirender ulang
}
window.__toggleHari = function (p, d) {
  const now = readHariFromDom(p) || [];
  const next = now.includes(d) ? now.filter(x => x !== d) : [...now, d];
  if (!next.length) return; // minimal 1 hari buka
  applyHariToDom(p, next);
};
window.__setHariPreset = function (p, kind) {
  applyHariToDom(p, kind === 'semua' ? [0, 1, 2, 3, 4, 5, 6] : kind === 'sen-sab' ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5]);
};
function renderJadwalFields(cfg) {
  const p = cfg.p;
  // Di pendaftaran, nilai disimpan ke variabel wizard tiap kali berubah; di Edit Profil dibaca saat simpan.
  const track = (field, evt) => cfg.track ? ` ${evt}="window.__updateRegField('${field}', this.value)"` : '';
  return `
    <div class="jd-form${cfg.track ? '' : ' jd-form-edit'}">

      <section class="jd-sec">
        <div class="jd-sec-head">
          ${jdIcon('bell')}
          <div>
            <div class="jd-sec-title">Pengingat buka lapak</div>
            <div class="jd-sec-help">Kami kirim notifikasi supaya kamu tidak lupa menyalakan mode jualan.</div>
          </div>
        </div>
        <div class="jd-field">
          <label class="jd-label" for="${p}-reminder">Ingatkan saya pada jam</label>
          <select id="${p}-reminder"${track('reminder', 'onchange')}>${jdReminderOptions(cfg.reminder || '')}</select>
        </div>
      </section>

      <section class="jd-sec">
        <div class="jd-sec-head">
          ${jdIcon('pin')}
          <div>
            <div class="jd-sec-title">Lokasi mangkal</div>
            <div class="jd-sec-help">Untuk toko menetap atau pedagang yang biasa mangkal di satu titik. Tokomu tetap muncul di peta walau mode jualan belum dinyalakan.</div>
          </div>
        </div>
        <div class="jd-loc${cfg.hasLoc ? ' is-set' : ''}" id="${p}-location-box">
          <div class="jd-loc-status" id="${p}-location-status">${cfg.hasLoc ? 'Lokasi tersimpan' : 'Belum ada lokasi tersimpan'}</div>
          <button type="button" class="jd-btn-outline" onclick="${cfg.onCapture}()">${cfg.hasLoc ? 'Perbarui dengan lokasi saya sekarang' : 'Pakai lokasi saya sekarang'}</button>
          <input id="jd-link-${p}" type="text" aria-label="Link lokasi atau koordinat" placeholder="Atau tempel link lokasi / koordinat" oninput="window.__jdLink('${p}', this.value)" style="width:100%;box-sizing:border-box;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;margin:8px 0 4px;"><div id="jd-link-info-${p}" role="status" style="font-size:11px;color:var(--text-faint);margin-bottom:8px;"></div>
        </div>
      </section>

      <section class="jd-sec">
        <div class="jd-sec-head">
          ${jdIcon('clock')}
          <div>
            <div class="jd-sec-title">Hari &amp; jam buka</div>
            <div class="jd-sec-help" id="${p}-jam-hint">${cfg.buka24 ? 'Tokomu tampil sebagai “Buka 24 jam” di hari buka.' : 'Isi jika hari dan jam bukamu biasanya tetap.'}</div>
          </div>
        </div>
        <div class="jd-field">
          <span class="jd-label" id="${p}-hari-label">Hari buka</span>
          <div class="jd-days" id="${p}-hari-row" role="group" aria-labelledby="${p}-hari-label">
            ${HARI_URUTAN.map(d => `<button type="button" class="jd-day" data-d="${d}" aria-pressed="${(normalizeHariBuka(cfg.hari) || [0, 1, 2, 3, 4, 5, 6]).includes(d)}" onclick="window.__toggleHari('${p}', ${d})">${HARI_SINGKAT[d]}</button>`).join('')}
          </div>
          <div class="jd-presets">
            <button type="button" class="jd-preset" onclick="window.__setHariPreset('${p}', 'semua')">Setiap hari</button>
            <button type="button" class="jd-preset" onclick="window.__setHariPreset('${p}', 'sen-sab')">Sen–Sab</button>
            <button type="button" class="jd-preset" onclick="window.__setHariPreset('${p}', 'sen-jum')">Sen–Jum</button>
          </div>
        </div>
        <label class="jd-switch-row">
          <span class="jd-switch-text"><b>Buka 24 jam</b><small>Tanpa jam tutup</small></span>
          <input id="${p}-buka24" class="jd-switch" type="checkbox" role="switch" ${cfg.buka24 ? 'checked' : ''} onchange="${cfg.onToggle}(this.checked)" />
        </label>
        <div class="jd-time-row" id="${p}-jam-wrap"${cfg.buka24 ? ' style="display:none;"' : ''}>
          <div class="jd-field">
            <label class="jd-label" for="${p}-jam-buka">Jam buka</label>
            <input id="${p}-jam-buka" type="time" value="${jdEsc(cfg.jamBuka)}"${track('jamBuka', 'oninput')} />
          </div>
          <div class="jd-field">
            <label class="jd-label" for="${p}-jam-tutup">Jam tutup</label>
            <input id="${p}-jam-tutup" type="time" value="${jdEsc(cfg.jamTutup)}"${track('jamTutup', 'oninput')} />
          </div>
        </div>
        <label class="jd-switch-row">
          <span class="jd-switch-text"><b>Tutup saat tanggal merah</b><small>Libur nasional saja, cuti bersama tidak dihitung</small></span>
          <input id="${p}-libur" class="jd-switch" type="checkbox" role="switch" ${cfg.tutupLibur ? 'checked' : ''}${track('liburNasional', 'onchange').replace('this.value', 'this.checked')} />
        </label>
      </section>

      <section class="jd-sec">
        <div class="jd-sec-head">
          ${jdIcon('note')}
          <div>
            <div class="jd-sec-title">Catatan untuk pembeli</div>
            <div class="jd-sec-help">Info tambahan yang tampil di halaman tokomu.</div>
          </div>
        </div>
        <div class="jd-field">
          <label class="jd-label" for="${p}-schedule">Catatan jadwal</label>
          <input id="${p}-schedule" type="text" value="${jdEsc(cfg.schedule)}"${track('schedule', 'oninput')} placeholder="mis. Libur setiap Jumat" />
        </div>
        <div class="jd-field">
          <label class="jd-label" for="${p}-location-note">Catatan lokasi</label>
          <input id="${p}-location-note" type="text" value="${jdEsc(cfg.locationNote)}"${track('locationNote', 'oninput')} placeholder="mis. Depan gerbang sekolah" />
        </div>
      </section>

    </div>
  `;
}

window.__updateCatPickerQuery = function (value) {
  catPickerQuery = value;
  renderPedagang();
  // Fokus & posisi kursor tetap di kolom cari setelah re-render
  requestAnimationFrame(() => {
    const el = document.getElementById('reg-cat-search');
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  });
};

// Navigasi wizard pendaftaran (geser sisi ke sisi). delta: 1 = lanjut, -1 = kembali.
// Tidak lewat renderPedagang() supaya transisi geser terlihat mulus (bukan render ulang).
window.__regWizardGo = function (delta) {
  const stepErr = document.getElementById('reg-step-error');
  if (stepErr) stepErr.textContent = '';
  if (delta > 0) {
    if (regStep === 0) {
      const name = (document.getElementById('reg-name')?.value || '').trim();
      if (!name) { if (stepErr) stepErr.textContent = 'Nama usaha wajib diisi.'; return; }
    } else if (regStep === 1) {
      foodScope = 'reg';
      if (foodSelectedAll().length === 0 && foodMainSel.length === 0) { if (stepErr) stepErr.textContent = 'Pilih minimal 1 jenis jualan.'; return; }
    } else if (regStep === 2) {
      if (!selectedModeIcon) { if (stepErr) stepErr.textContent = 'Pilih mode jualan Anda.'; return; }
    } else if (regStep === 3) {
      const wa = (document.getElementById('reg-whatsapp')?.value || '').trim();
      const pin = (document.getElementById('reg-pin')?.value || '').trim();
      if (!wa) { if (stepErr) stepErr.textContent = 'Nomor WhatsApp wajib diisi.'; return; }
      if (!/^\d{6}$/.test(pin)) { if (stepErr) stepErr.textContent = 'PIN wajib 6 angka.'; return; }
    }
  }
  regStep = Math.max(0, Math.min(4, regStep + delta));
  const track = document.getElementById('reg-wizard-track');
  if (track) track.style.transform = `translateX(-${regStep * 100}%)`;
  const regArt = document.getElementById('reg-hero-art'); if (regArt) regArt.classList.toggle('collapsed', regStep > 0);
  document.querySelectorAll('.reg-dot').forEach((d, i) => {
    d.classList.toggle('active', i === regStep);
    d.classList.toggle('done', i < regStep);
  });
};

// ---------- PILIHAN WILAYAH BERTINGKAT (tabel wilayah: 1 provinsi, 2 kota/kab, 3 kecamatan, 4 kelurahan/desa) ----------
// Data diambil per tingkat saat dipilih (total ±91 ribu baris, jadi tidak diunduh sekaligus).
const wilayahCache = {}; // parent_kode ('' = provinsi) -> [{kode,nama}]
async function fetchWilayahChildren(parent) {
  const key = parent || '';
  if (wilayahCache[key]) return wilayahCache[key];
  try {
    let q = sb.from('wilayah').select('kode,nama').order('nama');
    q = parent ? q.eq('parent_kode', parent) : q.eq('level', 1);
    const { data, error } = await withTimeout(q, 10000, 'Ambil daftar wilayah');
    if (error) throw error;
    wilayahCache[key] = data || [];
  } catch (e) {
    console.error('Gagal ambil wilayah:', e);
    return [];
  }
  return wilayahCache[key];
}
function wilSelectHtml(id, label, options, value, disabled) {
  const opts = options.map(o => `<option value="${escapeHtml(o.kode)}"${o.kode === value ? ' selected' : ''}>${escapeHtml(o.nama)}</option>`).join('');
  return `<select id="${id}" ${disabled ? 'disabled' : ''} onchange="window.__wilPick('${id}', this.value)" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin-top:6px;"><option value="">${label}</option>${opts}</select>`;
}
function wilayahPickerHtml() {
  if (!wilayahCache['']) fetchWilayahChildren('').then(() => { const el = document.getElementById('wil-box'); if (el) el.innerHTML = wilayahPickerInner(); });
  return `<div id="wil-box">${wilayahPickerInner()}</div>`;
}
function wilayahPickerInner() {
  const prov = wilayahCache[''] || [];
  const kota = regWilProv ? (wilayahCache[regWilProv] || []) : [];
  const kec = regWilKota ? (wilayahCache[regWilKota] || []) : [];
  const kel = regWilKec ? (wilayahCache[regWilKec] || []) : [];
  return `
    ${wilSelectHtml('wil-prov', prov.length ? 'Pilih provinsi' : 'Memuat provinsi…', prov, regWilProv, !prov.length)}
    ${wilSelectHtml('wil-kota', 'Pilih kota / kabupaten', kota, regWilKota, !regWilProv)}
    ${wilSelectHtml('wil-kec', 'Pilih kecamatan', kec, regWilKec, !regWilKota)}
    ${wilSelectHtml('wil-kel', 'Pilih kelurahan / desa (opsional)', kel, regWilKel, !regWilKec)}
    <div class="food-hint" style="margin-top:6px;">Opsional. Dipakai untuk menampilkan wilayah di kartu tokomu.</div>`;
}
window.__wilPick = async function (id, val) {
  if (id === 'wil-prov') { regWilProv = val; regWilKota = regWilKec = regWilKel = ''; }
  if (id === 'wil-kota') { regWilKota = val; regWilKec = regWilKel = ''; }
  if (id === 'wil-kec') { regWilKec = val; regWilKel = ''; }
  if (id === 'wil-kel') { regWilKel = val; }
  const next = id === 'wil-prov' ? regWilProv : id === 'wil-kota' ? regWilKota : id === 'wil-kec' ? regWilKec : null;
  if (next) await fetchWilayahChildren(next);
  const box = document.getElementById('wil-box');
  if (box) box.innerHTML = wilayahPickerInner();
};

let isRegistering = false;

window.__updateRegField = function (field, value) {
  if (field === 'name') regNameValue = value;
  if (field === 'whatsapp') regWhatsappValue = value;
  if (field === 'pin') regPinValue = value;
  if (field === 'reminder') regReminderValue = value;
  if (field === 'tags') regTagsValue = value;
  if (field === 'schedule') regScheduleValue = value;
  if (field === 'locationNote') regLocationNoteValue = value;
  if (field === 'jamBuka') regJamBukaValue = value;
  if (field === 'jamTutup') regJamTutupValue = value;
  if (field === 'liburNasional') regTutupLiburValue = !!value;
};

// Toggle "Buka 24 Jam" di form pendaftaran — langsung ubah tampilan (sembunyikan kotak
// jam) tanpa render ulang seluruh wizard, biar transisi geser antar step tetap mulus.
window.__toggleRegBuka24 = function (checked) {
  regBuka24Value = checked;
  const wrap = document.getElementById('reg-jam-wrap');
  if (wrap) wrap.style.display = checked ? 'none' : '';
  const hint = document.getElementById('reg-jam-hint');
  if (hint) hint.textContent = checked ? 'Tokomu tampil sebagai “Buka 24 jam” di hari buka.' : 'Isi jika hari dan jam bukamu biasanya tetap.';
};

// Simpan "lokasi mangkal" saat daftar — dipakai buat toko menetap MAUPUN keliling yang
// biasanya tetap mangkal di 1 titik. Sengaja ambil dari GPS device (bukan bikin picker
// peta baru), konsisten dengan cara ambil lokasi live di alur "mulai jualan".
window.__captureRegLocation = function () {
  const statusEl = document.getElementById('reg-location-status');
  if (!navigator.geolocation) { if (statusEl) statusEl.textContent = 'Browser ini tidak mendukung lokasi.'; return; }
  if (statusEl) statusEl.textContent = 'Mengambil lokasi…';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      regFixedLat = pos.coords.latitude;
      regFixedLng = pos.coords.longitude;
      if (statusEl) statusEl.textContent = 'Lokasi tersimpan dari posisi sekarang';
      document.getElementById('reg-location-box')?.classList.add('is-set');
    },
    () => { if (statusEl) statusEl.textContent = 'Gagal mengambil lokasi. Izinkan akses lokasi lalu coba lagi.'; },
    { enableHighAccuracy: true, timeout: 10000 }
  );
};

async function loadKnownTagSuggestions() {
  try {
    // Tabel tag_suggestions dikunci RLS (tidak ada policy publik) — baca lewat RPC.
    const { data, error } = await sb.rpc('jd_get_tag_suggestions');
    if (error) throw error;
    const rows = data || [];
    // suggest=false: jenis baru yang belum dipakai >= 2 pedagang / belum disetujui — tidak jadi saran, tapi kategorinya tetap dipakai
    knownTagSuggestions = rows.filter(r => r.suggest !== false).map(r => r.tag_display);
    foodDbMains = {};
    rows.forEach(r => { if (r.main_category) foodDbMains[foodNorm(r.tag_display)] = r.main_category; });
    if (mode === 'pembeli' && bottomView === 'status') renderPembeli(); // segarkan kategori di beranda
  } catch (e) { /* diamkan, autocomplete opsional */ }
}

// Simpan tag baru lewat RPC jd_log_tag_suggestion (dedupe+count sudah ditangani di server;
// tabel tag_suggestions sendiri tidak lagi bisa ditulis langsung dari client).
async function logTagSuggestions(rawTagsString, mainKey) {
  const tags = (rawTagsString || '').split(',').map(t => t.trim()).filter(Boolean);
  for (const tag of tags) {
    try {
      await sb.rpc('jd_log_tag_suggestion', { p_tag: tag, p_main: mainKey || null });
    } catch (e) { /* jangan blokir alur pendaftaran/edit kalau ini gagal */ }
  }
}
function parseTagsInput(rawTagsString) {
  return (rawTagsString || '').split(',').map(t => t.trim()).filter(Boolean);
}
const VENDOR_MODE_OPTIONS = [
  { label: 'Warung/Kios Tetap', icon: 'warung' },
  { label: 'Jualan dari Rumah', icon: 'rumahan' },
  { label: 'Gerobak Dorong', icon: 'gerobak' },
  { label: 'Keliling Jalan Kaki', icon: 'keliling_jalan' },
  { label: 'Keliling Motor', icon: 'keliling_motor' },
  { label: 'Mobil/Truk Jualan', icon: 'truk' },
  { label: 'Lapak Pasar', icon: 'lapak_pasar' },
  { label: 'Pesan via Aplikasi', icon: 'aplikasi' },
  { label: 'Jasa Antar/Kurir', icon: 'kurir' },
];
const CATEGORY_OPTIONS = [
  // Makanan Siap Saji / Jajanan
  { label: 'Bakso', icon: 'bakso', group: 'Makanan Siap Saji' },
  { label: 'Mi Ayam', icon: 'mi_ayam', group: 'Makanan Siap Saji' },
  { label: 'Siomay', icon: 'siomay', group: 'Makanan Siap Saji' },
  { label: 'Sate', icon: 'sate', group: 'Makanan Siap Saji' },
  { label: 'Gorengan', icon: 'gorengan', group: 'Makanan Siap Saji' },
  { label: 'Kebab', icon: 'kebab', group: 'Makanan Siap Saji' },
  { label: 'Nasi', icon: 'nasi', group: 'Makanan Siap Saji' },
  { label: 'Jajanan', icon: 'jajanan', group: 'Makanan Siap Saji' },
  // Minuman & Camilan
  { label: 'Minuman', icon: 'minuman', group: 'Minuman & Camilan' },
  { label: 'Kopi', icon: 'kopi', group: 'Minuman & Camilan' },
  { label: 'Roti & Kue', icon: 'roti_kue', group: 'Minuman & Camilan' },
  { label: 'Snack & Camilan', icon: 'snack_camilan', group: 'Minuman & Camilan' },
  // Bahan Makanan Segar
  { label: 'Buah', icon: 'buah', group: 'Bahan Makanan Segar' },
  { label: 'Sayur', icon: 'sayur', group: 'Bahan Makanan Segar' },
  { label: 'Ikan & Seafood', icon: 'ikan_seafood', group: 'Bahan Makanan Segar' },
  { label: 'Ayam & Daging', icon: 'ayam_daging', group: 'Bahan Makanan Segar' },
  { label: 'Telur', icon: 'telur', group: 'Bahan Makanan Segar' },
  { label: 'Sembako', icon: 'sembako', group: 'Bahan Makanan Segar' },
  { label: 'Warung', icon: 'warung', group: 'Bahan Makanan Segar' },
  { label: 'Toko Kelontong', icon: 'toko_kelontong', group: 'Bahan Makanan Segar' },
  // Fashion & Aksesoris
  { label: 'Pakaian', icon: 'pakaian', group: 'Fashion & Aksesoris' },
  { label: 'Sepatu & Sandal', icon: 'sepatu_sandal', group: 'Fashion & Aksesoris' },
  { label: 'Tas & Koper', icon: 'tas_koper', group: 'Fashion & Aksesoris' },
  { label: 'Aksesoris', icon: 'aksesoris', group: 'Fashion & Aksesoris' },
  { label: 'Kosmetik', icon: 'kosmetik', group: 'Fashion & Aksesoris' },
  // Barang & Perlengkapan
  { label: 'HP & Aksesoris', icon: 'hp_aksesoris', group: 'Barang & Perlengkapan' },
  { label: 'Elektronik', icon: 'elektronik', group: 'Barang & Perlengkapan' },
  { label: 'Alat Tulis', icon: 'alat_tulis', group: 'Barang & Perlengkapan' },
  { label: 'Mainan', icon: 'mainan', group: 'Barang & Perlengkapan' },
  { label: 'Bunga & Tanaman', icon: 'bunga_tanaman', group: 'Barang & Perlengkapan' },
  { label: 'Peralatan & Perkakas', icon: 'peralatan_perkakas', group: 'Barang & Perlengkapan' },
  { label: 'Rumah Tangga', icon: 'rumah_tangga', group: 'Barang & Perlengkapan' },
  { label: 'Sabun & Perawatan', icon: 'sabun_perawatan', group: 'Barang & Perlengkapan' },
  // Kebutuhan Harian
  { label: 'BBM Eceran', icon: 'bbm_eceran', group: 'Kebutuhan Harian' },
  { label: 'Gas LPG', icon: 'gas_lpg', group: 'Kebutuhan Harian' },
  { label: 'Air Galon', icon: 'air_galon', group: 'Kebutuhan Harian' },
  { label: 'Pulsa & Token', icon: 'pulsa_token', group: 'Kebutuhan Harian' },
  // Jasa & Layanan
  { label: 'Fotokopi & Percetakan', icon: 'fotokopi_percetakan', group: 'Jasa & Layanan' },
  { label: 'Pangkas Rambut', icon: 'pangkas_rambut', group: 'Jasa & Layanan' },
  { label: 'Laundry', icon: 'laundry', group: 'Jasa & Layanan' },
  { label: 'Bengkel / Jasa Perbaikan', icon: 'bengkel_jasa_perbaikan', group: 'Jasa & Layanan' },
  { label: 'Jasa Antar', icon: 'jasa_antar', group: 'Jasa & Layanan' },
  { label: 'Jasa Keliling', icon: 'jasa_keliling', group: 'Jasa & Layanan' },
  { label: 'Bunga, Hadiah & Dekorasi', icon: 'bunga_hadiah_dekorasi', group: 'Jasa & Layanan' },
  { label: 'Kerajinan', icon: 'kerajinan', group: 'Jasa & Layanan' },
  // Lainnya
  { label: 'Lainnya', icon: 'lainnya', group: 'Lainnya' },
];
const CATEGORY_GROUP_ORDER = ['Makanan Siap Saji', 'Minuman & Camilan', 'Bahan Makanan Segar', 'Fashion & Aksesoris', 'Barang & Perlengkapan', 'Kebutuhan Harian', 'Jasa & Layanan', 'Lainnya'];

// Render grid kategori terkelompok + kolom cari di atas. selectedLabels: array label yg lagi dipilih.
// toggleFn: nama fungsi global (string) yang dipanggil onclick, mis. "window.__toggleCategory".
function renderCategoryPickerGrouped(selectedLabels, toggleFn, query) {
  const q = (query || '').trim().toLowerCase();
  const matches = q ? CATEGORY_OPTIONS.filter(c => c.label.toLowerCase().includes(q)) : CATEGORY_OPTIONS;
  if (q && matches.length === 0) {
    return '<div style="font-size:11.5px;color:var(--text-faint);padding:10px 0;">Gak ketemu — coba tulis di kolom tag di bawah.</div>';
  }
  const groups = q ? [...new Set(matches.map(c => c.group))] : CATEGORY_GROUP_ORDER;
  return groups.map(g => {
    const items = matches.filter(c => c.group === g);
    if (items.length === 0) return '';
    return `
      <div style="font-size:11px;font-weight:700;color:var(--text-dim);text-transform:uppercase;letter-spacing:.03em;margin:10px 0 6px;">${g}</div>
      <div class="cat-picker-grid">
        ${items.map(c => `
          <button type="button" class="cat-picker-item ${selectedLabels.includes(c.label) ? 'picked' : ''}" onclick="${toggleFn}('${c.label.replace(/'/g, "\\'")}')">
            <div class="cat-picker-icon-wrap">${categoryIconImgTag(c.label, c.icon, '')}</div>
            <span>${c.label}</span>
          </button>
        `).join('')}
      </div>
    `;
  }).join('');
}
// Ikon vendor: foto dagangan (kalau aktif) > mode jualan (gambar) > emoji lama (fallback data lama)
function vendorIconStyle(v) {
  if (v.active && v.photo_url) return `background-image:url('${v.photo_url}');background-size:cover;background-position:center;`;
  if (v.mode_icon) return `background-image:url('mode_icons/${v.mode_icon}.png');background-size:cover;background-position:center;`;
  return '';
}
function vendorIconInner(v) {
  if (v.active && v.photo_url) return '';
  if (v.mode_icon) return '';
  return v.emoji || '🍜';
}

function categoryIconFile(label) {
  const found = CATEGORY_OPTIONS.find(c => c.label === label);
  return found ? `icons/${found.icon}.png` : null;
}
const CATEGORY_EMOJI_FALLBACK = { kebab: '🌯' };
function categoryIconImgTag(label, iconKey, cls) {
  const fallback = CATEGORY_EMOJI_FALLBACK[iconKey];
  const onerr = fallback
    ? `this.replaceWith(Object.assign(document.createElement('span'),{textContent:'${fallback}',style:'font-size:22px;'}))`
    : '';
  return `<img class="${cls}" src="icons/${iconKey}.png" alt="${label}" onerror="${onerr}" />`;
}
let selectedCategories = [];

window.__toggleCategory = function (c) {
  if (selectedCategories.includes(c)) selectedCategories = selectedCategories.filter(x => x !== c);
  else selectedCategories.push(c);
  renderPedagang();
};

window.__pickEmoji = function (e) {
  selectedEmoji = e;
  renderPedagang();
};

window.__regPhotoPick = function (input) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) { showToast('File harus berupa gambar.'); return; }
  if (file.size > 15 * 1024 * 1024) { showToast('Ukuran foto maksimal 15MB.'); return; }
  regPhotoFile = file;
  const reader = new FileReader();
  reader.onload = e => { regPhotoPreview = e.target.result; renderPedagang(); };
  reader.readAsDataURL(file);
};
window.__regPhotoRemove = function () {
  regPhotoFile = null; regPhotoPreview = null;
  const input = document.getElementById('reg-photo-input'); if (input) input.value = '';
  renderPedagang();
};
window.__pickModeIcon = function (icon) {
  selectedModeIcon = icon;
  renderPedagang();
};

// ---------- EDIT PROFIL TOKO ----------
let editCategories = [];
let editModeIcon = null;
let editCatPickerQuery = '';
let editFixedLat = null;
let editFixedLng = null;
let editPhotoFile = null;
let editPhotoPreview = null;
let editPhotoRemoved = false;

window.__openEditProfile = function (vendorId) {
  const v = vendors.find(v => v.id === vendorId);
  if (!v) return;
  editCategories = [...(v.categories || [])];
  editTagsList = [...(v.custom_tags || [])];
  editMainSel = [...new Set([...(v.categories || []), ...(v.custom_tags || [])].flatMap(l => foodMainsOfLabel(l) || []))];
  foodQuery = ''; foodScope = 'edit';
  editModeIcon = v.mode_icon || null;
  editCatPickerQuery = '';
  editFixedLat = v.fixed_lat || null;
  editFixedLng = v.fixed_lng || null;
  editPhotoFile = null;
  editPhotoPreview = v.photo_url || null;
  editPhotoRemoved = false;
  renderEditProfile(vendorId);
};

// Pilih foto baru dari kamera ATAU galeri — sengaja tidak pakai atribut "capture" supaya
// browser menampilkan pilihan lengkap (kamera + galeri), bukan langsung buka kamera.
window.__onEditPhotoSelected = function (event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  editPhotoFile = file;
  editPhotoRemoved = false;
  const reader = new FileReader();
  reader.onload = e => { editPhotoPreview = e.target.result; renderEditProfile(myVendorId); };
  reader.readAsDataURL(file);
};

window.__editPhotoRemove = function (vendorId) {
  editPhotoFile = null;
  editPhotoPreview = null;
  editPhotoRemoved = true;
  const input = document.getElementById('edit-photo-input');
  if (input) input.value = '';
  renderEditProfile(vendorId);
};

// Sama seperti di form daftar: ambil dari GPS device, bukan bikin picker peta baru.
window.__captureEditLocation = function () {
  const statusEl = document.getElementById('edit-location-status');
  if (!navigator.geolocation) { if (statusEl) statusEl.textContent = 'Browser ini tidak mendukung lokasi.'; return; }
  if (statusEl) statusEl.textContent = 'Mengambil lokasi…';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      editFixedLat = pos.coords.latitude;
      editFixedLng = pos.coords.longitude;
      if (statusEl) statusEl.textContent = 'Lokasi diperbarui. Tekan Simpan Perubahan untuk menyimpan.';
      document.getElementById('edit-location-box')?.classList.add('is-set');
    },
    () => { if (statusEl) statusEl.textContent = 'Gagal mengambil lokasi. Izinkan akses lokasi lalu coba lagi.'; },
    { enableHighAccuracy: true, timeout: 10000 }
  );
};

window.__updateEditCatPickerQuery = function (vendorId, value) {
  editCatPickerQuery = value;
  renderEditProfile(vendorId);
  requestAnimationFrame(() => {
    const el = document.getElementById('edit-cat-search');
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  });
};

function renderEditProfile(vendorId) {
  const v = vendors.find(v => v.id === vendorId);
  if (!v) return;

  const modeHtml = VENDOR_MODE_OPTIONS.map(m => `
    <button type="button" class="cat-picker-item ${editModeIcon === m.icon ? 'picked' : ''}" onclick="window.__editPickModeIcon('${m.icon}')">
      <div class="cat-picker-icon-wrap"><img src="mode_icons/${m.icon}.png" alt="${m.label}" /></div>
      <span>${m.label}</span>
    </button>
  `).join('');

  main.innerHTML = `
    <div class="vendor-hero" style="text-align:left;">
      <div class="section-label" style="margin-top:0;">✏️ Edit Profil Toko</div>
      <div class="setup-form">
        <input id="edit-name" type="text" value="${v.name.replace(/"/g, '&quot;')}" placeholder="Nama usaha" />
        <input id="edit-whatsapp" type="tel" value="${v.whatsapp || ''}" placeholder="Nomor WhatsApp" />

        <div style="text-align:left;font-size:11px;color:var(--text-faint);margin-top:6px;">Foto toko</div>
        <input type="file" id="edit-photo-input" accept="image/*" style="display:none" onchange="window.__onEditPhotoSelected(event)" />
        <div class="reg-photo-box">
          ${editPhotoPreview
            ? `<div class="reg-photo-preview"><img src="${editPhotoPreview}" alt="Pratinjau foto toko" /><button type="button" class="reg-photo-remove" onclick="window.__editPhotoRemove('${vendorId}')">✕ Hapus foto</button></div>`
            : `<button type="button" class="reg-photo-pick" onclick="window.__openPhotoChooser('edit-photo-input')">📷 Pilih Foto (kamera / galeri)</button>`}
        </div>
        ${editPhotoPreview ? `<button type="button" onclick="window.__openPhotoChooser('edit-photo-input')" style="margin-top:6px;width:100%;padding:9px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-size:12px;font-weight:700;">Ganti foto</button>` : ''}
        <div style="font-size:11px;color:var(--text-faint);margin-top:6px;text-align:left;line-height:1.5;">Gunakan foto toko/produk milik sendiri (bukan foto orang lain tanpa izin). Anda bertanggung jawab penuh atas foto yang diunggah, termasuk kepatuhan terhadap privasi pihak lain yang mungkin ikut terekam. Foto tidak pantas atau melanggar dapat dihapus tanpa pemberitahuan.</div>
        ${editPhotoFile ? `
        <label style="display:flex;align-items:flex-start;gap:8px;font-size:11px;color:var(--text-dim);margin-top:8px;cursor:pointer;text-align:left;">
          <input id="edit-photo-consent" type="checkbox" style="width:16px;height:16px;flex-shrink:0;margin-top:1px;" />
          <span>Saya konfirmasi foto ini milik saya sendiri dan saya bertanggung jawab penuh atas foto yang saya unggah.</span>
        </label>
        ` : ''}

        <div style="text-align:left;font-size:11px;color:var(--text-faint);margin-top:10px;">Mode jualan Anda (pilih 1)</div>
        <div class="cat-picker-grid">${modeHtml}</div>

        ${foodPickerHtml('edit')}

        ${renderJadwalFields({ p: 'edit', track: false, reminder: v.reminder_time ? v.reminder_time.slice(0, 5) : '', hasLoc: !!editFixedLat, buka24: !!v.buka_24jam, jamBuka: v.jam_buka ? v.jam_buka.slice(0, 5) : '', jamTutup: v.jam_tutup ? v.jam_tutup.slice(0, 5) : '', hari: v.hari_buka, tutupLibur: !!v.tutup_libur_nasional, schedule: v.schedule_text || '', locationNote: v.location_note || '', onToggle: 'window.__toggleEditBuka24', onCapture: 'window.__captureEditLocation' })}

        ${editFixedLat ? `
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;font-weight:700;margin-top:10px;background:var(--bg);border:1px solid var(--stroke);border-radius:12px;padding:12px;">
            <input id="edit-default-open" type="checkbox" ${v.default_open !== false ? 'checked' : ''} style="width:17px;height:17px;" />
            🟢 Tampilkan sebagai "Buka" di lokasi mangkal (kalau lagi tidak jualan sama sekali, misal cuti, matikan dulu)
          </label>
        ` : ''}

        <div style="text-align:left;background:var(--bg);border:1px solid var(--stroke);border-radius:12px;padding:12px;margin-top:10px;">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;font-weight:700;">
            <input id="edit-show-whatsapp" type="checkbox" ${v.show_whatsapp !== false ? 'checked' : ''} style="width:17px;height:17px;" />
            📱 Tampilkan nomor WhatsApp saya ke pembeli
          </label>
          <div style="font-size:11px;color:var(--text-faint);line-height:1.6;margin-top:8px;">
            ${vendorChatEnabled(v) ? 'Berapa pun pilihannya, pembeli tetap bisa hubungi Anda lewat <b>💬 Chat dalam app</b> — ini cuma soal apakah nomor WA Anda kelihatan juga atau tidak.' : 'WhatsApp adalah cara utama pembeli menghubungi Anda. Kalau nomor disembunyikan, pembeli tidak punya cara menghubungi Anda lewat JajanDekat.'} Bisa diubah kapan saja.
          </div>
          <div style="font-size:11px;line-height:1.6;margin-top:8px;padding-top:8px;border-top:1px dashed var(--stroke);">
            <b style="color:#25D366;">✅ Kalau nomor WA ditampilkan:</b> pembeli bisa langsung chat/telpon Anda di WA yang biasa dipakai, lebih cepat & familiar. <b style="color:#f87171;">Risikonya:</b> nomor Anda bisa disimpan/dihubungi orang di luar urusan jual-beli (promosi, spam, dll), dan riwayat chatnya bercampur dengan kontak pribadi Anda.
          </div>
          ${vendorChatEnabled(v) ? `
          <div style="font-size:11px;line-height:1.6;margin-top:6px;">
            <b style="color:#25D366;">✅ Kalau disembunyikan (chat app saja):</b> nomor pribadi Anda tetap privat, semua pesan jualan rapi di satu tempat (tab "💬 Pesan Pembeli"). <b style="color:#f87171;">Risikonya:</b> Anda perlu buka app ini untuk balas, tidak senotifikasi WA yang biasa Anda cek.
          </div>
          ` : `<div style="font-size:11px;line-height:1.6;margin-top:6px;"><b style="color:#f87171;">⚠️ Kalau disembunyikan:</b> pembeli tidak bisa menghubungi Anda lewat JajanDekat, jadi Anda bisa kehilangan calon pembeli. Disarankan tetap ditampilkan.</div>`}
        </div>

        <button onclick="window.__saveEditProfile('${vendorId}')">💾 Simpan Perubahan</button>
        <button type="button" onclick="renderPedagang()" style="background:transparent;border:1px solid var(--stroke);color:var(--text-dim);">Batal</button>
      </div>
      <div id="edit-error" style="color:#f87171;font-size:12px;margin-top:8px;"></div>
    </div>
  `;
}

window.__editToggleCategory = function (label) {
  if (editCategories.includes(label)) editCategories = editCategories.filter(c => c !== label);
  else editCategories.push(label);
  renderEditProfile(myVendorId);
};

window.__editPickModeIcon = function (icon) {
  editModeIcon = icon;
  renderEditProfile(myVendorId);
};

window.__toggleEditBuka24 = function (checked) {
  const wrap = document.getElementById('edit-jam-wrap');
  if (wrap) wrap.style.display = checked ? 'none' : '';
  const hint = document.getElementById('edit-jam-hint');
  if (hint) hint.textContent = checked ? 'Tokomu tampil sebagai “Buka 24 jam” di hari buka.' : 'Isi jika hari dan jam bukamu biasanya tetap.';
};

// Tombol cepat di dashboard buat "Tutup Sementara"/"Buka Lagi" tanpa perlu buka Edit
// Profil — dipakai pas cuti, kehabisan stok, atau memang lagi nggak jualan sama sekali,
// biar toko dengan lokasi mangkal tetap nggak nyangkut "Buka" terus padahal tutup.
window.__toggleDefaultOpen = async function (vendorId) {
  const v = vendors.find(v => v.id === vendorId);
  if (!v) return;
  const newValue = v.default_open === false ? true : false;
  if (myVendorPin === null) {
    const enteredPin = prompt('Masukkan PIN akun Anda untuk konfirmasi:');
    if (enteredPin === null) return;
    const { data: ok } = await sb.rpc('verify_vendor_pin', { p_vendor_id: vendorId, p_pin: enteredPin.trim() });
    if (!ok) { alert('PIN salah.'); return; }
    myVendorPin = enteredPin.trim();
  }
  try {
    // Dulu: sb.from('vendors').update(...) langsung -- hanya dijaga RLS berdasar header
    // x-device-id yang bisa dipalsukan klien. Sekarang wajib lewat RPC yang cek PIN di server.
    const { error } = await sb.rpc('update_vendor_settings', {
      p_vendor_id: vendorId, p_pin: myVendorPin || '',
      p_reminder_time: v.reminder_time || null, p_show_whatsapp: v.show_whatsapp,
      p_custom_tags: v.custom_tags || [], p_fixed_lat: v.fixed_lat ?? null, p_fixed_lng: v.fixed_lng ?? null,
      p_schedule_text: v.schedule_text || null, p_location_note: v.location_note || null,
      p_default_open: newValue, p_jam_buka: v.jam_buka || null, p_jam_tutup: v.jam_tutup || null,
      p_buka_24jam: v.buka_24jam || false, p_hari_buka: v.hari_buka || [],
      p_tutup_libur_nasional: v.tutup_libur_nasional || false, p_photo_url: v.photo_url || null,
    });
    if (error) throw error;
    v.default_open = newValue;
    showToast(newValue ? 'Toko ditandai Buka lagi ✅' : 'Toko ditandai Tutup Sementara');
    renderPedagang();
  } catch (e) {
    alert('Gagal mengubah status: ' + (e.message || 'terjadi kesalahan.'));
  }
};

window.__saveEditProfile = async function (vendorId) {
  const errEl = document.getElementById('edit-error');
  const v = vendors.find(v => v.id === vendorId);
  if (!v) return;
  const name = document.getElementById('edit-name').value.trim();
  const whatsapp = normalizeWhatsapp(document.getElementById('edit-whatsapp').value.trim());

  if (!name) { errEl.textContent = 'Nama usaha wajib diisi.'; return; }
  foodScope = 'edit';
  if (foodSelectedAll().length === 0 && editMainSel.length === 0) { errEl.textContent = 'Pilih minimal 1 jenis jualan.'; return; }
  if (editPhotoFile && !document.getElementById('edit-photo-consent')?.checked) {
    errEl.textContent = 'Centang dulu konfirmasi tanggung jawab foto sebelum menyimpan.';
    return;
  }

  // Sesi baru belum punya PIN di memori -> minta sekali (sama seperti alur toggle status)
  if (myVendorPin === null) {
    const enteredPin = prompt('Masukkan PIN akun Anda untuk konfirmasi:');
    if (enteredPin === null) return;
    const { data: ok } = await sb.rpc('verify_vendor_pin', { p_vendor_id: vendorId, p_pin: enteredPin.trim() });
    if (!ok) { errEl.textContent = 'PIN salah.'; return; }
    myVendorPin = enteredPin.trim();
  }

  errEl.textContent = 'Menyimpan...';
  try {
    // Foto: kalau penjual tidak pilih foto baru & tidak menekan "Hapus foto", foto lama
    // TETAP dipertahankan (bukan ditimpa null) — ini yang dulu jadi penyebab foto hilang.
    let photoUrl = v.photo_url || null;
    if (editPhotoFile) {
      try { photoUrl = await uploadVendorPhoto(vendorId, editPhotoFile); }
      catch (e) { errEl.textContent = 'Gagal mengunggah foto: ' + (e.message || 'terjadi kesalahan.'); return; }
    } else if (editPhotoRemoved) {
      photoUrl = null;
    }
    const reminderTime = document.getElementById('edit-reminder').value.trim();
    const showWhatsapp = document.getElementById('edit-show-whatsapp').checked;
    const customTags = [...editTagsList];
    const finalCats = foodFinalCategories();
    const scheduleText = document.getElementById('edit-schedule')?.value.trim() || null;
    const locationNote = document.getElementById('edit-location-note')?.value.trim() || null;
    const defaultOpenEl = document.getElementById('edit-default-open');
    const defaultOpen = defaultOpenEl ? defaultOpenEl.checked : true;
    const buka24jam = document.getElementById('edit-buka24')?.checked || false;
    const jamBuka = buka24jam ? null : (document.getElementById('edit-jam-buka')?.value || null);
    const jamTutup = buka24jam ? null : (document.getElementById('edit-jam-tutup')?.value || null);
    const hariBuka = normalizeHariBuka(readHariFromDom('edit'));
    const tutupLibur = document.getElementById('edit-libur')?.checked || false;
    const { error } = await sb.rpc('update_vendor_profile', {
      p_vendor_id: vendorId, p_pin: myVendorPin || '', p_name: name,
      p_categories: finalCats, p_mode_icon: editModeIcon, p_whatsapp: whatsapp,
    });
    if (error) throw error;

    // Kolom reminder_time, show_whatsapp, custom_tags, lokasi mangkal, jadwal & status
    // buka diupdate lewat RPC update_vendor_settings (wajib PIN di server, bukan cuma
    // dijaga RLS berdasar header x-device-id yang bisa dipalsukan klien).
    const { error: updateError } = await sb.rpc('update_vendor_settings', {
      p_vendor_id: vendorId, p_pin: myVendorPin || '',
      p_reminder_time: reminderTime || null, p_show_whatsapp: showWhatsapp, p_custom_tags: customTags,
      p_fixed_lat: editFixedLat, p_fixed_lng: editFixedLng, p_schedule_text: scheduleText,
      p_location_note: locationNote, p_default_open: defaultOpen,
      p_jam_buka: jamBuka, p_jam_tutup: jamTutup, p_buka_24jam: buka24jam,
      p_hari_buka: hariBuka, p_tutup_libur_nasional: tutupLibur, p_photo_url: photoUrl,
    });
    if (updateError) throw updateError;
    if (customTags.length) logTagSuggestions(customTags.join(', '), editMainSel[0]); // tidak ditunggu, jangan blokir alur simpan

    v.name = name; v.categories = finalCats; v.category = finalCats[0] || null;
    v.mode_icon = editModeIcon; v.whatsapp = whatsapp; v.reminder_time = reminderTime || null;
    v.show_whatsapp = showWhatsapp; v.custom_tags = customTags;
    v.fixed_lat = editFixedLat; v.fixed_lng = editFixedLng; v.schedule_text = scheduleText;
    v.location_note = locationNote; v.default_open = defaultOpen;
    v.jam_buka = jamBuka; v.jam_tutup = jamTutup; v.buka_24jam = buka24jam;
    v.hari_buka = hariBuka; v.tutup_libur_nasional = tutupLibur; v.photo_url = photoUrl;
    editPhotoFile = null; editPhotoPreview = photoUrl; editPhotoRemoved = false;
    showToast('Profil toko berhasil diperbarui! ✅');
    renderPedagang();
  } catch (e) {
    errEl.textContent = 'Gagal menyimpan: ' + e.message;
  }
};

let regOpen = false;
document.addEventListener('keydown', function (ev) {
  if (ev.key !== 'Enter' || !ev.target || !ev.target.id) return;
  if (ev.target.id === 'food-q') { ev.preventDefault(); window.__foodAdd(); return; }
  if (ev.target.id === 'pick-whatsapp') { ev.preventDefault(); const p = document.getElementById('pick-pin'); if (p) p.focus(); }
  else if (ev.target.id === 'pick-pin') { ev.preventDefault(); ev.target.blur(); window.__pickVendor(); }
});
window.__openRegister = function () {
  regOpen = true;
  const sec = document.getElementById('reg-section'); if (sec) { sec.hidden = false; sec.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  const btn = document.getElementById('lg-reg-btn'); if (btn) btn.hidden = true;
};
// ---------- REDESAIN TAB TOKO PEDAGANG (ikon SVG + kartu berpanah) ----------
function pdIc(name) {
  const I = {
    box: '<path d="M12 3 4 7v10l8 4 8-4V7l-8-4Z" fill="#FFC857" stroke="#E8590C" stroke-width="1.6" stroke-linejoin="round"/><path d="M4 7l8 4 8-4M12 11v10" fill="none" stroke="#E8590C" stroke-width="1.6" stroke-linejoin="round"/><path d="M8 5.2l8 4" stroke="#E8590C" stroke-width="1.6" stroke-linecap="round"/>',
    store: '<path d="M4 10v9a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-9" fill="#DCEBFF" stroke="#1E3A8A" stroke-width="1.6" stroke-linejoin="round"/><path d="M3 10 4.6 4.5h14.8L21 10Z" fill="#FF5A2D" stroke="#E8590C" stroke-width="1.6" stroke-linejoin="round"/><path d="M3 10a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0" fill="none" stroke="#fff" stroke-width="1.6"/><rect x="9.5" y="14" width="5" height="6" rx=".8" fill="#fff" stroke="#1E3A8A" stroke-width="1.4"/>',
    clock: '<circle cx="12" cy="12" r="8.5" fill="#fff" stroke="#E8590C" stroke-width="2"/><path d="M12 7v5.2l3.2 2" fill="none" stroke="#1E3A8A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.1 8 7.5 9.5 4.4-1.5 7.5-4.9 7.5-9.5V6L12 3Z" fill="#FF5A2D" stroke="#D93A12" stroke-width="1.5" stroke-linejoin="round"/><path d="m8.6 12.2 2.4 2.4 4.6-4.8" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    lock: '<path d="M12 3 4.5 6v5.5c0 4.6 3.1 8 7.5 9.5 4.4-1.5 7.5-4.9 7.5-9.5V6L12 3Z" fill="#FF5A2D" stroke="#D93A12" stroke-width="1.5" stroke-linejoin="round"/><rect x="8.8" y="11" width="6.4" height="5" rx="1" fill="#fff"/><path d="M10 11V9.6a2 2 0 0 1 4 0V11" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>',
    storepin: '<path d="M3 20h12V10H3Z" fill="#DCEBFF" stroke="#1E3A8A" stroke-width="1.5" stroke-linejoin="round"/><path d="M2.4 10 4 5h10.4L16 10Z" fill="#FF5A2D" stroke="#E8590C" stroke-width="1.5" stroke-linejoin="round"/><path d="M5.5 20v-5h4v5" fill="#fff" stroke="#1E3A8A" stroke-width="1.3"/><path d="M18.5 21s3.5-3.1 3.5-5.8a3.5 3.5 0 0 0-7 0c0 2.700 3.500 5.800 3.500 5.800Z" fill="#F43F5E" stroke="#BE123C" stroke-width="1.3"/><circle cx="18.500" cy="15.200" r="1.200" fill="#fff"/>',
    book: '<path d="M12 6.5C10 5 7 4.6 3.5 5v13c3.500-.4 6.500 0 8.500 1.500V6.500Z" fill="#FFE1D6" stroke="#D93A12" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 6.500c2-1.500 5-1.900 8.500-1.500v13c-3.500-.4-6.500 0-8.500 1.500V6.500Z" fill="#FF5A2D" stroke="#D93A12" stroke-width="1.6" stroke-linejoin="round"/><path d="M15 9.500h3M15 12.500h3" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>',
    map: '<path d="m3 7 6-2 6 2 6-2v12l-6 2-6-2-6 2V7Z" fill="#CFEFE0" stroke="#15803D" stroke-width="1.5" stroke-linejoin="round"/><path d="M9 5v12M15 7v12" stroke="#15803D" stroke-width="1.2"/><path d="M12 12.500s3.200-2.800 3.200-5.200a3.200 3.200 0 0 0-6.400 0c0 2.400 3.200 5.200 3.200 5.200Z" fill="#F43F5E" stroke="#BE123C" stroke-width="1.3"/><circle cx="12" cy="7.300" r="1.100" fill="#fff"/>',
    pencil: '<path d="M4 20l1-4.500L16.500 4a2 2 0 0 1 2.800 0l.7.7a2 2 0 0 1 0 2.800L8.500 19 4 20Z" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
    plus: '<path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>',
    check: '<rect x="3.500" y="3.500" width="17" height="17" rx="4" fill="currentColor"/><path d="m8 12.200 3 3 5-5.500" fill="none" stroke="#fff" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round"/>',
    gear: '<circle cx="12" cy="12" r="3.200" fill="none" stroke="currentColor" stroke-width="2.200"/><path d="M12 2.800v2.600M12 18.600v2.600M2.800 12h2.600M18.600 12h2.600M5.500 5.500l1.800 1.800M16.700 16.700l1.800 1.800M5.500 18.500l1.800-1.800M16.700 7.300l1.800-1.800" stroke="currentColor" stroke-width="2.400" stroke-linecap="round"/>',
    share: '<circle cx="6.500" cy="12" r="2.800" fill="#FF5A2D"/><circle cx="17.500" cy="6" r="2.800" fill="#FF5A2D"/><circle cx="17.500" cy="18" r="2.800" fill="#FF5A2D"/><path d="m8.700 10.800 6.600-3.600M8.700 13.200l6.600 3.600" stroke="#E8590C" stroke-width="1.600" stroke-linecap="round"/>',
    wa: '<path d="M12 3.500a8.500 8.500 0 0 0-7.300 12.800L3.500 20.500l4.300-1.100A8.500 8.500 0 1 0 12 3.500Z" fill="currentColor"/><path d="M9 8.500c.3 2.600 2.700 5.200 6 6l1-1.400-1.800-.9-.8.700c-.9-.4-1.700-1.200-2.100-2.100l.7-.8-.9-1.800Z" fill="#25D366"/>',
    megaphone: '<path d="M3.500 10.200v3.600a1 1 0 0 0 1 1H7l9.500 4.200V5L7 9.200H4.500a1 1 0 0 0-1 1Z" fill="#FF5A2D" stroke="#D93A12" stroke-width="1.400" stroke-linejoin="round"/><path d="M7 14.800l1.200 4.400h2.600L9.700 15" fill="#FFB020" stroke="#D93A12" stroke-width="1.200" stroke-linejoin="round"/><path d="M19 9.200a4.200 4.200 0 0 1 0 5.600" fill="none" stroke="#D93A12" stroke-width="1.800" stroke-linecap="round"/>',
    star: '<path d="m12 3.200 2.700 5.600 6.100.9-4.400 4.300 1 6.100L12 17.200l-5.400 2.900 1-6.100L3.200 9.700l6.100-.9L12 3.200Z" fill="#FFB020" stroke="#E8890C" stroke-width="1.400" stroke-linejoin="round"/>',
    headset: '<path d="M5 14v-2a7 7 0 0 1 14 0v2" fill="none" stroke="#2F6FED" stroke-width="2.200" stroke-linecap="round"/><rect x="3.200" y="12.800" width="4.200" height="6.400" rx="1.700" fill="#2F6FED"/><rect x="16.600" y="12.800" width="4.200" height="6.400" rx="1.700" fill="#2F6FED"/><path d="M18.700 19.200c0 1.500-2.100 2.400-4.700 2.400" fill="none" stroke="#2F6FED" stroke-width="1.800" stroke-linecap="round"/>',
    rsec: '<path d="M12 3 4.800 6v5.600c0 4.400 3 7.700 7.200 9.200 4.200-1.500 7.200-4.800 7.200-9.200V6L12 3Z" fill="#fff"/><path d="m8.800 12.200 2.200 2.200 4.200-4.400" fill="none" stroke="#2F6FED" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    rhelp: '<path d="M9.200 9.400a2.900 2.900 0 1 1 4.200 2.600c-.9.500-1.400 1-1.400 2" fill="none" stroke="#fff" stroke-width="2.400" stroke-linecap="round"/><circle cx="12" cy="17.600" r="1.400" fill="#fff"/>',
    rdoc: '<path d="M7 3.500h7l4 4v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1Z" fill="#fff"/><path d="M9 11h6M9 14h6M9 17h4" stroke="#22A559" stroke-width="1.600" stroke-linecap="round"/>',
    play: '<path d="M7 4.800v14.400a1 1 0 0 0 1.500.9l11-7.200a1 1 0 0 0 0-1.700L8.500 3.900A1 1 0 0 0 7 4.800Z" fill="#fff"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2.500" fill="#fff"/>',
    clk: '<circle cx="12" cy="12" r="8.500" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.500V12l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    cam: '<path d="M4 8.500a2 2 0 0 1 2-2h1.600l1.200-1.800h4.400l1.200 1.800H18a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8.500Z" fill="none" stroke="#E8502F" stroke-width="1.800" stroke-linejoin="round"/><circle cx="12" cy="12.500" r="3" fill="none" stroke="#E8502F" stroke-width="1.800"/><circle cx="19" cy="18" r="4" fill="#FF5A2D"/><path d="M19 16v4M17 18h4" stroke="#fff" stroke-width="1.400" stroke-linecap="round"/>',
    minus: '<circle cx="12" cy="12" r="10" fill="#FF5A2D"/><path d="M7.500 12h9" stroke="#fff" stroke-width="2.400" stroke-linecap="round"/>',
    live: '<circle cx="12" cy="12" r="10" fill="#22A559"/><path d="m7.600 12.300 3 3 5.800-6" fill="none" stroke="#fff" stroke-width="2.400" stroke-linecap="round" stroke-linejoin="round"/>',
    target: '<circle cx="11" cy="13" r="8" fill="#fff" stroke="#E5383B" stroke-width="2"/><circle cx="11" cy="13" r="4.800" fill="#fff" stroke="#E5383B" stroke-width="2"/><circle cx="11" cy="13" r="1.800" fill="#E5383B"/><path d="m11 13 8.500-8.500M16.500 3.500v3.600h3.600" fill="none" stroke="#1B2A4E" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    crown: '<path d="M3.500 8.500 8 12l4-6.500 4 6.500 4.500-3.500-1.600 10H5.100L3.500 8.500Z" fill="#FFB020" stroke="#E8890C" stroke-width="1.500" stroke-linejoin="round"/><circle cx="12" cy="14.500" r="1.600" fill="#E5383B"/><rect x="5.200" y="19.200" width="13.600" height="1.800" rx=".9" fill="#E8890C"/>',
    fire: '<path d="M12 2.800c.6 3-1.800 4.200-3.200 6.300C7.500 11 7 12.500 7 14a5 5 0 0 0 10 0c0-2-1-3.500-2-4.600-.2 1.300-.9 2.100-1.800 2.500.5-3-.2-6.500-1.200-9.100Z" fill="#FF5A2D"/><path d="M12 12.500c-1.500 1.500-2.300 2.500-2.300 3.800a2.300 2.300 0 0 0 4.600 0c0-1.200-.8-2.200-2.300-3.800Z" fill="#FFC857"/>',
    person: '<circle cx="12" cy="8.500" r="3.800" fill="#fff"/><path d="M4.500 20.500c0-4.200 3.400-6.700 7.500-6.700s7.500 2.500 7.500 6.700Z" fill="#fff"/>',
    group: '<circle cx="12" cy="8" r="3.200" fill="#fff"/><circle cx="5.800" cy="9.800" r="2.300" fill="#fff"/><circle cx="18.200" cy="9.800" r="2.300" fill="#fff"/><path d="M6.500 19c0-3.600 2.400-5.500 5.500-5.500s5.500 1.900 5.500 5.500Z" fill="#fff"/><path d="M2.500 18c0-2.600 1.500-4 3.600-4 .6 0 1.100.1 1.600.3-1.200 1-1.900 2.300-2 3.700H2.500ZM21.500 18c0-2.600-1.500-4-3.600-4-.6 0-1.100.1-1.600.3 1.200 1 1.900 2.300 2 3.700h3.200Z" fill="#fff"/>',
    bulb: '<path d="M12 3a6 6 0 0 0-3.600 10.800c.7.600 1.100 1.300 1.100 2.200h5c0-.9.400-1.600 1.100-2.200A6 6 0 0 0 12 3Z" fill="#FFD54F" stroke="#E8A90C" stroke-width="1.400" stroke-linejoin="round"/><path d="M9.700 18.200h4.600M10.500 20.500h3" stroke="#B7791F" stroke-width="1.600" stroke-linecap="round"/>',
    hourglass: '<path d="M7 3.500h10M7 20.500h10M8 3.500c0 4 3 4.800 4 8.500-1 3.700-4 4.500-4 8.500m8-17c0 4-3 4.800-4 8.500 1 3.700 4 4.500 4 8.500" fill="none" stroke="#8A6D00" stroke-width="1.800" stroke-linecap="round" stroke-linejoin="round"/>',
    copy: '<rect x="8.500" y="8.500" width="11" height="11" rx="2.500" fill="none" stroke="currentColor" stroke-width="2"/><path d="M15.500 8.500V6.500a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.700 0l3.300-3.300a4 4 0 0 0-5.700-5.700L12 6.300M14 10a4 4 0 0 0-5.700 0L5 13.300A4 4 0 0 0 10.700 19l1.300-1.300" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    sign: '<path d="M6 21V4M6 5h12l-2 3.500L18 12H6" fill="none" stroke="#E8502F" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    save: '<path d="M5 4.500h11.500L19.500 7.500V19a1 1 0 0 1-1 1H5.500a1 1 0 0 1-1-1V5.500a1 1 0 0 1 .5-1Z" fill="none" stroke="#1B2A4E" stroke-width="1.900" stroke-linejoin="round"/><path d="M8 4.500v4.500h7V4.500M8 20v-6h8v6" fill="none" stroke="#1B2A4E" stroke-width="1.900" stroke-linejoin="round"/>',
    wag: '<circle cx="12" cy="12" r="10" fill="#25D366"/><path d="M12 5.800a6.200 6.200 0 0 0-5.300 9.400L5.800 18.200l3.100-.8A6.200 6.200 0 1 0 12 5.800Z" fill="none" stroke="#fff" stroke-width="1.500"/><path d="M9.700 9.400c.2 2.200 2.200 4.300 4.900 5l.9-1.200-1.500-.8-.7.600c-.8-.3-1.400-1-1.800-1.800l.6-.7-.8-1.500Z" fill="#fff"/>',
    dl: '<path d="M12 4v10m0 0-4-4m4 4 4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round"/>',
    chev: '<path d="m9 5 7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.400" stroke-linecap="round" stroke-linejoin="round"/>'
  };
  return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + (I[name] || '') + '</svg>';
}
function pdSoftBtn(onclick, icon, label, extra) {
  return '<button type="button" class="pd-btn" ' + (extra || '') + ' onclick="' + onclick + '"><span class="pd-btn-ic">' + pdIc(icon) + '</span><span class="pd-btn-lb">' + label + '</span><span class="pd-btn-ch">' + pdIc('chev') + '</span></button>';
}
function pdCardHead(icon, title, desc) {
  return '<div class="pd-card-hd"><span class="pd-card-ic">' + pdIc(icon) + '</span><div class="pd-card-tx"><div class="pd-card-tt">' + title + '</div><div class="pd-card-ds">' + desc + '</div></div></div>';
}
(function injectPdTokoCss() {
  if (document.getElementById('pd-toko-css')) return;
  const st = document.createElement('style');
  st.id = 'pd-toko-css';
  st.textContent = `
  .pd-panel,.pd-card,.pd-edit,#sec-nudge{--pdo:var(--brand,#FF5A2D);--pdn:#1B2A4E;--pdsoft:#FFEDE6;--pdsoft2:#FFE3D8;--pdtxt:#D93A12}
  .pd-panel[data-tab="toko"] .pd-sec{display:none}
  .pd-panel[data-tab="toko"] .pd-tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:12px 0 0}
  .pd-panel[data-tab="toko"] .pd-tile{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;gap:8px;padding:14px 4px 12px;border:0;border-radius:18px;background:var(--surface,#fff);box-shadow:0 1px 2px rgba(27,42,78,.05),0 6px 16px -8px rgba(27,42,78,.14);color:var(--pdn);font:700 12px/1.2 'Poppins',system-ui,sans-serif;text-align:center;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:transform .15s}
  .pd-panel[data-tab="toko"] .pd-tile:active{transform:scale(.96)}
  .pd-panel[data-tab="toko"] .pd-tile-ic{display:grid;place-items:center;width:46px;height:46px;border-radius:50%;background:var(--pdsoft);font-size:0}
  .pd-panel[data-tab="toko"] .pd-tile-ic svg{width:26px;height:26px}
  .pd-panel[data-tab="toko"] .pd-tile-lbl{display:block;color:var(--pdn)}
  .pd-panel[data-tab="toko"] .pd-tile-sub{font-size:11px;font-weight:600;color:#15803D}
  .pd-card{margin-top:14px;padding:16px;border-radius:20px;background:var(--surface,#fff);box-shadow:0 1px 2px rgba(27,42,78,.05),0 8px 20px -10px rgba(27,42,78,.16);text-align:left}
  .pd-card-hd{display:flex;gap:12px;align-items:flex-start;margin-bottom:12px}
  .pd-card-ic{flex:0 0 auto;display:grid;place-items:center;width:48px;height:48px;border-radius:50%;background:var(--pdsoft)}
  .pd-card-ic svg{width:28px;height:28px}
  .pd-card-tt{font:700 15px/1.25 'Poppins',system-ui,sans-serif;color:var(--pdn)}
  .pd-card-ds{margin-top:3px;font-size:12px;line-height:1.5;color:var(--text-faint,#7b8499)}
  .pd-btn{display:flex;align-items:center;width:100%;box-sizing:border-box;min-height:44px;padding:0 14px;border:0;border-radius:12px;background:var(--pdsoft);color:var(--pdtxt);font:700 13.5px/1.2 'Poppins',system-ui,sans-serif;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background .15s,transform .1s}
  .pd-btn:active{background:var(--pdsoft2);transform:scale(.99)}
  .pd-btn:focus-visible,.pd-tile:focus-visible,.pd-edit:focus-visible{outline:2px solid var(--pdo);outline-offset:2px}
  .pd-btn-ic{display:grid;place-items:center;width:20px;height:20px;flex:0 0 auto}
  .pd-btn-ic svg{width:20px;height:20px}
  .pd-btn-lb{flex:1;text-align:center;padding:0 6px}
  .pd-btn-ch{display:grid;place-items:center;width:16px;height:16px;flex:0 0 auto}
  .pd-btn-ch svg{width:16px;height:16px}
  .pd-note{display:flex;align-items:center;gap:8px;padding:11px 12px;border-radius:12px;font-size:12px;font-weight:600}
  .pd-note.ok{background:#E8F5EC;color:#166534}
  .pd-note.wait{background:#FFF3CD;color:#8A6D00}
  .pd-note.bad{background:#FEE2E2;color:#991B1B;margin-bottom:10px;font-weight:500;line-height:1.5}
  .pd-pill{display:inline-flex;align-items:center;gap:6px;margin:0 0 12px;padding:4px 10px;border-radius:99px;background:#EEF0F4;color:#4B556B;font-size:11px;font-weight:600}
  .pd-pill::before{content:'';width:7px;height:7px;border-radius:50%;background:currentColor;opacity:.75}
  .pd-pill.on{background:#E8F5EC;color:#166534}
  .pd-fam{display:flex;justify-content:space-between;align-items:center;gap:8px;width:100%;box-sizing:border-box;margin-bottom:8px;padding:10px 12px;border:1.5px solid var(--stroke,#E5E7EB);border-radius:12px;background:transparent;color:var(--pdn);font-size:12.5px;text-align:left;cursor:pointer}
  .pd-fam.cur{border-color:var(--pdo);background:var(--pdsoft)}
  .pd-fam b{font-weight:600}
  .pd-fam small{font-size:11px;color:var(--text-faint,#7b8499);white-space:nowrap}
  .pd-edit{display:flex;align-items:center;width:100%;box-sizing:border-box;min-height:50px;margin-top:14px;padding:0 16px;border:0;border-radius:14px;background:var(--pdo);color:#fff;font:700 12.5px/1.2 'Poppins',system-ui,sans-serif;cursor:pointer;box-shadow:0 10px 20px -10px var(--pdo);-webkit-tap-highlight-color:transparent}
  .pd-edit:active{transform:scale(.99)}
  .pd-edit .pd-btn-ic,.pd-edit .pd-btn-ch{color:#fff}
  #sec-nudge.pd-nudge{display:flex;gap:12px;align-items:flex-start;margin:12px 0 0;padding:14px;border:1px solid #FFD9CB;border-radius:18px;background:var(--pdsoft)}
  #sec-nudge .pd-nudge-ic{flex:0 0 auto;display:grid;place-items:center;width:44px;height:44px}
  #sec-nudge .pd-nudge-ic svg{width:44px;height:44px}
  #sec-nudge .pd-nudge-tx{flex:1;min-width:0}
  #sec-nudge .pd-nudge-tt{font-size:13px;line-height:1.45;font-weight:600;color:var(--pdn)}
  #sec-nudge .pd-nudge-row{display:flex;gap:8px;margin-top:10px}
  #sec-nudge .pd-nudge-go{flex:1;min-height:40px;border:0;border-radius:11px;background:var(--pdo);color:#fff;font:700 13px 'Poppins',system-ui,sans-serif;cursor:pointer}
  #sec-nudge .pd-nudge-no{min-height:40px;padding:0 16px;border:1px solid #FFD9CB;border-radius:11px;background:#fff;color:var(--pdn);font:600 13px 'Poppins',system-ui,sans-serif;cursor:pointer}
  @media (max-width:360px){.pd-panel[data-tab="toko"] .pd-tiles{gap:6px}.pd-panel[data-tab="toko"] .pd-tile{font-size:11px}}
  `;
  document.head.appendChild(st);
})();
// ---------- BERANDA PEDAGANG: TAB ----------
(function injectPdPromoCss() {
  if (document.getElementById('pd-promo-css')) return;
  const st = document.createElement('style'); st.id = 'pd-promo-css';
  st.textContent = `
  /* Tombol WhatsApp seragam: hijau khas WhatsApp (dipakai di semua tombol WA); #15843E dipilih agar teks putih terbaca jelas */
  .pd-wa{background:#15843E!important;box-shadow:0 10px 20px -10px #15843E!important}
  .pd-wa.sm{min-height:46px;font-size:13.5px;border-radius:12px}
  .pd-wa svg{width:22px;height:22px;flex:0 0 auto}
  .pd-btn-gap{height:10px}
  .cp-row{display:flex;align-items:center;gap:12px;margin-top:10px;padding:12px;border-radius:14px;background:#F6F2EE}
  .cp-ic{flex:0 0 auto;display:grid;place-items:center;width:42px;height:42px;border-radius:50%}
  .cp-ic svg{width:24px;height:24px}
  .cp-tx{flex:1;min-width:0}
  .cp-tx b{display:block;font:600 13px/1.3 'Poppins',system-ui,sans-serif;color:#1B2A4E}
  .cp-tx small{display:block;margin-top:1px;font-size:11.5px;line-height:1.4;color:#6F7890}
  .cp-bar{height:7px;margin-top:8px;border-radius:99px;background:#E4DED8;overflow:hidden}
  .cp-bar i{display:block;height:100%;border-radius:99px;background:#FF5A2D;transition:width .3s}
  .cp-bar i.ok{background:#22A559}
  .cp-val{display:flex;align-items:center;gap:6px;flex:0 0 auto;font:600 13px 'Poppins',system-ui,sans-serif;color:#6F7890}
  .cp-val svg{width:20px;height:20px}
  .cp-tip{display:flex;gap:10px;align-items:flex-start;margin-top:12px;padding:12px;border-radius:14px;background:#FFF6E3;font-size:11.5px;line-height:1.5;color:#7A6A4A}
  .cp-tip>svg{flex:0 0 auto;width:24px;height:24px}
  .cp-tip .wa-line{display:flex;gap:6px;align-items:center;margin-top:6px;color:#5A4A2A}
  .cp-tip .wa-line svg{width:20px;height:20px;flex:0 0 auto}
  .cp-tip b.wa{color:#E8502F}
  .cp-done{display:flex;gap:8px;align-items:center;margin-top:10px;padding:12px;border-radius:14px;background:#E6F6EC;color:#15803D;font-weight:700;font-size:12px;line-height:1.45}
  .cp-done svg{width:22px;height:22px;flex:0 0 auto}
  .pd-warn{display:flex;gap:8px;align-items:flex-start;margin-bottom:12px;padding:10px 12px;border:1px solid #FFE08A;border-radius:12px;background:#FFF3CD;font-size:11.5px;line-height:1.5;color:#8A6D00}
  .pd-warn svg{width:18px;height:18px;flex:0 0 auto;margin-top:1px}
  .pd-stats{display:flex;gap:8px;margin-top:4px}
  .pd-stat{flex:1;padding:12px 8px;border-radius:14px;background:#F6F2EE;text-align:center}
  .pd-stat b{display:block;font:800 19px 'Poppins',system-ui,sans-serif;color:#FF5A2D}
  .pd-stat small{display:block;margin-top:2px;font-size:11px;color:#6F7890}
  .pd-promo-sec{margin-top:14px;padding-top:14px;border-top:1px solid #EFE7E0}
  .pd-promo-sec h4{margin:0 0 3px;font:700 14px 'Poppins',system-ui,sans-serif;color:#1B2A4E}
  .pd-promo-row{display:flex;gap:8px;margin-top:10px;align-items:stretch}
  .pd-promo-row input{flex:1;min-width:0}
  .pd-savebtn{flex:0 0 auto;width:52px;display:grid;place-items:center;border:1px solid var(--stroke,#E5E7EB);border-radius:12px;background:#fff;cursor:pointer;padding:0}
  .pd-savebtn svg{width:22px;height:22px}
  .pd-sec2 button{display:flex;align-items:center;justify-content:center;gap:6px}
  .pd-sec2 button svg{width:16px;height:16px;flex:0 0 auto}
  .pd-acc summary svg{width:18px;height:18px;margin-right:8px;flex:0 0 auto}
  .pd-acc summary>span{display:flex;align-items:center}
  `;
  document.head.appendChild(st);
})();
let pdTab = ''; // '' = menu tertutup (tampilan Beranda seperti mockup); ketuk menu untuk membuka panelnya
(function injectPdHomeCss() {
  if (document.getElementById('pd-home-css')) return;
  const st = document.createElement('style'); st.id = 'pd-home-css';
  st.textContent = `
  .pd-greet{display:flex!important;align-items:center;gap:14px;width:100%;box-sizing:border-box;margin:12px 0 0;padding:12px 16px 12px 12px!important;border:0!important;border-radius:20px!important;background:var(--surface,#fff)!important;box-shadow:0 1px 2px rgba(27,42,78,.05),0 8px 20px -10px rgba(27,42,78,.16)!important;text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent}
  .pd-greet .pd-avatar.pd-mascot{flex:0 0 auto;width:66px!important;height:66px!important;border-radius:50%!important;object-fit:cover;object-position:50% 14%;background:#FFE7DB!important}
  .pd-greet-text{flex:1;min-width:0}
  .pd-greet .pd-greet-name{font:700 17px/1.25 'Poppins',system-ui,sans-serif;color:#1B2A4E;word-break:break-word}
  .pd-greet .pd-greet-sub{margin-top:2px;font-size:13px;color:#6F7890}
  .pd-greet .pd-chev{font-size:26px;color:#6F7890;line-height:1}
  .hs-card{margin-top:14px;padding:16px 14px 18px;border-radius:22px;background:var(--surface,#fff);box-shadow:0 1px 2px rgba(27,42,78,.05),0 8px 20px -10px rgba(27,42,78,.16);text-align:center}
  .hs-store{width:104px;height:104px;margin:0 auto;border-radius:24px;display:grid;place-items:center;font-size:54px;background-color:#FFF3EC;background-repeat:no-repeat;background-position:center}
  .hs-store.mode{background-size:contain!important;background-color:transparent}
  .hs-store.photo{background-size:cover!important;border-radius:50%}
  .hs-name{margin-top:6px;font:700 20px/1.25 'Poppins',system-ui,sans-serif;color:#1B2A4E;word-break:break-word}
  .hs-status{display:flex;align-items:center;gap:12px;margin-top:12px;padding:12px;border-radius:16px;text-align:left;background:#FFEDE8}
  .hs-status.on{background:#E6F6EC}
  .hs-sic{flex:0 0 auto;width:40px;height:40px}.hs-sic svg{width:40px;height:40px;display:block}
  .hs-stx{flex:1;min-width:0}
  .hs-st{font:700 16px/1.2 'Poppins',system-ui,sans-serif;color:#C81E1E}
  .hs-status.on .hs-st{color:#15803D}
  .hs-ss{margin-top:3px;font-size:12.5px;line-height:1.45;color:#6F7890}
  .hs-up{flex:0 0 auto;width:86px;padding:10px 6px;border-radius:12px;background:#FFE3D8;text-align:center;cursor:pointer;color:#D93A12;font:600 11.5px/1.25 'Poppins',system-ui,sans-serif;-webkit-tap-highlight-color:transparent}
  .hs-up svg{width:30px;height:30px;display:block;margin:0 auto 4px}
  .hs-up small{display:block;font-weight:500;font-size:11px;color:#E8502F}
  .hs-up img{width:100%;height:46px;object-fit:cover;border-radius:8px;display:block;margin-bottom:4px}
  .hs-note{margin-top:8px;font-size:11px;line-height:1.5;color:var(--text-faint,#7b8499);text-align:left}
  .hs-go{display:flex;align-items:center;justify-content:center;gap:12px;width:100%;box-sizing:border-box;min-height:66px;margin-top:14px;padding:10px 16px;border:0;border-radius:20px;color:#fff;cursor:pointer;background:linear-gradient(135deg,#FF7A47,#FF5A2D);box-shadow:0 12px 22px -12px #FF5A2D;-webkit-tap-highlight-color:transparent;transition:transform .12s}
  .hs-go:active{transform:scale(.985)}
  .hs-go.on{background:linear-gradient(135deg,#F0556A,#D62839);box-shadow:0 12px 22px -12px #D62839}
  .hs-go-ic{width:34px;height:34px;flex:0 0 auto}.hs-go-ic svg{width:34px;height:34px;display:block}
  .hs-go-tx{text-align:left}
  .hs-go-tx b{display:block;font:700 19px/1.15 'Poppins',system-ui,sans-serif;letter-spacing:.2px}
  .hs-go-tx small{display:block;margin-top:2px;font:500 13px/1.3 'Poppins',system-ui,sans-serif;opacity:.95}
  .hs-dur-t{display:flex;align-items:center;gap:8px;margin-top:16px;text-align:left;font:600 13.5px/1.2 'Poppins',system-ui,sans-serif;color:#1B2A4E}
  .hs-dur-t svg{width:20px;height:20px;flex:0 0 auto}
  .hs-dur{display:grid;gap:8px;margin-top:10px}
  .hs-chip{min-height:46px;border:1.5px solid #E9E2DB;border-radius:99px;background:#fff;color:#6F7890;font:600 14px 'Poppins',system-ui,sans-serif;cursor:pointer;-webkit-tap-highlight-color:transparent}
  .hs-chip.picked{background:#FF5A2D;border-color:#FF5A2D;color:#fff;box-shadow:0 8px 16px -8px #FF5A2D}
  /* Menu cepat: Toko / Promosi / Ulasan / Bantuan */
  #pd-tabs.pd-tabs{display:grid;grid-template-columns:repeat(4,1fr);gap:0;margin:14px 0 0;padding:14px 2px 12px;border-radius:20px;background:var(--surface,#fff);box-shadow:0 1px 2px rgba(27,42,78,.05),0 8px 20px -10px rgba(27,42,78,.16)}
  #pd-tabs .pd-tab{position:relative;overflow:visible;gap:8px;padding:0 2px;border-radius:0;background:transparent!important;color:#1B2A4E;font:600 13px/1.15 'Poppins',system-ui,sans-serif;transform:none!important;box-shadow:none!important;animation:none!important}
  #pd-tabs .pd-tab + .pd-tab::before{content:'';position:absolute;left:0;top:14%;height:62%;width:1px;background:#EEE6DF}
  #pd-tabs .pd-tab.on::after{content:none;animation:none}
  #pd-tabs .pd-tab-ic{width:54px;height:54px;border-radius:50%;background:#FFEDE6;font-size:0;animation:none!important}
  #pd-tabs .pd-tab-ic svg{width:30px;height:30px}
  #pd-tabs .pd-tab[data-tab="pesan"] .pd-tab-ic{background:#FFF1D6}
  #pd-tabs .pd-tab[data-tab="bantuan"] .pd-tab-ic{background:#E3EDFF}
  #pd-tabs .pd-tab.on .pd-tab-ic{box-shadow:0 0 0 2.5px #FF5A2D;background-clip:padding-box}
  #pd-tabs .pd-tab.on .pd-tab-lb{color:#D93A12}
  #pd-tabs .pd-tab-badge{top:-2px;right:14px}
  /* Daftar pintasan */
  .hm-rows{margin-top:14px;display:grid;gap:10px}
  .hm-row{display:flex;align-items:center;gap:14px;width:100%;box-sizing:border-box;padding:14px;border:0;border-radius:18px;background:var(--surface,#fff);box-shadow:0 1px 2px rgba(27,42,78,.05),0 6px 16px -10px rgba(27,42,78,.18);text-align:left;cursor:pointer;-webkit-tap-highlight-color:transparent}
  .hm-ric{flex:0 0 auto;display:grid;place-items:center;width:46px;height:46px;border-radius:13px}
  .hm-ric svg{width:28px;height:28px}
  .hm-rtx{flex:1;min-width:0}
  .hm-rtx b{display:block;font:700 15px/1.25 'Poppins',system-ui,sans-serif;color:#1B2A4E}
  .hm-rtx small{display:block;margin-top:2px;font-size:12px;color:#6F7890}
  .hm-chev{width:18px;height:18px;color:#6F7890;flex:0 0 auto}.hm-chev svg{width:18px;height:18px;display:block}
  #hm-nudge-slot:empty{display:none}
  @media (max-width:360px){.hs-go-tx b{font-size:17px}.hs-up{width:84px}}
  `;
  document.head.appendChild(st);
})();

(function injectPdTabCss() {
  if (document.getElementById('pd-tabs-css')) return;
  const st = document.createElement('style');
  st.id = 'pd-tabs-css';
  st.textContent = `
  .pd-tabs{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:16px 0 4px;padding:6px;background:var(--surface-2);border-radius:20px}
  .pd-tab{position:relative;overflow:hidden;display:flex;flex-direction:column;align-items:center;gap:3px;padding:9px 4px 8px;border:0;border-radius:15px;background:transparent;color:var(--text-dim);font:600 11px/1.1 'Poppins',system-ui,sans-serif;cursor:pointer;transition:transform .25s cubic-bezier(.3,1.4,.5,1),background .25s,color .2s,box-shadow .3s;-webkit-tap-highlight-color:transparent}
  .pd-tab-ic{display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:var(--tcs);font-size:16px;transition:background .25s}
  .pd-tab:active{transform:scale(.95)}
  .pd-tab.on{background:linear-gradient(135deg,var(--tc),var(--tc2));color:#fff;transform:translateY(-2px);box-shadow:0 8px 18px -6px var(--tcg);animation:pdGlow 2.6s ease-in-out infinite}
  .pd-tab.on .pd-tab-ic{background:rgba(255,255,255,.26);animation:pdPop .5s cubic-bezier(.3,1.4,.5,1)}
  .pd-tab.on::after{content:'';position:absolute;inset:0;border-radius:inherit;pointer-events:none;background:linear-gradient(110deg,transparent 32%,rgba(255,255,255,.55) 50%,transparent 68%);transform:translateX(-130%);animation:pdShine 3s ease-in-out infinite}
  .pd-tab:focus-visible{outline:2px solid var(--tc);outline-offset:2px}
  .pd-tab-badge{position:absolute;top:4px;right:10px;min-width:16px;height:16px;padding:0 4px;border-radius:99px;background:#EF4444;color:#fff;font-size:11px;line-height:16px;text-align:center}
  .pd-tab-badge[hidden]{display:none}
  .pd-panel[hidden]{display:none}
  .pd-panel.pd-in{animation:pdIn .32s ease-out}
  @keyframes pdShine{0%,50%{transform:translateX(-130%)}100%{transform:translateX(130%)}}
  @keyframes pdGlow{0%,100%{box-shadow:0 8px 18px -6px var(--tcg)}50%{box-shadow:0 10px 24px -4px var(--tcg)}}
  @keyframes pdPop{0%{transform:scale(.55) rotate(-14deg)}60%{transform:scale(1.22) rotate(6deg)}100%{transform:scale(1) rotate(0)}}
  @keyframes pdIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  @media (prefers-reduced-motion:reduce){.pd-tab,.pd-tab.on,.pd-tab.on::after,.pd-tab.on .pd-tab-ic,.pd-panel.pd-in{animation:none!important;transition:none}}
  `;
  document.head.appendChild(st);
})();

window.__pdTab = function (t, scroll) {
  if (!scroll && t === pdTab) t = ''; // ketuk menu yang sedang terbuka = tutup panelnya
  pdTab = t;
  document.querySelectorAll('.pd-tab').forEach(b => {
    const on = b.dataset.tab === t;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.pd-panel').forEach(p => {
    const on = p.dataset.tab === t;
    p.hidden = !on;
    p.classList.remove('pd-in');
    if (on) { void p.offsetWidth; p.classList.add('pd-in'); }
  });
  if (t === 'promosi' && typeof myVendorId !== 'undefined' && myVendorId) renderSharePreview(myVendorId);
  if (!scroll && t) { const bar = document.getElementById('pd-tabs'); if (bar) bar.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
};
window.__hmOpenTab = function (t) { window.__pdTab(t, true); const bar = document.getElementById('pd-tabs'); if (bar) bar.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

function renderPedagang() {
  { const hs = document.getElementById('hero-search'); if (hs) hs.innerHTML = ''; }
  { const tg = document.querySelector('header .tagline'); if (tg) tg.textContent = myVendorId ? 'Jualan Dekat, Rezeki Meningkat' : 'Jajan Enak, Dekat di Sekitar Kamu'; }
  if (!myVendorId) {
    const regVisible = !vendors.length || regOpen || regStep > 0;
    main.innerHTML = `
      ${vendors.length ? `
        <div class="lg-card">
          <div class="lg-top">
            <div class="lg-txt"><h2>Sudah punya<br>akun <span>pedagang?</span></h2><p>Masuk untuk mengaktifkan jualanmu kembali.</p></div>
            <div class="lg-mascot"><img src="icons/maskot.png" alt="" /></div>
          </div>
          <label class="lg-label" for="pick-whatsapp"><span class="lg-ic"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="#25D366"/><path fill="#fff" d="M12 5.2a6.8 6.8 0 0 0-5.85 10.27L5.2 18.8l3.42-.9A6.8 6.8 0 1 0 12 5.2Zm3.9 9.5c-.17.48-.98.92-1.35.95-.35.03-.68.16-2.3-.48-1.95-.77-3.2-2.75-3.3-2.88-.1-.13-.79-1.05-.79-2s.5-1.42.68-1.61c.17-.19.38-.24.5-.24h.36c.12 0 .27-.04.42.32.16.38.53 1.32.58 1.42.05.1.08.21.02.34-.07.13-.1.21-.2.33l-.3.35c-.1.1-.2.2-.09.4.12.19.52.86 1.12 1.39.77.69 1.42.9 1.62 1 .2.1.32.08.43-.05.12-.14.5-.58.63-.78.13-.2.27-.16.45-.1.18.07 1.16.55 1.36.65.2.1.33.15.38.24.05.08.05.5-.12.98Z"/></svg></span>Nomor WhatsApp</label>
          <div class="lg-field"><svg class="lg-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2Z"/></svg><input id="pick-whatsapp" type="tel" value="${pickWhatsappValue.replace(/"/g, '&quot;')}" oninput="window.__updatePickWhatsapp(this.value)" placeholder="08xxxxxxxxxx" autocomplete="tel" enterkeyhint="next" /></div>
          <div class="lg-hint">Nomor akan otomatis disesuaikan ke +62</div>
          <label class="lg-label" for="pick-pin"><span class="lg-ic"><svg viewBox="0 0 24 24" aria-hidden="true"><rect width="24" height="24" rx="7" fill="#FF7A2F"/><path fill="#fff" d="M12 5.5a3 3 0 0 0-3 3V10H8.2c-.66 0-1.2.54-1.2 1.2v5.6c0 .66.54 1.2 1.2 1.2h7.6c.66 0 1.2-.54 1.2-1.2v-5.6c0-.66-.54-1.2-1.2-1.2H15V8.5a3 3 0 0 0-3-3Zm-1.5 3a1.5 1.5 0 0 1 3 0V10h-3V8.5Z"/></svg></span>PIN</label>
          <div class="lg-field"><svg class="lg-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg><input id="pick-pin" type="password" inputmode="numeric" maxlength="6" placeholder="Masukkan PIN 6 digit" autocomplete="current-password" enterkeyhint="go" /><button type="button" class="lg-eye" aria-label="Tampilkan PIN" onclick="var i=document.getElementById('pick-pin'); i.type = i.type === 'password' ? 'tel' : 'password'"><svg class="lg-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg></button></div>
          <div id="pick-error" class="lg-error"></div>
          <button type="button" class="lg-submit" onclick="window.__pickVendor()"><svg class="lg-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/></svg><span>MASUK KE AKUN</span></button>
          <a href="#" class="lg-forgot" onclick="window.__forgotPin(); return false;">Lupa PIN?</a>
          <div class="lg-or"><span>atau</span></div>
          <button type="button" class="lg-reg" id="lg-reg-btn" ${regVisible ? 'hidden' : ''} onclick="window.__openRegister()"><svg class="lg-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 9.5 5 4h14l1.5 5.5M3.5 9.5a2.8 2.8 0 0 0 5.5 0 2.8 2.8 0 0 0 6 0 2.8 2.8 0 0 0 5.5 0M5 12.5V20h14v-7.5"/></svg><span>Daftar sebagai pedagang baru</span><b>›</b></button>
        </div>
        <img class="lg-banner" src="icons/banner-pedagang.png" alt="JajanDekat: Jajanan Favorit, Peluang Besar untuk Pedagang Lokal" />
      ` : ''}

      <div class="vendor-hero" id="reg-section" ${regVisible ? '' : 'hidden'}>
        <div class="reg-hero-art ${regStep > 0 ? 'collapsed' : ''}" id="reg-hero-art"><img src="icons/maskot-daftar.png" alt="Yuk! Daftar di JajanDekat" /></div>
        <div class="vendor-hero-name">Daftar Sebagai Pedagang</div>
        <div class="reg-dots">
          ${[0, 1, 2, 3, 4].map(i => `<div class="reg-dot ${i === regStep ? 'active' : ''} ${i < regStep ? 'done' : ''}"></div>`).join('')}
        </div>
        <div id="reg-step-error" style="color:#f87171;font-size:12px;min-height:14px;text-align:center;margin-top:2px;"></div>
        <div class="reg-wizard">
          <div class="reg-wizard-track" id="reg-wizard-track" style="transform:translateX(-${regStep * 100}%);">

            <div class="reg-step">
              <div class="reg-step-title">1. Nama Usaha</div>
              <div class="reg-step-sub">Nama yang bakal dilihat pembeli di aplikasi</div>
              <input id="reg-name" type="text" value="${regNameValue.replace(/"/g, '&quot;')}" oninput="window.__updateRegField('name', this.value)" placeholder="Nama usaha, misal: Bakso Pak Slamet" />
              <div class="reg-nav-row"><button onclick="window.__regWizardGo(1)">Lanjut</button></div>
            </div>

            <div class="reg-step">
              <div class="reg-step-title">2. Jual Apa Saja?</div>
              <div class="reg-step-sub">Pilih kategori, lalu ketik atau tap jenis jualanmu (maks. 8)</div>
              ${foodPickerHtml('reg')}
              <div class="reg-nav-row"><button class="reg-nav-back" onclick="window.__regWizardGo(-1)">Kembali</button><button onclick="window.__regWizardGo(1)">Lanjut</button></div>
            </div>

            <div class="reg-step">
              <div class="reg-step-title">3. Cara Jualan</div>
              <div class="reg-step-sub">Pilih 1 yang paling sesuai</div>
              <div class="cat-picker-grid">
                ${VENDOR_MODE_OPTIONS.map(m => `
                  <button type="button" class="cat-picker-item ${selectedModeIcon === m.icon ? 'picked' : ''}" onclick="window.__pickModeIcon('${m.icon}')">
                    <div class="cat-picker-icon-wrap"><img src="mode_icons/${m.icon}.png" alt="${m.label}" /></div>
                    <span>${m.label}</span>
                  </button>
                `).join('')}
              </div>
              <div class="reg-photo-box">
                <div class="reg-step-sub" style="margin-top:14px;">Foto utama toko/dagangan (opsional)</div>
                <input id="reg-photo-input" type="file" accept="image/*" style="display:none;" onchange="window.__regPhotoPick(this)" />
                ${regPhotoPreview
                  ? `<div class="reg-photo-preview"><img src="${regPhotoPreview}" alt="Pratinjau foto toko" /><button type="button" class="reg-photo-remove" onclick="window.__regPhotoRemove()">✕ Hapus foto</button></div>`
                  : `<button type="button" class="reg-photo-pick" onclick="window.__openPhotoChooser('reg-photo-input')">📷 Ambil / Pilih Foto</button>`}
                <div class="food-hint" style="margin-top:6px;">Boleh dilewati dan ditambahkan nanti lewat Edit Profil.</div>
                <div style="font-size:11px;color:var(--text-faint);margin-top:4px;line-height:1.5;">Gunakan foto milik sendiri. Anda bertanggung jawab penuh atas foto yang diunggah, termasuk privasi pihak lain yang mungkin ikut terekam.</div>
                ${regPhotoFile ? `
                <label style="display:flex;align-items:flex-start;gap:8px;font-size:11px;color:var(--text-dim);margin-top:8px;cursor:pointer;">
                  <input id="reg-photo-consent" type="checkbox" style="width:16px;height:16px;flex-shrink:0;margin-top:1px;" />
                  <span>Saya konfirmasi foto ini milik saya sendiri dan saya bertanggung jawab penuh atas foto yang saya unggah.</span>
                </label>
                ` : ''}
              </div>
              <div class="reg-nav-row"><button class="reg-nav-back" onclick="window.__regWizardGo(-1)">Kembali</button><button onclick="window.__regWizardGo(1)">Lanjut</button></div>
            </div>

            <div class="reg-step">
              <div class="reg-step-title">4. Nomor & Keamanan Akun</div>
              <div class="reg-step-sub">Nomor WA jadi penanda akun, PIN buat masuk lagi nanti</div>
              <input id="reg-whatsapp" type="tel" value="${regWhatsappValue.replace(/"/g, '&quot;')}" oninput="window.__updateRegField('whatsapp', this.value)" placeholder="Nomor WhatsApp — wajib (contoh: 6281234567890)" />
              <input id="reg-pin" type="tel" inputmode="numeric" maxlength="6" value="${regPinValue.replace(/"/g, '&quot;')}" oninput="window.__updateRegField('pin', this.value)" placeholder="Buat PIN 6 digit (untuk keamanan akun)" />
              <div class="reg-nav-row"><button class="reg-nav-back" onclick="window.__regWizardGo(-1)">Kembali</button><button onclick="window.__regWizardGo(1)">Lanjut</button></div>
            </div>

            <div class="reg-step">
              <div class="reg-step-title">5. Lokasi &amp; jam buka</div>
              <div class="reg-step-sub">Semua bagian ini opsional dan bisa diubah nanti di Edit Profil Toko.</div>
              <div class="reg-step-sub" style="margin-top:10px;">Wilayah tempat berjualan</div>
              ${wilayahPickerHtml()}
              ${renderJadwalFields({ p: 'reg', track: true, reminder: regReminderValue, hasLoc: !!regFixedLat, buka24: regBuka24Value, jamBuka: regJamBukaValue, jamTutup: regJamTutupValue, hari: regHariBukaValue, tutupLibur: regTutupLiburValue, schedule: regScheduleValue, locationNote: regLocationNoteValue, onToggle: 'window.__toggleRegBuka24', onCapture: 'window.__captureRegLocation' })}
              <label style="display:flex;align-items:flex-start;gap:8px;font-size:11px;color:var(--text-dim);margin-top:14px;cursor:pointer;text-align:left;">
                <input id="reg-terms-consent" type="checkbox" style="width:16px;height:16px;flex-shrink:0;margin-top:1px;" />
                <span>Saya menyetujui <a href="terms.html" target="_blank" onclick="event.stopPropagation()" style="color:var(--brand);">Ketentuan Layanan</a> dan <a href="privacy.html" target="_blank" onclick="event.stopPropagation()" style="color:var(--brand);">Kebijakan Privasi</a> JajanDekat.</span>
              </label>
              <div class="reg-nav-row"><button class="reg-nav-back" onclick="window.__regWizardGo(-1)">Kembali</button><button data-reg-submit onclick="window.__registerVendor()">Daftar sekarang</button></div>
            </div>

          </div>
        </div>
        <div id="reg-error" style="color:#f87171;font-size:12px;margin-top:8px;"></div>
      </div>
    `;
    return;
  }

  const v = vendors.find(v => v.id === myVendorId);
  if (!v) { myVendorId = null; localStorage.removeItem('jd_my_vendor_id'); return renderPedagang(); }

  const untilStr = v.active_until
    ? new Date(v.active_until).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
    : null;
  const durations = v.is_premium ? [30, 60, 120, 240, 480] : [30, 60, 120, 240];

  main.innerHTML = `
    ${renderAnnouncementBanner(getRelevantAnnouncementsForVendor(v))}
    ${renderBannerSlider(getRelevantBannersForVendor(v))}
    <button type="button" class="pd-greet" onclick="window.__openEditProfile('${v.id}')">
      <img class="pd-avatar pd-mascot" src="icons/maskot.png" alt="" />
      <span class="pd-greet-text"><div class="pd-greet-name">Halo, ${escapeHtml(v.name)}</div><div class="pd-greet-sub">Terus semangat jualannya!</div>
        <div class="pd-badges">${v.is_premium ? '<span class="pd-badge prem">👑 Unggulan</span>' : ''}${v.verification_status === 'verified' ? '<span class="pd-badge ver">✓ Terverifikasi</span>' : ''}</div></span>
      <span class="pd-chev">›</span>
    </button>
    <div class="hs-card ${v.active ? 'on' : ''}">
      <div class="hs-store ${v.active && v.photo_url ? 'photo' : (v.mode_icon ? 'mode' : '')}" style="${vendorIconStyle(v)}">${vendorIconInner(v)}</div>
      <div class="hs-name">${escapeHtml(v.name)}</div>
      <div class="hs-status ${v.active ? 'on' : 'off'}">
        <span class="hs-sic">${pdIc(v.active ? 'live' : 'minus')}</span>
        <div class="hs-stx">
          <div class="hs-st">${v.active ? 'Sedang Jualan' : 'Belum Jualan Hari Ini'}</div>
          <div class="hs-ss">${v.active ? 'Lokasi & status kamu kelihatan sama pembeli · tutup otomatis jam ' + untilStr : 'Yuk mulai jualan agar toko Anda terlihat oleh lebih banyak pembeli!'}</div>
        </div>
        ${!v.active ? `
          <input type="file" id="photo-input" accept="image/*" style="display:none" onchange="window.__onPhotoSelected(event)" />
          <div id="photo-zone" class="hs-up" role="button" tabindex="0" onclick="window.__openPhotoChooser('photo-input')">
            ${pendingPhotoPreview ? `<img src="${pendingPhotoPreview}" alt="Foto dagangan" /><small>Ganti foto</small>` : `${pdIc('cam')}Upload Foto<small>(opsional)</small>`}
          </div>
        ` : ''}
      </div>
      ${!v.active ? `
        <div class="hs-note">Foto dagangan/gerobak saja. Anda bertanggung jawab penuh atas foto yang diunggah, termasuk privasi pihak lain yang mungkin ikut terekam. Foto tidak pantas atau melanggar akan dihapus tanpa pemberitahuan.</div>
        ${pendingPhotoFile ? `
        <label style="display:flex;align-items:flex-start;gap:8px;font-size:11px;color:var(--text-dim);margin-top:8px;cursor:pointer;text-align:left;">
          <input id="photo-consent" type="checkbox" style="width:16px;height:16px;flex-shrink:0;margin-top:1px;" />
          <span>Saya konfirmasi foto ini milik saya sendiri dan saya bertanggung jawab penuh atas foto yang saya unggah.</span>
        </label>
        ` : ''}
      ` : ''}

      ${v.fixed_lat ? `
        <div style="text-align:left;background:var(--bg);border:1px solid var(--stroke);border-radius:12px;padding:12px;margin-top:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
            <div>
              <div style="font-size:12.5px;font-weight:700;">📍 Lokasi mangkal tetap: ${v.default_open !== false ? '<span style="color:#3DDC97;">Buka</span>' : '<span style="color:#f87171;">Tutup sementara</span>'}</div>
              <div style="font-size:11px;color:var(--text-faint);margin-top:2px;">${v.default_open !== false ? 'Tokomu kelihatan di peta/daftar pembeli walau belum nyalain status di bawah.' : 'Tokomu disembunyikan dari peta/daftar sampai kamu buka lagi.'}</div>
              ${vendorScheduleLabel(v) ? `<div style="font-size:11px;color:var(--text-faint);margin-top:2px;">🕐 ${escapeHtml(vendorScheduleLabel(v))}</div>` : ''}
            </div>
            <button type="button" onclick="window.__toggleDefaultOpen('${v.id}')" style="flex-shrink:0;padding:8px 12px;border-radius:10px;border:none;font-weight:700;font-size:11.5px;${v.default_open !== false ? 'background:var(--surface-2);color:var(--text);' : 'background:#3DDC97;color:#fff;'}">${v.default_open !== false ? 'Tutup Sementara' : 'Buka Lagi'}</button>
          </div>
        </div>
      ` : ''}

      <button type="button" class="hs-go ${v.active ? 'on' : 'off'}" onclick="window.__toggleStatus()">
        <span class="hs-go-ic">${pdIc(v.active ? 'stop' : 'play')}</span>
        <span class="hs-go-tx"><b>${v.active ? 'SELESAI JUALAN' : 'MULAI JUALAN'}</b><small>${v.active ? 'Tekan untuk berhenti' : 'Lokasi & status akan aktif'}</small></span>
      </button>

      ${!v.active ? `
        <div class="hs-dur-t">${pdIc('clk')}<span>Berapa lama Anda jualan?</span></div>
        <div class="hs-dur" style="grid-template-columns:repeat(${durations.length},1fr);">
          ${durations.map(m => `<button type="button" class="hs-chip ${pickedDuration === m ? 'picked' : ''}" onclick="window.__setDuration(${m})">${m < 60 ? m + ' mnt' : (m / 60) + ' jam'}</button>`).join('')}
        </div>
      ` : ''}
    </div>
    <div id="hm-nudge-slot"></div>

    <div class="pd-tabs" id="pd-tabs" role="tablist" aria-label="Menu pedagang">
      <button type="button" class="pd-tab ${pdTab === 'toko' ? 'on' : ''}" data-tab="toko" role="tab" aria-selected="${pdTab === 'toko'}" style="--tc:#FF5A2D;" onclick="window.__pdTab('toko')"><span class="pd-tab-ic">${pdIc('store')}</span><span class="pd-tab-lb">Toko</span></button>
      <button type="button" class="pd-tab ${pdTab === 'promosi' ? 'on' : ''}" data-tab="promosi" role="tab" aria-selected="${pdTab === 'promosi'}" style="--tc:#FF5A2D;" onclick="window.__pdTab('promosi')"><span class="pd-tab-ic">${pdIc('megaphone')}</span><span class="pd-tab-lb">Promosi</span></button>
      <button type="button" class="pd-tab ${pdTab === 'pesan' ? 'on' : ''}" data-tab="pesan" role="tab" aria-selected="${pdTab === 'pesan'}" style="--tc:#FF5A2D;" onclick="window.__pdTab('pesan')"><span class="pd-tab-ic">${pdIc('star')}</span><span class="pd-tab-lb">${CHAT_DALAM_APP_AKTIF ? 'Pesan' : 'Ulasan'}</span><span class="pd-tab-badge" id="pd-badge-pesan" hidden></span></button>
      <button type="button" class="pd-tab ${pdTab === 'bantuan' ? 'on' : ''}" data-tab="bantuan" role="tab" aria-selected="${pdTab === 'bantuan'}" style="--tc:#FF5A2D;" onclick="window.__pdTab('bantuan')"><span class="pd-tab-ic">${pdIc('headset')}</span><span class="pd-tab-lb">Bantuan</span></button>
    </div>
    <div class="pd-panel" data-tab="toko" ${pdTab === 'toko' ? '' : 'hidden'} role="tabpanel">
    <div class="pd-sec"><h2>Kelola Toko</h2></div>
    <div class="pd-tiles">
      <button type="button" class="pd-tile" onclick="window.__openProductManager('${v.id}')"><span class="pd-tile-ic">${pdIc('box')}</span><span class="pd-tile-lbl">Produk</span></button>
      <button type="button" class="pd-tile" onclick="window.__openEditProfile('${v.id}')"><span class="pd-tile-ic">${pdIc('store')}</span><span class="pd-tile-lbl">Profil Toko</span></button>
      <button type="button" class="pd-tile" onclick="window.__openEditProfile('${v.id}')"><span class="pd-tile-ic">${pdIc('clock')}</span><span class="pd-tile-lbl">Jam Operasional</span></button>
      <button type="button" class="pd-tile ${v.verification_status === 'verified' ? 'ok' : ''}" onclick="window.__openVerificationForm('${v.id}')"><span class="pd-tile-ic">${pdIc('shield')}</span><span class="pd-tile-lbl">Verifikasi</span>${v.verification_status === 'verified' ? '<span class="pd-tile-sub">Terverifikasi</span>' : ''}</button>
    </div>
    <div class="pd-card">
      ${pdCardHead('shield', 'Verifikasi Toko', 'Toko terverifikasi tampil dengan badge navy dan lebih dipercaya pembeli.')}
      ${v.verification_status === 'verified' ? `
        <div class="pd-note ok">✓ Toko Anda sudah terverifikasi</div>
      ` : v.verification_status === 'pending' ? `
        <div class="pd-note wait">🕐 Pengajuan sedang ditinjau admin (biasanya 1-2 hari kerja)</div>
      ` : `
        ${v.verification_status === 'rejected' ? `<div class="pd-note bad">Pengajuan sebelumnya belum disetujui. Silakan ajukan ulang.</div>` : ''}
        ${pdSoftBtn("window.__openVerificationForm('" + v.id + "')", 'check', 'Ajukan Verifikasi Toko')}
      `}
    </div>

${renderLapakCabangCard(v)}

    <div class="pd-card">
      ${pdCardHead('book', 'Ceritakan Kisah Dagangan Anda', 'Kisah, perjuangan, atau momen berkesan selama berjualan — bisa ditampilkan di halaman Artikel JajanDekat setelah ditinjau admin.')}
      ${pdSoftBtn("window.__openVendorStoryForm('" + v.id + "')", 'pencil', 'Ajukan Cerita Dagangan')}
    </div>

    <div class="pd-card" id="jd-track-card">
      ${pdCardHead('map', 'Catat Rute Jualan Saya', 'Opsional. Bantu JajanDekat mengenali jalur dan jam Anda biasa lewat. Bisa dicabut kapan saja.')}
      <div id="jd-track-state">${jdTrackStateHtml()}</div>
      <div id="jd-wake-row">${jdWakeRowHtml()}</div>
      ${pdSoftBtn("window.__openTrackConsent('" + v.id + "')", 'gear', 'Atur izin jejak rute')}
    </div>

    <button type="button" class="pd-edit" onclick="window.__openEditProfile('${v.id}')"><span class="pd-btn-ic">${pdIc('pencil')}</span><span class="pd-btn-lb">Edit Profil Toko (nama, mode jualan, kategori)</span><span class="pd-btn-ch">${pdIc('chev')}</span></button>

    </div>
    <div class="pd-panel" data-tab="promosi" ${pdTab === 'promosi' ? '' : 'hidden'} role="tabpanel">
<div class="pd-card" id="share-card">
      ${pdCardHead('share', 'Bagikan Toko Saya', 'Siapa saja yang scan atau klik otomatis mengikuti Anda dan dapat kabar saat Anda jualan.')}
      <div class="pd-seg" role="group" aria-label="Ukuran gambar">
        <button type="button" data-fmt="chat" class="${shareFormat === 'chat' ? 'on' : ''}" aria-pressed="${shareFormat === 'chat'}" onclick="window.__setShareFormat('chat','${v.id}')">Chat (4:5)</button>
        <button type="button" data-fmt="status" class="${shareFormat === 'status' ? 'on' : ''}" aria-pressed="${shareFormat === 'status'}" onclick="window.__setShareFormat('status','${v.id}')">Status WA (9:16)</button>
      </div>
      <div id="share-preview-box" class="pd-prev"><div class="pd-prev-msg">Membuat pratinjau…</div></div>
      <button type="button" class="pd-wa" onclick="window.__shareStatusImage('${v.id}')">${pdIc('wa')}<span>Bagikan ke WhatsApp</span></button>
      <div class="pd-sec2">
        <button type="button" onclick="window.__copyVendorLink('${v.id}')">${pdIc('copy')}<span>Salin link toko</span></button>
        <button type="button" onclick="window.__shareVendorLink('${v.id}')">${pdIc('link')}<span>Bagikan link saja</span></button>
      </div>
      <div class="pd-linkline">${escapeHtml(vendorLinkFor(v) || '')}</div>
      <details class="pd-acc">
        <summary><span>${pdIc('sign')}Kartu QR untuk akrilik QRIS</span></summary>
        <div class="pd-card-ds">Tempel di belakang akrilik QRIS Anda. Ukuran A6 (10,5 × 14,8 cm), siap cetak. Pembeli yang scan otomatis mengikuti toko Anda.</div>
        ${pdSoftBtn("window.__kartuAkrilik('" + v.id + "',true)", 'dl', 'Unduh Kartu (dengan maskot)')}
        <div style="height:8px;"></div>
        ${pdSoftBtn("window.__kartuAkrilik('" + v.id + "',false)", 'dl', 'Unduh Kartu (polos)')}
      </details>
    </div>

<div class="pd-card" id="campaign-card">
      ${pdCardHead('target', 'Kampanye: Rekrut & Dapat Premium Gratis', 'Ajak 1 pedagang lain (yang benar-benar aktif jualan) + 10 pembeli baru lewat link Anda, dapat 1 bulan Premium GRATIS.')}
      <div id="campaign-progress">Memuat progres...</div>
    </div>

    <div class="pd-card">
      ${v.is_premium ? `
        ${(() => {
          if (!v.premium_until) return '';
          const daysLeft = Math.ceil((new Date(v.premium_until) - new Date()) / (1000 * 60 * 60 * 24));
          if (daysLeft > 10) return '';
          const untilStr = new Date(v.premium_until).toLocaleDateString('id-ID', { day: 'numeric', month: 'long' });
          return `
            <div class="pd-warn">${pdIc('hourglass')}<div>
              ${daysLeft <= 0
                ? `Premium Anda <b>sudah habis</b>. Hubungi admin untuk perpanjang.`
                : `Premium Anda akan habis dalam <b>${daysLeft} hari</b> (${untilStr}). Hubungi admin untuk perpanjang.`}
            </div></div>`;
        })()}
        ${pdCardHead('crown', 'Akun Premium Aktif', 'Terima kasih sudah mendukung JajanDekat!')}
        <div class="pd-stats">
          <div class="pd-stat"><b id="premium-follow-count">...</b><small>Pengikut</small></div>
          <div class="pd-stat"><b>8 jam</b><small>Durasi maks.</small></div>
        </div>
      ` : `
        ${pdCardHead('crown', 'Upgrade ke Premium', 'Tampil di atas daftar + badge terpercaya')}
        <button type="button" class="pd-wa sm" onclick="window.__requestPremium('${v.id}')">${pdIc('wa')}<span>Hubungi Admin via WhatsApp</span></button>
      `}
    </div>

    <div class="pd-card" id="vendor-promo-card">
      ${isPromoActive(v) ? `
        ${pdCardHead('fire', 'Promo Lokal Aktif', 'Sampai ' + new Date(v.promo_until).toLocaleString('id-ID', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) + ' — kartu Anda disorot & tampil lebih atas.')}
      ` : `
        ${pdCardHead('megaphone', 'Promosi Lokal Harian', 'Sorot kartu Anda ke posisi atas mulai Rp10rb/hari — cocok buat hari ramai/dagangan baru')}
        <button type="button" class="pd-wa sm" onclick="window.__requestPromo('${v.id}')">${pdIc('wa')}<span>Pasang Promosi via WhatsApp</span></button>
      `}
      <div class="pd-promo-sec">
        <h4>Tulisan promo di kartu</h4>
        <div class="pd-card-ds" style="margin:0 0 10px;">Tampil di pita oranye pada foto kartu Anda saat promo aktif. Tulis <b>singkat</b> (maks. ±20 huruf) supaya terbaca penuh. Ketuk salah satu pilihan di bawah, atau tulis sendiri.</div>
        <div class="promo-chips">${PROMO_CHIPS.map(t => `<button type="button" class="promo-chip" onclick="window.__promoPick(this.textContent)">${t}</button>`).join('')}</div>
        <div class="pd-promo-row">
          <input id="promo-text-input" type="text" maxlength="80" value="${(v.promo_text || '').replace(/"/g, '&quot;')}" placeholder="Contoh: Diskon 20%" oninput="window.__promoCount()" style="flex:1;" />
          <button onclick="window.__savePromoText('${v.id}')" class="pd-savebtn" aria-label="Simpan tulisan promo">${pdIc('save')}</button>
        </div>
        <div style="display:flex;justify-content:space-between;gap:8px;margin-top:4px;font-size:11px;">
          <span id="promo-hint" style="color:var(--text-faint);">${promoGuideState(v.promo_text).hint}</span>
          <span id="promo-count" style="color:${promoGuideState(v.promo_text).color};white-space:nowrap;">${promoGuideState(v.promo_text).count}</span>
        </div>
        <div style="font-size:11px;color:var(--text-faint);margin:8px 0 4px;">Tampilan di kartu:</div>
        <div class="promo-preview"><span id="promo-preview-text" class="promo-preview-rb">${escapeHtml(promoGuideState(v.promo_text).preview)}</span></div>
        <div id="promo-text-error" style="color:#f87171;font-size:11px;margin-top:4px;"></div>
      </div>
    </div>
    </div><!-- tutup panel promosi (sebelumnya hilang, bikin panel Ulasan & Bantuan ikut tersembunyi) -->
    <div class="pd-panel" data-tab="pesan" ${pdTab === 'pesan' ? '' : 'hidden'} role="tabpanel">
    ${CHAT_DALAM_APP_AKTIF ? `
    <div class="vendor-hero" style="margin-top:14px; text-align:left;">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
        <span style="font-size:20px;">💬</span>
        <div>
          <div style="font-family:'Poppins';font-weight:700;font-size:13.5px;">Pesan Pembeli</div>
          <div style="font-size:11px;color:var(--text-faint);margin-top:1px;">${vendorChatEnabled(v) ? 'Chat langsung dari pembeli lewat app, gratis, tanpa perlu nomor WA Anda.' : 'Chat dalam app khusus pedagang Premium. Upgrade Premium untuk menerima pesan langsung dari pembeli.'}</div>
        </div>
      </div>
      ${vendorChatEnabled(v) ? `<div id="vendor-chat-inbox"><div style="color:var(--text-faint);font-size:11.5px;">Memuat pesan...</div></div>` : ''}
    </div>
    ` : ''}

    <div class="vendor-hero" style="margin-top:14px; text-align:left;">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
        <span style="font-size:20px;">💬</span>
        <div>
          <div style="font-family:'Poppins';font-weight:700;font-size:13.5px;">Ulasan dari Pembeli (Privat)</div>
          <div style="font-size:11px;color:var(--text-faint);margin-top:1px;">Cuma Anda & admin yang bisa lihat ini — jadikan masukan buat perbaikan</div>
        </div>
      </div>
      <div id="my-reviews-list" style="font-size:12px;color:var(--text-faint);">Memuat ulasan...</div>
    </div>

    
    </div>
    <div class="pd-panel" data-tab="bantuan" ${pdTab === 'bantuan' ? '' : 'hidden'} role="tabpanel">
    <button type="button" class="pd-help" onclick="window.__openGuideModal('pedagang')"><span class="pd-help-ic">🧭</span><span class="pd-share-text"><b>Panduan Penggunaan</b><small>Pelajari cara pakai aplikasi</small></span><span class="pd-chev">›</span></button>
    <button type="button" class="pd-help" onclick="window.__openFaqModal()"><span class="pd-help-ic">?</span><span class="pd-share-text"><b>Butuh Bantuan?</b><small>Lihat FAQ atau hubungi kami</small></span><span class="pd-chev">›</span></button>
    <button type="button" class="pd-help" onclick="window.__openSecurityModal()"><span class="pd-help-ic">🔐</span><span class="pd-share-text"><b>Keamanan Akun</b><small>Ganti PIN &amp; atur pemulihan PIN</small></span><span class="pd-chev">›</span></button>
    <button class="follow-btn" style="margin-top:8px;width:100%;padding:10px;" onclick="window.__logoutVendor()">Ganti akun pedagang</button>
    <a href="privacy.html" style="display:block;text-align:center;font-size:11px;color:var(--text-faint);margin-top:12px;text-decoration:underline;">Kebijakan Privasi</a>
    <a href="terms.html" style="display:block;text-align:center;font-size:11px;color:var(--text-faint);margin-top:6px;text-decoration:underline;">Ketentuan Layanan</a>
    <a href="investor.html" style="display:block;text-align:center;font-size:11px;color:var(--text-faint);margin-top:6px;text-decoration:underline;">Tentang &amp; Kemitraan</a>
    </div>

    <div class="hm-rows">
      <button type="button" class="hm-row" onclick="window.__openSecurityModal()"><span class="hm-ric" style="background:linear-gradient(135deg,#4C8DFF,#2F6FED);">${pdIc('rsec')}</span><span class="hm-rtx"><b>Keamanan Akun</b><small>Lindungi akun dan data usaha Anda</small></span><span class="hm-chev">${pdIc('chev')}</span></button>
      <button type="button" class="hm-row" onclick="window.__hmOpenTab('bantuan')"><span class="hm-ric" style="background:linear-gradient(135deg,#9B7BFF,#6D45E8);">${pdIc('rhelp')}</span><span class="hm-rtx"><b>Pusat Bantuan</b><small>Panduan, FAQ dan kontak layanan</small></span><span class="hm-chev">${pdIc('chev')}</span></button>
      <button type="button" class="hm-row" onclick="window.open('terms.html','_blank')"><span class="hm-ric" style="background:linear-gradient(135deg,#34D27B,#1FA85A);">${pdIc('rdoc')}</span><span class="hm-rtx"><b>Syarat &amp; Ketentuan</b><small>Ketentuan penggunaan aplikasi</small></span><span class="hm-chev">${pdIc('chev')}</span></button>
    </div>
  `;

  initAnnSlider();
  renderVendorQr(v.id);
  renderSharePreview(v.id);
  loadMyReviews(v.id);
  loadSecurityNudge();

  if (v.is_premium) {
    sb.rpc('jd_count_followers', { p_vendor_id: v.id }).then(({ data }) => {
      const el = document.getElementById('premium-follow-count');
      if (el) el.textContent = (data && data[0] && data[0].total) ?? 0;
    });
  }

  loadCampaignProgress(v.id);
  loadVendorChatInbox(v.id);
}

async function loadVendorChatInbox(vendorId) {
  const el = document.getElementById('vendor-chat-inbox');
  if (!el) return;
  const { data: threads, error } = await sb.from('chat_threads').select('id,buyer_device_id,last_message_at,last_message_preview').eq('vendor_id', vendorId).order('last_message_at', { ascending: false }).limit(30);
  if (!el) return;
  if (error) { el.innerHTML = `<div style="color:#f87171;font-size:11.5px;">Gagal memuat pesan.</div>`; return; }
  if (!threads || !threads.length) { el.innerHTML = `<div style="color:var(--text-faint);font-size:11.5px;">Belum ada pesan dari pembeli.</div>`; return; }

  const threadIds = threads.map(t => t.id);
  const { data: unreadRows } = await sb.from('chat_messages').select('thread_id').eq('sender', 'buyer').is('read_at', null).in('thread_id', threadIds);
  const unreadCount = {};
  (unreadRows || []).forEach(r => { unreadCount[r.thread_id] = (unreadCount[r.thread_id] || 0) + 1; });
  { const tot = Object.values(unreadCount).reduce((x, y) => x + y, 0), bd = document.getElementById('pd-badge-pesan'); if (bd) { bd.textContent = tot > 9 ? '9+' : tot; bd.hidden = !tot; } }

  el.innerHTML = threads.map(t => {
    const label = 'Pembeli #' + t.buyer_device_id.slice(-5).toUpperCase();
    const unread = unreadCount[t.id] || 0;
    const timeStr = new Date(t.last_message_at).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return `
      <div onclick="window.__openVendorChatThread('${t.id}','${label}')" style="display:flex;align-items:center;gap:8px;padding:10px 4px;border-bottom:1px solid var(--stroke);cursor:pointer;">
        <div style="width:34px;height:34px;border-radius:50%;background:var(--bg);display:flex;align-items:center;justify-content:center;font-size:16px;flex-shrink:0;">🙋</div>
        <div style="flex:1;min-width:0;">
          <div style="font-size:12.5px;font-weight:700;">${label} ${unread ? `<span style="background:#f87171;color:#fff;border-radius:10px;padding:1px 7px;font-size:11px;margin-left:4px;">${unread} baru</span>` : ''}</div>
          <div style="font-size:11px;color:var(--text-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(t.last_message_preview || '')}</div>
        </div>
        <div style="font-size:11px;color:var(--text-faint);flex-shrink:0;">${timeStr}</div>
      </div>
    `;
  }).join('');
}

async function loadCampaignProgress(vendorId) {
  const el = document.getElementById('campaign-progress');
  if (!el) return;

  const [{ data: recruitedVendors }, { data: followerCounts }] = await Promise.all([
    sb.from('vendors').select('id,name,activation_count').eq('referred_by_vendor_id', vendorId),
    sb.rpc('jd_count_followers', { p_vendor_id: vendorId }),
  ]);

  const validVendorRecruit = (recruitedVendors || []).find(r => r.activation_count >= 3);
  const vendorDone = !!validVendorRecruit;
  const referredBuyers = (followerCounts && followerCounts[0] && followerCounts[0].via_referral_count) ?? 0;
  const buyerCount = Math.min(referredBuyers ?? 0, 10);
  const buyerDone = buyerCount >= 10;
  const allDone = vendorDone && buyerDone;

  const okIc = pdIc('live');
  el.innerHTML = `
    <div class="cp-row">
      <span class="cp-ic" style="background:#22A559;">${pdIc('person')}</span>
      <div class="cp-tx">
        <b>1 pedagang aktif direkrut</b>
        <small>${vendorDone ? escapeHtml(validVendorRecruit.name) : '— belum ada yang memenuhi syarat'}</small>
        <div class="cp-bar"><i class="${vendorDone ? 'ok' : ''}" style="width:${vendorDone ? 100 : 0}%;"></i></div>
      </div>
      <span class="cp-val">${vendorDone ? 1 : 0}/1 ${vendorDone ? okIc : ''}</span>
    </div>
    <div class="cp-row">
      <span class="cp-ic" style="background:#2F6FED;">${pdIc('group')}</span>
      <div class="cp-tx">
        <b>10 pembeli baru lewat link Anda</b>
        <div class="cp-bar"><i class="${buyerDone ? 'ok' : ''}" style="width:${(buyerCount / 10) * 100}%;"></i></div>
      </div>
      <span class="cp-val">${buyerCount}/10 ${buyerDone ? okIc : ''}</span>
    </div>
    ${allDone
      ? `<div class="cp-done">${okIc}<span>Syarat terpenuhi! Admin akan meninjau dan mengaktifkan Premium Anda dalam 1-2 hari.</span></div>`
      : `<div class="cp-tip">${pdIc('bulb')}<div>Pedagang dihitung sah setelah aktif jualan minimal 3x. Pembeli dihitung dari yang follow lewat link/QR Anda.<div class="wa-line">${pdIc('wag')}<span>Pakai tombol <b class="wa">"Bagikan ke WhatsApp"</b> di atas untuk kejar target ini.</span></div></div></div>`}
  `;
}

// ---------- PENANDA ULASAN RENDAH (tanpa PIN, dikenali dari perangkat pemilik toko) ----------
// Tanpa ini pedagang baru tahu ada ulasan rendah kalau membuka daftar ulasan & memasukkan PIN.
// Dicek saat app dibuka, saat kembali ke app, dan tiap 2 menit selama app terbuka: titik merah di tab Pedagang + toast.
let lastPendingNotified = 0;
let reviewAlertTimer = null;

function setPedagangDot(n) {
  const btn = document.getElementById('btn-pedagang');
  if (!btn) return;
  let dot = btn.querySelector('.review-dot');
  if (n > 0) {
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'review-dot';
      dot.style.cssText = 'display:inline-block;min-width:16px;height:16px;padding:0 4px;margin-left:6px;border-radius:999px;background:#ef4444;color:#fff;font-size:11px;font-weight:800;line-height:16px;text-align:center;';
      btn.appendChild(dot);
    }
    dot.textContent = n > 9 ? '9+' : String(n);
  } else if (dot) {
    dot.remove();
  }
}

async function checkMyPendingReviews() {
  if (!sb || !myVendorId) { lastPendingNotified = 0; setPedagangDot(0); return 0; }
  try {
    const { data: n, error } = await sb.rpc('count_my_pending_reviews');
    if (error) return 0;
    const cnt = n || 0;
    setPedagangDot(cnt);
    if (cnt > lastPendingNotified) {
      showToast(`Ada ${cnt} ulasan rendah yang perlu Anda tindaklanjuti. Buka tab Pedagang → Ulasan.`);
    }
    lastPendingNotified = cnt;
    return cnt;
  } catch (e) { console.error('Gagal cek ulasan rendah:', e); return 0; }
}

function startReviewAlertWatch() {
  checkMyPendingReviews();
  if (reviewAlertTimer) clearInterval(reviewAlertTimer);
  reviewAlertTimer = setInterval(checkMyPendingReviews, 120000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkMyPendingReviews(); });
}

async function loadMyReviews(vendorId) {
  const el = document.getElementById('my-reviews-list');
  if (!el) return;
  const revealBtn = (label, urgent) => `<button class="follow-btn" style="width:100%;padding:10px;${urgent ? 'background:#f87171;color:#fff;border-color:#f87171;' : ''}" onclick="window.__revealMyReviews('${vendorId}')">${label}</button>`;
  el.innerHTML = revealBtn('🔒 Tap untuk lihat ulasan (perlu PIN)', false);
  try {
    let n = 0;
    if (myVendorPin !== null) {
      // PIN sudah diketahui di sesi ini -> hitungan paling akurat (dicek di server dengan PIN)
      const { data, error } = await sb.rpc('count_pending_reviews', { p_vendor_id: vendorId, p_pin: myVendorPin });
      if (!error) { n = data || 0; setPedagangDot(n); lastPendingNotified = n; }
    } else {
      n = await checkMyPendingReviews(); // tanpa PIN, dikenali dari perangkat pemilik toko
    }
    if (n > 0) el.innerHTML = revealBtn(`⚠️ ${n} ulasan rendah perlu ditindaklanjuti — tap untuk lihat${myVendorPin === null ? ' (perlu PIN)' : ''}`, true);
  } catch (e) { console.error('Gagal menghitung ulasan rendah:', e); }
}

window.__revealMyReviews = async function (vendorId) {
  const el = document.getElementById('my-reviews-list');
  if (!el) return;
  let pin = myVendorPin;
  if (pin === null) {
    pin = prompt('Masukkan PIN akun Anda:');
    if (pin === null) return;
    pin = pin.trim();
  }
  el.innerHTML = 'Memuat...';
  const { data, error } = await sb.rpc('get_my_reviews', { p_vendor_id: vendorId, p_pin: pin });
  if (error) { el.innerHTML = `<span style="color:#f87171;">PIN salah atau gagal memuat.</span>`; return; }
  myVendorPin = pin;
  if (!data || data.length === 0) { el.innerHTML = 'Belum ada ulasan masuk.'; return; }
  // Yang perlu ditindaklanjuti ditaruh paling atas
  const rows = [...data].sort((a, b) => (b.status === 'pending_review') - (a.status === 'pending_review'));
  const pendingN = rows.filter(r => r.status === 'pending_review').length;
  const summary = pendingN > 0
    ? `<div style="font-size:11px;background:#fef2f2;color:#b91c1c;border-radius:10px;padding:8px 10px;margin-bottom:6px;line-height:1.5;">⚠️ <b>${pendingN} ulasan rendah</b> belum ditindaklanjuti. Ulasan 1–2★ tidak tampil publik dan tidak dihitung ke rating toko. Baca masukannya, perbaiki layanan Anda, lalu tandai selesai.</div>`
    : '';
  el.innerHTML = summary + rows.map(r => `
    <div style="padding:8px 0;border-bottom:1px solid var(--stroke);">
      <div style="display:flex;align-items:center;gap:6px;">
        <span style="color:#F5A623;font-size:13px;">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
        ${r.status === 'pending_review' ? '<span style="font-size:11px;font-weight:700;color:#fff;background:#f87171;padding:2px 7px;border-radius:999px;">⚠️ ' + (CHAT_DALAM_APP_AKTIF ? 'Menunggu Anda balas' : 'Perlu ditindaklanjuti') + '</span>' : ''}
        ${r.status === 'resolved' ? '<span style="font-size:11px;font-weight:700;color:var(--aktif);background:var(--aktif-dim);padding:2px 7px;border-radius:999px;">✓ Sudah ditindaklanjuti</span>' : ''}
      </div>
      ${r.comment ? `<div style="font-size:12px;color:var(--text);margin-top:3px;">${escapeHtml(r.comment)}</div>` : ''}
      <div style="font-size:11px;color:var(--text-faint);margin-top:2px;">${new Date(r.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
      ${r.status === 'pending_review' ? `<button class="follow-btn" style="margin-top:6px;padding:6px 10px;font-size:11px;" onclick="window.__resolveReview('${vendorId}','${r.id}')">✓ Tandai sudah ditindaklanjuti</button>` : ''}
    </div>
  `).join('');
};

// Pengganti alur lama "balas lewat chat": pedagang menandai ulasan rendah sebagai sudah ditindaklanjuti (butuh PIN, dicek di server).
window.__resolveReview = async function (vendorId, reviewId) {
  if (myVendorPin === null) { showToast('Buka daftar ulasan lagi dan masukkan PIN dulu.'); return; }
  const { error } = await sb.rpc('resolve_review', { p_vendor_id: vendorId, p_pin: myVendorPin, p_review_id: reviewId });
  if (error) { showToast('Gagal menandai ulasan. Coba lagi.'); return; }
  showToast('Ulasan ditandai sudah ditindaklanjuti ✓');
  lastPendingNotified = 0;
  checkMyPendingReviews();
  window.__revealMyReviews(vendorId);
};

function vendorLinkFor(v) {
  return v && v.slug ? `${location.origin}${location.pathname}?toko=${encodeURIComponent(v.slug)}` : '';
}
window.__copyVendorLink = function (vendorId) {
  const v = vendors.find(x => x.id === vendorId);
  const link = vendorLinkFor(v);
  if (!link) { showToast('Link toko belum tersedia. Muat ulang app.'); return; }
  if (navigator.clipboard) navigator.clipboard.writeText(link).then(() => showToast('Link toko disalin.'), () => prompt('Salin link ini:', link));
  else prompt('Salin link ini:', link);
};
window.__shareVendorLink = function (vendorId) {
  const v = vendors.find(x => x.id === vendorId);
  const link = vendorLinkFor(v);
  if (!v || !link) { showToast('Link toko belum tersedia. Muat ulang app.'); return; }
  const text = `Cek ${v.name} di JajanDekat — lihat dulu apakah lagi jualan: ${link}`;
  if (navigator.share) navigator.share({ title: v.name, text, url: link }).catch(() => {});
  else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
};

function followLinkFor(vendorId) {
  const code = vendorId.slice(0, 6).toUpperCase();
  return `${location.origin}${location.pathname}?follow=${code}`;
}

function renderVendorQr(vendorId) {
  const box = document.getElementById('vendor-qr-box');
  if (!box || typeof QRCode === 'undefined') return;
  box.innerHTML = '';
  new QRCode(box, {
    text: followLinkFor(vendorId),
    width: 160, height: 160,
    colorDark: '#201A13', colorLight: '#ffffff',
  });
}

// ---------- GENERATOR GAMBAR STATUS (canvas, otomatis terisi nama/status/link) ----------
function loadImageSafe(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Generate QR jadi <canvas> tersembunyi (dites: dipakai teks yang SAMA persis dengan QR yang sudah terbukti bisa di-scan di kotak QR utama)
function generateQrCanvas(text, size) {
  return new Promise((resolve) => {
    const temp = document.createElement('div');
    temp.style.cssText = 'position:fixed;left:-9999px;top:-9999px;';
    document.body.appendChild(temp);
    try {
      new QRCode(temp, { text, width: size, height: size, colorDark: '#201A13', colorLight: '#ffffff', correctLevel: QRCode.CorrectLevel.M });
      // qrcodejs merender sinkron, tapi kasih 1 tick biar pasti selesai
      setTimeout(() => {
        const canvas = temp.querySelector('canvas');
        const img = temp.querySelector('img');
        if (canvas) {
          resolve(canvas);
        } else if (img && img.src) {
          const fallbackImg = new Image();
          fallbackImg.onload = () => resolve(fallbackImg);
          fallbackImg.src = img.src;
        } else {
          resolve(null);
        }
        document.body.removeChild(temp);
      }, 50);
    } catch (e) {
      console.error('Gagal generate QR untuk gambar:', e);
      document.body.removeChild(temp);
      resolve(null);
    }
  });
}

// ---------- GAMBAR BAGIKAN TOKO (chat 4:5 / Status WA 9:16) — gaya sama dengan kartu akrilik ----------
const SHARE_LAYOUT = {
  chat:   { W: 1080, H: 1350, logoY: 22,  logoH: 84,  wordY: 164, wordPx: 60, tagY: 198, tagPx: 24, sheetTop: 216, chipY: 246, chipH: 64, chipPx: 28, idY: 338, idD: 112, nameMax: 46, qrY: 476, panel: 650, instrY: 1190, instrPx: 38, subY: 1236, subPx: 27, urlY: 1304, urlPx: 32 },
  status: { W: 1080, H: 1920, logoY: 170, logoH: 120, wordY: 385, wordPx: 84, tagY: 432, tagPx: 32, sheetTop: 456, chipY: 504, chipH: 80, chipPx: 34, idY: 620, idD: 140, nameMax: 54, qrY: 814, panel: 740, instrY: 1640, instrPx: 44, subY: 1694, subPx: 31, urlY: 1772, urlPx: 38 }
};
async function generateVendorShareImage(v, vendorName, format) {
  const L = SHARE_LAYOUT[format] || SHARE_LAYOUT.chat;
  const W = L.W, H = L.H, cx = W / 2;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const FF = "'Poppins', 'Segoe UI', Roboto, sans-serif";
  try { await Promise.all([document.fonts.load(`700 40px ${FF}`), document.fonts.load(`500 40px ${FF}`), document.fonts.load(`400 40px ${FF}`)]); } catch (_) {}
  const fit = (text, weight, px, maxW, min) => { let z = px; ctx.font = `${weight} ${z}px ${FF}`; while (ctx.measureText(text).width > maxW && z > (min || 20)) { z -= 1; ctx.font = `${weight} ${z}px ${FF}`; } return z; };

  const link = followLinkFor(v.id);
  const isActive = !!v.active;
  const name = String(vendorName || v.name || 'Pedagang Keliling');

  // Latar, header oranye, lembar krem membulat
  ctx.fillStyle = '#FAF7F2'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#FF6B4A'; ctx.fillRect(0, 0, W, L.sheetTop + 60);
  ctx.fillStyle = '#FAF7F2'; roundRect(ctx, -40, L.sheetTop, W + 80, H, 56); ctx.fill();

  // Logo resmi + wordmark
  const iconSrc = v.photo_url || (v.mode_icon ? `mode_icons/${v.mode_icon}.png` : `icons/${(v.categories && v.categories[0] && categoryIconFile(v.categories[0])) || 'icons/lainnya.png'}`);
  const [logo, mascot, iconImg] = await Promise.all([loadImageSafe('icons/logo_pin.png'), loadImageSafe('icons/maskot.png'), loadImageSafe(iconSrc)]);
  if (logo) { const lw = L.logoH * logo.width / logo.height; ctx.drawImage(logo, cx - lw / 2, L.logoY, lw, L.logoH); }
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.font = `700 ${L.wordPx}px ${FF}`;
  const w1 = ctx.measureText('Jajan').width, w2 = ctx.measureText('Dekat').width, x0 = cx - (w1 + w2) / 2;
  ctx.fillStyle = '#FFFFFF'; ctx.fillText('Jajan', x0, L.wordY);
  ctx.fillStyle = '#FFD54F'; ctx.fillText('Dekat', x0 + w1, L.wordY);
  ctx.textAlign = 'center'; ctx.fillStyle = '#FFFFFF'; ctx.font = `500 ${L.tagPx}px ${FF}`;
  ctx.fillText('Cek dulu, baru jalan.', cx, L.tagY);

  // Chip status
  const chipText = isActive ? 'LAGI JUALAN SEKARANG!' : 'IKUTI KAMI DI JAJANDEKAT';
  ctx.font = `700 ${L.chipPx}px ${FF}`;
  const dot = isActive ? L.chipPx * 0.6 : 0;
  const chipW = ctx.measureText(chipText).width + L.chipPx * 2.2 + (isActive ? dot + 14 : 0);
  ctx.fillStyle = isActive ? '#2FAE60' : '#FF6B4A';
  roundRect(ctx, cx - chipW / 2, L.chipY, chipW, L.chipH, L.chipH / 2); ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  const textX = cx + (isActive ? (dot + 14) / 2 : 0);
  ctx.fillText(chipText, textX, L.chipY + L.chipH / 2 + L.chipPx * 0.36);
  if (isActive) { ctx.beginPath(); ctx.arc(textX - ctx.measureText(chipText).width / 2 - 14 - dot / 2, L.chipY + L.chipH / 2, dot / 2, 0, Math.PI * 2); ctx.fill(); }

  // Identitas toko: foto/ikon bulat + nama + kategori
  const d = L.idD, rowCy = L.idY + d / 2, leftX = 70;
  ctx.fillStyle = '#FFFFFF'; ctx.beginPath(); ctx.arc(leftX + d / 2, rowCy, d / 2, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#FFE7DF'; ctx.lineWidth = 6; ctx.stroke();
  if (iconImg) { ctx.save(); ctx.beginPath(); ctx.arc(leftX + d / 2, rowCy, d / 2 - 8, 0, Math.PI * 2); ctx.clip(); ctx.drawImage(iconImg, leftX + 8, rowCy - d / 2 + 8, d - 16, d - 16); ctx.restore(); }
  const tx = leftX + d + 32, tMax = W - 70 - tx;
  ctx.textAlign = 'left'; ctx.fillStyle = '#201A13';
  const nz = fit(name, 700, L.nameMax, tMax, 28); ctx.fillText(name, tx, rowCy - 6);
  const cats = (v.categories && v.categories.length ? v.categories : ['Pedagang Keliling']).slice(0, 2);
  let chx = tx; const chPx = Math.round(L.nameMax * 0.52);
  ctx.font = `500 ${chPx}px ${FF}`;
  cats.forEach((c) => {
    const cw = ctx.measureText(c).width + chPx * 1.4;
    if (chx + cw > tx + tMax) return;
    ctx.fillStyle = '#FFE9E1'; roundRect(ctx, chx, rowCy + 14, cw, chPx * 1.9, chPx * 0.95); ctx.fill();
    ctx.fillStyle = '#E8502F'; ctx.fillText(c, chx + chPx * 0.7, rowCy + 14 + chPx * 1.34);
    chx += cw + 12;
  });

  // Panel QR besar
  const PS = L.panel, PX = cx - PS / 2, PY = L.qrY, pad = Math.round(PS * 0.075);
  ctx.fillStyle = '#F0E3DA'; roundRect(ctx, PX + 8, PY + 8, PS, PS, 44); ctx.fill();
  ctx.fillStyle = '#FFFFFF'; roundRect(ctx, PX, PY, PS, PS, 44); ctx.fill();
  const qrPx = PS - pad * 2;
  const qr = await generateQrCanvas(link, qrPx);
  if (!qr) return null;
  ctx.imageSmoothingEnabled = false; ctx.drawImage(qr, PX + pad, PY + pad, qrPx, qrPx); ctx.imageSmoothingEnabled = true;
  ctx.strokeStyle = '#FF6B4A'; ctx.lineWidth = 9; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const k = Math.round(PS * 0.1), o = Math.round(pad * 0.4);
  [[PX, PY, 1, 1], [PX + PS, PY, -1, 1], [PX, PY + PS, 1, -1], [PX + PS, PY + PS, -1, -1]].forEach(([x, y, dx, dy]) => {
    const ax = x + dx * o, ay = y + dy * o; ctx.beginPath(); ctx.moveTo(ax + dx * k, ay); ctx.lineTo(ax, ay); ctx.lineTo(ax, ay + dy * k); ctx.stroke();
  });

  // Maskot di kiri panel (hanya kalau ruangnya cukup)
  const free = PX - 16;
  if (mascot && free > 110) { const mw = Math.min(free - 8, 230), mh = mw * mascot.height / mascot.width; ctx.drawImage(mascot, 8, PY + PS - 26 - mh, mw, mh); }

  // Ajakan + alamat
  ctx.textAlign = 'center'; ctx.fillStyle = '#201A13';
  const ins = isActive ? 'Scan untuk lihat posisi & ikuti kami' : 'Scan untuk ikuti, dapat kabar tiap kami jualan';
  fit(ins, 700, L.instrPx, W - 120, 24); ctx.fillText(ins, cx, L.instrY);
  ctx.fillStyle = '#6F675B'; ctx.font = `400 ${L.subPx}px ${FF}`; ctx.fillText('Buka kamera HP, arahkan ke kode di atas', cx, L.subY);
  ctx.fillStyle = '#FF6B4A'; ctx.font = `700 ${L.urlPx}px ${FF}`; ctx.fillText('jajandekat.my.id', cx, L.urlY);

  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

// Pratinjau & cache gambar bagikan (supaya tampil di kartu dan tombol Bagikan memakai hasil yang sama)
let shareFormat = 'chat'; // 'chat' (4:5) | 'status' (9:16)
const sharePrev = { key: '', blob: null, url: '' };
function sharePrevKey(v) { return [v.id, v.name, v.active ? 1 : 0, v.photo_url || v.mode_icon || '', (v.categories || []).join(','), shareFormat].join('|'); }
async function getShareBlob(v) {
  const key = sharePrevKey(v);
  if (sharePrev.key === key && sharePrev.blob) return sharePrev.blob;
  const blob = await generateVendorShareImage(v, v.name, shareFormat);
  if (blob) { if (sharePrev.url) URL.revokeObjectURL(sharePrev.url); sharePrev.key = key; sharePrev.blob = blob; sharePrev.url = URL.createObjectURL(blob); }
  return blob;
}
async function renderSharePreview(vendorId) {
  const v = vendors.find(x => x.id === vendorId);
  const box = document.getElementById('share-preview-box');
  if (!v || !box) return;
  const panel = box.closest('.pd-panel');
  if (panel && panel.hidden) return; // dibuat saat tab Promosi dibuka
  const key = sharePrevKey(v);
  if (typeof QRCode === 'undefined') { box.innerHTML = '<div class="pd-prev-msg">Pratinjau belum tersedia (QR belum termuat). Periksa sinyal lalu buka ulang.</div>'; return; }
  if (!(sharePrev.key === key && sharePrev.url)) box.innerHTML = '<div class="pd-prev-msg">Membuat pratinjau…</div>';
  const blob = await getShareBlob(v);
  const now = document.getElementById('share-preview-box');
  if (!now || sharePrevKey(v) !== key) return; // sudah berganti ukuran/halaman
  now.innerHTML = blob ? `<img src="${sharePrev.url}" alt="Pratinjau gambar bagikan toko" class="pd-prev-img ${shareFormat}">` : '<div class="pd-prev-msg">Gagal membuat pratinjau. Coba lagi.</div>';
}
window.__setShareFormat = function (fmt, vendorId) {
  shareFormat = fmt === 'status' ? 'status' : 'chat';
  document.querySelectorAll('.pd-seg button[data-fmt]').forEach(b => { const on = b.dataset.fmt === shareFormat; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
  renderSharePreview(vendorId);
};

(function injectPdShareCss() {
  if (document.getElementById('pd-share-css')) return;
  const st = document.createElement('style'); st.id = 'pd-share-css';
  st.textContent = `
  .pd-seg{display:flex;gap:4px;padding:4px;border-radius:12px;background:#F3EEE9;margin-bottom:12px}
  .pd-seg button{flex:1;min-height:38px;border:0;border-radius:9px;background:transparent;color:#6F675B;font:600 12px 'Poppins',system-ui,sans-serif;cursor:pointer}
  .pd-seg button.on{background:#fff;color:#D93A12;box-shadow:0 1px 4px rgba(27,42,78,.15)}
  .pd-prev{display:flex;justify-content:center;margin-bottom:12px;padding:12px;border-radius:16px;background:#F7F2EC}
  .pd-prev-img{display:block;max-width:100%;border-radius:12px;box-shadow:0 8px 20px -8px rgba(27,42,78,.35)}
  .pd-prev-img.chat{width:100%}
  .pd-prev-img.status{width:62%}
  .pd-prev-msg{align-self:center;padding:40px 12px;font-size:12px;color:var(--text-faint,#7b8499);text-align:center}
  .pd-wa{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:50px;border:0;border-radius:14px;background:#25D366;color:#fff;font:700 14px 'Poppins',system-ui,sans-serif;cursor:pointer;box-shadow:0 10px 20px -10px #25D366;-webkit-tap-highlight-color:transparent}
  .pd-wa:active{transform:scale(.99)}
  .pd-wa svg{width:20px;height:20px}
  .pd-sec2{display:flex;gap:8px;margin-top:10px}
  .pd-sec2 button{flex:1;min-height:42px;border:1px solid var(--stroke,#E5E7EB);border-radius:12px;background:#fff;color:#201A13;font:600 12px 'Poppins',system-ui,sans-serif;cursor:pointer}
  .pd-linkline{margin-top:10px;font-size:11px;color:var(--text-faint,#7b8499);word-break:break-all;text-align:center}
  .pd-acc{margin-top:14px;border-top:1px dashed var(--stroke,#E5E7EB);padding-top:12px}
  .pd-acc summary{cursor:pointer;font:700 13px 'Poppins',system-ui,sans-serif;color:#201A13;list-style:none;display:flex;align-items:center;justify-content:space-between}
  .pd-acc summary::-webkit-details-marker{display:none}
  .pd-acc summary::after{content:'›';font-size:18px;color:#D93A12;transition:transform .2s}
  .pd-acc[open] summary::after{transform:rotate(90deg)}
  .pd-acc .pd-card-ds{margin:6px 0 10px}
  `;
  document.head.appendChild(st);
})();

function wrapText(ctx, text, x, y, maxWidth, lineHeight) {
  const words = text.split(' ');
  let line = '', lines = [];
  for (const w of words) {
    const test = line + w + ' ';
    if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = w + ' '; }
    else line = test;
  }
  lines.push(line);
  const startY = y - (lines.length - 1) * lineHeight / 2;
  lines.forEach((l, i) => ctx.fillText(l.trim(), x, startY + i * lineHeight));
}

function wrapTextLeft(ctx, text, x, y, maxWidth, lineHeight) {
  const words = text.split(' ');
  let line = '', lines = [];
  for (const w of words) {
    const test = line + w + ' ';
    if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = w + ' '; }
    else line = test;
  }
  lines.push(line);
  lines.forEach((l, i) => ctx.fillText(l.trim(), x, y + i * lineHeight));
}

async function generateShareImage({ badgeText, badgeColor, iconSrc, titleText, subtitleText, ctaText, linkText }) {
  const W = 1080, H = 1350;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#FAF7F2';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#FF6B4A';
  ctx.lineWidth = 10;
  roundRect(ctx, 15, 15, W - 30, H - 30, 50);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.font = '700 56px sans-serif';
  ctx.fillStyle = '#201A13';
  ctx.fillText('Jajan', W / 2 - 60, 110);
  ctx.fillStyle = '#FF6B4A';
  ctx.fillText('Dekat', W / 2 + 75, 110);
  ctx.font = '400 26px sans-serif';
  ctx.fillStyle = '#8A8072';
  ctx.fillText('Cek dulu, baru jalan.', W / 2, 150);

  ctx.font = '700 30px sans-serif';
  const badgeW = ctx.measureText(badgeText).width + 60;
  const badgeX = W / 2 - badgeW / 2;
  ctx.fillStyle = badgeColor;
  roundRect(ctx, badgeX, 190, badgeW, 60, 30);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fillText(badgeText, W / 2, 230);

  const iconBoxY = 290, iconBoxSize = 420;
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(W / 2, iconBoxY + iconBoxSize / 2, iconBoxSize / 2, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#FFE7DF';
  ctx.lineWidth = 8;
  ctx.stroke();

  const img = await loadImageSafe(iconSrc);
  if (img) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(W / 2, iconBoxY + iconBoxSize / 2, iconBoxSize / 2 - 20, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(img, W / 2 - iconBoxSize / 2 + 20, iconBoxY + 20, iconBoxSize - 40, iconBoxSize - 40);
    ctx.restore();
  }

  ctx.font = '700 52px sans-serif';
  ctx.fillStyle = '#201A13';
  wrapText(ctx, titleText, W / 2, iconBoxY + iconBoxSize + 90, W - 160, 60);
  ctx.font = '400 30px sans-serif';
  ctx.fillStyle = '#8A8072';
  ctx.fillText(subtitleText, W / 2, iconBoxY + iconBoxSize + 150);

  const btnW = 560, btnH = 90, btnY = H - 220;
  ctx.fillStyle = '#FF6B4A';
  roundRect(ctx, W / 2 - btnW / 2, btnY, btnW, btnH, 24);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = '700 34px sans-serif';
  ctx.fillText(ctaText, W / 2, btnY + 58);

  ctx.font = '400 26px sans-serif';
  ctx.fillStyle = '#B5AC9C';
  ctx.fillText(linkText, W / 2, H - 60);

  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

async function shareGeneratedImage(blob, filename, caption) {
  const file = new File([blob], filename, { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    await navigator.share({ files: [file], text: caption }).catch(() => {});
  } else {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    showToast('Gambar tersimpan! Buka galeri untuk kirim manual ke WhatsApp.');
  }
}

// Dipanggil dari layar Pedagang — SATU tombol, QR sudah tertanam di gambar
window.__shareStatusImage = async function (vendorId) {
  const v = vendors.find(x => x.id === vendorId);
  if (!v) return;
  if (typeof QRCode === 'undefined') { showToast('QR belum termuat. Periksa sinyal lalu coba lagi.'); return; }
  const cached = sharePrev.key === sharePrevKey(v) && sharePrev.blob;
  if (!cached) showToast('Membuat gambar...');
  const blob = await getShareBlob(v);
  if (!blob) { showToast('Gagal membuat gambar. Coba lagi.'); return; }
  const link = followLinkFor(vendorId);
  const caption = v.active ? `${v.name} lagi jualan sekarang! Cek & follow di: ${link}` : `Yuk follow ${v.name} di JajanDekat! ${link}`;
  shareGeneratedImage(blob, `jajandekat-${String(v.name).replace(/[^\w\-]+/g, '-')}-${shareFormat}.png`, caption);
};

// ---------- KARTU QR AKRILIK (A6, 300 dpi) — ditempel di belakang akrilik QRIS pedagang ----------
// Layout dalam milimeter (A6 = 105 x 148 mm). Teks & QR berada di dalam margin aman 5 mm.
async function generateKartuAkrilik(v, withMascot) {
  const PXMM = 1240 / 105;            // 300 dpi
  const W = 1240, H = Math.round(148 * PXMM);
  const mm = (n) => n * PXMM;
  const pt = (n) => n * 300 / 72;
  const cx = mm(52.5);
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const FF = "'Poppins', 'Segoe UI', Roboto, sans-serif";
  try { await Promise.all([document.fonts.load(`700 40px ${FF}`), document.fonts.load(`500 40px ${FF}`), document.fonts.load(`400 40px ${FF}`)]); } catch (_) {}
  const fit = (text, weight, sizePx, maxW) => { let s = sizePx; ctx.font = `${weight} ${s}px ${FF}`; while (ctx.measureText(text).width > maxW && s > 18) { s -= 1; ctx.font = `${weight} ${s}px ${FF}`; } return s; };

  // Latar + header oranye + lembar krem membulat (sama seperti di aplikasi)
  ctx.fillStyle = '#FAF7F2'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#FF6B4A'; ctx.fillRect(0, 0, W, mm(44));
  ctx.fillStyle = '#FAF7F2'; roundRect(ctx, -mm(5), mm(37), W + mm(10), H, mm(8)); ctx.fill();

  // Logo resmi + wordmark
  const [logo, mascot] = await Promise.all([loadImageSafe('icons/logo_pin.png'), withMascot ? loadImageSafe('icons/maskot.png') : Promise.resolve(null)]);
  if (logo) { const lh = mm(16), lw = lh * logo.width / logo.height; ctx.drawImage(logo, cx - lw / 2, mm(4.5), lw, lh); }
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.font = `700 ${pt(21)}px ${FF}`;
  const w1 = ctx.measureText('Jajan').width, w2 = ctx.measureText('Dekat').width, x0 = cx - (w1 + w2) / 2;
  ctx.fillStyle = '#FFFFFF'; ctx.fillText('Jajan', x0, mm(30));
  ctx.fillStyle = '#FFD54F'; ctx.fillText('Dekat', x0 + w1, mm(30));
  ctx.textAlign = 'center'; ctx.fillStyle = '#FFFFFF'; ctx.font = `500 ${pt(7.6)}px ${FF}`;
  ctx.fillText('Cek dulu, baru jalan.', cx, mm(35.4));

  // Teks ajakan (nama toko otomatis mengecil kalau panjang)
  ctx.fillStyle = '#201A13'; fit('Suka jajanan kami?', 700, pt(14.5), mm(91)); ctx.fillText('Suka jajanan kami?', cx, mm(51));
  const nm = String(v.name || 'Pedagang Keliling');
  ctx.fillStyle = '#E8502F'; fit(nm, 700, pt(11.5), mm(91)); ctx.fillText(nm, cx, mm(57.6));
  const sub = 'Scan & ikuti, dapat kabar tiap kami jualan.';
  ctx.fillStyle = '#6F675B'; fit(sub, 400, pt(7.8), mm(93)); ctx.fillText(sub, cx, mm(63.2));

  // Panel QR
  const PX = cx - mm(27), PY = mm(68.5), PS = mm(54);
  ctx.fillStyle = '#F0E3DA'; roundRect(ctx, PX + mm(0.8), PY + mm(0.8), PS, PS, mm(5)); ctx.fill();
  ctx.fillStyle = '#FFFFFF'; roundRect(ctx, PX, PY, PS, PS, mm(5)); ctx.fill();
  const qrPx = Math.round(mm(46));
  const qr = await generateQrCanvas(followLinkFor(v.id), qrPx);
  if (!qr) return null;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(qr, PX + mm(4), PY + mm(4), mm(46), mm(46));
  ctx.imageSmoothingEnabled = true;

  // Maskot menunjuk ke QR (di kiri panel, tidak menyentuh area QR)
  if (mascot) { const mw = mm(25), mh = mw * mascot.height / mascot.width; ctx.drawImage(mascot, mm(1.2), mm(123) - mh, mw, mh); }

  // Sudut penanda oranye
  ctx.strokeStyle = '#FF6B4A'; ctx.lineWidth = pt(1.6); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const k = mm(7), m = -mm(2.2);
  [[PX, PY, 1, 1], [PX + PS, PY, -1, 1], [PX, PY + PS, 1, -1], [PX + PS, PY + PS, -1, -1]].forEach(([x, y, dx, dy]) => {
    const ax = x - dx * m, ay = y - dy * m;
    ctx.beginPath(); ctx.moveTo(ax + dx * k, ay); ctx.lineTo(ax, ay); ctx.lineTo(ax, ay + dy * k); ctx.stroke();
  });

  // Petunjuk + penanda "bukan QR pembayaran" + alamat
  ctx.fillStyle = '#201A13'; ctx.font = `500 ${pt(7.6)}px ${FF}`; ctx.fillText('Buka kamera HP, arahkan ke kode di atas', cx, mm(128.2));
  const tag = 'INI BUKAN QR PEMBAYARAN'; ctx.font = `700 ${pt(6.4)}px ${FF}`;
  const tw = ctx.measureText(tag).width + mm(8), th = mm(5.6), ty = mm(137) - th;
  ctx.fillStyle = '#FFE9E1'; roundRect(ctx, cx - tw / 2, ty, tw, th, th / 2); ctx.fill();
  ctx.strokeStyle = '#E8502F'; ctx.lineWidth = pt(0.7); roundRect(ctx, cx - tw / 2, ty, tw, th, th / 2); ctx.stroke();
  ctx.fillStyle = '#E8502F'; ctx.fillText(tag, cx, mm(137) - mm(1.75));
  ctx.fillStyle = '#FF6B4A'; ctx.font = `700 ${pt(7.4)}px ${FF}`; ctx.fillText('jajandekat.my.id', cx, mm(143));

  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

window.__kartuAkrilik = async function (vendorId, withMascot) {
  const v = vendors.find(x => x.id === vendorId);
  if (!v) return;
  if (typeof QRCode === 'undefined') { showToast('QR belum termuat. Periksa sinyal lalu coba lagi.'); return; }
  showToast('Membuat kartu akrilik…');
  const blob = await generateKartuAkrilik(v, !!withMascot);
  if (!blob) { showToast('Gagal membuat kartu. Coba lagi.'); return; }
  const nama = String(v.name || 'toko').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'toko';
  shareGeneratedImage(blob, `kartu-akrilik-jajandekat-${nama}.png`, `Kartu QR akrilik ${v.name} — cetak ukuran A6 (10,5 × 14,8 cm).`);
};

// Dipanggil dari layar Pembeli (tombol "Bagikan Aplikasi")
window.__shareAppImage = async function () {
  showToast('Membuat gambar...');
  const blob = await generateShareImage({
    badgeText: '🍜 CARI JAJANAN KELILING',
    badgeColor: '#FF6B4A',
    iconSrc: 'icons/bakso.png',
    titleText: 'Pedagang favoritmu lagi jualan!',
    subtitleText: 'Cek dulu sebelum jalan, gratis tanpa akun',
    ctaText: 'Buka Sekarang',
    linkText: 'jajandekat.my.id',
  });
  const caption = `Cari pedagang keliling yang lagi jualan di sekitarmu — cek dulu, baru jalan! Coba JajanDekat: ${location.origin}${location.pathname}`;
  shareGeneratedImage(blob, 'jajandekat-ajak-teman.png', caption);
};

window.__shareFollowQr = function (vendorId, vendorName) {
  const link = followLinkFor(vendorId);
  const text = `Yuk follow ${vendorName} di JajanDekat biar tahu kapan lagi jualan! Tap link ini: ${link}`;
  if (navigator.share) {
    navigator.share({ title: vendorName, text, url: link }).catch(() => {});
  } else {
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
  }
};

let pendingPhotoFile = null;
let pendingPhotoPreview = null;
let pendingAnnImageFile = null;
let pendingAnnImagePreview = null;
let confirmedDuplicateName = false;

window.__onPhotoSelected = function (event) {
  const file = event.target.files[0];
  if (!file) return;
  pendingPhotoFile = file;
  const reader = new FileReader();
  reader.onload = (e) => {
    pendingPhotoPreview = e.target.result;
    renderPedagang();
  };
  reader.readAsDataURL(file);
};

window.__onAnnouncementImageSelected = function (event) {
  const file = event.target.files[0];
  if (!file) return;
  pendingAnnImageFile = file;
  const reader = new FileReader();
  reader.onload = (e) => {
    pendingAnnImagePreview = e.target.result;
    const zone = document.getElementById('ann-image-zone');
    if (zone) zone.innerHTML = `<img src="${pendingAnnImagePreview}" style="width:100%;border-radius:10px;" /><div style="margin-top:4px;color:var(--brand);">Ganti gambar</div>`;
  };
  reader.readAsDataURL(file);
};

// Deteksi kabupaten/kota otomatis dari GPS, pakai layanan gratis OpenStreetMap (Nominatim)
function detectRegion() {
  const detection = new Promise((resolve) => {
    if (!navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(async (pos) => {
      try {
        const { latitude, longitude } = pos.coords;
        const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${latitude}&lon=${longitude}&zoom=10&addressdetails=1&accept-language=id`);
        const json = await res.json();
        const addr = json.address || {};
        const region = addr.county || addr.city || addr.state_district || addr.city_district || addr.state || null;
        resolve(region);
      } catch (e) {
        console.error('Gagal deteksi wilayah:', e);
        resolve(null);
      }
    }, () => resolve(null), { timeout: 8000 });
  });
  // Jaga-jaga: kalau fetch reverse-geocode menggantung tanpa batas, jangan sampai macetkan pendaftaran
  const hardTimeout = new Promise((resolve) => setTimeout(() => resolve(null), 10000));
  return Promise.race([detection, hardTimeout]);
}

// Batasi lama tunggu proses jaringan supaya layar tidak diam tanpa kabar kalau sinyal buruk.
function withTimeout(promise, ms, message) {
  let t;
  const timer = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}
const REG_SLOW_MSG = 'Koneksi lambat atau terputus. Cek sinyal lalu coba lagi. Kalau sebelumnya sudah menekan Daftar, coba Masuk dengan nomor WhatsApp dan PIN tadi';

function normalizeWhatsapp(raw) {
  if (!raw) return raw;
  let n = raw.replace(/[^\d]/g, ''); // buang spasi, strip, tanda +, dll
  if (n.startsWith('0')) n = '62' + n.slice(1);
  else if (!n.startsWith('62')) n = '62' + n;
  return n;
}

window.__registerVendor = async function () {
  if (isRegistering) return; // cegah klik ganda saat masih diproses
  const name = (document.getElementById('reg-name')?.value || regNameValue).trim();
  foodScope = 'reg';
  const categories = foodFinalCategories();
  const category = categories[0] || null; // kolom lama, dijaga tetap terisi untuk kompatibilitas
  const emoji = selectedEmoji;
  const modeIcon = selectedModeIcon;
  const whatsapp = normalizeWhatsapp((document.getElementById('reg-whatsapp')?.value || regWhatsappValue).trim());
  const pin = (document.getElementById('reg-pin')?.value || regPinValue).trim();
  const reminderTime = (document.getElementById('reg-reminder')?.value || regReminderValue).trim();
  const customTags = parseTagsInput(document.getElementById('reg-tags')?.value ?? regTagsValue);
  const errEl = document.getElementById('reg-error');

  if (!name) { errEl.textContent = 'Nama usaha wajib diisi.'; return; }
  if (categories.length === 0) { errEl.textContent = 'Pilih minimal 1 jenis jualan.'; return; }
  if (!modeIcon) { errEl.textContent = 'Pilih mode jualan Anda.'; return; }
  if (!whatsapp) { errEl.textContent = 'Nomor WhatsApp wajib diisi (jadi penanda akun Anda).'; return; }
  if (!/^\d{6}$/.test(pin)) { errEl.textContent = 'PIN wajib 6 angka.'; return; }
  if (regPhotoFile && !document.getElementById('reg-photo-consent')?.checked) {
    errEl.textContent = 'Centang dulu konfirmasi tanggung jawab foto sebelum lanjut.';
    return;
  }
  if (!document.getElementById('reg-terms-consent')?.checked) {
    errEl.textContent = 'Centang dulu persetujuan Ketentuan Layanan & Kebijakan Privasi sebelum lanjut.';
    return;
  }

  // Cegah satu nomor WA didaftarkan dua kali
  const dupe = vendors.find(v => v.whatsapp === whatsapp && !v.cabang_dari);
  if (dupe) {
    errEl.textContent = `Nomor ini sudah terdaftar sebagai "${dupe.name}". Masuk pakai PIN di bawah, atau hubungi admin kalau lupa PIN.`;
    return;
  }

  // Nama sama tapi WA beda — boleh lanjut, tapi beri peringatan dulu (butuh klik sekali lagi)
  const nameDupe = vendors.find(v => v.name.trim().toLowerCase() === name.toLowerCase());
  if (nameDupe && !confirmedDuplicateName) {
    errEl.textContent = `Sudah ada pedagang bernama "${nameDupe.name}" terdaftar. Kalau ini memang usaha berbeda, tekan "Daftar sekarang" sekali lagi untuk lanjut.`;
    confirmedDuplicateName = true;
    return;
  }
  confirmedDuplicateName = false;

  errEl.textContent = 'Mendaftarkan...';
  isRegistering = true;
  const submitBtn = document.querySelector('[data-reg-submit]');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Mendaftarkan…'; }
  try {
    // Deteksi kode rekrut dari link/QR (?follow=KODE) — link yang sama dipakai untuk rekrut pembeli & pedagang
    const refCode = new URLSearchParams(location.search).get('follow') || referralCodeFromLink;
    let referredByVendorId = null;
    if (refCode) {
      const referrer = vendors.find(v => v.id.toUpperCase().startsWith(refCode.toUpperCase()));
      if (referrer) referredByVendorId = referrer.id;
    }

    const region = await detectRegion(); // otomatis, tidak menghalangi kalau ditolak/gagal

    // PIN WAJIB lewat RPC register_vendor: fungsi ini yang hash PIN (bcrypt) sebelum disimpan.
    // JANGAN pernah insert kolom "pin" langsung dari client -- itu menyimpannya polos & membuat PIN tidak pernah cocok saat login.
    const { data: rows, error } = await withTimeout(sb.rpc('register_vendor', {
      p_name: name, p_category: category, p_categories: categories, p_emoji: emoji, p_mode_icon: modeIcon,
      p_whatsapp: whatsapp, p_pin: pin, p_referred_by_vendor_id: referredByVendorId, p_region: region,
      p_wilayah_kode: regWilKel || regWilKec || regWilKota || regWilProv || null,
      p_reminder_time: reminderTime || null, p_custom_tags: customTags,
      p_fixed_lat: regFixedLat, p_fixed_lng: regFixedLng,
      p_schedule_text: regScheduleValue.trim() || null, p_location_note: regLocationNoteValue.trim() || null,
      p_buka_24jam: regBuka24Value, p_jam_buka: regBuka24Value ? null : (regJamBukaValue || null),
      p_jam_tutup: regBuka24Value ? null : (regJamTutupValue || null),
      p_hari_buka: normalizeHariBuka(regHariBukaValue), p_tutup_libur_nasional: regTutupLiburValue,
      p_consent_version: CONSENT_VERSION,
    }), 25000, REG_SLOW_MSG);
    const data = rows && rows[0];

    if (customTags.length) logTagSuggestions(customTags.join(', '), foodMainSel[0]); // tidak ditunggu, jangan blokir alur pendaftaran

    if (error) {
      const friendly = error.message.includes('vendors_whatsapp_unique')
        ? 'Nomor WhatsApp ini sudah terdaftar. Masuk pakai PIN di bawah, atau hubungi admin kalau lupa PIN.'
        : 'Gagal mendaftar: ' + error.message;
      errEl.textContent = friendly;
      return;
    }

    if (regPhotoFile) {
      try {
        const photoUrl = await withTimeout(uploadVendorPhoto(data.id, regPhotoFile), 30000, 'Unggah foto terlalu lama');
        // PIN baru saja dibuat saat register_vendor di atas, jadi dipakai langsung di sini.
        await sb.rpc('update_vendor_settings', {
          p_vendor_id: data.id, p_pin: pin,
          p_reminder_time: data.reminder_time || null, p_show_whatsapp: data.show_whatsapp,
          p_custom_tags: data.custom_tags || [], p_fixed_lat: data.fixed_lat ?? null, p_fixed_lng: data.fixed_lng ?? null,
          p_schedule_text: data.schedule_text || null, p_location_note: data.location_note || null,
          p_default_open: data.default_open, p_jam_buka: data.jam_buka || null, p_jam_tutup: data.jam_tutup || null,
          p_buka_24jam: data.buka_24jam || false, p_hari_buka: data.hari_buka || [],
          p_tutup_libur_nasional: data.tutup_libur_nasional || false, p_photo_url: photoUrl,
        });
        data.photo_url = photoUrl;
      } catch (e) { showToast('Toko berhasil didaftarkan, tapi foto gagal diunggah. Coba unggah lagi lewat Edit Profil.'); }
    }
    vendors.push(data);
    myVendorId = data.id;
    myVendorPin = pin;
    localStorage.setItem('jd_my_vendor_id', myVendorId);
    selectedEmoji = '🍜';
    selectedModeIcon = null;
    selectedCategories = []; foodMainSel = []; foodQuery = '';
    regNameValue = ''; regWhatsappValue = ''; regPinValue = ''; regReminderValue = ''; regTagsValue = ''; regStep = 0;
    regPhotoFile = null; regPhotoPreview = null;
    regFixedLat = null; regFixedLng = null; regScheduleValue = ''; regLocationNoteValue = '';
    regWilProv = regWilKota = regWilKec = regWilKel = '';
    regJamBukaValue = '08:00'; regJamTutupValue = '21:00'; regBuka24Value = false;
    regHariBukaValue = [0, 1, 2, 3, 4, 5, 6]; regTutupLiburValue = false;
    Promise.resolve(sb.rpc('link_owner_device', { p_vendor_id: data.id, p_pin: pin, p_device_id: deviceId })).catch(() => {});
    ensurePushSubscription();
    renderPedagang();
  } catch (e) {
    console.error('Error saat daftar:', e);
    errEl.textContent = 'Gagal mendaftar: ' + (e && e.message ? e.message : 'terjadi kesalahan tidak diketahui') + '. Coba lagi.';
  } finally {
    isRegistering = false;
    const btn = document.querySelector('[data-reg-submit]');
    if (btn) { btn.disabled = false; btn.textContent = 'Daftar sekarang'; }
  }
};

window.__updatePickWhatsapp = function (value) {
  pickWhatsappValue = value;
};

// ---------- PEMULIHAN & KEAMANAN PIN ----------
const JD_INP = 'width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--stroke);background:var(--bg);color:inherit;font-size:14px;box-sizing:border-box;margin-top:6px;';
const JD_BTN = 'width:100%;margin-top:12px;padding:12px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;font-size:13px;cursor:pointer;';
const JD_BTN2 = 'width:100%;margin-top:8px;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:inherit;font-weight:700;font-size:12.5px;cursor:pointer;text-align:left;';
const JD_LBL = 'display:block;font-size:12px;font-weight:700;margin-top:12px;';
const JD_ERR = 'color:#f87171;font-size:12px;min-height:16px;margin-top:8px;';
const JD_NOTE = 'font-size:11px;color:var(--text-faint);margin-top:6px;line-height:1.45;';
let jdRecoveryWa = '';
let jdRecoveryQ = null;
let jdSecStatus = {};

function jdOpenSheet(id, html) {
  document.getElementById(id)?.remove();
  const ov = document.createElement('div');
  ov.id = id;
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:260;display:flex;align-items:flex-end;justify-content:center;';
  ov.innerHTML = '<div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:88vh;overflow-y:auto;box-sizing:border-box;">' + html + '</div>';
  ov.addEventListener('click', (e) => { if (e.target === ov) ov.remove(); });
  document.body.appendChild(ov);
  return ov;
}
window.__closeSheet = function (id) { document.getElementById(id)?.remove(); };
function jdVal(id) { const el = document.getElementById(id); return el ? el.value.trim() : ''; }
function jdCheckNewPin(p1, p2) {
  if (!/^\d{6}$/.test(p1)) return 'PIN baru harus 6 digit angka.';
  if (p1 !== p2) return 'Ulangi PIN baru dengan benar, kedua isian belum sama.';
  return '';
}
const JD_PIN_RULE = 'PIN baru: 6 digit angka dan bukan pola mudah seperti 123456 atau 111111.';

window.__forgotPin = async function () {
  const raw = (document.getElementById('pick-whatsapp')?.value || pickWhatsappValue).trim();
  const whatsapp = normalizeWhatsapp(raw);
  if (!whatsapp) { showToast('Isi dulu nomor WhatsApp yang terdaftar di kolom atas.'); return; }
  jdRecoveryWa = whatsapp;
  jdRecoveryQ = null;
  jdOpenSheet('jd-recovery-sheet',
    '<div style="font-family:\'Poppins\';font-weight:700;font-size:15px;">Lupa PIN</div>' +
    '<div id="jd-rec-body" style="margin-top:10px;font-size:12.5px;color:var(--text-faint);">Memeriksa opsi pemulihan…</div>');
  try {
    const { data } = await sb.rpc('jd_recovery_questions_for', { p_wa: whatsapp, p_device_id: deviceId });
    jdRecoveryQ = data || null;
  } catch (e) {}
  window.__recoveryMenu();
};

window.__recoveryMenu = function () {
  const body = document.getElementById('jd-rec-body');
  if (!body) return;
  const hasQ = !!jdRecoveryQ;
  body.style.color = '';
  body.style.fontSize = '';
  body.innerHTML =
    '<button type="button" style="' + JD_BTN2 + (hasQ ? '' : 'opacity:.55;') + '" onclick="window.__recoveryForm(\'answers\')">❓ Jawab pertanyaan keamanan</button>' +
    '<div style="' + JD_NOTE + '">' + (hasQ ? 'Tersedia di HP ini.' : 'Hanya di HP yang biasa Anda pakai, dan jika pertanyaan sudah pernah diatur.') + '</div>' +
    '<button type="button" style="' + JD_BTN2 + '" onclick="window.__recoveryForm(\'code\')">🔑 Pakai kode pemulihan</button>' +
    '<button type="button" style="' + JD_BTN2 + '" onclick="window.__forgotPinAdmin()">💬 Hubungi admin lewat WhatsApp</button>' +
    '<div style="' + JD_NOTE + '">Salah 5 kali, pemulihan terkunci 30 menit.</div>' +
    '<button type="button" style="' + JD_BTN2 + 'text-align:center;" onclick="window.__closeSheet(\'jd-recovery-sheet\')">Tutup</button>';
};

window.__recoveryForm = function (kind) {
  if (kind === 'answers' && !jdRecoveryQ) {
    showToast('Pertanyaan keamanan belum tersedia di HP ini. Pakai kode pemulihan atau hubungi admin.');
    return;
  }
  const body = document.getElementById('jd-rec-body');
  if (!body) return;
  const fields = kind === 'answers'
    ? '<label style="' + JD_LBL + '">' + escapeHtml(jdRecoveryQ.q1) + '</label><input id="rec-a1" type="text" autocomplete="off" style="' + JD_INP + '" />' +
      '<label style="' + JD_LBL + '">' + escapeHtml(jdRecoveryQ.q2) + '</label><input id="rec-a2" type="text" autocomplete="off" style="' + JD_INP + '" />'
    : '<label style="' + JD_LBL + '">Kode pemulihan (8 karakter)</label><input id="rec-code" type="text" autocapitalize="characters" autocomplete="off" maxlength="9" placeholder="XXXX-XXXX" style="' + JD_INP + 'text-transform:uppercase;letter-spacing:2px;" />';
  body.innerHTML = fields +
    '<label style="' + JD_LBL + '">PIN baru (6 digit)</label><input id="rec-pin1" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" style="' + JD_INP + '" />' +
    '<label style="' + JD_LBL + '">Ulangi PIN baru</label><input id="rec-pin2" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" style="' + JD_INP + '" />' +
    '<div style="' + JD_NOTE + '">' + JD_PIN_RULE + '</div>' +
    '<div id="rec-err" style="' + JD_ERR + '"></div>' +
    '<button id="rec-submit" type="button" style="' + JD_BTN + '" onclick="window.__recoverSubmit(\'' + kind + '\')">Ganti PIN</button>' +
    '<button type="button" style="' + JD_BTN2 + 'text-align:center;" onclick="window.__recoveryMenu()">‹ Kembali</button>';
};

window.__recoverSubmit = async function (kind) {
  const err = document.getElementById('rec-err');
  const btn = document.getElementById('rec-submit');
  if (!err || !btn) return;
  const p1 = jdVal('rec-pin1'), p2 = jdVal('rec-pin2');
  const bad = jdCheckNewPin(p1, p2);
  if (bad) { err.textContent = bad; return; }
  let args, fn;
  if (kind === 'answers') {
    const a1 = jdVal('rec-a1'), a2 = jdVal('rec-a2');
    if (!a1 || !a2) { err.textContent = 'Jawab kedua pertanyaan.'; return; }
    fn = 'jd_recover_pin_with_answers';
    args = { p_wa: jdRecoveryWa, p_device_id: deviceId, p_a1: a1, p_a2: a2, p_new_pin: p1 };
  } else {
    const code = jdVal('rec-code');
    if (code.replace(/[^A-Za-z0-9]/g, '').length !== 8) { err.textContent = 'Kode terdiri dari 8 huruf/angka.'; return; }
    fn = 'jd_recover_pin_with_code';
    args = { p_wa: jdRecoveryWa, p_code: code, p_new_pin: p1 };
  }
  btn.disabled = true;
  err.textContent = 'Memeriksa…';
  let res;
  try { res = await sb.rpc(fn, args); } catch (e) { res = { error: { message: 'Tidak bisa terhubung. Coba lagi.' } }; }
  btn.disabled = false;
  if (res.error) { err.textContent = res.error.message || 'Gagal. Coba lagi.'; return; }
  if (!res.data) { err.textContent = kind === 'answers' ? 'Jawaban belum cocok.' : 'Kode belum cocok.'; return; }
  window.__closeSheet('jd-recovery-sheet');
  showToast('PIN berhasil diganti. Silakan masuk dengan PIN baru.');
  const pinEl = document.getElementById('pick-pin');
  if (pinEl) { pinEl.value = ''; pinEl.focus(); }
};

window.__forgotPinAdmin = function () {
  const whatsapp = jdRecoveryWa || normalizeWhatsapp((document.getElementById('pick-whatsapp')?.value || pickWhatsappValue).trim());
  const msg = whatsapp
    ? `Halo, saya lupa PIN akun pedagang JajanDekat saya. Nomor WhatsApp terdaftar: ${whatsapp}`
    : `Halo, saya lupa PIN akun pedagang JajanDekat saya.`;
  window.open(`https://wa.me/${ADMIN_WHATSAPP}?text=${encodeURIComponent(msg)}`, '_blank');
};

// ---- Pengingat atur pemulihan PIN (muncul di tab Toko, hanya jika belum lengkap) ----
let jdSecNudgeStatus = null;
function jdSecNudgeSnoozed() {
  try { return Number(localStorage.getItem('jd_sec_nudge_until') || 0) > Date.now(); } catch (e) { return false; }
}
window.__dismissSecNudge = function () {
  try { localStorage.setItem('jd_sec_nudge_until', String(Date.now() + 7 * 24 * 3600 * 1000)); } catch (e) {}
  document.getElementById('sec-nudge')?.remove();
};
function jdSecSyncNudge() {
  if (jdSecStatus && jdSecStatus.has_code && jdSecStatus.has_questions) {
    jdSecNudgeStatus = { has_code: true, has_questions: true };
    document.getElementById('sec-nudge')?.remove();
  }
}
async function loadSecurityNudge() {
  if (!sb || !myVendorId || !myVendorPin || jdSecNudgeSnoozed()) return;
  let st = jdSecNudgeStatus;
  if (!st) {
    try {
      const { data, error } = await sb.rpc('jd_recovery_status', { p_vendor_id: myVendorId, p_pin: myVendorPin });
      if (error || !data) return;
      st = jdSecNudgeStatus = data;
    } catch (e) { return; }
  }
  if (st.has_code && st.has_questions) return;
  const host = document.getElementById('hm-nudge-slot');
  if (!host || document.getElementById('sec-nudge')) return;
  host.insertAdjacentHTML('afterbegin',
    '<div id="sec-nudge" class="pd-nudge">' +
      '<span class="pd-nudge-ic">' + pdIc('lock') + '</span>' +
      '<div class="pd-nudge-tx">' +
        '<div class="pd-nudge-tt">Akun tidak terkunci kalau suatu saat lupa PIN.</div>' +
        '<div class="pd-nudge-row">' +
          '<button type="button" class="pd-nudge-go" onclick="window.__openSecurityModal()">Atur sekarang</button>' +
          '<button type="button" class="pd-nudge-no" onclick="window.__dismissSecNudge()">Nanti</button>' +
        '</div>' +
      '</div>' +
    '</div>');
}

// ---- Menu "Keamanan Akun" (pedagang yang sudah masuk) ----
window.__openSecurityModal = async function () {
  if (!myVendorId || !myVendorPin) { showToast('Masuk dulu sebagai pedagang.'); return; }
  jdOpenSheet('jd-sec-sheet',
    '<div style="font-family:\'Poppins\';font-weight:700;font-size:15px;">🔐 Keamanan Akun</div>' +
    '<div id="jd-sec-body" style="margin-top:10px;font-size:12.5px;color:var(--text-faint);">Memuat…</div>');
  let st = {};
  try {
    const { data, error } = await sb.rpc('jd_recovery_status', { p_vendor_id: myVendorId, p_pin: myVendorPin });
    if (error) {
      const b = document.getElementById('jd-sec-body');
      if (b) b.innerHTML = '<div style="color:#f87171;">' + escapeHtml(error.message || 'Gagal memuat.') + '</div>' +
        '<button type="button" style="' + JD_BTN2 + 'text-align:center;" onclick="window.__closeSheet(\'jd-sec-sheet\')">Tutup</button>';
      return;
    }
    st = data || {};
  } catch (e) {}
  jdSecStatus = st;
  window.__secRender();
};

window.__secRender = function () {
  const body = document.getElementById('jd-sec-body');
  if (!body) return;
  const st = jdSecStatus || {};
  const sum = 'style="font-weight:700;font-size:13px;cursor:pointer;padding:10px 0;"';
  const box = 'style="border-top:1px solid var(--stroke);"';
  body.style.color = '';
  body.style.fontSize = '';
  body.innerHTML =
    '<details ' + box + '><summary ' + sum + '>Ganti PIN</summary>' +
      '<label style="' + JD_LBL + '">PIN lama</label><input id="sec-old" type="password" inputmode="numeric" maxlength="6" autocomplete="current-password" style="' + JD_INP + '" />' +
      '<label style="' + JD_LBL + '">PIN baru (6 digit)</label><input id="sec-new1" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" style="' + JD_INP + '" />' +
      '<label style="' + JD_LBL + '">Ulangi PIN baru</label><input id="sec-new2" type="password" inputmode="numeric" maxlength="6" autocomplete="new-password" style="' + JD_INP + '" />' +
      '<div style="' + JD_NOTE + '">' + JD_PIN_RULE + '</div>' +
      '<div id="sec-err1" style="' + JD_ERR + '"></div>' +
      '<button type="button" style="' + JD_BTN + '" onclick="window.__secChangePin()">Simpan PIN baru</button>' +
    '</details>' +
    '<details ' + box + '><summary ' + sum + '>Kode pemulihan ' + (st.has_code ? '✅' : '⚠️ belum dibuat') + '</summary>' +
      '<div style="' + JD_NOTE + '">Kode 8 karakter untuk membuka akun jika lupa PIN, di HP mana pun. Simpan di tempat aman (screenshot atau catatan). Kode hanya ditampilkan sekali dan sekali pakai. Membuat kode baru membuat kode lama tidak berlaku.</div>' +
      '<div id="sec-code-out"></div>' +
      '<div id="sec-err2" style="' + JD_ERR + '"></div>' +
      '<button type="button" style="' + JD_BTN + '" onclick="window.__secMakeCode()">Buat kode pemulihan baru</button>' +
    '</details>' +
    '<details ' + box + '><summary ' + sum + '>Pertanyaan keamanan ' + (st.has_questions ? '✅' : '⚠️ belum diatur') + '</summary>' +
      '<div style="' + JD_NOTE + '">Buat 2 pertanyaan yang hanya Anda yang tahu jawabannya. Hindari yang mudah ditebak keluarga atau tetangga. Dipakai untuk pemulihan di HP ini. Huruf besar/kecil dan spasi tidak berpengaruh.</div>' +
      '<label style="' + JD_LBL + '">Pertanyaan 1</label><input id="sec-q1" type="text" maxlength="80" placeholder="mis. Nama kucing pertamaku?" value="' + escapeHtml(st.q1 || '') + '" style="' + JD_INP + '" />' +
      '<label style="' + JD_LBL + '">Jawaban 1</label><input id="sec-a1" type="text" maxlength="60" autocomplete="off" style="' + JD_INP + '" />' +
      '<label style="' + JD_LBL + '">Pertanyaan 2</label><input id="sec-q2" type="text" maxlength="80" placeholder="mis. Plat motor pertamaku?" value="' + escapeHtml(st.q2 || '') + '" style="' + JD_INP + '" />' +
      '<label style="' + JD_LBL + '">Jawaban 2</label><input id="sec-a2" type="text" maxlength="60" autocomplete="off" style="' + JD_INP + '" />' +
      '<div id="sec-err3" style="' + JD_ERR + '"></div>' +
      '<button type="button" style="' + JD_BTN + '" onclick="window.__secSaveQA()">Simpan pertanyaan</button>' +
    '</details>' +
    '<button type="button" style="' + JD_BTN2 + 'text-align:center;" onclick="window.__closeSheet(\'jd-sec-sheet\')">Tutup</button>';
};

window.__secChangePin = async function () {
  const err = document.getElementById('sec-err1');
  const oldPin = jdVal('sec-old'), n1 = jdVal('sec-new1'), n2 = jdVal('sec-new2');
  if (!oldPin) { err.textContent = 'Isi PIN lama.'; return; }
  const bad = jdCheckNewPin(n1, n2);
  if (bad) { err.textContent = bad; return; }
  err.textContent = 'Menyimpan…';
  const { data, error } = await sb.rpc('jd_change_vendor_pin', { p_vendor_id: myVendorId, p_old_pin: oldPin, p_new_pin: n1 });
  if (error) { err.textContent = error.message || 'Gagal. Coba lagi.'; return; }
  if (!data) { err.textContent = 'PIN lama salah.'; return; }
  myVendorPin = n1;
  err.textContent = '';
  ['sec-old', 'sec-new1', 'sec-new2'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  showToast('PIN berhasil diganti.');
};

window.__secMakeCode = async function () {
  const err = document.getElementById('sec-err2');
  if (jdSecStatus.has_code && !confirm('Kode lama tidak akan berlaku lagi. Buat kode baru?')) return;
  err.textContent = 'Membuat kode…';
  const { data, error } = await sb.rpc('jd_generate_recovery_code', { p_vendor_id: myVendorId, p_pin: myVendorPin });
  if (error || !data) { err.textContent = (error && error.message) || 'Gagal membuat kode.'; return; }
  err.textContent = '';
  jdSecStatus.has_code = true;
  jdSecSyncNudge();
  const out = document.getElementById('sec-code-out');
  if (out) {
    out.innerHTML =
      '<div style="font-size:26px;font-weight:800;letter-spacing:3px;text-align:center;padding:14px;border-radius:12px;background:var(--bg);border:1px dashed var(--stroke);margin-top:10px;user-select:all;">' + escapeHtml(data) + '</div>' +
      '<div style="font-size:11.5px;color:#f59e0b;margin-top:6px;">Simpan sekarang. Kode ini tidak akan ditampilkan lagi.</div>' +
      '<button type="button" style="' + JD_BTN2 + 'text-align:center;" onclick="navigator.clipboard && navigator.clipboard.writeText(\'' + escapeHtml(data) + '\'); showToast(\'Kode disalin\')">Salin kode</button>';
  }
};

window.__secSaveQA = async function () {
  const err = document.getElementById('sec-err3');
  const q1 = jdVal('sec-q1'), a1 = jdVal('sec-a1'), q2 = jdVal('sec-q2'), a2 = jdVal('sec-a2');
  if (!q1 || !a1 || !q2 || !a2) { err.textContent = 'Isi kedua pertanyaan dan jawabannya.'; return; }
  err.textContent = 'Menyimpan…';
  const { data, error } = await sb.rpc('jd_set_recovery_questions', { p_vendor_id: myVendorId, p_pin: myVendorPin, p_q1: q1, p_a1: a1, p_q2: q2, p_a2: a2 });
  if (error || !data) { err.textContent = (error && error.message) || 'Gagal menyimpan.'; return; }
  err.textContent = '';
  jdSecStatus.has_questions = true; jdSecStatus.q1 = q1; jdSecStatus.q2 = q2;
  jdSecSyncNudge();
  ['sec-a1', 'sec-a2'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
  showToast('Pertanyaan keamanan disimpan.');
};

window.__pickVendor = async function () {
  const whatsappInput = document.getElementById('pick-whatsapp');
  const pinInput = document.getElementById('pick-pin');
  const errEl = document.getElementById('pick-error');

  const whatsapp = normalizeWhatsapp((whatsappInput ? whatsappInput.value : pickWhatsappValue).trim());
  if (!whatsapp) { errEl.textContent = 'Isi nomor WhatsApp yang terdaftar.'; return; }

  const vendor = vendors.find(v => v.whatsapp === whatsapp && !v.cabang_dari);
  if (!vendor) { errEl.textContent = 'Nomor ini belum terdaftar. Cek lagi atau daftar baru di bawah.'; return; }

  const enteredPin = pinInput ? pinInput.value.trim() : '';
  errEl.textContent = 'Memeriksa...';

  const { data: ok, error } = await sb.rpc('verify_vendor_pin', { p_vendor_id: vendor.id, p_pin: enteredPin });
  if (error) { errEl.textContent = 'Gagal memeriksa PIN: ' + error.message; return; }
  if (!ok) { errEl.textContent = 'PIN salah. Coba lagi.'; return; }

  myVendorId = vendor.id;
  myVendorPin = enteredPin;
  pickWhatsappValue = '';
  localStorage.setItem('jd_my_vendor_id', myVendorId);
  // DITUNGGU (bukan fire-and-forget lagi): RLS chat butuh owner_device_id sudah kesimpan
  // dulu sebelum refreshMyChatThreads() jalan, kalau tidak, hasilnya kosong (diblokir RLS)
  // dan notifikasi chat toko ini nggak bakal bunyi sampai logout-login ulang.
  try { await sb.rpc('link_owner_device', { p_vendor_id: myVendorId, p_pin: enteredPin, p_device_id: deviceId }); } catch (e) {}
  ensurePushSubscription();
  refreshMyChatThreads(); // sekarang login sbg pedagang -> pantau thread milik toko ini
  renderPedagang();
};

window.__logoutVendor = function () {
  myVendorId = null;
  myVendorPin = null;
  jdTrackConsent = null;
  lastPendingNotified = 0;
  jdSecNudgeStatus = null;
  setPedagangDot(0);
  localStorage.removeItem('jd_my_vendor_id');
  refreshMyChatThreads(); // balik ke pantau thread milik device ini sbg pembeli
  renderPedagang();
};

window.__setDuration = function (mins) {
  pickedDuration = mins;
  renderPedagang();
};

async function sendPushToFollowers(vendorId, vendorName) {
  try {
    await sb.functions.invoke('send-vendor-push', { body: { vendor_id: vendorId, vendor_name: vendorName } });
  } catch (e) {
    console.error('Gagal kirim notifikasi push:', e); // tidak fatal, status tetap aktif walau notif gagal
  }
}

// Supaya lawan chat tetap kebagian notifikasi walau app-nya lagi ditutup/di-background,
// bukan cuma sound/toast di dalam app (yang cuma jalan selagi app-nya lagi kebuka).
// CATATAN: ini butuh Edge Function 'send-chat-push' di project Supabase-nya (dibuat
// terpisah, polanya sama seperti 'send-vendor-push' yang sudah ada) — fungsi ini cuma
// memanggilnya, jadi kalau belum dibuat, panggilan ini gagal diam-diam (tidak mengganggu
// pengiriman pesannya sendiri, yang sudah pasti berhasil duluan).
async function sendChatPushNotification(threadId, sender, text) {
  try {
    await sb.functions.invoke('send-chat-push', { body: { thread_id: threadId, sender, message: text } });
  } catch (e) {
    console.error('Gagal kirim push chat (cek apakah Edge Function send-chat-push sudah dibuat):', e);
  }
}

window.__toggleStatus = async function () {
  const v = vendors.find(v => v.id === myVendorId);
  if (!v) return;

  // Sesi baru (habis refresh/buka app lagi) belum punya PIN di memori -> minta sekali
  if (myVendorPin === null) {
    const enteredPin = prompt('Masukkan PIN akun Anda untuk konfirmasi:');
    if (enteredPin === null) return; // dibatalkan
    const { data: ok, error } = await sb.rpc('verify_vendor_pin', { p_vendor_id: v.id, p_pin: enteredPin.trim() });
    if (error || !ok) { alert('PIN salah.'); return; }
    myVendorPin = enteredPin.trim();
  }
  if (v.active) {
    try {
      await setVendorStatus(v.id, false);
      // Foto TIDAK dihapus di sini lagi — biar pas nanti "mulai jualan" lagi tanpa pilih
      // foto baru, tampilannya tetap pakai foto asli terakhir (bukan balik ke ikon aplikasi).
      // Storage tetap aman karena uploadVendorPhoto menimpa file lama, bukan menumpuk.
      v.active = false; v.active_until = null;
    } catch (e) {
      alert('Gagal mengubah status: ' + (e.message || 'PIN mungkin salah.'));
      return;
    }
  } else {
    if (pendingPhotoFile && !document.getElementById('photo-consent')?.checked) {
      alert('Centang dulu konfirmasi tanggung jawab foto sebelum mulai jualan.');
      return;
    }
    // Ambil lokasi nyata dari browser (gratis, bawaan HP)
    navigator.geolocation.getCurrentPosition(async (pos) => {
      const { latitude, longitude } = pos.coords;
      let photoUrl = v.photo_url || null; // pertahankan foto lama kalau tidak pilih foto baru
      if (pendingPhotoFile) {
        try { photoUrl = await uploadVendorPhoto(v.id, pendingPhotoFile); }
        catch (e) { console.error('Gagal upload foto:', e); }
      }
      try {
        await setVendorStatus(v.id, true, pickedDuration, latitude, longitude, photoUrl);
      } catch (e) {
        alert('Gagal mengaktifkan status: ' + (e.message || 'PIN mungkin salah.'));
        return;
      }
      v.active = true; v.lat = latitude; v.lng = longitude; v.photo_url = photoUrl;
      v.active_until = new Date(Date.now() + pickedDuration * 60000).toISOString();
      pendingPhotoFile = null; pendingPhotoPreview = null;
      sendPushToFollowers(v.id, v.name);
      renderPedagang();
    }, async () => {
      // Kalau lokasi ditolak, tetap aktifkan status tanpa koordinat — tapi beri tahu jelas dulu
      const lanjut = confirm(
        '⚠️ Izin lokasi ditolak/tidak aktif.\n\n' +
        'Anda tetap bisa berstatus "sedang jualan", tapi pembeli TIDAK akan melihat Anda di Peta ' +
        '(cuma muncul di daftar biasa tanpa lokasi).\n\n' +
        'Tekan OK untuk tetap lanjut tanpa lokasi, atau Batal untuk mengaktifkan izin lokasi dulu di pengaturan HP.'
      );
      if (!lanjut) return;

      let photoUrl = v.photo_url || null; // pertahankan foto lama kalau tidak pilih foto baru
      if (pendingPhotoFile) {
        try { photoUrl = await uploadVendorPhoto(v.id, pendingPhotoFile); }
        catch (e) { console.error('Gagal upload foto:', e); }
      }
      try {
        await setVendorStatus(v.id, true, pickedDuration, null, null, photoUrl);
      } catch (e) {
        alert('Gagal mengaktifkan status: ' + (e.message || 'PIN mungkin salah.'));
        return;
      }
      v.active = true; v.photo_url = photoUrl; v.lat = null; v.lng = null;
      v.active_until = new Date(Date.now() + pickedDuration * 60000).toISOString();
      pendingPhotoFile = null; pendingPhotoPreview = null;
      sendPushToFollowers(v.id, v.name);
      renderPedagang();
    });
    return;
  }
  renderPedagang();
};

window.__setType = function (l) { homeType = (homeType && foodNorm(homeType) === foodNorm(l)) ? null : l; renderPembeli(); };
window.__toggleAllCats = function () { window.__allCats = !window.__allCats; renderPembeli(); };
window.__setCat = function (c) {
  homeType = null;
  activeCat = c;
  renderPembeli();
};

window.__toggleFollow = async function (vendorId) {
  const isFollowing = followedIds.has(vendorId);
  if (isFollowing) followedIds.delete(vendorId); else followedIds.add(vendorId);
  renderPembeli();
  await toggleFollowDb(vendorId, isFollowing);
  if (!isFollowing) ensurePushSubscription(); // baru follow -> saat inilah momen terbaik minta izin notifikasi
};

// ---------- ERROR SCREEN ----------
function renderError(message) {
  main.innerHTML = `
    <div class="vendor-hero" style="margin-top:24px;">
      <div class="vendor-hero-emoji">⚠️</div>
      <div class="vendor-hero-name">Gagal memuat data</div>
      <div class="vendor-hero-status" style="margin-top:10px; line-height:1.6;">
        ${message}
      </div>
    </div>
  `;
}

// ---------- RATING & ULASAN ----------
let reviewModalRating = 5;

window.__openReviewModal = function (vendorId, vendorName) {
  reviewModalRating = 5;
  const overlay = document.createElement('div');
  overlay.id = 'review-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:4px;">Beri Ulasan</div>
      <div id="review-visibility-note" style="font-size:11px;color:var(--text-faint);margin-bottom:14px;">${vendorName} · Rating 3★ ke atas akan tampil publik di kartu pedagang. Rating di bawah 3★ tidak langsung publik — dikirim dulu sebagai masukan ke pedagang.</div>
      <div id="star-picker" style="display:flex;gap:6px;justify-content:center;font-size:32px;margin-bottom:14px;"></div>
      <textarea id="review-comment" placeholder="Komentar (opsional)..." style="width:100%;min-height:70px;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:13px;resize:vertical;"></textarea>
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button onclick="document.getElementById('review-modal-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__submitReview('${vendorId}')" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">Kirim Ulasan</button>
      </div>
      <button onclick="window.__openReportModal('${vendorId}','${vendorName.replace(/'/g, "\\'")}')" style="display:block;width:100%;text-align:center;margin-top:12px;background:none;border:none;color:#f87171;font-size:11px;text-decoration:underline;">
        🚩 Laporkan penyalahgunaan (foto tidak pantas, akun palsu, dll)
      </button>
    </div>
  `;
  document.body.appendChild(overlay);
  renderStarPicker();
};

window.__openReportModal = function (vendorId, vendorName) {
  document.getElementById('review-modal-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'review-modal-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  const reasons = ['Foto tidak pantas', 'Diduga akun palsu/hoax', 'Penipuan', 'Konten tidak sesuai', 'Lainnya'];
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:4px;">🚩 Laporkan Pedagang</div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:14px;">${vendorName} · Laporan langsung ke admin untuk diverifikasi.</div>
      <select id="report-reason" style="width:100%;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:13px;margin-bottom:10px;">
        ${reasons.map(r => `<option value="${r}">${r}</option>`).join('')}
      </select>
      <textarea id="report-detail" placeholder="Jelaskan detail laporan Anda..." style="width:100%;min-height:70px;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:13px;resize:vertical;"></textarea>
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button onclick="document.getElementById('review-modal-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__submitReport('${vendorId}')" style="flex:2;padding:11px;border-radius:10px;border:none;background:#f87171;color:#fff;font-weight:700;">Kirim Laporan</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
};

// ---------- OJEK SEKITAR ----------
// Data dikelola admin (tabel ojek_groups / ojek_drivers); pembeli membaca lewat RPC.
// Tombol hanya muncul kalau wilayah pembeli punya grup atau ojek terverifikasi.
let ojekCache = { groups: [], drivers: [], ts: 0, regionId: null };

async function jdLoadOjek(force = false) {
  if (!sb) return;
  const rid = buyerRegionId || null;
  if (!force && ojekCache.ts && ojekCache.regionId === rid && Date.now() - ojekCache.ts < 10 * 60 * 1000) return;
  try {
    const [g, d] = await Promise.all([
      sb.rpc('jd_get_ojek_groups', { p_region_id: rid }),
      sb.rpc('jd_get_ojek', { p_region_id: rid }),
    ]);
    ojekCache = { groups: g.data || [], drivers: d.data || [], ts: Date.now(), regionId: rid };
  } catch (e) { console.error('Gagal ambil data ojek:', e); }
}
function ojekAvailable() { return ojekCache.groups.length > 0 || ojekCache.drivers.length > 0; }

window.__ojekClick = function (kind, ojekId, groupId) {
  if (kind === 'wa') jdTrack('ojek_wa_open', { regionId: buyerRegionId, ojekId: ojekId || null });
  else if (kind === 'group') jdTrack('ojek_group_click', { regionId: buyerRegionId, groupId: groupId || null });
};

window.__openOjekSheet = async function (vendorId) {
  window.__closeVendorSheet();
  jdTrack('ojek_button_click', { regionId: buyerRegionId });
  await jdLoadOjek();
  document.getElementById('ojek-sheet-overlay')?.remove();
  const v = vendorId ? vendors.find(x => x.id === vendorId) : null;
  const msg = v
    ? `Halo, saya mau titip beli jajanan di ${v.name}${v.region ? ' (' + v.region + ')' : ''}. Bisa diantar? Berapa ongkirnya?`
    : 'Halo, saya mau titip beli jajanan lewat JajanDekat. Bisa diantar? Berapa ongkirnya?';
  const drivers = ojekCache.drivers.map(d => `
    <div style="display:flex;align-items:center;gap:8px;padding:10px 0;border-top:1px solid var(--stroke);">
      <div style="flex:1;min-width:0;">
        <div style="font-weight:600;font-size:13px;">${escapeHtml(d.name)}</div>
        <div style="font-size:11px;color:var(--text-faint);">Ojek terverifikasi</div>
      </div>
      <a href="https://wa.me/${d.whatsapp}?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener"
         onclick="window.__ojekClick('wa','${d.id}','')"
         style="background:#25D366;color:#fff;text-decoration:none;font-size:11.5px;font-weight:700;padding:7px 11px;border-radius:8px;">Chat WA</a>
      <button onclick="window.__openOjekReport('${d.id}','')" aria-label="Laporkan" style="background:transparent;border:none;font-size:14px;cursor:pointer;">🚩</button>
    </div>`).join('');
  const groups = ojekCache.groups.map(g => `
    <div style="display:flex;align-items:center;gap:8px;padding:10px 0;border-top:1px solid var(--stroke);">
      <div style="flex:1;min-width:0;">
        <div style="font-weight:600;font-size:13px;">${escapeHtml(g.name)}</div>
        <div style="font-size:11px;color:var(--text-faint);">Grup WhatsApp ojek</div>
      </div>
      <a href="${g.wa_link}" target="_blank" rel="noopener"
         onclick="window.__ojekClick('group','','${g.id}')"
         style="background:#25D366;color:#fff;text-decoration:none;font-size:11.5px;font-weight:700;padding:7px 11px;border-radius:8px;">Gabung</a>
      <button onclick="window.__openOjekReport('','${g.id}')" aria-label="Laporkan" style="background:transparent;border:none;font-size:14px;cursor:pointer;">🚩</button>
    </div>`).join('');
  const overlay = document.createElement('div');
  overlay.id = 'ojek-sheet-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:210;display:flex;align-items:flex-end;justify-content:center;';
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;max-height:80vh;overflow-y:auto;border-radius:20px 20px 0 0;padding:20px;">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:6px;">
        <img src="icons/ojek-mascot.png" alt="" width="72" height="72" style="flex-shrink:0;object-fit:contain;" onerror="this.style.display='none'">
        <div style="flex:1;min-width:0;font-family:'Poppins';font-weight:700;font-size:15px;">Titip beli via ojek</div>
        <button onclick="document.getElementById('ojek-sheet-overlay').remove()" aria-label="Tutup" style="align-self:flex-start;background:transparent;border:none;font-size:16px;cursor:pointer;color:var(--text-dim);">✕</button>
      </div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;">JajanDekat hanya menyediakan tautan. Ongkos dan pembayaran disepakati langsung dengan ojek; sebaiknya bayar saat pesanan diterima.</div>
      ${drivers || groups ? '' : '<div style="font-size:12px;color:var(--text-dim);padding:12px 0;">Belum ada ojek di wilayahmu.</div>'}
      ${drivers}${groups}
    </div>`;
  document.body.appendChild(overlay);
};

window.__openOjekReport = function (ojekId, groupId) {
  document.getElementById('ojek-report-overlay')?.remove();
  const reasons = [['penipuan', 'Penipuan'], ['spam', 'Spam atau iklan'], ['tidak_responsif', 'Tidak merespons'], ['link_mati', 'Tautan mati'], ['lainnya', 'Lainnya']];
  const overlay = document.createElement('div');
  overlay.id = 'ojek-report-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:220;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:4px;">🚩 Laporkan ojek atau grup</div>
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:14px;">Laporan langsung ke admin untuk diperiksa.</div>
      <select id="ojek-report-reason" style="width:100%;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:13px;margin-bottom:10px;">
        ${reasons.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}
      </select>
      <textarea id="ojek-report-detail" maxlength="500" placeholder="Ceritakan singkat kejadiannya (opsional)" style="width:100%;min-height:70px;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:13px;resize:vertical;box-sizing:border-box;"></textarea>
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button onclick="document.getElementById('ojek-report-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__submitOjekReport('${ojekId}','${groupId}')" style="flex:2;padding:11px;border-radius:10px;border:none;background:#f87171;color:#fff;font-weight:700;">Kirim laporan</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
};

window.__submitOjekReport = async function (ojekId, groupId) {
  const reason = document.getElementById('ojek-report-reason')?.value;
  const detail = document.getElementById('ojek-report-detail')?.value.trim();
  try {
    const { data, error } = await sb.rpc('jd_submit_ojek_report', {
      p_ojek_id: ojekId || null, p_group_id: groupId || null, p_reason: reason, p_detail: detail || null,
    });
    if (error) throw error;
    document.getElementById('ojek-report-overlay')?.remove();
    showToast(data ? 'Laporan terkirim ke admin. Terima kasih! 🙏' : 'Laporan belum bisa dikirim. Coba lagi nanti.');
  } catch (e) {
    alert('Gagal mengirim laporan: ' + (e.message || e));
  }
};

window.__submitReport = async function (vendorId) {
  const reason = document.getElementById('report-reason').value;
  const detail = document.getElementById('report-detail').value.trim();
  try {
    await sb.from('reports').insert({ vendor_id: vendorId, device_id: deviceId, reason, detail: detail || null });
    document.getElementById('review-modal-overlay').remove();
    showToast('Laporan terkirim ke admin. Terima kasih! 🙏');
  } catch (e) {
    alert('Gagal mengirim laporan: ' + e.message);
  }
};

function renderStarPicker() {
  const el = document.getElementById('star-picker');
  if (!el) return;
  el.innerHTML = [1, 2, 3, 4, 5].map(n => `
    <span onclick="window.__setReviewRating(${n})" style="cursor:pointer;color:${n <= reviewModalRating ? '#F5A623' : '#E0DBD2'};">★</span>
  `).join('');
}

window.__setReviewRating = function (n) {
  reviewModalRating = n;
  renderStarPicker();
  const note = document.getElementById('review-visibility-note');
  if (note) {
    note.innerHTML = n >= 3
      ? `Rating ${n}★ akan tampil publik di kartu pedagang.`
      : (CHAT_DALAM_APP_AKTIF ? `Rating ${n}★ tidak langsung publik — dikirim dulu sebagai masukan ke pedagang lewat chat.` : `Rating ${n}★ tidak tampil publik — masukanmu dikirim privat ke pedagang lewat dashboard-nya.`);
  }
};

window.__submitReview = async function (vendorId) {
  const comment = document.getElementById('review-comment').value.trim();
  const rating = reviewModalRating;
  try {
    const { data: reviewId, error } = await sb.rpc('submit_review', { p_vendor_id: vendorId, p_device_id: deviceId, p_rating: rating, p_comment: comment || null });
    if (error) throw error;

    if (rating < 3 && CHAT_DALAM_APP_AKTIF) {
      // Rating rendah: teruskan otomatis sebagai pesan nasihat ke chat pedagang, dan kaitkan ulasan ke thread-nya
      try {
        const threadId = await getOrCreateChatThread(vendorId, deviceId);
        const noticeText = `⚠️ Pembeli memberi rating ${rating}★${comment ? ': ' + comment : ' tanpa komentar.'}\nBalas pesan ini kalau sudah ditindaklanjuti, ya.`;
        const { data: msgData } = await sb.from('chat_messages')
          .insert({ thread_id: threadId, sender: 'buyer', message: noticeText })
          .select('*').single();
        await sb.from('chat_threads').update({ last_message_at: new Date().toISOString(), last_message_preview: noticeText.slice(0, 80) }).eq('id', threadId);
        if (reviewId) await sb.rpc('link_review_thread', { p_review_id: reviewId, p_device_id: deviceId, p_thread_id: threadId });
      } catch (e2) {
        console.error('Gagal meneruskan rating rendah ke chat:', e2); // ulasan tetap tersimpan meski ini gagal
      }
    }

    document.getElementById('review-modal-overlay').remove();
    showToast(rating < 3 ? 'Masukan Anda dikirim ke pedagang. Terima kasih! 🙏' : 'Terima kasih atas ulasannya! ⭐');
    vendors = (await fetchVendors()).map(normalizeExpiry);
    if (mode === 'pembeli') renderPembeli();
  } catch (e) {
    alert('Gagal mengirim ulasan: ' + e.message);
  }
};

let tapCount = 0;
let tapTimer = null;
let isSuperAdmin = false;
let adminRole = 'super'; // 'super' = password admin utama, 'staff' = password staf (tanpa hapus & kelola koordinator)
let adminPasswordCache = null;
let adminVendorData = [];

const brandTapZone = document.getElementById('brand-tap-zone');
if (brandTapZone) {
  brandTapZone.addEventListener('click', async () => {
    tapCount++;
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => { tapCount = 0; }, 1500);
    if (tapCount >= 5) {
      tapCount = 0;
      const pw = prompt('Password admin:');
      if (pw === null) return;
      if (!pw) { alert('Password salah.'); return; }
      // Password diperiksa di server (Edge Function), tidak lagi dibandingkan di browser
      try {
        const { data, error } = await sb.functions.invoke('admin-action', { body: { password: pw, action: 'verify_admin' } });
        if (error || !data || !data.ok) {
          const status = error && error.context && error.context.status;
          alert(status === 401 || (data && !data.ok) ? 'Password salah.' : 'Tidak bisa terhubung ke server. Coba lagi.');
          return;
        }
        isSuperAdmin = true;
        adminPasswordCache = pw;
        adminRole = data.role === 'staff' ? 'staff' : 'super';
        renderAdminDashboard();
      } catch (e) {
        console.error(e);
        alert('Tidak bisa terhubung ke server. Coba lagi.');
      }
    }
  });
}

window.__requestPremium = async function (vendorId) {
  const v = vendors.find(x => x.id === vendorId);
  if (!v) return;
  try {
    // vendor_requests (tabel lama) sudah dikunci total — request sekarang lewat upgrade_requests,
    // ditulis via edge function admin-action (action ini tidak butuh password admin).
    await sb.functions.invoke('admin-action', { body: { action: 'create_upgrade_request', vendor_id: vendorId, request_type: 'premium' } });
  } catch (e) { /* tetap lanjut buka WA walau insert gagal */ }
  const msg = 'Halo, saya ' + v.name + ' (ID: ' + v.id + ') mau upgrade ke Premium JajanDekat.';
  window.open(`https://wa.me/${ADMIN_WHATSAPP}?text=${encodeURIComponent(msg)}`, '_blank');
};

window.__requestPromo = async function (vendorId) {
  const v = vendors.find(x => x.id === vendorId);
  if (!v) return;
  try {
    await sb.functions.invoke('admin-action', { body: { action: 'create_upgrade_request', vendor_id: vendorId, request_type: 'promo' } });
  } catch (e) { /* tetap lanjut buka WA walau insert gagal */ }
  const msg = 'Halo, saya ' + v.name + ' (ID: ' + v.id + ') mau pasang Promosi Lokal di JajanDekat.';
  window.open(`https://wa.me/${ADMIN_WHATSAPP}?text=${encodeURIComponent(msg)}`, '_blank');
};

// Pilihan cepat tulisan promo (singkat supaya muat di pita kartu) + hitungan huruf + pratinjau pita.
const PROMO_CHIPS = ['Diskon 10%', 'Diskon 20%', 'Diskon 30%', 'Diskon 50%', 'Beli 2 gratis 1', 'Gratis ongkir', 'Gratis topping', 'Promo hari ini', 'Harga spesial', 'Menu baru'];
const PROMO_IDEAL_LEN = 20;
function promoGuideState(raw) {
  const t = String(raw || '').trim(), n = t.length, over = n > PROMO_IDEAL_LEN;
  return {
    count: n + '/' + PROMO_IDEAL_LEN,
    color: over ? '#C77F0A' : 'var(--text-faint)',
    hint: over ? 'Terlalu panjang: di pita kartu akan terpotong (…), di halaman detail tetap utuh.' : (n ? 'Pas, muat di pita kartu.' : 'Kosong = pita hanya bertuliskan "Promo".'),
    preview: '🔥 ' + (t || 'Promo'),
  };
}
window.__promoCount = function () {
  const inp = document.getElementById('promo-text-input'); if (!inp) return;
  const s = promoGuideState(inp.value);
  const cnt = document.getElementById('promo-count'), hint = document.getElementById('promo-hint'), pv = document.getElementById('promo-preview-text');
  if (cnt) { cnt.textContent = s.count; cnt.style.color = s.color; }
  if (hint) hint.textContent = s.hint;
  if (pv) pv.textContent = s.preview;
};
window.__promoPick = function (t) {
  const inp = document.getElementById('promo-text-input'); if (!inp) return;
  inp.value = String(t || '').trim();
  window.__promoCount();
  inp.focus();
};

window.__savePromoText = async function (vendorId) {
  const errEl = document.getElementById('promo-text-error');
  const text = document.getElementById('promo-text-input').value.trim();

  if (myVendorPin === null) {
    const enteredPin = prompt('Masukkan PIN akun Anda untuk konfirmasi:');
    if (enteredPin === null) return;
    const { data: ok } = await sb.rpc('verify_vendor_pin', { p_vendor_id: vendorId, p_pin: enteredPin.trim() });
    if (!ok) { errEl.textContent = 'PIN salah.'; return; }
    myVendorPin = enteredPin.trim();
  }

  errEl.textContent = 'Menyimpan...';
  try {
    const { error } = await sb.rpc('update_vendor_promo_text', {
      p_vendor_id: vendorId, p_pin: myVendorPin || '', p_promo_text: text || null,
    });
    if (error) throw error;
    const v = vendors.find(v => v.id === vendorId);
    if (v) v.promo_text = text || null;
    errEl.textContent = '';
    showToast('Tulisan promo disimpan! ✅');
  } catch (e) {
    errEl.textContent = 'Gagal menyimpan: ' + e.message;
  }
};

async function renderAdminDashboard() {
  document.getElementById('mode-toggle-wrap').style.display = 'none';
  document.querySelector('nav.bottom').style.display = 'none';

  main.innerHTML = `
    <div class="section-label">🔒 Dashboard Admin</div>
    <div class="admin-tabs">
      <button class="admin-tab active" data-tab="stats" onclick="window.__adminSwitchTab('stats')">📊 Statistik</button>
      <button class="admin-tab" data-tab="vendors" onclick="window.__adminSwitchTab('vendors')">🏪 Pedagang</button>
      <button class="admin-tab" data-tab="articles" onclick="window.__adminSwitchTab('articles')">📝 Artikel</button>
      <button class="admin-tab" data-tab="requests" onclick="window.__adminSwitchTab('requests')">🔔 Permintaan</button>
      <button class="admin-tab" data-tab="claims" onclick="window.__adminSwitchTab('claims')">🙋 Klaim Toko</button>
      <button class="admin-tab" data-tab="reports" onclick="window.__adminSwitchTab('reports')">🚩 Laporan</button>
      <button class="admin-tab" data-tab="tags" onclick="window.__adminSwitchTab('tags')">🏷️ Jenis Jualan</button>
      <button class="admin-tab" data-tab="announcements" onclick="window.__adminSwitchTab('announcements')">📢 Pengumuman</button>
      <button class="admin-tab" data-tab="banners" onclick="window.__adminSwitchTab('banners')">🖼️ Banner Slider</button>
      <button class="admin-tab" data-tab="ojek" onclick="window.__adminSwitchTab('ojek')">🛵 Ojek</button>
      <button class="admin-tab" data-tab="mitra" onclick="window.__adminSwitchTab('mitra')">🤝 Mitra</button>
      <button class="admin-tab" data-tab="metrics" onclick="window.__adminSwitchTab('metrics')">📈 Metrik</button>
    </div>

    <div class="admin-panel" data-panel="stats">
      <div id="admin-stats" class="stat-grid" style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:18px;">
        <div style="color:var(--text-faint);font-size:11px;grid-column:1/-1;">Memuat statistik...</div>
      </div>
      <div id="admin-stats-extra"></div>
    </div>

    <div class="admin-panel" data-panel="vendors" style="display:none;">
      <button class="follow-btn" style="width:100%;padding:10px;margin-bottom:10px;" onclick="window.__adminTambahDariWA()">➕ Tambah dari WhatsApp</button>
      <input id="admin-search" type="text" placeholder="🔍 Cari nama usaha atau nomor WA (paste dari WA di sini)" oninput="window.__adminSearchVendors(this.value)" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);margin-bottom:10px;font-size:12.5px;" />
      <div id="admin-list" class="vendor-list"><div style="color:var(--text-faint);font-size:12.5px;">Memuat...</div></div>
    </div>

    <div class="admin-panel" data-panel="articles" style="display:none;">
      <div class="section-label" style="margin-top:0;font-size:11px;color:var(--brand);">🕓 Menunggu Review (ditulis AI)</div>
      <div id="admin-articles-pending" style="margin-bottom:14px;"><div style="color:var(--text-faint);font-size:11.5px;">Memuat...</div></div>
      <button class="follow-btn" style="width:100%;padding:10px;margin-bottom:10px;" onclick="window.__adminOpenArticleForm()">✍️ Tulis Artikel Baru</button>
      <div id="admin-articles" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat artikel...</div></div>
    </div>

    <div class="admin-panel" data-panel="requests" style="display:none;">
      <div id="admin-requests" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat permintaan...</div></div>
    </div>

    <div class="admin-panel" data-panel="claims" style="display:none;">
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;">Toko yang didaftarkan pembeli (belum diklaim), lalu ada yang mengaku sebagai pemiliknya. Cek nomor WhatsApp yang diklaim — kalau cocok dengan toko aslinya, setujui. Kalau ragu, hubungi dulu lewat WA sebelum menyetujui.</div>
      <div id="admin-claims" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat klaim...</div></div>
    </div>

    <div class="admin-panel" data-panel="reports" style="display:none;">
      <div id="admin-reports" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat laporan...</div></div>
    </div>

    <div class="admin-panel" data-panel="tags" style="display:none;">
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;">Jenis jualan yang diketik pedagang sendiri. Tentukan kategorinya lalu setujui (jadi saran untuk semua pedagang) atau tolak (salah ketik, tidak pantas, atau duplikat).</div>
      <div id="admin-tags" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat...</div></div>
    </div>

    <div class="admin-panel" data-panel="ojek" style="display:none;">
      ${ojekPanelHtml()}
    </div>

    <div class="admin-panel" data-panel="mitra" style="display:none;">
      <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;line-height:1.5;">Ringkasan tiap mitra (RT, RW, grup WA, dan lainnya): jumlah ojek, laporan, klik, dan akun pengelola. Urut dari yang punya laporan baru terbanyak. Untuk tambah/ubah detail mitra, ojek, dan akun, pakai tab 🛵 Ojek.</div>
      <div id="admin-mitra"><div style="color:var(--text-faint);font-size:11.5px;">Memuat...</div></div>
    </div>

    <div class="admin-panel" data-panel="metrics" style="display:none;">
      ${metricsPanelHtml()}
    </div>

    <div class="admin-panel" data-panel="banners" style="display:none;">
      <details id="bn-guide" open class="vendor-hero" style="text-align:left;margin-bottom:10px;padding:14px 16px;">
        <summary style="cursor:pointer;font-weight:700;font-size:13px;">📐 Panduan ukuran banner slider — baca sebelum membuat</summary>
        <div style="font-size:11.5px;line-height:1.55;color:var(--text-dim);margin-top:8px;">
          <div><b>Ukuran file:</b> 1000 × 375 px (rasio 8:3). Di HP 6,5" tampil sekitar 324 × 120 px. Gambar ukuran lain otomatis dipotong &amp; dikecilkan, tapi hasil terbaik kalau desain sudah 8:3.</div>
          <div style="margin-top:6px;"><b>Area aman:</b> teks, logo, dan tombol min. 16 px dari tepi layar ≈ <b>50 px</b> dari tiap sisi di file 1000 px (kotak putus-putus di pratinjau).</div>
          <div style="margin-top:6px;"><b>Teks di gambar:</b> judul maks. 2 baris, deskripsi maks. 2 baris, 1 tombol. Tinggi huruf terkecil min. ±38 px di file (≈ 12 px di layar). Taruh teks di kiri (±55% lebar), ilustrasi di kanan.</div>
          <div style="margin-top:6px;"><b>Jumlah &amp; urutan:</b> hanya 4 banner pertama (urut ▲▼) yang tampil per audiens; auto-slide 5,5 detik. Banner baru masuk di urutan terakhir.</div>
          <div style="margin-top:6px;"><b>Judul</b> hanya untuk admin &amp; deskripsi gambar, tidak tampil di slider. <b>Jadwal</b> kosong = langsung tayang / tanpa batas akhir. <b>Tujuan klik</b>: pilih dari daftar (Promosi Lokal, WhatsApp Admin, halaman app, pedagang/artikel tertentu, atau link sendiri) — tidak perlu mengetik kode tautan. Pilihan "Untuk pedagang" otomatis menyarankan audiens yang cocok.</div>
        </div>
      </details>
      <div class="vendor-hero" style="text-align:left;margin-bottom:10px;">
        <input id="bn-title" type="text" maxlength="80" placeholder="Judul banner (wajib, maks. 80 karakter — tidak tampil di slider)" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;" />
        <input type="file" id="bn-image-input" accept="image/*" style="display:none" onchange="window.__onBannerImageSelected(event)" />
        <div id="bn-image-zone" onclick="window.__openPhotoChooser('bn-image-input')" style="margin-top:8px;border:1.5px dashed var(--stroke);border-radius:12px;padding:12px;text-align:center;color:var(--text-dim);font-size:12px;cursor:pointer;">📷 Pilih gambar banner (wajib)</div>
        <div id="bn-image-preview"></div>
        <div style="margin-top:10px;font-size:11px;font-weight:700;color:var(--text-dim);">Tujuan saat banner diketuk</div>
        <select id="bn-dest" onchange="window.__bnDestChange()" style="width:100%;box-sizing:border-box;margin-top:4px;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;">${bnDestOptionsHtml()}</select>
        <div id="bn-dest-extra" style="margin-top:6px;"></div>
        <div id="bn-dest-preview" style="font-size:11px;color:var(--text-faint);margin-top:4px;word-break:break-all;"></div>
        <div style="display:flex;gap:8px;margin-top:8px;">
          <select id="bn-audience" onchange="bnAudienceTouched = true" style="flex:1;min-width:0;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12px;">
            <option value="semua">Semua</option>
            <option value="pembeli">Pembeli</option>
            <option value="pedagang">Pedagang</option>
          </select>
          
        </div>
        <div style="margin-top:8px;">${wilSearchHtml('bn', 'Nasional (semua wilayah)')}</div>
        <div style="display:flex;gap:8px;margin-top:8px;align-items:flex-end;">
          <label style="flex:1;min-width:0;font-size:11px;color:var(--text-faint);">Mulai tayang (kosong = langsung)
            <input id="bn-start" type="datetime-local" style="width:100%;box-sizing:border-box;margin-top:2px;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:8px;color:var(--text);font-size:12px;" /></label>
          <label style="flex:1;min-width:0;font-size:11px;color:var(--text-faint);">Berakhir (kosong = tanpa batas)
            <input id="bn-end" type="datetime-local" style="width:100%;box-sizing:border-box;margin-top:2px;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:8px;color:var(--text);font-size:12px;" /></label>
        </div>
        <button onclick="window.__adminCreateBanner()" style="margin-top:12px;width:100%;background:var(--brand);border:none;border-radius:12px;padding:12px;font-family:inherit;font-weight:700;font-size:13px;color:#fff;cursor:pointer;">🖼️ Tambah ke Slider</button>
        <div id="bn-error" style="color:#f87171;font-size:12px;margin-top:6px;"></div>
      </div>
      <div id="admin-banners-list" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat banner...</div></div>
    </div>

    <div class="admin-panel" data-panel="announcements" style="display:none;">
      <div class="vendor-hero" style="text-align:left;margin-bottom:10px;">
        <textarea id="ann-message" rows="3" placeholder="Isi pengumuman..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:12.5px;resize:vertical;"></textarea>
        <input id="ann-link" type="text" placeholder="Link (opsional) — https://... atau tujuan dalam app: ?artikel=slug / ?vendor=ID" style="width:100%;box-sizing:border-box;margin-top:8px;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;" />
        <input type="file" id="ann-image-input" accept="image/*" style="display:none" onchange="window.__onAnnouncementImageSelected(event)" />
        <div id="ann-image-zone" onclick="window.__openPhotoChooser('ann-image-input')" style="margin-top:8px;border:1.5px dashed var(--stroke);border-radius:12px;padding:12px;text-align:center;color:var(--text-dim);font-size:12px;cursor:pointer;">
          📷 Tambah gambar (opsional)
        </div>
        <div style="display:flex;gap:8px;margin-top:8px;">
          <select id="ann-audience" style="flex:1;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12px;">
            <option value="semua">Semua</option>
            <option value="premium">Pedagang Premium</option>
            <option value="biasa">Pedagang Biasa</option>
            <option value="pembeli">Pembeli</option>
          </select>
          
        </div>
        <div style="margin-top:8px;">${wilSearchHtml('ann', 'Nasional (semua wilayah)')}</div>
        <div style="font-size:11px;color:var(--text-faint);margin-top:4px;">Zona memakai daftar wilayah resmi (provinsi → kabupaten/kota → kecamatan). Pengumuman zona hanya tampil &amp; terkirim ke perangkat yang wilayahnya diketahui berada di dalam zona itu; pembeli yang belum membagikan lokasi hanya menerima yang Nasional.</div>
        <label style="display:flex;gap:8px;align-items:flex-start;margin-top:10px;font-size:12px;color:var(--text-dim);cursor:pointer;">
          <input type="checkbox" id="ann-send-push" style="margin-top:2px;" />
          <span>📣 Kirim juga sebagai notifikasi push (ada pratinjau jumlah penerima sebelum benar-benar dikirim)</span>
        </label>
        <button onclick="window.__adminCreateAnnouncement()" style="margin-top:10px;">📢 Kirim Pengumuman</button>
        <div id="ann-error" style="color:#f87171;font-size:12px;margin-top:6px;"></div>
      </div>
      <div id="admin-announcements" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat pengumuman...</div></div>
    </div>

    <button class="follow-btn" style="margin-top:16px;width:100%;padding:10px;" onclick="window.__exitAdmin()">← Keluar dari Dashboard Admin</button>
  `;

  const { data, error } = await sb.from('vendors').select('id,name,category,categories,emoji,mode_icon,whatsapp,show_whatsapp,active,active_until,lat,lng,photo_url,is_premium,premium_until,promo_until,promo_text,reminder_time,created_at,region,region_id,wilayah_label,location_updated_at,location_error_message,location_error_at,cabang_dari').order('created_at', { ascending: false });
  const listEl = document.getElementById('admin-list');
  const statsEl = document.getElementById('admin-stats');

  if (error) { listEl.innerHTML = `<div style="color:#f87171;font-size:12.5px;">Gagal memuat: ${error.message}</div>`; return; }

  const { data: followStats } = await sb.rpc('jd_admin_follow_stats');
  const totalFollows = (followStats && followStats[0] && followStats[0].total_follows) ?? 0;
  const uniqueBuyers = (followStats && followStats[0] && followStats[0].unique_buyers) ?? 0;
  const { count: totalReferred } = await sb.from('vendors').select('id', { count: 'exact', head: true }).not('referred_by_vendor_id', 'is', null);
  const totalPedagang = data.length;
  const aktifSekarang = data.filter(v => v.active).length;
  const totalPremium = data.filter(v => v.is_premium).length;

  statsEl.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:12px;padding:10px;text-align:center;">
      <div style="font-family:'Poppins';font-weight:800;font-size:17px;">${totalPedagang}</div>
      <div style="font-size:11px;color:var(--text-faint);">Total Pedagang</div>
    </div>
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:12px;padding:10px;text-align:center;">
      <div style="font-family:'Poppins';font-weight:800;font-size:17px;color:var(--aktif);">${aktifSekarang}</div>
      <div style="font-size:11px;color:var(--text-faint);">Aktif Sekarang</div>
    </div>
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:12px;padding:10px;text-align:center;">
      <div style="font-family:'Poppins';font-weight:800;font-size:17px;color:var(--brand);">${totalPremium}</div>
      <div style="font-size:11px;color:var(--text-faint);">Premium</div>
    </div>
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:12px;padding:10px;text-align:center;">
      <div style="font-family:'Poppins';font-weight:800;font-size:17px;">${totalFollows ?? 0}</div>
      <div style="font-size:11px;color:var(--text-faint);">Total Follow</div>
    </div>
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:12px;padding:10px;text-align:center;">
      <div style="font-family:'Poppins';font-weight:800;font-size:17px;color:var(--live-icon, var(--aktif));">${uniqueBuyers}</div>
      <div style="font-size:11px;color:var(--text-faint);">Pembeli Unik</div>
    </div>
  `;
  // Ringkasan sebaran wilayah (kabupaten/kota), dari deteksi GPS otomatis saat daftar
  if (!regionsById.size) { try { await fetchRegions(); } catch (_) {} }
  // Nama wilayah pedagang: teks region (deteksi GPS) dulu; kalau kosong, turunkan dari region_id (kabupaten/kota, atau tingkat tertinggi yang ada)
  const regionNameOf = (v) => {
    const t = (v.region || '').trim();
    if (t) return t;
    const chain = regionChain(v.region_id);
    const kab = chain.find(r => r.level === 'kabupaten_kota');
    return (kab || chain[0] || {}).name || 'Belum terdeteksi';
  };
  const regionCounts = {};
  data.forEach(v => {
    const r = regionNameOf(v);
    regionCounts[r] = (regionCounts[r] || 0) + 1;
  });
  const sortedRegions = Object.entries(regionCounts).sort((a, b) => b[1] - a[1]);
  const regionHtml = sortedRegions.map(([region, count]) => {
    const pct = Math.round((count / totalPedagang) * 100);
    return `
      <div style="margin-bottom:8px;">
        <div style="display:flex;justify-content:space-between;font-size:11.5px;margin-bottom:3px;">
          <span style="font-weight:600;">${region}</span>
          <span style="color:var(--text-faint);">${count} pedagang (${pct}%)</span>
        </div>
        <div style="background:var(--stroke);border-radius:999px;height:6px;overflow:hidden;">
          <div style="background:var(--brand);height:100%;width:${pct}%;"></div>
        </div>
      </div>`;
  }).join('');

  // Pertumbuhan pedagang per minggu (6 minggu terakhir)
  const weekBuckets = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const weekStart = new Date(now); weekStart.setDate(now.getDate() - (i + 1) * 7);
    const weekEnd = new Date(now); weekEnd.setDate(now.getDate() - i * 7);
    const count = data.filter(v => {
      const d = new Date(v.created_at);
      return d > weekStart && d <= weekEnd;
    }).length;
    weekBuckets.push({ label: i === 0 ? 'Minggu ini' : `${i} mgu lalu`, count });
  }
  const maxWeekCount = Math.max(1, ...weekBuckets.map(w => w.count));
  const growthHtml = weekBuckets.map(w => `
    <div style="display:flex;flex-direction:column;align-items:center;flex:1;gap:4px;">
      <div style="font-size:11px;font-weight:700;color:var(--text);">${w.count}</div>
      <div style="width:100%;background:var(--stroke);border-radius:6px 6px 0 0;height:60px;display:flex;align-items:flex-end;overflow:hidden;">
        <div style="width:100%;background:var(--brand);border-radius:6px 6px 0 0;height:${(w.count / maxWeekCount) * 100}%;"></div>
      </div>
      <div style="font-size:8.5px;color:var(--text-faint);text-align:center;">${w.label}</div>
    </div>
  `).join('');

  // Kategori terpopuler
  const catCounts = {};
  data.forEach(v => (v.categories || []).forEach(c => { catCounts[c] = (catCounts[c] || 0) + 1; }));
  const topCats = Object.entries(catCounts).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const topCatsHtml = topCats.map(([cat, count], i) => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:7px 0;${i < topCats.length - 1 ? 'border-bottom:1px solid var(--stroke);' : ''}">
      <span style="font-size:12px;font-weight:600;">${i + 1}. ${cat}</span>
      <span style="font-size:11px;color:var(--brand);font-weight:700;">${count} pedagang</span>
    </div>
  `).join('');

  document.getElementById('admin-stats-extra').innerHTML = `
    <div style="font-size:11px;color:var(--text-faint);margin:2px 0 4px;">📤 ${totalReferred ?? 0} pedagang bergabung lewat link referral pedagang lain — cek satu-satu di daftar bawah untuk lihat siapa yang berhak dapat bonus.</div>

    <div class="section-label" style="margin-top:4px;">📈 Pertumbuhan Pedagang (6 Minggu Terakhir)</div>
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:14px;padding:14px 10px;margin-bottom:14px;display:flex;gap:6px;">
      ${growthHtml}
    </div>

    <div class="section-label" style="margin-top:4px;">🏆 Kategori Terpopuler</div>
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:14px;padding:6px 14px;margin-bottom:14px;">
      ${topCatsHtml || '<div style="color:var(--text-faint);font-size:11.5px;padding:8px 0;">Belum ada data.</div>'}
    </div>

    <div class="section-label" style="margin-top:4px;">📍 Sebaran per Kabupaten/Kota</div>
    <div style="background:var(--surface);border:1px solid var(--stroke);border-radius:14px;padding:14px;margin-bottom:14px;">
      ${regionHtml || '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada data.</div>'}
    </div>
  `;
  loadAdminReports();
  loadAdminRequests();
  loadAdminClaims();
  loadAdminAnnouncements();
  loadAdminBanners();
  loadAdminArticles();
  loadAdminTagSuggestions();
  loadAdminOjek();

  adminVendorData = data;
  listEl.innerHTML = renderAdminVendorList(adminVendorData);
}

window.__adminSwitchTab = function (tab) {
  document.querySelectorAll('.admin-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.tab === tab));
  document.querySelectorAll('.admin-panel').forEach(panel => { panel.style.display = panel.dataset.panel === tab ? '' : 'none'; });
  if (tab === 'metrics' && !adminMetricsLoaded) loadAdminMetrics();
  if (tab === 'mitra') loadAdminMitra();
};

function renderAdminVendorList(list) {
  return list.map(v => {
    const premiumUntilStr = v.premium_until ? new Date(v.premium_until).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : null;
    return `
    <div class="vendor-card" id="admin-vendor-${v.id}" style="flex-direction:column;align-items:stretch;gap:10px;">
      <div style="display:flex;gap:10px;align-items:center;">
        <div class="vendor-emoji" style="${vendorIconStyle(v)}">${vendorIconInner(v)}</div>
        <div class="vendor-info">
          <div class="vendor-name">${escapeHtml(v.name)}${v.is_premium ? ' <span class="premium-badge">⭐</span>' : ''}</div>
          ${v.cabang_dari ? `<div class="vendor-sub" style="color:var(--brand);">🏪 Cabang dari: ${escapeHtml((list.find(x => x.id === v.cabang_dari) || {}).name || 'lapak utama')}</div>` : (list.some(x => x.cabang_dari === v.id) ? `<div class="vendor-sub" style="color:var(--brand);">🏪 Lapak utama · ${list.filter(x => x.cabang_dari === v.id).length} cabang</div>` : '')}
          <div class="vendor-sub mono">WA: ${escapeHtml(v.whatsapp || '-')} · (PIN tersembunyi — pakai "Reset PIN" kalau perlu)</div>
          <div class="vendor-sub">${(v.categories || []).map(c => escapeHtml(c)).join(' · ') || '-'} · ${v.active ? '🟢 aktif' : '🔴 tidak aktif'}</div>
          ${v.is_premium ? `<div class="vendor-sub" style="color:var(--brand);">⭐ Premium sampai ${premiumUntilStr || '(tanpa batas — akun lama)'}</div>` : ''}
          ${v.active && v.location_error_message && (!v.location_updated_at || new Date(v.location_error_at) > new Date(v.location_updated_at)) ? `<div class="vendor-sub" style="color:#f87171;">📍⚠️ Lokasi gagal update (${new Date(v.location_error_at).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}): ${escapeHtml(v.location_error_message)}</div>` : ''}
          ${v.active && v.location_updated_at ? `<div class="vendor-sub" style="color:var(--text-faint);">📍 Lokasi terakhir update: ${new Date(v.location_updated_at).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>` : ''}
          ${v.promo_until && new Date(v.promo_until) > new Date() ? `<div class="vendor-sub" style="color:#F5A623;">🔥 Promo sampai ${new Date(v.promo_until).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>` : ''}
        </div>
      </div>
      <div class="admin-row">
        <button class="icon-btn" title="Reset PIN" onclick="window.__adminResetPin('${v.id}','${escapeHtml(v.name).replace(/'/g, "\\'")}')">🔑</button>
        ${v.photo_url ? `<button class="icon-btn" title="Hapus Foto" onclick="window.__adminRemovePhoto('${v.id}')">🖼️</button>` : ''}
        <button class="icon-btn danger" title="Hapus Akun" onclick="window.__adminDeleteVendor('${v.id}','${escapeHtml(v.name).replace(/'/g, "\\'")}')">🗑️</button>
        <span style="flex:1;"></span>
        ${v.is_premium ? `<button class="admin-cancel-link" onclick="window.__adminCancelPremium('${v.id}')">Cabut Premium</button>` : ''}
        ${v.promo_until && new Date(v.promo_until) > new Date() ? `<button class="admin-cancel-link" onclick="window.__adminCancelPromo('${v.id}')">Cabut Promo</button>` : ''}
      </div>
      <div class="admin-row">
        <span class="label">⭐ Premium</span>
        <select class="admin-select" id="premium-dur-${v.id}">
          <option value="1">1 Bulan</option>
          <option value="3">3 Bulan</option>
          <option value="6">6 Bulan</option>
          <option value="12">1 Tahun</option>
        </select>
        <button class="admin-go-btn" onclick="window.__adminSetPremium('${v.id}', parseInt(document.getElementById('premium-dur-${v.id}').value))">Aktifkan</button>
      </div>
      <div class="admin-row">
        <span class="label">🔥 Promo</span>
        <select class="admin-select" id="promo-dur-${v.id}">
          <option value="1">1 Hari</option>
          <option value="3">3 Hari</option>
          <option value="7">7 Hari</option>
        </select>
        <button class="admin-go-btn" onclick="window.__adminSetPromo('${v.id}', parseInt(document.getElementById('promo-dur-${v.id}').value))">Aktifkan</button>
      </div>
    </div>
  `;
  }).join('') || '<div style="color:var(--text-faint);font-size:12.5px;">Belum ada pedagang terdaftar.</div>';
}

window.__adminSearchVendors = function (query) {
  const q = query.trim().toLowerCase();
  const qDigits = query.replace(/[^\d]/g, '');
  const listEl = document.getElementById('admin-list');
  if (!listEl) return;
  if (!q) { listEl.innerHTML = renderAdminVendorList(adminVendorData); return; }
  const filtered = adminVendorData.filter(v => {
    const nameMatch = (v.name || '').toLowerCase().includes(q);
    const waMatch = qDigits.length >= 3 && (v.whatsapp || '').includes(qDigits.startsWith('0') ? '62' + qDigits.slice(1) : qDigits);
    return nameMatch || waMatch;
  });
  listEl.innerHTML = renderAdminVendorList(filtered);
};

async function loadAdminRequests() {
  const el = document.getElementById('admin-requests');
  if (!el) return;
  try {
    // vendor_requests (tabel lama) sudah dikunci total — data sekarang di upgrade_requests,
    // dibaca lewat edge function admin-action (pakai service role + password admin).
    const { data, error } = await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'list_upgrade_requests' } });
    if (error) throw error;
    if (data && data.error) throw new Error(data.error);
    const rows = (data.requests || []).filter(r => r.status === 'pending');
    if (rows.length === 0) { el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada permintaan masuk. 👍</div>'; return; }
    el.innerHTML = rows.map(r => {
      const v = r.vendors;
      if (!v) return '';
      const label = r.request_type === 'premium' ? '⭐ Upgrade Premium' : '🔥 Pasang Promo Lokal';
      return `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;border-color:#F5A623;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-weight:700;font-size:12.5px;">${escapeHtml(v.name)}</span>
          <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:#FEF3C7;color:#92400E;">${label}</span>
        </div>
        <div style="font-size:11px;color:var(--text-dim);" class="mono">WA: ${escapeHtml(v.whatsapp || '-')} · ${escapeHtml(v.category || '-')}</div>
        <div style="font-size:11px;color:var(--text-faint);">${new Date(r.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
          ${r.request_type === 'premium' ? `
            <button class="follow-btn" onclick="window.__adminHandleRequest('${r.id}','${v.id}','premium',1)">1 Bln</button>
            <button class="follow-btn" onclick="window.__adminHandleRequest('${r.id}','${v.id}','premium',3)">3 Bln</button>
            <button class="follow-btn" onclick="window.__adminHandleRequest('${r.id}','${v.id}','premium',6)">6 Bln</button>
          ` : `
            <button class="follow-btn" onclick="window.__adminHandleRequest('${r.id}','${v.id}','promo',1)">1 Hari</button>
            <button class="follow-btn" onclick="window.__adminHandleRequest('${r.id}','${v.id}','promo',3)">3 Hari</button>
            <button class="follow-btn" onclick="window.__adminHandleRequest('${r.id}','${v.id}','promo',7)">7 Hari</button>
          `}
          <button class="follow-btn" onclick="window.__jumpToVendor('${v.id}','${(v.whatsapp || '').replace(/'/g, "\\'")}')">🔍 Lihat Pedagang</button>
          <button class="follow-btn" style="color:#f87171;" onclick="window.__dismissVendorRequest('${r.id}')">✕ Tutup</button>
        </div>
      </div>
    `;
    }).join('');
  } catch (e) {
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">Gagal memuat permintaan: ${e.message}</span>`;
  }
}

window.__adminHandleRequest = async function (requestId, vendorId, type, amount) {
  try {
    if (type === 'premium') await window.__adminSetPremium(vendorId, amount, true);
    else await window.__adminSetPromo(vendorId, amount, true);
    await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'update_upgrade_request_status', request_id: requestId, status: 'selesai' } });
    renderAdminDashboard();
  } catch (e) {
    alert('Gagal memproses permintaan: ' + e.message);
  }
};

window.__dismissVendorRequest = async function (requestId) {
  try {
    await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'update_upgrade_request_status', request_id: requestId, status: 'selesai' } });
    loadAdminRequests();
  } catch (e) {
    alert('Gagal menutup permintaan: ' + e.message);
  }
};

// ---------- KLAIM TOKO (toko yang didaftarkan pembeli, diklaim pemilik asli) ----------
async function loadAdminClaims() {
  const el = document.getElementById('admin-claims');
  if (!el) return;
  try {
    const { data, error } = await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'list_vendor_claims' } });
    if (error) throw error;
    if (data && data.error) throw new Error(data.error);
    const rows = (data.claims || []).filter(c => c.status === 'pending');
    if (rows.length === 0) { el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada klaim masuk. 👍</div>'; return; }
    el.innerHTML = rows.map(c => {
      const v = c.vendors;
      if (!v) return '';
      return `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;border-color:#F5A623;">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-weight:700;font-size:12.5px;">${escapeHtml(v.name)}</span>
          <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:#E5E7EB;color:#374151;">Belum diklaim</span>
        </div>
        <div style="font-size:11px;color:var(--text-dim);" class="mono">WA toko saat ini: ${escapeHtml(v.whatsapp || '-')}</div>
        <div style="font-size:11px;color:var(--brand);font-weight:700;" class="mono">WA pengklaim: ${escapeHtml(c.claimant_whatsapp || '-')}</div>
        ${c.note ? `<div style="font-size:11px;color:var(--text-dim);">📝 ${escapeHtml(c.note)}</div>` : ''}
        <div style="font-size:11px;color:var(--text-faint);">${new Date(c.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;">
          <button class="follow-btn" onclick="window.__adminApproveClaim('${c.id}','${escapeHtml(v.name).replace(/'/g, "\\'")}','${escapeHtml(c.claimant_whatsapp || '').replace(/'/g, "\\'")}')">✅ Setujui Klaim</button>
          <button class="follow-btn" style="color:#f87171;" onclick="window.__adminRejectClaim('${c.id}')">✕ Tolak</button>
          <button class="follow-btn" onclick="window.open('https://wa.me/${(c.claimant_whatsapp || '').replace(/[^\\d]/g, '')}','_blank')">💬 Hubungi Pengklaim</button>
        </div>
      </div>
    `;
    }).join('');
  } catch (e) {
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">Gagal memuat klaim: ${e.message}</span>`;
  }
}

window.__adminApproveClaim = async function (claimId, vendorName, claimantWhatsapp) {
  if (!confirm(`Setujui klaim untuk "${vendorName}"? PIN baru akan dibuat dan toko langsung terhubung ke perangkat pengklaim.`)) return;
  try {
    const { data, error } = await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'approve_vendor_claim', claim_id: claimId } });
    if (error) throw error;
    if (data && data.error) throw new Error(data.error);
    const pin = data.new_pin;
    alert(`Klaim disetujui. PIN baru: ${pin}\n\nSampaikan PIN ini ke pengklaim lewat WhatsApp (tombol "Hubungi Pengklaim" sebelum ini bisa dipakai lagi untuk mengirim PIN-nya).`);
    if (claimantWhatsapp) {
      const msg = `Halo, klaim kepemilikan toko "${vendorName}" di JajanDekat sudah disetujui. PIN login toko kamu: ${pin}. Simpan baik-baik ya, jangan dibagikan ke orang lain.`;
      window.open(`https://wa.me/${claimantWhatsapp.replace(/[^\d]/g, '')}?text=${encodeURIComponent(msg)}`, '_blank');
    }
    loadAdminClaims();
    if (adminVendorData) { const { data: fresh } = await sb.from('vendors').select('id,name,category,categories,emoji,mode_icon,whatsapp,show_whatsapp,active,active_until,lat,lng,photo_url,is_premium,premium_until,promo_until,promo_text,reminder_time,created_at,region,location_updated_at,location_error_message,location_error_at,cabang_dari').order('created_at', { ascending: false }); if (fresh) { adminVendorData = fresh; document.getElementById('admin-list').innerHTML = renderAdminVendorList(adminVendorData); } }
  } catch (e) {
    alert('Gagal menyetujui klaim: ' + e.message);
  }
};

window.__adminRejectClaim = async function (claimId) {
  const note = prompt('Alasan penolakan (opsional, akan dicatat):', '');
  if (note === null) return; // batal
  try {
    const { data, error } = await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'reject_vendor_claim', claim_id: claimId, claim_note: note || null } });
    if (error) throw error;
    if (data && data.error) throw new Error(data.error);
    loadAdminClaims();
  } catch (e) {
    alert('Gagal menolak klaim: ' + e.message);
  }
};

window.__jumpToVendor = function (vendorId, whatsapp) {
  const searchInput = document.getElementById('admin-search');
  if (searchInput) {
    searchInput.value = whatsapp || '';
    window.__adminSearchVendors(searchInput.value);
  }
  const card = document.getElementById(`admin-vendor-${vendorId}`);
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.style.transition = 'box-shadow 0.3s';
    card.style.boxShadow = '0 0 0 2px #F5A623';
    setTimeout(() => { card.style.boxShadow = ''; }, 2000);
  }
};

const ANN_AUDIENCE_LABEL = { semua: 'Semua', premium: 'Pedagang Premium', biasa: 'Pedagang Biasa', pembeli: 'Pembeli' };
const ANN_LEVEL_LABEL = { provinsi: 'Provinsi', kabupaten: 'Kabupaten/Kota', kecamatan: 'Kecamatan' };

function annZoneLabel(a) {
  if (!a.zone_level || a.zone_level === 'nasional') return 'Nasional';
  const reg = a.region_id ? regionsById.get(a.region_id) : null;
  const name = reg ? reg.name : a.zone_value;
  return `${name || '?'} (${ANN_LEVEL_LABEL[a.zone_level] || a.zone_level})`;
}

async function loadAdminAnnouncements() {
  const el = document.getElementById('admin-announcements');
  if (!el) return;
  try {
    const res = await callAdminAction('list_announcements');
    const data = (res.announcements || []).filter(a => a.active);
    if (data.length === 0) { el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada pengumuman aktif.</div>'; return; }
    const fmt = (d) => new Date(d).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    el.innerHTML = data.map(a => `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;">
        ${a.image_url ? `<img src="${a.image_url}" style="width:100%;border-radius:10px;" />` : ''}
        <div style="font-size:12px;white-space:pre-wrap;">${escapeHtml(a.message)}</div>
        ${a.link ? `<div style="font-size:11px;color:var(--text-faint);word-break:break-all;">🔗 ${escapeHtml(a.link)}</div>` : ''}
        <div style="font-size:11px;color:var(--text-faint);">
          🎯 ${ANN_AUDIENCE_LABEL[a.audience] || a.audience} · 📍 ${escapeHtml(annZoneLabel(a))}
        </div>
        <div style="font-size:11px;color:${a.push_sent_at ? 'var(--brand)' : 'var(--text-faint)'};">${a.push_sent_at ? '📣 Push terkirim ' + fmt(a.push_sent_at) : '🔕 Belum dikirim sebagai push'}</div>
        <div style="font-size:11px;color:var(--text-faint);">${fmt(a.created_at)}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="follow-btn" onclick="window.__adminBroadcastPush('announcement','${a.id}')">📣 ${a.push_sent_at ? 'Kirim Ulang Push' : 'Kirim Push'}</button>
          <button class="follow-btn" style="color:#f87171;" onclick="window.__adminDeactivateAnnouncement('${a.id}')">✕ Nonaktifkan</button>
        </div>
      </div>
    `).join('');
  } catch (e) {
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">Gagal memuat pengumuman: ${e.message}</span>`;
  }
}

window.__adminCreateAnnouncement = async function () {
  const errEl = document.getElementById('ann-error');
  const message = document.getElementById('ann-message').value.trim();
  const link = document.getElementById('ann-link').value.trim();
  const audience = document.getElementById('ann-audience').value;
  let regionId = null;
  const sendPush = !!(document.getElementById('ann-send-push') && document.getElementById('ann-send-push').checked);

  if (!message) { errEl.textContent = 'Isi pengumuman wajib diisi.'; return; }
  if (link && !/^https:\/\//.test(link) && !/^\?(vendor|artikel)=[A-Za-z0-9_%.-]+$/.test(link)) {
    errEl.textContent = 'Link harus diawali https:// atau berupa tujuan dalam app, misal ?artikel=slug-artikel atau ?vendor=ID.';
    return;
  }

  errEl.textContent = 'Menyimpan...';
  try {
    let imageUrl = null;
    if (pendingAnnImageFile) {
      imageUrl = await uploadAnnouncementImage(pendingAnnImageFile);
    }
    regionId = await wilSearchResolve('ann');
    const res = await callAdminAction('create_announcement', undefined, {
      message, link: link || null, image_url: imageUrl, audience, region_id: regionId,
    });

    pendingAnnImageFile = null; pendingAnnImagePreview = null;
    document.getElementById('ann-message').value = '';
    document.getElementById('ann-link').value = '';
    window.__wilSearchClear('ann');
    const pushBox = document.getElementById('ann-send-push');
    if (pushBox) pushBox.checked = false;
    const zone = document.getElementById('ann-image-zone');
    if (zone) zone.innerHTML = '📷 Tambah gambar (opsional)';
    errEl.textContent = '';
    showToast('Pengumuman dibuat! 📢');
    announcements = await fetchAnnouncements();
    await loadAdminAnnouncements();
    if (sendPush && res && res.id) await window.__adminBroadcastPush('announcement', res.id);
  } catch (e) {
    errEl.textContent = 'Gagal menyimpan: ' + e.message;
  }
};

window.__adminDeactivateAnnouncement = async function (id) {
  if (!confirm('Nonaktifkan pengumuman ini?')) return;
  try {
    await callAdminAction('deactivate_announcement', undefined, { announcement_id: id });
    announcements = await fetchAnnouncements();
    loadAdminAnnouncements();
  } catch (e) {
    alert('Gagal menonaktifkan: ' + e.message);
  }
};

// ---------- ADMIN: BANNER SLIDER (tabel `banners` lewat Edge Function admin-banners) ----------
// Auto-resize: gambar apa pun dipotong ke rasio 8:3 (titik fokus bisa digeser), dikecilkan maks. 1000 px lebar
// (tidak diperbesar), lalu disimpan sebagai JPG.
const ANN_BANNER_W = 1000;
const ANN_BANNER_H = 375;
const ANN_BANNER_RATIO = 8 / 3;
const BANNER_LINK_OK = [/^https:\/\/[^\s]+$/i, /^\?vendor=[A-Za-z0-9_-]{8,64}$/, /^\?artikel=[A-Za-z0-9_%.-]{1,120}$/, /^app:(daftar|promo|peta|cari|favorit|terdekat|artikel)$/];
const BANNER_AUDIENCE_LABEL = { semua: 'Semua', pembeli: 'Pembeli', pedagang: 'Pedagang' };
let pendingBnImageEl = null;   // gambar asli yang sudah dimuat (untuk pratinjau & potong ulang)
let pendingBnImageFocus = 0.5; // 0 = atas/kiri, 0.5 = tengah, 1 = bawah/kanan
let adminBannersData = [];

function annLoadImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('File gambar tidak bisa dibaca.'));
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Format gambar tidak didukung.'));
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function annBannerCrop(img, focus) {
  const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
  let cw, ch;
  if (sw / sh > ANN_BANNER_RATIO) { ch = sh; cw = sh * ANN_BANNER_RATIO; } // terlalu lebar → potong kiri-kanan
  else { cw = sw; ch = sw / ANN_BANNER_RATIO; }                            // terlalu tinggi → potong atas-bawah
  return { sx: (sw - cw) * focus, sy: (sh - ch) * focus, cw, ch, sw, sh, keep: (cw * ch) / (sw * sh), cutsSides: sw / sh > ANN_BANNER_RATIO };
}

function annBannerCanvas(img, focus, outW) {
  const r = annBannerCrop(img, focus);
  const w = Math.max(1, Math.round(outW));
  const h = Math.max(1, Math.round(w / ANN_BANNER_RATIO));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); // PNG transparan → latar putih (JPG tidak mengenal transparan)
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, r.sx, r.sy, r.cw, r.ch, 0, 0, w, h);
  return canvas;
}

function annBannerBlob(img, focus) {
  const r = annBannerCrop(img, focus);
  const canvas = annBannerCanvas(img, focus, Math.min(ANN_BANNER_W, r.cw));
  return new Promise((resolve, reject) =>
    canvas.toBlob(b => b ? resolve(b) : reject(new Error('Gagal memproses gambar.')), 'image/jpeg', 0.82));
}

async function uploadBannerImage(imgEl, focus) {
  // Folder banners/ di bucket vendor-photos — Edge Function admin-banners hanya menerima URL dari folder ini.
  const blob = await annBannerBlob(imgEl, focus);
  const path = `banners/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const { error } = await sb.storage.from('vendor-photos').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
  if (error) throw error;
  const { data } = sb.storage.from('vendor-photos').getPublicUrl(path);
  return { url: data.publicUrl, path };
}

function renderBnImagePreview() {
  const box = document.getElementById('bn-image-preview');
  if (!box) return;
  if (!pendingBnImageEl) { box.innerHTML = ''; return; }
  const img = pendingBnImageEl;
  const r = annBannerCrop(img, pendingBnImageFocus);
  const lost = Math.round((1 - r.keep) * 100);
  const outW = Math.round(Math.min(ANN_BANNER_W, r.cw));
  const outH = Math.round(outW / ANN_BANNER_RATIO);
  const dataUrl = annBannerCanvas(img, pendingBnImageFocus, Math.min(480, r.cw)).toDataURL('image/jpeg', 0.85);
  const warns = [];
  if (lost > 30) warns.push(`⚠️ ±${lost}% gambar terpotong (rasio asli ${(r.sw / r.sh).toFixed(2)}:1). Hasil terbaik kalau desain sudah 1000 × 375 px.`);
  if (r.cw < 800) warns.push(`⚠️ Gambar kecil (${Math.round(r.cw)} px lebar setelah dipotong) — bisa terlihat buram di layar HP yang tajam.`);
  const canShift = lost >= 1;
  const lbl = r.cutsSides ? ['Kiri', 'Tengah', 'Kanan'] : ['Atas', 'Tengah', 'Bawah'];
  const focusBtn = (val, text) => `<button type="button" class="follow-btn" onclick="window.__bnImageFocus(${val})" style="${pendingBnImageFocus === val ? 'border-color:var(--brand);color:var(--brand);font-weight:700;' : ''}">${text}</button>`;
  box.innerHTML = `
    <div style="position:relative;aspect-ratio:8/3;border-radius:16px;overflow:hidden;margin-top:8px;background:var(--surface-2);">
      <img src="${dataUrl}" alt="" style="width:100%;height:100%;display:block;" />
      <div style="position:absolute;inset:13.3% 4.9%;border:1.5px dashed rgba(255,255,255,.95);box-shadow:0 0 0 1px rgba(0,0,0,.35);border-radius:6px;pointer-events:none;"></div>
    </div>
    <div style="font-size:11px;color:var(--text-faint);margin-top:4px;">Pratinjau persis seperti di slider. Kotak putus-putus = area aman teks (min. 16 px dari tepi). Hasil unggah: ${outW} × ${outH} px.</div>
    ${warns.map(w => `<div style="font-size:11px;color:#f59e0b;margin-top:3px;">${w}</div>`).join('')}
    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px;">
      ${canShift ? `<span style="font-size:11px;color:var(--text-dim);">Fokus potong:</span>${focusBtn(0, lbl[0])}${focusBtn(0.5, lbl[1])}${focusBtn(1, lbl[2])}` : ''}
      <button type="button" class="follow-btn" style="color:#f87171;margin-left:auto;" onclick="window.__bnImageClear()">✕ Hapus gambar</button>
    </div>`;
}

window.__onBannerImageSelected = async function (event) {
  const input = event.target;
  const file = input.files && input.files[0];
  if (!file) return;
  const errEl = document.getElementById('bn-error');
  try {
    pendingBnImageEl = await annLoadImage(file);
    pendingBnImageFocus = 0.5;
    if (errEl) errEl.textContent = '';
    const zone = document.getElementById('bn-image-zone');
    if (zone) zone.innerHTML = '🔄 Ganti gambar';
    renderBnImagePreview();
  } catch (e) {
    if (errEl) errEl.textContent = e.message;
  }
  input.value = ''; // supaya memilih file yang sama lagi tetap memicu event
};
window.__bnImageFocus = function (val) { pendingBnImageFocus = val; renderBnImagePreview(); };
window.__bnImageClear = function () {
  pendingBnImageEl = null; pendingBnImageFocus = 0.5;
  const zone = document.getElementById('bn-image-zone');
  if (zone) zone.innerHTML = '📷 Pilih gambar banner (wajib)';
  renderBnImagePreview();
};

async function callAdminBanners(action, extra = {}) {
  const { data, error } = await sb.functions.invoke('admin-banners', { body: { password: adminPasswordCache, action, ...extra } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) {}
    throw new Error(msg);
  }
  if (data && data.error) throw new Error(data.error);
  return data;
}

const bnFmt = (d) => new Date(d).toLocaleString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
function bnLocalText(iso) {
  if (!iso) return '';
  const d = new Date(iso), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// '' → null (kosong), teks tak valid → false, selain itu → ISO
function bnParseLocal(str) {
  const t = String(str || '').trim();
  if (!t) return null;
  const d = new Date(t.replace(' ', 'T'));
  return isNaN(d.getTime()) ? false : d.toISOString();
}

// Tandai gambar yang rasionya jauh dari 8:3 (akan terpotong di slider)
window.__annCheckRatio = function (img) {
  try {
    const note = img.parentElement && img.parentElement.nextElementSibling;
    if (!note || !note.classList.contains('ann-ratio-note') || !img.naturalWidth || !img.naturalHeight) return;
    const r = img.naturalWidth / img.naturalHeight;
    const keep = r > ANN_BANNER_RATIO ? ANN_BANNER_RATIO / r : r / ANN_BANNER_RATIO;
    const lost = Math.round((1 - keep) * 100);
    if (lost >= 15) note.textContent = `⚠️ Rasio gambar ${r.toFixed(2)}:1 — di slider ±${lost}% terpotong (ideal 2,67:1 / 1000 × 375 px).`;
  } catch (e) {}
};

// ---------- PEMILIH TUJUAN KLIK BANNER ----------
const BANNER_WA_DEFAULT_MSG = 'Halo admin JajanDekat, saya pedagang dan mau pasang promo/iklan di JajanDekat.';
const BANNER_WA_CHANNEL = 'https://whatsapp.com/channel/0029Vb8okwd4inorfK4UCQ3Z';
const BANNER_DEST_APP_PAGES = { peta: '🗺️ Peta', cari: '🔍 Cari', favorit: '❤️ Favorit', terdekat: '📍 Pedagang terdekat', artikel: '📰 Daftar artikel' };
const BANNER_DEST_AUDIENCE_HINT = { promo: 'pedagang', wa_admin: 'pedagang', daftar: 'pembeli' }; // audiens yang paling masuk akal per tujuan
let bnAudienceTouched = false; // kalau admin sudah memilih audiens sendiri, jangan ditimpa saran otomatis
let bnArticlesCache = null;

function bnDestOptionsHtml() {
  return `
    <option value="none">Tanpa tautan (hanya tampilan)</option>
    <optgroup label="Untuk pedagang">
      <option value="promo">🔥 Halaman Promosi Lokal (dashboard pedagang)</option>
      <option value="wa_admin">💬 Chat WhatsApp Admin — pasang iklan/promo</option>
      <option value="daftar">🏪 Daftar / masuk sebagai pedagang</option>
    </optgroup>
    <optgroup label="Halaman aplikasi">
      ${Object.entries(BANNER_DEST_APP_PAGES).map(([k, t]) => `<option value="app_${k}">${t}</option>`).join('')}
    </optgroup>
    <optgroup label="Pilih isi tertentu">
      <option value="vendor">🏪 Halaman pedagang tertentu…</option>
      <option value="artikel">📰 Artikel tertentu…</option>
      <option value="wa_channel">📢 Saluran WhatsApp JajanDekat</option>
    </optgroup>
    <optgroup label="Lainnya">
      <option value="recent">🕘 Pernah dipakai di banner lain…</option>
      <option value="custom">🌐 Link lain (ketik sendiri)…</option>
    </optgroup>`;
}

// → { link: string|null } atau { error: 'pesan' }
function bnDestValue() {
  const sel = document.getElementById('bn-dest');
  const kind = sel ? sel.value : 'none';
  const val = (id) => { const e = document.getElementById(id); return e ? e.value.trim() : ''; };
  if (kind === 'none') return { link: null };
  if (kind === 'promo') return { link: 'app:promo' };
  if (kind === 'daftar') return { link: 'app:daftar' };
  if (kind.startsWith('app_')) return { link: 'app:' + kind.slice(4) };
  if (kind === 'wa_channel') return { link: BANNER_WA_CHANNEL };
  if (kind === 'wa_admin') {
    if (typeof ADMIN_WHATSAPP === 'undefined' || !ADMIN_WHATSAPP) return { error: 'Nomor WhatsApp admin belum diatur di config.js.' };
    return { link: `https://wa.me/${ADMIN_WHATSAPP}?text=${encodeURIComponent(val('bn-dest-wa') || BANNER_WA_DEFAULT_MSG)}` };
  }
  if (kind === 'vendor') { const id = val('bn-dest-vendor'); return id ? { link: `?vendor=${id}` } : { error: 'Pilih pedagang tujuan.' }; }
  if (kind === 'artikel') { const sl = val('bn-dest-artikel'); return sl ? { link: `?artikel=${encodeURIComponent(sl)}` } : { error: 'Pilih artikel tujuan.' }; }
  if (kind === 'recent') { const l = val('bn-dest-recent'); return l ? { link: l } : { error: 'Belum ada tautan lama yang bisa dipilih.' }; }
  if (kind === 'custom') {
    const l = val('bn-dest-custom');
    if (!l) return { error: 'Isi link tujuan (diawali https://).' };
    return /^https:\/\/[^\s]+$/i.test(l) ? { link: l } : { error: 'Link harus diawali https:// dan tanpa spasi.' };
  }
  return { link: null };
}

window.__bnDestUpdate = function () {
  const box = document.getElementById('bn-dest-preview');
  if (!box) return;
  const d = bnDestValue();
  if (d.error) { box.textContent = ''; return; }
  if (!d.link) { box.textContent = 'Banner hanya tampil, tidak bisa diketuk.'; return; }
  const short = d.link.length > 90 ? d.link.slice(0, 90) + '…' : d.link;
  const test = /^https:\/\//i.test(d.link) ? ` · <a href="${escapeHtml(d.link)}" target="_blank" rel="noopener" style="color:var(--brand);font-weight:700;">Tes tautan ↗</a>` : '';
  box.innerHTML = `🔗 <code>${escapeHtml(short)}</code>${test}`;
};

window.__bnDestChange = async function () {
  const kind = document.getElementById('bn-dest').value;
  const extra = document.getElementById('bn-dest-extra');
  const fld = 'width:100%;box-sizing:border-box;font-family:inherit;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;';
  const note = (t) => `<div style="font-size:11px;color:var(--text-faint);margin-top:4px;">${t}</div>`;
  let html = '';
  if (kind === 'wa_admin') {
    html = `<textarea id="bn-dest-wa" rows="2" maxlength="300" oninput="window.__bnDestUpdate()" style="${fld}">${escapeHtml(BANNER_WA_DEFAULT_MSG)}</textarea>${note('Pesan ini terisi otomatis di WhatsApp pedagang — mereka tinggal menekan kirim. Boleh diubah.')}`;
  } else if (kind === 'promo') {
    html = note('Pedagang dibawa ke halaman pedagang dan kartu "Promosi Lokal Harian" disorot. Kalau belum masuk akun, mereka melihat halaman masuk/daftar.');
  } else if (kind === 'vendor') {
    const opts = [...vendors].sort((a, b) => a.name.localeCompare(b.name, 'id')).map(v => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.name)}${v.region ? ' — ' + escapeHtml(v.region) : ''}</option>`).join('');
    html = `<select id="bn-dest-vendor" onchange="window.__bnDestUpdate()" style="${fld}"><option value="">— pilih pedagang —</option>${opts}</select>`;
  } else if (kind === 'artikel') {
    extra.innerHTML = note('Memuat daftar artikel...');
    try {
      if (!bnArticlesCache) {
        const { data, error } = await sb.from('articles').select('slug,title').eq('status', 'published').order('created_at', { ascending: false }).limit(100);
        if (error) throw error;
        bnArticlesCache = data || [];
      }
      html = bnArticlesCache.length
        ? `<select id="bn-dest-artikel" onchange="window.__bnDestUpdate()" style="${fld}"><option value="">— pilih artikel —</option>${bnArticlesCache.map(a => `<option value="${escapeHtml(a.slug)}">${escapeHtml(a.title)}</option>`).join('')}</select>`
        : note('Belum ada artikel yang terbit.');
    } catch (e) { html = note('Gagal memuat artikel: ' + escapeHtml(e.message)); }
    if (document.getElementById('bn-dest').value !== kind) return; // admin sudah ganti pilihan selagi memuat
  } else if (kind === 'recent') {
    const seen = new Map();
    adminBannersData.forEach(b => { if (b.link && !seen.has(b.link)) seen.set(b.link, b.title); });
    html = seen.size
      ? `<select id="bn-dest-recent" onchange="window.__bnDestUpdate()" style="${fld}">${[...seen].map(([l, t]) => `<option value="${escapeHtml(l)}">${escapeHtml(t)} — ${escapeHtml(l.length > 40 ? l.slice(0, 40) + '…' : l)}</option>`).join('')}</select>`
      : note('Belum ada banner dengan tautan. Pilih tujuan lain dulu.');
  } else if (kind === 'custom') {
    html = `<input id="bn-dest-custom" type="url" inputmode="url" placeholder="https://…" oninput="window.__bnDestUpdate()" style="${fld}" />`;
  }
  extra.innerHTML = html;

  // Saran audiens otomatis (kecuali admin sudah memilih sendiri)
  const hint = BANNER_DEST_AUDIENCE_HINT[kind];
  const aud = document.getElementById('bn-audience');
  if (aud && !bnAudienceTouched) aud.value = hint || 'semua';
  window.__bnDestUpdate();
};

async function loadAdminBanners() {
  const el = document.getElementById('admin-banners-list');
  if (!el) return;
  try {
    const res = await callAdminBanners('list_banners');
    const list = res.banners || [];
    adminBannersData = list;
    if (!list.length) { el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada banner. Tambahkan lewat form di atas — tanpa banner, slider tidak tampil di beranda.</div>'; return; }
    const now = Date.now();
    const state = (b) => !b.active ? 'off'
      : (b.start_at && new Date(b.start_at).getTime() > now) ? 'soon'
      : (b.end_at && new Date(b.end_at).getTime() <= now) ? 'ended' : 'live';
    const live = list.filter(b => state(b) === 'live');
    const buyerIds = live.filter(b => b.audience === 'semua' || b.audience === 'pembeli').map(b => b.id);
    const vendorIds = live.filter(b => b.audience === 'semua' || b.audience === 'pedagang').map(b => b.id);
    const slot = (ids, id) => { const n = ids.indexOf(id) + 1; return n > 0 && n <= ANN_SLIDER_MAX ? `#${n}` : null; };
    const statusLine = (b) => {
      const s = state(b);
      if (s === 'off') return '⏸️ Nonaktif — tidak tampil';
      if (s === 'soon') return `⏳ Terjadwal — mulai ${bnFmt(b.start_at)}`;
      if (s === 'ended') return `⌛ Sudah berakhir (${bnFmt(b.end_at)}) — tidak tampil`;
      const parts = [];
      if (b.audience === 'semua' || b.audience === 'pembeli') { const n = slot(buyerIds, b.id); parts.push(n ? `pembeli ${n}` : 'TIDAK tampil ke pembeli (slider penuh)'); }
      if (b.audience === 'semua' || b.audience === 'pedagang') { const n = slot(vendorIds, b.id); parts.push(n ? `pedagang ${n}` : 'TIDAK tampil ke pedagang (slider penuh)'); }
      const zoneNote = (b.zone_level && b.zone_level !== 'nasional') ? ' · urutan bisa berbeda per wilayah' : '';
      return `🟢 Tampil di slider — ${parts.join(' · ')}${zoneNote}`;
    };
    const overflow = (ids) => ids.length > ANN_SLIDER_MAX ? ` (+${ids.length - ANN_SLIDER_MAX} tidak tampil)` : '';
    const summary = `<div style="font-size:11.5px;font-weight:600;margin:0 0 8px;">🖼️ Slider pembeli: ${Math.min(buyerIds.length, ANN_SLIDER_MAX)}/${ANN_SLIDER_MAX}${overflow(buyerIds)} · Slider pedagang: ${Math.min(vendorIds.length, ANN_SLIDER_MAX)}/${ANN_SLIDER_MAX}${overflow(vendorIds)}</div>`;
    el.innerHTML = summary + list.map((b, i) => {
      const ctr = b.view_count > 0 ? ` · CTR ${(b.click_count / b.view_count * 100).toFixed(1)}%` : '';
      return `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;">
        <div style="aspect-ratio:8/3;border-radius:16px;overflow:hidden;background:var(--surface-2);"><img src="${escapeHtml(b.image_url)}" alt="" onload="window.__annCheckRatio(this)" style="width:100%;height:100%;object-fit:cover;display:block;" /></div>
        <div class="ann-ratio-note" style="font-size:11px;color:#f59e0b;"></div>
        <div style="font-size:12.5px;font-weight:700;">${i + 1}. ${escapeHtml(b.title)}</div>
        <div style="font-size:11px;font-weight:600;">${statusLine(b)}</div>
        <div style="font-size:11px;color:var(--text-faint);">🎯 ${BANNER_AUDIENCE_LABEL[b.audience] || b.audience} · 📍 ${escapeHtml(annZoneLabel(b))}</div>
        <div style="font-size:11px;color:var(--text-faint);">🗓 ${b.start_at ? bnFmt(b.start_at) : 'langsung'} → ${b.end_at ? bnFmt(b.end_at) : 'tanpa batas'}</div>
        ${b.link ? `<div style="font-size:11px;color:var(--text-faint);word-break:break-all;">🔗 ${escapeHtml(b.link)}</div>` : ''}
        <div style="font-size:11px;color:var(--text-faint);">👁 ${b.view_count || 0} tayangan · 👆 ${b.click_count || 0} klik${ctr}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="follow-btn" ${i === 0 ? 'disabled style="opacity:.4"' : ''} onclick="window.__adminMoveBanner('${b.id}','up')">▲</button>
          <button class="follow-btn" ${i === list.length - 1 ? 'disabled style="opacity:.4"' : ''} onclick="window.__adminMoveBanner('${b.id}','down')">▼</button>
          <button class="follow-btn" onclick="window.__adminToggleBanner('${b.id}', ${b.active ? 'false' : 'true'})">${b.active ? '⏸ Nonaktifkan' : '▶ Aktifkan'}</button>
          <button class="follow-btn" onclick="window.__adminEditBannerSchedule('${b.id}')">🗓 Ubah jadwal</button>
          <button class="follow-btn" style="color:#f87171;" onclick="window.__adminDeleteBanner('${b.id}')">🗑 Hapus</button>
        </div>
      </div>`;
    }).join('');
  } catch (e) {
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">Gagal memuat banner: ${escapeHtml(e.message)}</span>`;
  }
}

window.__adminCreateBanner = async function () {
  const errEl = document.getElementById('bn-error');
  const title = document.getElementById('bn-title').value.trim();
  const dest = bnDestValue();
  const link = dest.link || '';
  const audience = document.getElementById('bn-audience').value;
  let regionId = null;
  const startAt = bnParseLocal(document.getElementById('bn-start').value.replace('T', ' '));
  const endAt = bnParseLocal(document.getElementById('bn-end').value.replace('T', ' '));

  if (!title) { errEl.textContent = 'Judul banner wajib diisi.'; return; }
  if (!pendingBnImageEl) { errEl.textContent = 'Pilih gambar banner dulu.'; return; }
  if (dest.error) { errEl.textContent = dest.error; return; }
  if (link && !BANNER_LINK_OK.some(re => re.test(link))) { errEl.textContent = 'Tautan harus https://…, ?vendor=ID, ?artikel=slug, atau app:daftar / peta / cari / favorit / terdekat / artikel.'; return; }
  if (startAt === false || endAt === false) { errEl.textContent = 'Format tanggal tidak valid.'; return; }
  if (endAt && new Date(endAt).getTime() <= Date.now()) { errEl.textContent = 'Waktu berakhir sudah lewat — banner tidak akan pernah tampil.'; return; }
  if (startAt && endAt && new Date(startAt) >= new Date(endAt)) { errEl.textContent = 'Waktu berakhir harus setelah waktu mulai.'; return; }

  // Pengingat: banner baru masuk di urutan terakhir; slider hanya menampilkan ANN_SLIDER_MAX pertama per audiens
  const group = audience === 'semua' ? ['semua', 'pembeli', 'pedagang'] : ['semua', audience];
  const now = Date.now();
  const liveSame = adminBannersData.filter(b => b.active && group.includes(b.audience) && (!b.end_at || new Date(b.end_at).getTime() > now)).length;
  if (liveSame >= ANN_SLIDER_MAX) {
    const ok = confirm(`Sudah ada ${liveSame} banner aktif/terjadwal untuk audiens ini (slider hanya menampilkan ${ANN_SLIDER_MAX} pertama).\n\nBanner baru masuk di urutan terakhir, jadi belum tampil sampai Anda menaikkan urutannya (▲) atau menonaktifkan banner lain.\n\nLanjut?`);
    if (!ok) return;
  }

  errEl.textContent = 'Memproses & mengunggah gambar...';
  let uploaded = null;
  try {
    regionId = await wilSearchResolve('bn');
    uploaded = await uploadBannerImage(pendingBnImageEl, pendingBnImageFocus);
    await callAdminBanners('save_banner', { banner: { title, image_url: uploaded.url, link: link || null, audience, region_id: regionId, start_at: startAt, end_at: endAt, active: true } });
    pendingBnImageEl = null; pendingBnImageFocus = 0.5;
    renderBnImagePreview();
    ['bn-title', 'bn-start', 'bn-end'].forEach(id => { document.getElementById(id).value = ''; });
    window.__wilSearchClear('bn');
    document.getElementById('bn-audience').value = 'semua';
    bnAudienceTouched = false;
    document.getElementById('bn-dest').value = 'none';
    window.__bnDestChange();
    const zone = document.getElementById('bn-image-zone');
    if (zone) zone.innerHTML = '📷 Pilih gambar banner (wajib)';
    errEl.textContent = '';
    showToast('Banner ditambahkan ke slider! 🖼️');
    await loadAdminBanners();
    refreshBanners(true);
  } catch (e) {
    errEl.textContent = (link === 'app:promo' && /Tautan tidak valid/i.test(e.message))
      ? 'Server belum menerima tujuan "Halaman Promosi Lokal" — fungsi admin-banners perlu diperbarui (izinkan app:promo). Sementara, pilih tujuan lain.'
      : 'Gagal menyimpan: ' + e.message;
    if (uploaded) { try { await sb.storage.from('vendor-photos').remove([uploaded.path]); } catch (x) {} } // jangan tinggalkan file yatim
  }
};

window.__adminMoveBanner = async function (id, direction) {
  try { await callAdminBanners('move_banner', { id, direction }); await loadAdminBanners(); refreshBanners(true); }
  catch (e) { alert('Gagal memindah urutan: ' + e.message); }
};

window.__adminToggleBanner = async function (id, active) {
  try { await callAdminBanners('set_banner_active', { id, active }); await loadAdminBanners(); refreshBanners(true); }
  catch (e) { alert('Gagal mengubah status: ' + e.message); }
};

window.__adminDeleteBanner = async function (id) {
  if (!confirm('Hapus banner ini beserta gambarnya? Tindakan ini tidak bisa dibatalkan.')) return;
  try { await callAdminBanners('delete_banner', { id }); await loadAdminBanners(); refreshBanners(true); }
  catch (e) { alert('Gagal menghapus: ' + e.message); }
};

window.__adminEditBannerSchedule = async function (id) {
  const b = adminBannersData.find(x => x.id === id);
  if (!b) return;
  const s = prompt('Mulai tayang (format 2026-09-25 08:00, jam lokal perangkat).\nKosongkan = langsung tayang.', bnLocalText(b.start_at));
  if (s === null) return;
  const e = prompt('Berakhir (format 2026-09-30 23:59).\nKosongkan = tanpa batas akhir.', bnLocalText(b.end_at));
  if (e === null) return;
  const startAt = bnParseLocal(s), endAt = bnParseLocal(e);
  if (startAt === false || endAt === false) { alert('Format tanggal tidak valid. Contoh: 2026-09-25 08:00'); return; }
  try {
    await callAdminBanners('save_banner', { banner: { id: b.id, title: b.title, image_url: b.image_url, link: b.link, audience: b.audience, region_id: b.region_id, active: b.active, start_at: startAt, end_at: endAt } });
    await loadAdminBanners();
    refreshBanners(true);
  } catch (err) { alert('Gagal menyimpan jadwal: ' + err.message); }
};

// ---------- KIRIM PUSH DARI ADMIN (pengumuman & artikel) ----------
async function callBroadcastPush(body) {
  const { data, error } = await sb.functions.invoke('send-broadcast-push', { body: { password: adminPasswordCache, ...body } });
  if (error) {
    let payload = null;
    try { payload = await error.context.json(); } catch (e) {}
    throw new Error((payload && payload.error) || error.message);
  }
  if (data && data.error) throw new Error(data.error);
  return data;
}

// Selalu pratinjau dulu (dry_run): admin melihat berapa perangkat yang akan menerima, baru konfirmasi.
window.__adminBroadcastPush = async function (kind, id) {
  try {
    const pv = await callBroadcastPush({ kind, id, dry_run: true });
    const aud = ANN_AUDIENCE_LABEL[pv.audience] || pv.audience;
    const zona = pv.region ? `wilayah ${pv.region}` : 'Nasional';
    if (!pv.targets) {
      alert(`Tidak ada perangkat yang cocok untuk dikirimi.\n\nTarget: ${aud} · ${zona}\nTotal langganan push: ${pv.total_subs}\n\nPerangkat yang wilayahnya belum diketahui hanya menerima siaran Nasional.`);
      return;
    }
    const again = !!pv.already_sent_at;
    const when = again ? new Date(pv.already_sent_at).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    const ok = confirm(`${again ? `⚠️ Sudah pernah dikirim (${when}). Kirim ULANG?\n\n` : ''}Notifikasi akan dikirim ke ${pv.targets} dari ${pv.total_subs} perangkat berlangganan.\nTarget: ${aud} · ${zona}\n\nLanjut kirim?`);
    if (!ok) return;
    const res = await callBroadcastPush({ kind, id, force: again });
    showToast(`Push terkirim ke ${res.sent} perangkat 📣${res.failed ? ` (${res.failed} gagal)` : ''}`);
    if (kind === 'announcement') loadAdminAnnouncements(); else loadAdminArticles();
  } catch (e) {
    alert('Gagal mengirim push: ' + e.message);
  }
};

function offerArticlePush(id) {
  if (confirm('Artikel sudah terbit. Kirim notifikasi push ke pembaca sekarang?\n\nKamu akan melihat pratinjau jumlah penerima dulu sebelum benar-benar terkirim.')) {
    window.__adminBroadcastPush('article', id);
  }
}

// ---------- ARTIKEL (ADMIN) ----------
let adminArticlesData = [];
let pendingArticleCoverFile = null;
let pendingArticleCoverPreview = null;
let editingArticleId = null;

async function loadAdminArticles() {
  const el = document.getElementById('admin-articles');
  const pendingEl = document.getElementById('admin-articles-pending');
  if (!el) return;
  try {
    const res = await callAdminAction('list_articles');
    adminArticlesData = res.articles || [];

    const pending = adminArticlesData.filter(a => a.status === 'in_review');
    const rest = adminArticlesData.filter(a => a.status !== 'in_review');

    if (pendingEl) {
      pendingEl.innerHTML = pending.length === 0
        ? '<div style="color:var(--text-faint);font-size:11.5px;">Tidak ada artikel yang menunggu review.</div>'
        : pending.map(a => `
          <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:8px;border-color:var(--brand);">
            ${a.cover_image ? `<img src="${a.cover_image}" style="width:100%;border-radius:10px;" />` : ''}
            <div style="font-family:'Poppins';font-weight:700;font-size:13px;">${escapeHtml(a.title)}</div>
            ${a.excerpt ? `<div style="font-size:11.5px;color:var(--text-dim);">${escapeHtml(a.excerpt)}</div>` : ''}
            <div style="font-size:11px;color:var(--text-faint);">✨ ${a.source === 'ai' ? 'Ditulis AI' : 'Admin'} · ${new Date(a.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })}</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="follow-btn" onclick="window.__adminOpenArticleForm('${a.id}')">👀 Baca & Edit</button>
              <button class="follow-btn" style="color:var(--brand);font-weight:700;" onclick="window.__adminApproveArticle('${a.id}')">✅ Setujui & Terbitkan</button>
              <button class="follow-btn" style="color:#f87171;" onclick="window.__adminRejectArticle('${a.id}')">🗑️ Tolak</button>
            </div>
          </div>
        `).join('');
    }

    if (rest.length === 0) { el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada artikel.</div>'; return; }
    const statusBadge = { draft: { label: 'DRAF', style: 'background:var(--surface-2);color:var(--text-faint);' }, published: { label: 'TERBIT', style: 'background:var(--brand-dim);color:var(--brand);' }, rejected: { label: 'DITOLAK', style: 'background:#f8717133;color:#f87171;' } };
    el.innerHTML = rest.map(a => {
      const badge = statusBadge[a.status] || statusBadge.draft;
      return `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:8px;">
        ${a.cover_image ? `<img src="${a.cover_image}" style="width:100%;border-radius:10px;" />` : ''}
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
          <div style="font-family:'Poppins';font-weight:700;font-size:13px;">${escapeHtml(a.title)}</div>
          <span style="flex-shrink:0;font-size:11px;font-weight:700;padding:3px 8px;border-radius:999px;${badge.style}">${badge.label}</span>
        </div>
        <div style="font-size:11px;color:var(--text-faint);">/${escapeHtml(a.slug)} · ${a.source === 'ai' ? '✨ AI' : '🧑 Admin'} · ${new Date(a.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })}${a.push_sent_at ? ' · 📣 push terkirim' : ''}</div>
        <div class="admin-row" style="margin-top:2px;">
          <button class="follow-btn" style="flex-shrink:0;" onclick="window.__adminOpenArticleForm('${a.id}')">✏️ Edit</button>
          <button class="icon-btn" title="${a.status === 'published' ? 'Jadikan draf' : 'Terbitkan'}" onclick="window.__adminTogglePublishArticle('${a.id}',${a.status !== 'published'})">${a.status === 'published' ? '🙈' : '🚀'}</button>
          ${a.status === 'published' ? `<button class="icon-btn" title="${a.push_sent_at ? 'Kirim ulang notifikasi push' : 'Kirim notifikasi push'}" onclick="window.__adminBroadcastPush('article','${a.id}')">📣</button>` : ''}
          <button class="icon-btn danger" title="Hapus" onclick="window.__adminDeleteArticle('${a.id}','${a.title.replace(/'/g, "\\'")}')">🗑️</button>
        </div>
      </div>
    `;
    }).join('');
  } catch (e) {
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">Gagal memuat artikel: ${e.message}</span>`;
  }
}

window.__adminApproveArticle = async function (id) {
  try {
    await callAdminAction('set_article_status', undefined, { article_id: id, status: 'published' });
    showToast('Artikel disetujui & diterbitkan! 🚀');
    await loadAdminArticles();
    offerArticlePush(id);
  } catch (e) {
    alert('Gagal menyetujui: ' + e.message);
  }
};

window.__adminRejectArticle = async function (id) {
  try {
    await callAdminAction('set_article_status', undefined, { article_id: id, status: 'rejected' });
    showToast('Artikel ditolak.');
    loadAdminArticles();
  } catch (e) {
    alert('Gagal menolak: ' + e.message);
  }
};

// ---------- LAPAK CABANG (satu nomor WhatsApp, beberapa lapak) ----------
// Lapak cabang memakai nomor WA, PIN, dan perangkat pemilik yang sama dengan lapak utama.
// Penyimpanannya lewat RPC register_vendor_cabang (server yang mengisi cabang_dari & memeriksa batas).
const CABANG_MAKS = 3;
let cabangFixedLat = null;
let cabangFixedLng = null;
let cabangHari = [0, 1, 2, 3, 4, 5, 6];
let isSavingCabang = false;

function lapakKeluarga(v) {
  const rootId = v.cabang_dari || v.id;
  return vendors
    .filter(x => x.id === rootId || x.cabang_dari === rootId)
    .sort((a, b) => ((b.id === rootId) - (a.id === rootId)) || String(a.created_at).localeCompare(String(b.created_at)));
}

function renderLapakCabangCard(v) {
  const rootId = v.cabang_dari || v.id;
  const fam = lapakKeluarga(v);
  const jumlahCabang = fam.length - 1;
  const bolehTambah = v.claim_status !== 'unclaimed' && jumlahCabang < CABANG_MAKS;
  const baris = fam.length > 1 ? fam.map(x => `
      <button type="button" class="pd-fam ${x.id === v.id ? 'cur' : ''}" onclick="window.__switchLapak('${x.id}')">
        <b>${x.id === rootId ? '🏠' : '📍'} ${escapeHtml(x.name)}</b>
        <small>${x.id === v.id ? 'Sedang dikelola' : (x.id === rootId ? 'Lapak utama' : 'Cabang')}</small>
      </button>`).join('') : '';
  return `
    <div class="pd-card">
      ${pdCardHead('storepin', 'Lapak Cabang', 'Punya lapak di tempat lain? Tambahkan sebagai cabang — nomor WhatsApp dan PIN tetap sama, tampil sendiri di peta dan pencarian (maksimal ' + CABANG_MAKS + ' cabang).')}
      ${baris}
      ${bolehTambah
        ? pdSoftBtn("window.__openCabangForm('" + rootId + "')", 'plus', 'Tambah lapak cabang')
        : `<div class="pd-card-ds">${v.claim_status === 'unclaimed' ? 'Toko ini belum dikonfirmasi pemiliknya.' : 'Batas ' + CABANG_MAKS + ' lapak cabang sudah tercapai.'}</div>`}
    </div>
    <div data-kurir="kartu" data-v="${v.id}"></div>`;
}

window.__switchLapak = function (id) {
  if (!vendors.some(x => x.id === id)) return;
  myVendorId = id;
  localStorage.setItem('jd_my_vendor_id', id);
  refreshMyChatThreads();
  renderPedagang();
  window.scrollTo(0, 0);
};

function renderCabangHari() {
  const el = document.getElementById('cb-hari');
  if (!el) return;
  el.innerHTML = HARI_URUTAN.map(d => `
    <button type="button" onclick="window.__cabangToggleHari(${d})" style="padding:7px 10px;border-radius:999px;font-size:11.5px;font-weight:600;border:1.5px solid ${cabangHari.includes(d) ? 'var(--brand)' : 'var(--stroke)'};background:${cabangHari.includes(d) ? 'var(--brand)' : 'var(--surface-2)'};color:${cabangHari.includes(d) ? '#fff' : 'var(--text-dim)'};">${HARI_SINGKAT[d]}</button>`).join('');
}

window.__cabangToggleHari = function (d) {
  cabangHari = cabangHari.includes(d) ? cabangHari.filter(x => x !== d) : [...cabangHari, d];
  renderCabangHari();
};

window.__cabangToggle24 = function () {
  const on = document.getElementById('cb-24')?.checked;
  const box = document.getElementById('cb-jam-box');
  if (box) box.style.display = on ? 'none' : 'flex';
};

let cabangMap = null;
let cabangGeoTimer = null;
let cabangTouched = false; // titik baru dianggap dipilih setelah peta digeser/di-zoom atau GPS berhasil

function cbSetStatus(t) { const el = document.getElementById('cb-location-status'); if (el) el.textContent = t; }

// Alamat perkiraan dari titik pin (OpenStreetMap, gratis); gagal = tampilkan koordinat saja.
function cbReverse(lat, lng) {
  clearTimeout(cabangGeoTimer);
  cbSetStatus('📍 Lokasi dipilih…');
  cabangGeoTimer = setTimeout(async () => {
    const same = () => cabangFixedLat === lat && cabangFixedLng === lng;
    try {
      const res = await withTimeout(fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`), 8000, 'timeout');
      const j = await res.json();
      const a = j.address || {};
      const parts = [a.road || a.pedestrian || a.neighbourhood, a.suburb || a.village || a.city_district, a.city || a.county || a.town].filter(Boolean);
      if (same()) cbSetStatus('📍 ' + (parts.length ? parts.join(', ') : `${lat.toFixed(5)}, ${lng.toFixed(5)}`));
    } catch (_) {
      if (same()) cbSetStatus(`📍 ${lat.toFixed(5)}, ${lng.toFixed(5)}`);
    }
  }, 700);
}

function cbCloseForm() {
  clearTimeout(cabangGeoTimer);
  if (cabangMap) { try { cabangMap.remove(); } catch (_) {} cabangMap = null; }
  document.getElementById('cabang-overlay')?.remove();
}
window.__closeCabangForm = cbCloseForm;

function cbInitMap(rootId) {
  if (cabangMap) { try { cabangMap.remove(); } catch (_) {} cabangMap = null; }
  const el = document.getElementById('cb-map');
  if (!el) return;
  if (typeof L === 'undefined') { cbSetStatus('Peta belum termuat. Periksa sinyal lalu buka lagi form ini.'); return; }
  const root = vendors.find(x => x.id === rootId) || {};
  const rLat = root.fixed_lat != null ? root.fixed_lat : root.lat;
  const rLng = root.fixed_lng != null ? root.fixed_lng : root.lng;
  let center, zoom;
  if (rLat != null && rLng != null) { center = [rLat, rLng]; zoom = 16; }
  else if (typeof buyerLoc !== 'undefined' && buyerLoc && buyerLoc.lat != null) { center = [buyerLoc.lat, buyerLoc.lng]; zoom = 16; }
  else { center = (typeof DEFAULT_MAP_CENTER !== 'undefined' ? DEFAULT_MAP_CENTER : [-2.5, 118]); zoom = (typeof DEFAULT_MAP_ZOOM !== 'undefined' ? DEFAULT_MAP_ZOOM : 14); }
  cabangTouched = false;
  jdInjectMapCss();
  cabangMap = L.map(el, { zoomControl: false, maxZoom: 19 }).setView(center, zoom);
  L.control.zoom({ position: 'topright' }).addTo(cabangMap);
  jdAddBaseLayer(cabangMap);
  setTimeout(() => { if (cabangMap) cabangMap.invalidateSize({ pan: false }); }, 80);
  const pin = document.getElementById('cb-pin');
  cabangMap.on('dragstart zoomstart', () => { cabangTouched = true; });
  cabangMap.on('movestart', () => pin && pin.classList.add('lift'));
  cabangMap.on('moveend', () => {
    pin && pin.classList.remove('lift');
    if (!cabangTouched || !cabangMap) return;
    const c = cabangMap.getCenter();
    cabangFixedLat = c.lat; cabangFixedLng = c.lng;
    cbReverse(cabangFixedLat, cabangFixedLng);
  });
}

// Tombol 🎯: pindahkan pin ke posisi pedagang sekarang (berdiri di lapaknya)
window.__captureCabangLocation = function () {
  if (!navigator.geolocation) { cbSetStatus('Browser ini tidak mendukung lokasi. Geser peta ke lokasi lapak.'); return; }
  cbSetStatus('Mengambil lokasi…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      if (!cabangMap) return;
      const lat = pos.coords.latitude, lng = pos.coords.longitude;
      cabangTouched = true;
      cabangFixedLat = lat; cabangFixedLng = lng; // diisi langsung, karena moveend tidak muncul kalau titiknya sama
      cabangMap.setView([lat, lng], 17);
      cbReverse(lat, lng);
    },
    () => cbSetStatus('Gagal mengambil lokasi. Izinkan akses lokasi, atau geser peta ke lokasi lapak.'),
    { enableHighAccuracy: true, timeout: 10000 }
  );
};

window.__openCabangForm = function (rootId) {
  cabangFixedLat = null; cabangFixedLng = null; cabangHari = [0, 1, 2, 3, 4, 5, 6];
  cbCloseForm();
  const inputCss = 'width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);margin:4px 0 12px;';
  const overlay = document.createElement('div');
  overlay.id = 'cabang-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;text-align:left;max-height:88vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:6px;">🏪 Tambah Lapak Cabang</div>
      <div style="font-size:11.5px;color:var(--text-faint);margin-bottom:14px;">Nomor WhatsApp dan PIN ikut lapak utama. Jenis dagangan disalin dari lapak utama dan bisa diubah nanti lewat Edit Profil Toko.</div>

      <label style="font-size:11px;color:var(--text-faint);">Nama lapak cabang</label>
      <input id="cb-name" type="text" maxlength="80" placeholder="Contoh: Bakso Pak Slamet - Cabang Pasar" style="${inputCss}" />

      <style>
        #cb-pin-svg{position:absolute;left:-18px;top:-46px;transition:transform .18s ease;filter:drop-shadow(0 3px 3px rgba(0,0,0,.35));}
        #cb-pin-shadow{position:absolute;left:-7px;top:-3px;width:14px;height:6px;border-radius:50%;background:rgba(0,0,0,.28);transition:transform .18s ease,opacity .18s;}
        #cb-pin.lift #cb-pin-svg{transform:translateY(-12px);}
        #cb-pin.lift #cb-pin-shadow{transform:scale(.6);opacity:.6;}
        @media (prefers-reduced-motion:reduce){#cb-pin-svg,#cb-pin-shadow{transition:none;}}
      </style>
      <label style="font-size:11px;color:var(--text-faint);">Lokasi lapak</label>
      <div style="font-size:11px;color:var(--text-faint);margin:2px 0 8px;">Geser peta sampai pin tepat di lapaknya. Cubit atau tekan + / − untuk memperbesar. Sedang berdiri di lapaknya? Tekan 🎯.</div>
      <div style="position:relative;isolation:isolate;height:230px;border-radius:12px;overflow:hidden;border:1px solid var(--stroke);margin-bottom:6px;">
        <div id="cb-map" style="position:absolute;inset:0;"></div>
        <div id="cb-pin" aria-hidden="true" style="position:absolute;left:50%;top:50%;width:0;height:0;z-index:500;pointer-events:none;">
          <div id="cb-pin-shadow"></div>
          <svg id="cb-pin-svg" width="36" height="46" viewBox="0 0 36 46"><path d="M18 45C18 45 3 28 3 17a15 15 0 1 1 30 0c0 11-15 28-15 28z" style="fill:var(--brand,#FF6B35);stroke:#fff;stroke-width:2;"/><circle cx="18" cy="17" r="6" fill="#fff"/></svg>
        </div>
        <button type="button" aria-label="Pakai lokasi saya sekarang" onclick="window.__captureCabangLocation()" style="position:absolute;right:8px;bottom:8px;z-index:600;width:40px;height:40px;border-radius:50%;border:none;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,.3);font-size:19px;cursor:pointer;">🎯</button>
      </div>
      <input id="jd-link-cb" type="text" aria-label="Link lokasi atau koordinat" placeholder="Atau tempel link lokasi / koordinat" oninput="window.__jdLink('cb', this.value)" style="width:100%;box-sizing:border-box;background:var(--bg);border:1px solid var(--stroke);border-radius:10px;padding:10px;margin:8px 0 4px;"><div id="jd-link-info-cb" role="status" style="font-size:11px;color:var(--text-faint);margin-bottom:8px;"></div>
      <div id="cb-location-status" style="font-size:11px;color:var(--text-faint);margin-bottom:12px;min-height:14px;">Belum ada lokasi dipilih. Geser peta atau tekan 🎯.</div>

      <label style="font-size:11px;color:var(--text-faint);">Patokan lokasi (opsional)</label>
      <input id="cb-note" type="text" maxlength="120" placeholder="Contoh: Depan gerbang pasar, sebelah apotek" style="${inputCss}" />

      <label style="font-size:11px;color:var(--text-faint);">Hari buka</label>
      <div id="cb-hari" style="display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 12px;"></div>

      <label style="display:flex;align-items:center;gap:8px;font-size:12px;margin-bottom:8px;"><input type="checkbox" id="cb-24" onchange="window.__cabangToggle24()" /> Buka 24 jam</label>
      <div id="cb-jam-box" style="display:flex;gap:10px;margin-bottom:12px;">
        <div style="flex:1;"><label style="font-size:11px;color:var(--text-faint);">Jam buka</label><input id="cb-buka" type="time" value="08:00" style="${inputCss}" /></div>
        <div style="flex:1;"><label style="font-size:11px;color:var(--text-faint);">Jam tutup</label><input id="cb-tutup" type="time" value="21:00" style="${inputCss}" /></div>
      </div>

      <div id="cb-error" style="color:#f87171;font-size:12px;margin-bottom:10px;"></div>
      <div style="display:flex;gap:10px;">
        <button onclick="window.__closeCabangForm()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button id="cb-submit" onclick="window.__submitCabang('${rootId}')" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">Simpan lapak cabang</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  renderCabangHari();
  cbInitMap(rootId);
};

window.__submitCabang = async function (rootId) {
  if (isSavingCabang) return;
  const errEl = document.getElementById('cb-error');
  const name = document.getElementById('cb-name').value.trim();
  const note = document.getElementById('cb-note').value.trim();
  const is24 = !!document.getElementById('cb-24')?.checked;
  const buka = document.getElementById('cb-buka').value;
  const tutup = document.getElementById('cb-tutup').value;

  if (name.length < 2) { errEl.textContent = 'Nama lapak cabang wajib diisi.'; return; }
  if (cabangFixedLat == null || cabangFixedLng == null) { errEl.textContent = 'Tentukan lokasi lapak dulu — geser peta sampai pin tepat di lapaknya, atau tekan 🎯.'; return; }
  if (cabangHari.length === 0) { errEl.textContent = 'Pilih minimal 1 hari buka.'; return; }
  if (!is24 && (!buka || !tutup)) { errEl.textContent = 'Isi jam buka dan jam tutup.'; return; }

  const root = vendors.find(x => x.id === rootId);
  if (!root) { errEl.textContent = 'Lapak utama tidak ditemukan. Muat ulang aplikasi.'; return; }

  if (myVendorPin === null) {
    const enteredPin = prompt('Masukkan PIN akun Anda untuk konfirmasi:');
    if (enteredPin === null) return;
    const { data: ok } = await sb.rpc('verify_vendor_pin', { p_vendor_id: rootId, p_pin: enteredPin.trim() });
    if (!ok) { errEl.textContent = 'PIN salah.'; return; }
    myVendorPin = enteredPin.trim();
  }

  const categories = (root.categories && root.categories.length) ? root.categories : (root.category ? [root.category] : []);
  errEl.textContent = 'Menyimpan...';
  isSavingCabang = true;
  const btn = document.getElementById('cb-submit');
  if (btn) btn.disabled = true;
  try {
    const { data: newId, error } = await withTimeout(sb.rpc('register_vendor_cabang', {
      p_parent_id: rootId, p_pin: myVendorPin || '',
      p_name: name, p_category: categories[0] || null, p_categories: categories,
      p_emoji: root.emoji || null, p_mode_icon: root.mode_icon || null,
      p_fixed_lat: cabangFixedLat, p_fixed_lng: cabangFixedLng,
      p_schedule_text: null, p_location_note: note || null,
      p_buka_24jam: is24, p_jam_buka: is24 ? null : buka, p_jam_tutup: is24 ? null : tutup,
      p_hari_buka: normalizeHariBuka(cabangHari), p_tutup_libur_nasional: !!root.tutup_libur_nasional,
    }), 25000, REG_SLOW_MSG);
    if (error) throw error;
    if (!newId) throw new Error('PIN salah atau akun terkunci sementara. Coba lagi nanti.');

    const { data: row, error: rowErr } = await sb.from('vendors').select('id,name,slug,category,categories,custom_tags,emoji,mode_icon,whatsapp,show_whatsapp,active,active_until,lat,lng,photo_url,is_premium,premium_until,promo_until,promo_text,reminder_time,created_at,region,region_id,wilayah_kode,wilayah_label,rating_avg,rating_count,verification_status,fixed_lat,fixed_lng,schedule_text,location_note,default_open,jam_buka,jam_tutup,buka_24jam,hari_buka,tutup_libur_nasional,claim_status,cabang_dari').eq('id', newId).single();
    if (rowErr) throw rowErr;
    vendors.push(normalizeExpiry(row));
    cbCloseForm();
    showToast('Lapak cabang "' + name + '" ditambahkan. Ubah jenis dagangan atau foto lewat Edit Profil Toko.');
    renderPedagang();
  } catch (e) {
    console.error('Gagal tambah lapak cabang:', e);
    errEl.textContent = 'Gagal menyimpan: ' + (e && e.message ? e.message : 'terjadi kesalahan');
  } finally {
    isSavingCabang = false;
    const b = document.getElementById('cb-submit');
    if (b) b.disabled = false;
  }
};

// ---------- CERITA DAGANGAN PEDAGANG (diajukan pedagang, ditinjau admin sebelum tayang) ----------
let pendingVendorStoryFile = null;
let pendingVendorStoryPreview = null;

window.__openVendorStoryForm = function (vendorId) {
  pendingVendorStoryFile = null;
  pendingVendorStoryPreview = null;

  document.getElementById('vendor-story-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'vendor-story-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;text-align:left;max-height:88vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:6px;">📖 Ajukan Cerita Dagangan</div>
      <div style="font-size:11.5px;color:var(--text-faint);margin-bottom:14px;">Ceritanya akan ditinjau admin dulu (biasanya 1-2 hari kerja) sebelum tayang di halaman Artikel JajanDekat.</div>

      <label style="font-size:11px;color:var(--text-faint);">Judul cerita</label>
      <input id="vs-title" type="text" maxlength="120" placeholder="Contoh: Perjuangan Saya Jualan di Tengah Hujan" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin:4px 0 10px;" />

      <label style="font-size:11px;color:var(--text-faint);">Ceritanya (minimal 30 karakter)</label>
      <textarea id="vs-content" rows="8" maxlength="8000" placeholder="Tulis kisah dagangan Anda di sini..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:12.5px;resize:vertical;margin:4px 0 10px;"></textarea>

      <label style="font-size:11px;color:var(--text-faint);">Foto pendukung (opsional)</label>
      <input type="file" id="vs-photo-input" accept="image/*" style="display:none" onchange="window.__onVendorStoryPhotoSelected(event)" />
      <div id="vs-photo-zone" onclick="window.__openPhotoChooser('vs-photo-input')" style="margin:4px 0 12px;border:1.5px dashed var(--stroke);border-radius:12px;padding:12px;text-align:center;color:var(--text-dim);font-size:12px;cursor:pointer;">
        📷 Tambah foto
      </div>

      <div id="vs-error" style="color:#f87171;font-size:12px;margin-bottom:10px;"></div>

      <div style="display:flex;gap:10px;">
        <button onclick="document.getElementById('vendor-story-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__submitVendorStory('${vendorId}')" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">Kirim untuk Ditinjau</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
};

window.__onVendorStoryPhotoSelected = function (event) {
  const file = event.target.files[0];
  if (!file) return;
  pendingVendorStoryFile = file;
  const reader = new FileReader();
  reader.onload = e => {
    pendingVendorStoryPreview = e.target.result;
    const zone = document.getElementById('vs-photo-zone');
    if (zone) zone.innerHTML = `<img src="${pendingVendorStoryPreview}" style="width:100%;border-radius:10px;margin-bottom:6px;" /><span style="color:var(--brand);">Ganti foto</span>`;
  };
  reader.readAsDataURL(file);
};

window.__submitVendorStory = async function (vendorId) {
  const errEl = document.getElementById('vs-error');
  const title = document.getElementById('vs-title').value.trim();
  const content = document.getElementById('vs-content').value.trim();

  if (!title) { errEl.textContent = 'Judul cerita wajib diisi.'; return; }
  if (content.length < 30) { errEl.textContent = 'Ceritanya masih terlalu pendek (minimal 30 karakter).'; return; }

  // Sama seperti alur lain (edit profil, ganti status buka/tutup): PIN diminta sekali
  // per sesi lalu dipakai ulang untuk RPC-RPC berikutnya.
  if (myVendorPin === null) {
    const enteredPin = prompt('Masukkan PIN akun Anda untuk konfirmasi:');
    if (enteredPin === null) return;
    const { data: ok } = await sb.rpc('verify_vendor_pin', { p_vendor_id: vendorId, p_pin: enteredPin.trim() });
    if (!ok) { errEl.textContent = 'PIN salah.'; return; }
    myVendorPin = enteredPin.trim();
  }

  errEl.textContent = 'Mengirim...';
  try {
    let coverUrl = null;
    if (pendingVendorStoryFile) {
      coverUrl = await uploadVendorStoryPhoto(vendorId, pendingVendorStoryFile);
    }
    const { error } = await sb.rpc('submit_vendor_story', {
      p_vendor_id: vendorId, p_pin: myVendorPin || '',
      p_title: title, p_content: content, p_cover_image: coverUrl,
    });
    if (error) throw error;

    document.getElementById('vendor-story-overlay').remove();
    pendingVendorStoryFile = null; pendingVendorStoryPreview = null;
    showToast('Cerita terkirim! Akan tayang setelah ditinjau admin 📖');
  } catch (e) {
    errEl.textContent = 'Gagal mengirim: ' + (e.message || 'terjadi kesalahan.');
  }
};

// ---------- CERITA DAGANGAN PEMBELI (diajukan pembeli, ditinjau admin sebelum tayang) ----------
let pendingBuyerStoryFile = null;
let pendingBuyerStoryPreview = null;

window.__openBuyerStoryForm = function () {
  pendingBuyerStoryFile = null;
  pendingBuyerStoryPreview = null;

  document.getElementById('buyer-story-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'buyer-story-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;text-align:left;max-height:88vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:6px;">📖 Ajukan Cerita</div>
      <div style="font-size:11.5px;color:var(--text-faint);margin-bottom:14px;">Ceritakan pengalaman jajan Anda — momen berkesan, pedagang favorit, atau kisah unik lainnya. Akan ditinjau admin dulu (biasanya 1-2 hari kerja) sebelum tayang di halaman Artikel.</div>

      <label style="font-size:11px;color:var(--text-faint);">Judul cerita</label>
      <input id="bs-title" type="text" maxlength="120" placeholder="Contoh: Ketemu Bakso Legendaris Gara-gara Nyasar" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin:4px 0 10px;" />

      <label style="font-size:11px;color:var(--text-faint);">Ceritanya (minimal 30 karakter)</label>
      <textarea id="bs-content" rows="8" maxlength="8000" placeholder="Tulis pengalaman Anda di sini..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:12.5px;resize:vertical;margin:4px 0 10px;"></textarea>

      <label style="font-size:11px;color:var(--text-faint);">Foto pendukung (opsional)</label>
      <input type="file" id="bs-photo-input" accept="image/*" style="display:none" onchange="window.__onBuyerStoryPhotoSelected(event)" />
      <div id="bs-photo-zone" onclick="window.__openPhotoChooser('bs-photo-input')" style="margin:4px 0 12px;border:1.5px dashed var(--stroke);border-radius:12px;padding:12px;text-align:center;color:var(--text-dim);font-size:12px;cursor:pointer;">
        📷 Tambah foto
      </div>

      <div id="bs-error" style="color:#f87171;font-size:12px;margin-bottom:10px;"></div>

      <div style="display:flex;gap:10px;">
        <button onclick="document.getElementById('buyer-story-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__submitBuyerStory()" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">Kirim untuk Ditinjau</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
};

window.__onBuyerStoryPhotoSelected = function (event) {
  const file = event.target.files[0];
  if (!file) return;
  pendingBuyerStoryFile = file;
  const reader = new FileReader();
  reader.onload = e => {
    pendingBuyerStoryPreview = e.target.result;
    const zone = document.getElementById('bs-photo-zone');
    if (zone) zone.innerHTML = `<img src="${pendingBuyerStoryPreview}" style="width:100%;border-radius:10px;margin-bottom:6px;" /><span style="color:var(--brand);">Ganti foto</span>`;
  };
  reader.readAsDataURL(file);
};

window.__submitBuyerStory = async function () {
  const errEl = document.getElementById('bs-error');
  const title = document.getElementById('bs-title').value.trim();
  const content = document.getElementById('bs-content').value.trim();

  if (!title) { errEl.textContent = 'Judul cerita wajib diisi.'; return; }
  if (content.length < 30) { errEl.textContent = 'Ceritanya masih terlalu pendek (minimal 30 karakter).'; return; }

  errEl.textContent = 'Mengirim...';
  try {
    let coverUrl = null;
    if (pendingBuyerStoryFile) {
      coverUrl = await uploadBuyerStoryPhoto(deviceId, pendingBuyerStoryFile);
    }
    const { error } = await sb.rpc('submit_buyer_story', {
      p_device_id: deviceId, p_title: title, p_content: content, p_cover_image: coverUrl,
    });
    if (error) throw error;

    document.getElementById('buyer-story-overlay').remove();
    pendingBuyerStoryFile = null; pendingBuyerStoryPreview = null;
    showToast('Cerita terkirim! Akan tayang setelah ditinjau admin 📖');
  } catch (e) {
    errEl.textContent = 'Gagal mengirim: ' + (e.message || 'terjadi kesalahan.');
  }
};

window.__adminOpenArticleForm = function (articleId) {
  const existing = articleId ? adminArticlesData.find(a => a.id === articleId) : null;
  editingArticleId = existing ? existing.id : null;
  pendingArticleCoverFile = null;
  pendingArticleCoverPreview = existing?.cover_image || null;

  document.getElementById('article-form-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'article-form-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:200;display:flex;align-items:flex-end;justify-content:center;';
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;text-align:left;max-height:88vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:12px;">${existing ? '✏️ Edit Artikel' : '✍️ Tulis Artikel Baru'}</div>

      <label style="font-size:11px;color:var(--text-faint);">Judul</label>
      <input id="art-title" type="text" value="${existing ? escapeHtml(existing.title) : ''}" placeholder="Judul artikel..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:13px;margin:4px 0 10px;" />

      <label style="font-size:11px;color:var(--text-faint);">Slug (bagian dari link, otomatis dari judul — boleh diubah)</label>
      <input id="art-slug" type="text" value="${existing ? escapeHtml(existing.slug) : ''}" placeholder="slug-artikel" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;margin:4px 0 10px;font-family:monospace;" />

      <label style="font-size:11px;color:var(--text-faint);">Ringkasan singkat (opsional, tampil di daftar artikel)</label>
      <textarea id="art-excerpt" rows="2" placeholder="Ringkasan singkat..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:12.5px;resize:vertical;margin:4px 0 10px;">${existing ? escapeHtml(existing.excerpt || '') : ''}</textarea>

      <label style="font-size:11px;color:var(--text-faint);">Isi artikel</label>
      <textarea id="art-content" rows="8" placeholder="Tulis isi artikel di sini..." style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-family:inherit;font-size:12.5px;resize:vertical;margin:4px 0 10px;">${existing ? escapeHtml(existing.content) : ''}</textarea>

      <label style="font-size:11px;color:var(--text-faint);">Gambar sampul (opsional)</label>
      <input type="file" id="art-cover-input" accept="image/*" style="display:none" onchange="window.__onArticleCoverSelected(event)" />
      <div id="art-cover-zone" onclick="window.__openPhotoChooser('art-cover-input')" style="margin:4px 0 10px;border:1.5px dashed var(--stroke);border-radius:12px;padding:12px;text-align:center;color:var(--text-dim);font-size:12px;cursor:pointer;">
        ${pendingArticleCoverPreview ? `<img src="${pendingArticleCoverPreview}" style="width:100%;border-radius:10px;margin-bottom:6px;" /><span style="color:var(--brand);">Ganti gambar</span>` : '📷 Tambah gambar sampul'}
      </div>

      <label style="font-size:11px;color:var(--text-faint);">Wilayah artikel (opsional — dipakai untuk menarget notifikasi push)</label>
      ${wilSearchHtml('art', 'Umum (semua wilayah)', existing && existing.region_id ? wilInitialFromRegion(existing.region_id) : null)}

      <label style="font-size:11px;color:var(--text-faint);">Status</label>
      <select id="art-status" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;margin:4px 0 14px;">
        <option value="draft" ${(!existing || existing.status === 'draft') ? 'selected' : ''}>📝 Draf (belum tampil ke publik)</option>
        <option value="in_review" ${existing?.status === 'in_review' ? 'selected' : ''}>🕐 Menunggu review</option>
        <option value="published" ${existing?.status === 'published' ? 'selected' : ''}>🚀 Terbitkan sekarang</option>
      </select>

      <div id="art-error" style="color:#f87171;font-size:12px;margin-bottom:10px;"></div>

      <div style="display:flex;gap:10px;">
        <button onclick="document.getElementById('article-form-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Batal</button>
        <button onclick="window.__adminSaveArticle()" style="flex:2;padding:11px;border-radius:10px;border:none;background:var(--brand);color:#fff;font-weight:700;">${existing ? 'Simpan Perubahan' : 'Simpan Artikel'}</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const titleInput = document.getElementById('art-title');
  const slugInput = document.getElementById('art-slug');
  if (!existing) {
    titleInput.addEventListener('input', () => { slugInput.value = slugifyArticle(titleInput.value); });
  }
};

window.__onArticleCoverSelected = function (event) {
  const file = event.target.files[0];
  if (!file) return;
  pendingArticleCoverFile = file;
  const reader = new FileReader();
  reader.onload = e => {
    pendingArticleCoverPreview = e.target.result;
    const zone = document.getElementById('art-cover-zone');
    if (zone) zone.innerHTML = `<img src="${pendingArticleCoverPreview}" style="width:100%;border-radius:10px;margin-bottom:6px;" /><span style="color:var(--brand);">Ganti gambar</span>`;
  };
  reader.readAsDataURL(file);
};

window.__adminSaveArticle = async function () {
  const errEl = document.getElementById('art-error');
  const title = document.getElementById('art-title').value.trim();
  const slug = slugifyArticle(document.getElementById('art-slug').value.trim() || title);
  const excerpt = document.getElementById('art-excerpt').value.trim();
  const content = document.getElementById('art-content').value.trim();
  const status = document.getElementById('art-status').value;
  const published = status === 'published';

  if (!title) { errEl.textContent = 'Judul wajib diisi.'; return; }
  if (!slug) { errEl.textContent = 'Slug wajib diisi.'; return; }
  if (!content) { errEl.textContent = 'Isi artikel wajib diisi.'; return; }

  errEl.textContent = 'Menyimpan...';
  try {
    let coverUrl = pendingArticleCoverPreview && pendingArticleCoverFile ? null : (editingArticleId ? adminArticlesData.find(a => a.id === editingArticleId)?.cover_image : null);
    if (pendingArticleCoverFile) {
      coverUrl = await uploadArticleCoverImage(pendingArticleCoverFile);
    }
    const existing = editingArticleId ? adminArticlesData.find(a => a.id === editingArticleId) : null;
    const newlyPublished = published && !(existing && existing.status === 'published');
    const artRegionId = await wilSearchResolve('art');
    const article = {
      title, slug, excerpt: excerpt || null, content, cover_image: coverUrl || null, status,
      region_id: artRegionId,
    };
    if (editingArticleId) article.id = editingArticleId;
    if (newlyPublished) article.published_at = new Date().toISOString(); // revisi artikel yang sudah terbit tidak mengubah tanggal terbit
    const res = await callAdminAction('save_article', undefined, { article });
    const savedId = res && res.article ? res.article.id : editingArticleId;

    document.getElementById('article-form-overlay').remove();
    pendingArticleCoverFile = null; pendingArticleCoverPreview = null; editingArticleId = null;
    showToast(published ? 'Artikel diterbitkan! 📝' : 'Artikel disimpan sebagai draf.');
    await loadAdminArticles();
    if (newlyPublished && savedId) offerArticlePush(savedId); // revisi/typo tidak memicu push otomatis
  } catch (e) {
    errEl.textContent = 'Gagal menyimpan: ' + ((e.message.includes('duplicate') || e.message.includes('object Object')) ? 'kemungkinan slug ini sudah dipakai artikel lain, coba slug lain.' : e.message);
  }
};

window.__adminTogglePublishArticle = async function (id, newState) {
  try {
    await callAdminAction('set_article_status', undefined, { article_id: id, status: newState ? 'published' : 'draft' });
    showToast(newState ? 'Artikel diterbitkan! 🚀' : 'Artikel dijadikan draf.');
    await loadAdminArticles();
    if (newState) offerArticlePush(id);
  } catch (e) {
    alert('Gagal mengubah status: ' + e.message);
  }
};

window.__adminDeleteArticle = async function (id, title) {
  if (!confirm(`Hapus artikel "${title}"? Tindakan ini tidak bisa dibatalkan.`)) return;
  try {
    await callAdminAction('delete_article', undefined, { article_id: id });
    showToast('Artikel dihapus.');
    loadAdminArticles();
  } catch (e) {
    alert('Gagal menghapus: ' + e.message);
  }
};

window.__exitAdmin = function () {
  isSuperAdmin = false;
  document.getElementById('mode-toggle-wrap').style.display = '';
  document.querySelector('nav.bottom').style.display = '';
  render_ExitToNormal();
};
function render_ExitToNormal() { mode === 'pembeli' ? renderPembeli() : renderPedagang(); }

async function loadAdminReports() {
  const el = document.getElementById('admin-reports');
  if (!el) return;
  try {
    const { data, error } = await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'list_reports' } });
    if (error) throw error;
    const reports = data.reports || [];
    if (reports.length === 0) { el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada laporan masuk. 👍</div>'; return; }
    el.innerHTML = reports.map(r => `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;${r.status === 'baru' ? 'border-color:#f87171;' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span style="font-weight:700;font-size:12.5px;">${r.vendors?.name || '(pedagang dihapus)'}</span>
          <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:${r.status === 'baru' ? '#FEE2E2' : r.status === 'diproses' ? '#FEF3C7' : '#DCFCE7'};color:${r.status === 'baru' ? '#DC2626' : r.status === 'diproses' ? '#92400E' : '#16A34A'};">${r.status}</span>
        </div>
        <div style="font-size:11.5px;color:var(--brand);font-weight:600;">${r.reason}</div>
        ${r.detail ? `<div style="font-size:11px;color:var(--text-dim);">${r.detail}</div>` : ''}
        <div style="font-size:11px;color:var(--text-faint);">${new Date(r.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
        ${r.status !== 'selesai' ? `
          <div style="display:flex;gap:6px;margin-top:4px;">
            ${r.status === 'baru' ? `<button class="follow-btn" onclick="window.__updateReportStatus('${r.id}','diproses')">Tandai Diproses</button>` : ''}
            <button class="follow-btn" onclick="window.__updateReportStatus('${r.id}','selesai')">Tandai Selesai</button>
          </div>
        ` : ''}
      </div>
    `).join('');
  } catch (e) {
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">Gagal memuat laporan: ${e.message}</span>`;
  }
}

async function adminTagsCall(body) {
  const { data, error } = await sb.functions.invoke('admin-tags', { body: { password: adminPasswordCache, ...body } });
  if (error) throw error;
  if (data && data.error) throw new Error(data.error);
  return data;
}

async function loadAdminTagSuggestions() {
  const el = document.getElementById('admin-tags');
  if (!el) return;
  try {
    // tag_suggestions dikunci RLS total -- dibaca & dimoderasi lewat edge function admin-tags.
    const data = await adminTagsCall({ action: 'list' });
    const order = { pending: 0, approved: 1, rejected: 2 };
    const rows = (data.tags || []).slice().sort((x, y) => (order[x.status] - order[y.status]) || (y.count - x.count));
    if (rows.length === 0) { el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada jenis jualan baru yang diketik pedagang.</div>'; return; }
    const pending = rows.filter(t => t.status === 'pending').length;
    const statusLbl = { pending: 'Menunggu', approved: 'Disetujui', rejected: 'Ditolak' };
    const statusCol = { pending: '#B7791F', approved: 'var(--aktif)', rejected: '#C53030' };
    el.innerHTML = `<div style="font-size:11.5px;color:var(--text-dim);margin-bottom:8px;">${pending} menunggu peninjauan · ${rows.length} total. Jenis yang dipakai ≥ 2 pedagang atau disetujui akan muncul sebagai saran.</div>` + rows.map(t => `
      <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:8px;${t.status === 'rejected' ? 'opacity:.6;' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span style="font-weight:700;font-size:13px;">${escapeHtml(t.tag_display)}</span>
          <span style="font-size:11px;padding:3px 9px;border-radius:999px;background:var(--brand-dim);color:var(--brand);font-weight:700;">${t.count}x dipakai</span>
        </div>
        <div style="font-size:11px;color:var(--text-faint);">
          <b style="color:${statusCol[t.status]};">${statusLbl[t.status]}</b> · Pertama: ${new Date(t.first_seen).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })}
        </div>
        <select onchange="window.__tagSetMain('${t.id}', this.value)" style="padding:8px;border-radius:10px;border:1px solid var(--stroke);font-size:12px;">
          <option value="" ${t.main_category ? '' : 'selected'}>Kategori belum ditentukan</option>
          ${FOOD_MAIN.map(m => `<option value="${m.k}" ${t.main_category === m.k ? 'selected' : ''}>${m.label}</option>`).join('')}
        </select>
        <div style="display:flex;gap:6px;">
          ${t.status !== 'approved' ? `<button class="follow-btn" onclick="window.__tagSetStatus('${t.id}','approved')">✓ Setujui</button>` : ''}
          ${t.status !== 'rejected' ? `<button class="follow-btn" style="background:var(--surface-2);color:var(--text);" onclick="window.__tagSetStatus('${t.id}','rejected')">✕ Tolak</button>` : ''}
          <button class="follow-btn" style="background:var(--surface-2);color:var(--text);flex:0 0 auto;" aria-label="Hapus" onclick="window.__tagDelete('${t.id}')">🗑</button>
        </div>
      </div>
    `).join('');
  } catch (e) {
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">Gagal memuat jenis jualan: ${escapeHtml(e.message || String(e))}</span>`;
  }
}

window.__tagSetStatus = async function (id, status) {
  try { await adminTagsCall({ action: 'update', tag_id: id, status }); loadAdminTagSuggestions(); }
  catch (e) { alert('Gagal mengubah status: ' + (e.message || e)); }
};
window.__tagSetMain = async function (id, main) {
  try { await adminTagsCall({ action: 'update', tag_id: id, main_category: main || null }); showToast('Kategori disimpan'); }
  catch (e) { alert('Gagal menyimpan kategori: ' + (e.message || e)); }
};
window.__tagDelete = async function (id) {
  if (!confirm('Hapus jenis jualan ini dari daftar?')) return;
  try { await adminTagsCall({ action: 'delete', tag_id: id }); loadAdminTagSuggestions(); }
  catch (e) { alert('Gagal menghapus: ' + (e.message || e)); }
};

window.__updateReportStatus = async function (reportId, status) {
  try {
    await sb.functions.invoke('admin-action', { body: { password: adminPasswordCache, action: 'update_report_status', report_id: reportId, status } });
    loadAdminReports();
  } catch (e) {
    alert('Gagal update status: ' + e.message);
  }
};

// ---------- ADMIN: OJEK SEKITAR + METRIK (lewat Edge Function admin-action) ----------
// Ojek/grup yang ditambah di sini baru tampil ke pembeli kalau: ojek berstatus "verified" DAN persetujuan
// tampil dicentang; grup harus aktif. Tombol "Titip beli via ojek" muncul di wilayah yang punya minimal satu.
let adminOjekData = { drivers: [], groups: [], reports: [] };
let adminMetricsDays = 30;
let adminMetricsLoaded = false;

function ojekRegionLabel(regionId) {
  if (!regionId) return 'Semua wilayah?';
  const chain = regionChain(regionId);
  return chain.length ? chain.slice(0, 2).map(r => r.name).join(', ') : '(wilayah tidak dikenal)';
}

// ---------- Pencarian wilayah admin (ketik nama → pilih hasil; tidak perlu memilih bertingkat) ----------
const wilSel = {};          // px -> { kode?, regionId?, label }
const wilSearchEmpty = {};  // px -> teks untuk kondisi kosong
const wilSearchRes = {};    // px -> hasil pencarian terakhir
const wilSearchTimers = {};
const WIL_LEVEL_LABEL = { 1: 'Provinsi', 2: 'Kab/Kota', 3: 'Kecamatan' };
function wilInitialFromRegion(rid) {
  const chain = regionChain(rid);
  return chain.length ? { regionId: rid, label: chain.map(r => r.name).join(', ') } : null;
}
function wilSearchInner(px) {
  const sel = wilSel[px];
  const base = 'width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;';
  if (sel) return `<div style="${base}display:flex;justify-content:space-between;align-items:center;gap:8px;"><span style="min-width:0;word-break:break-word;">📍 ${escapeHtml(sel.label)}</span><button type="button" class="follow-btn" onclick="window.__wilSearchClear('${px}')" style="flex-shrink:0;padding:4px 10px;">✕ Ganti</button></div>`;
  const empty = wilSearchEmpty[px];
  return `<input id="${px}-q" type="search" autocomplete="off" placeholder="🔍 Cari wilayah (min. 3 huruf), misal: sangatta" oninput="window.__wilSearchType('${px}', this.value)" style="${base}">
    <div id="${px}-res" style="margin-top:2px;"></div>
    <div style="font-size:11px;color:var(--text-faint);margin-top:4px;">${empty ? 'Dikosongkan = ' + escapeHtml(empty) : 'Ketuk hasil pencarian untuk mengisi pilihan bertingkat di bawah.'}</div>`;
}
function wilSearchHtml(px, emptyLabel, initial) {
  wilSearchEmpty[px] = emptyLabel || '';
  if (initial) wilSel[px] = initial; else delete wilSel[px];
  return `<div id="${px}-ws">${wilSearchInner(px)}</div>`;
}
function wilSearchRerender(px) { const el = document.getElementById(px + '-ws'); if (el) el.innerHTML = wilSearchInner(px); }
window.__wilSearchClear = function (px) { delete wilSel[px]; wilSearchRerender(px); };
window.__wilSearchType = function (px, q) {
  clearTimeout(wilSearchTimers[px]);
  const res = document.getElementById(px + '-res'); if (!res) return;
  q = q.trim();
  if (q.length < 3) { res.innerHTML = ''; return; }
  wilSearchTimers[px] = setTimeout(async () => {
    res.innerHTML = '<div style="font-size:11px;color:var(--text-faint);padding:6px 2px;">Mencari…</div>';
    try {
      const { data, error } = await sb.rpc('cari_wilayah', { p_q: q, p_limit: 12 });
      if (error) throw error;
      const cur = document.getElementById(px + '-q');
      if (!cur || cur.value.trim() !== q) return; // pengetikan sudah berubah
      wilSearchRes[px] = data || [];
      res.innerHTML = wilSearchRes[px].length
        ? wilSearchRes[px].map((r, i) => `<button type="button" onclick="window.__wilSearchPick('${px}', ${i})" style="display:block;width:100%;text-align:left;background:var(--surface);border:1px solid var(--stroke);border-radius:8px;padding:8px 10px;margin-top:4px;color:var(--text);font-size:12px;cursor:pointer;"><span style="font-size:11px;color:var(--brand);font-weight:700;">${WIL_LEVEL_LABEL[r.level] || ''}</span><br>${escapeHtml(r.label)}</button>`).join('')
        : '<div style="font-size:11px;color:var(--text-faint);padding:6px 2px;">Tidak ditemukan. Coba ejaan lain.</div>';
    } catch (e) {
      res.innerHTML = `<div style="font-size:11px;color:#f87171;padding:6px 2px;">Gagal mencari: ${escapeHtml(e.message)}</div>`;
    }
  }, 250);
};
window.__wilSearchPick = async function (px, i) {
  const r = (wilSearchRes[px] || [])[i]; if (!r) return;
  if (px === 'mts') { await wilApplyToMitra(r.kode); return; }
  wilSel[px] = { kode: r.kode, label: r.label };
  wilSearchRerender(px);
};
// Hasil pencarian untuk form mitra: kode berjenjang ("64.08.04") diuraikan ke pilihan provinsi → kota → kecamatan.
async function wilApplyToMitra(kode) {
  const p = kode.split('.');
  const st = { prov: p[0], kota: p.length > 1 ? p.slice(0, 2).join('.') : '', kec: p.length > 2 ? p.slice(0, 3).join('.') : '', kel: '' };
  await fetchWilayahChildren('');
  await fetchWilayahChildren(st.prov);
  if (st.kota) await fetchWilayahChildren(st.kota);
  if (st.kec) await fetchWilayahChildren(st.kec);
  wilState.mt = st;
  const box = document.getElementById('mt-box'); if (box) box.innerHTML = wilPickerAdminInner('mt');
  const q = document.getElementById('mts-q'); if (q) q.value = '';
  const res = document.getElementById('mts-res'); if (res) res.innerHTML = '';
}
// Kembalikan id wilayah (tabel regions) untuk pilihan di kolom pencarian; null = tidak dipilih (nasional/umum).
async function wilSearchResolve(px) {
  const sel = wilSel[px];
  if (!sel) return null;
  if (sel.regionId) return sel.regionId;
  const r = await callAdminAction('resolve_region', undefined, { wilayah_kode: sel.kode });
  await fetchRegions(); // supaya nama wilayah baru langsung dikenal di daftar admin
  return r.region_id;
}

// ---------- Pemilih wilayah baku untuk admin (tabel wilayah, seluruh Indonesia; state & id terpisah dari form pedagang) ----------
const wilState = { mt: { prov: '', kota: '', kec: '', kel: '' } };
function wilSelectAdmin(px, lvl, label, options, value, disabled) {
  const opts = options.map(o => `<option value="${escapeHtml(o.kode)}"${o.kode === value ? ' selected' : ''}>${escapeHtml(o.nama)}</option>`).join('');
  return `<select id="${px}-${lvl}" ${disabled ? 'disabled' : ''} onchange="window.__wilPickAdmin('${px}','${lvl}', this.value)" style="width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;margin-top:6px;"><option value="">${label}</option>${opts}</select>`;
}
function wilPickerAdminInner(px) {
  if (!wilayahCache['']) fetchWilayahChildren('').then(() => { const el = document.getElementById(px + '-box'); if (el) el.innerHTML = wilPickerAdminInner(px); });
  const st = wilState[px];
  const prov = wilayahCache[''] || [];
  const kota = st.prov ? (wilayahCache[st.prov] || []) : [];
  const kec = st.kota ? (wilayahCache[st.kota] || []) : [];
  const kel = st.kec ? (wilayahCache[st.kec] || []) : [];
  return `
    ${wilSelectAdmin(px, 'prov', prov.length ? 'Pilih provinsi' : 'Memuat provinsi…', prov, st.prov, !prov.length)}
    ${wilSelectAdmin(px, 'kota', 'Pilih kota / kabupaten', kota, st.kota, !st.prov)}
    ${wilSelectAdmin(px, 'kec', 'Pilih kecamatan', kec, st.kec, !st.kota)}
    ${wilSelectAdmin(px, 'kel', 'Pilih kelurahan / desa (opsional)', kel, st.kel, !st.kec)}`;
}
function wilPickerAdminHtml(px) { return `<div id="${px}-box">${wilPickerAdminInner(px)}</div>`; }
function wilKodeAdmin(px) { const st = wilState[px]; return st.kel || st.kec || ''; }
function wilResetAdmin(px) {
  wilState[px] = { prov: '', kota: '', kec: '', kel: '' };
  const box = document.getElementById(px + '-box'); if (box) box.innerHTML = wilPickerAdminInner(px);
}
window.__wilPickAdmin = async function (px, lvl, val) {
  const st = wilState[px];
  if (lvl === 'prov') { st.prov = val; st.kota = st.kec = st.kel = ''; }
  if (lvl === 'kota') { st.kota = val; st.kec = st.kel = ''; }
  if (lvl === 'kec') { st.kec = val; st.kel = ''; }
  if (lvl === 'kel') { st.kel = val; }
  const next = lvl === 'prov' ? st.prov : lvl === 'kota' ? st.kota : lvl === 'kec' ? st.kec : null;
  if (next) await fetchWilayahChildren(next);
  const box = document.getElementById(px + '-box');
  if (box) box.innerHTML = wilPickerAdminInner(px);
};
window.__mitraJenisChanged = function () {
  const j = document.getElementById('og-jenis').value;
  const h = document.getElementById('og-link-hint');
  if (h) h.textContent = j === 'grup' ? 'Wajib untuk jenis grup.' : 'Opsional untuk jenis ini (kosongkan kalau tidak ada grup WhatsApp).';
};

function ojekPanelHtml() {
  const inp = 'width:100%;box-sizing:border-box;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:10px;color:var(--text);font-size:12.5px;margin-top:6px;';
  return `
    <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;line-height:1.5;">Ojek tampil ke pembeli hanya kalau statusnya <b>Terverifikasi</b> dan persetujuan tampil sudah dicentang. Grup WhatsApp tampil kalau <b>Aktif</b>. Wilayah dipilih di tingkat kabupaten/kota atau kecamatan; pembeli di wilayah di bawahnya ikut melihat.</div>

    <div id="oj-coord-result"></div>
    ${adminRole === 'staff' ? '' : `
    <div class="section-label" style="margin-top:0;font-size:11px;color:var(--brand);">🔗 Bagikan tautan</div>
    <div class="vendor-hero" style="text-align:left;margin-bottom:12px;">
      <div style="font-weight:700;font-size:12.5px;">Untuk koordinator grup</div>
      <div style="font-size:11px;color:var(--text-faint);margin:2px 0 6px;">Halaman masuk koordinator. PIN dikirim terpisah lewat tombol "Buat akun koordinator" atau "Reset PIN" di kartu grup.</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="follow-btn" onclick="window.__ojekShare('koordinator','wa')">Kirim lewat WhatsApp</button>
        <button class="follow-btn" onclick="window.__ojekShare('koordinator','copy')">Salin tautan</button>
      </div>
      <div style="font-weight:700;font-size:12.5px;margin-top:12px;">Untuk admin ojek (staf)</div>
      <div style="font-size:11px;color:var(--text-faint);margin:2px 0 6px;">Staf masuk lewat dashboard ini dengan password staf. Password tidak ikut di pesan, berikan lewat jalur terpisah.</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="follow-btn" onclick="window.__ojekShare('staf','wa')">Kirim lewat WhatsApp</button>
        <button class="follow-btn" onclick="window.__ojekShare('staf','copy')">Salin pesan</button>
      </div>
    </div>`}
    <div class="section-label" style="margin-top:0;font-size:11px;color:var(--brand);">🛵 Tambah ojek</div>
    <div class="vendor-hero" style="text-align:left;margin-bottom:12px;">
      <input id="oj-name" type="text" maxlength="80" placeholder="Nama ojek" style="${inp}" />
      <input id="oj-wa" type="tel" placeholder="Nomor WhatsApp (08xxxxxxxxxx)" style="${inp}" />
      <input id="oj-plate" type="text" maxlength="15" placeholder="Plat nomor (opsional)" style="${inp}" />
      <select id="oj-group" style="${inp}"><option value="">Mitra: memuat…</option></select>
      <div style="font-size:11px;color:var(--text-faint);margin-top:4px;">Wilayah ojek otomatis mengikuti wilayah mitra. Belum ada mitranya? Buat dulu di bagian "Tambah mitra" di bawah.</div>
      <label style="display:flex;gap:8px;align-items:flex-start;margin-top:10px;font-size:11.5px;color:var(--text-dim);line-height:1.4;">
        <input id="oj-consent" type="checkbox" style="margin-top:2px;flex-shrink:0;" />
        <span>Ojek ini sudah setuju nama &amp; nomor WhatsApp-nya ditampilkan ke pembeli.</span>
      </label>
      <label style="display:flex;gap:8px;align-items:center;margin-top:8px;font-size:11.5px;color:var(--text-dim);">
        <input id="oj-verified" type="checkbox" style="flex-shrink:0;" /> Langsung tandai terverifikasi
      </label>
      <div id="oj-error" style="color:#f87171;font-size:11.5px;margin-top:6px;"></div>
      <button class="follow-btn" style="width:100%;padding:10px;margin-top:8px;" onclick="window.__adminSaveOjek()">+ Simpan ojek</button>
    </div>
    <div id="admin-ojek-drivers" class="vendor-list" style="margin-bottom:16px;"><div style="color:var(--text-faint);font-size:11.5px;">Memuat...</div></div>

    <div class="section-label" style="font-size:11px;color:var(--brand);">🤝 Tambah mitra</div>
    <div class="vendor-hero" style="text-align:left;margin-bottom:12px;">
      <div style="font-size:11px;color:var(--text-faint);line-height:1.5;">Mitra bisa RT, RW, grup WhatsApp ojek, atau yang lain. Nama mitra kamu yang tentukan; jenis dan keterangan hanya acuan untuk admin.</div>
      <select id="og-jenis" onchange="window.__mitraJenisChanged()" style="${inp}">
        <option value="grup">💬 Grup WhatsApp ojek</option>
        <option value="rw">🏘️ RW</option>
        <option value="rt">🏠 RT</option>
        <option value="lainnya">🤝 Mitra lainnya</option>
      </select>
      <input id="og-name" type="text" maxlength="80" placeholder="Nama mitra" style="${inp}" />
      <input id="og-link" type="url" placeholder="https://chat.whatsapp.com/xxxxxxxx" style="${inp}" />
      <div id="og-link-hint" style="font-size:11px;color:var(--text-faint);margin-top:4px;">Wajib untuk jenis grup.</div>
      <div style="font-size:11px;font-weight:700;margin-top:10px;">📍 Wilayah (seluruh Indonesia, minimal sampai kecamatan)</div>
      ${wilSearchHtml('mts', '')}
      ${wilPickerAdminHtml('mt')}
      <div style="font-size:11px;color:var(--text-faint);margin-top:4px;">Dipakai juga untuk menentukan pembeli mana yang melihat mitra ini.</div>
      <input id="og-ket" type="text" maxlength="200" placeholder="Keterangan acuan, misal: RW 05 Perum Griya Asri, ketua Pak Budi (tidak tampil ke pembeli)" style="${inp}" />
      <input id="og-area" type="text" maxlength="120" placeholder="Area layanan, misal: Perum Griya Asri RW 05 (opsional)" style="${inp}" />
      <input id="og-note" type="text" maxlength="300" placeholder="Catatan admin (opsional, tidak tampil ke pembeli)" style="${inp}" />
      <div id="og-error" style="color:#f87171;font-size:11.5px;margin-top:6px;"></div>
      <button class="follow-btn" style="width:100%;padding:10px;margin-top:8px;" onclick="window.__adminSaveOjekGroup()">+ Simpan grup</button>
    </div>
    <div id="admin-ojek-groups" class="vendor-list" style="margin-bottom:16px;"><div style="color:var(--text-faint);font-size:11.5px;">Memuat...</div></div>

    <div class="section-label" style="font-size:11px;color:var(--brand);">🚩 Laporan ojek &amp; grup</div>
    <div id="admin-ojek-reports" class="vendor-list"><div style="color:var(--text-faint);font-size:11.5px;">Memuat...</div></div>
  `;
}

function metricsPanelHtml() {
  const btn = (d) => `<button class="admin-tab ${d === adminMetricsDays ? 'active' : ''}" data-mdays="${d}" onclick="window.__adminMetricsPeriod(${d})">${d} hari</button>`;
  return `
    <div class="admin-tabs" style="margin-bottom:10px;">${btn(7)}${btn(30)}${btn(90)}</div>
    <div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;line-height:1.5;">Angka "perangkat" = perangkat unik (bukan orang; satu orang dengan dua HP terhitung dua). Hari dihitung menurut WIB.</div>
    <div id="admin-metrics"><div style="color:var(--text-faint);font-size:11.5px;">Buka tab ini untuk memuat metrik...</div></div>
  `;
}

const OJEK_STATUS_LABEL = { pending: 'Menunggu', verified: 'Terverifikasi', suspended: 'Ditangguhkan' };
const OJEK_STATUS_COLOR = { pending: ['#FEF3C7', '#B45309'], verified: ['#DCFCE7', '#15803D'], suspended: ['#FEE2E2', '#DC2626'] };
const OJEK_REASON_LABEL = { penipuan: 'Penipuan', link_mati: 'Tautan mati', spam: 'Spam', tidak_responsif: 'Tidak responsif', lainnya: 'Lainnya' };

// ---------- MITRA (tabel ringkasan per mitra: ojek, laporan, klik, akun) ----------
let adminMitraData = [];
let adminMitraFilter = { jenis: '', status: '', q: '' };
const MITRA_JENIS_LABEL = { rt: 'RT', rw: 'RW', grup: 'Grup WA', lainnya: 'Lainnya' };
const MITRA_MAX_AKUN = 3; // juga dijaga trigger di database

function adminMitraEnsureShell() {
  const el = document.getElementById('admin-mitra');
  if (!el || document.getElementById('admin-mitra-table')) return el;
  const sel = 'background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:8px;color:var(--text);font-size:12px;';
  el.innerHTML = `
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
      <input type="text" placeholder="🔍 Cari nama / wilayah / keterangan" value="${escapeHtml(adminMitraFilter.q)}" oninput="window.__adminMitraFilter('q', this.value)" style="flex:1;min-width:150px;box-sizing:border-box;${sel}">
      <select onchange="window.__adminMitraFilter('jenis', this.value)" style="${sel}">
        <option value="">Semua jenis</option>
        ${Object.entries(MITRA_JENIS_LABEL).map(([k, v]) => `<option value="${k}" ${adminMitraFilter.jenis === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select>
      <select onchange="window.__adminMitraFilter('status', this.value)" style="${sel}">
        <option value="">Semua status</option>
        ${Object.entries(OJEK_STATUS_LABEL).map(([k, v]) => `<option value="${k}" ${adminMitraFilter.status === k ? 'selected' : ''}>${v}</option>`).join('')}
      </select>
      <button class="follow-btn" onclick="window.__adminMitraReload()">↻ Muat ulang</button>
    </div>
    <div id="admin-mitra-summary"></div>
    <div id="admin-mitra-table"></div>`;
  return el;
}

async function loadAdminMitra() {
  if (!adminMitraEnsureShell()) return;
  const tEl = document.getElementById('admin-mitra-table');
  tEl.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Memuat...</div>';
  try {
    const res = await callAdminAction('list_mitra');
    adminMitraData = res.mitra || [];
  } catch (e) {
    const msg = /Aksi tidak dikenal|action dan vendor_id/.test(e.message)
      ? 'Edge function admin-action belum diperbarui (aksi list_mitra belum dikenal).'
      : 'Gagal memuat: ' + escapeHtml(e.message);
    tEl.innerHTML = `<span style="color:#f87171;font-size:11.5px;">${msg}</span>`;
    return;
  }
  renderAdminMitraTable();
}

function renderAdminMitraTable() {
  const sEl = document.getElementById('admin-mitra-summary');
  const tEl = document.getElementById('admin-mitra-table');
  if (!tEl) return;
  const f = adminMitraFilter;
  const q = f.q.trim().toLowerCase();
  const rows = adminMitraData
    .filter(m => (!f.jenis || m.jenis === f.jenis) && (!f.status || m.verification_status === f.status) &&
      (!q || [m.name, m.wilayah, m.keterangan].some(x => String(x || '').toLowerCase().includes(q))))
    .sort((a, b) => ((Number(b.laporan_baru) || 0) - (Number(a.laporan_baru) || 0)) || (new Date(b.created_at) - new Date(a.created_at)));
  const sum = (k) => rows.reduce((n, m) => n + (Number(m[k]) || 0), 0);
  const card = (label, val, warn) => `<div style="flex:1;min-width:70px;background:var(--surface-2);border:1px solid var(--stroke);border-radius:10px;padding:8px;text-align:center;">
      <div style="font-size:16px;font-weight:800;${warn ? 'color:#DC2626;' : ''}">${val}</div>
      <div style="font-size:11px;color:var(--text-faint);">${label}</div></div>`;
  if (sEl) sEl.innerHTML = `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
      ${card('Mitra', rows.length)}${card('Ojek aktif', sum('ojek_aktif'))}${card('Menunggu', sum('ojek_pending'))}
      ${card('Laporan baru', sum('laporan_baru'), sum('laporan_baru') > 0)}${card('Klik 30 hari', sum('klik_30_hari'))}</div>`;
  if (!rows.length) { tEl.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada mitra yang cocok.</div>'; return; }
  const fmt = (d) => d ? new Date(d).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : 'belum pernah';
  const th = 'text-align:left;padding:8px 6px;border-bottom:1px solid var(--stroke);font-size:11px;color:var(--text-faint);white-space:nowrap;';
  const td = 'padding:8px 6px;border-bottom:1px solid var(--stroke);vertical-align:top;';
  tEl.innerHTML = `<div style="overflow-x:auto;max-width:100%;"><table style="width:100%;border-collapse:collapse;font-size:11px;min-width:760px;">
    <thead><tr><th style="${th}">Mitra</th><th style="${th}">Jenis</th><th style="${th}">Status</th><th style="${th}">Ojek (aktif / menunggu / tangguh)</th><th style="${th}">Laporan (baru / total)</th><th style="${th}">Klik 7h / 30h</th><th style="${th}">Akun</th><th style="${th}">Aksi</th></tr></thead>
    <tbody>${rows.map(m => {
      const vs = m.verification_status || 'verified';
      const [bg, fg] = OJEK_STATUS_COLOR[vs] || OJEK_STATUS_COLOR.pending;
      const baru = Number(m.laporan_baru) || 0;
      const b = 'class="follow-btn" style="padding:4px 8px;font-size:11px;"';
      return `<tr style="${m.active ? '' : 'opacity:.6;'}">
        <td style="${td}"><div style="font-weight:700;">${escapeHtml(m.name)}</div>
          <div style="color:var(--text-faint);font-size:11px;">📍 ${escapeHtml(m.wilayah || 'wilayah belum diisi')}</div>
          ${m.keterangan ? `<div style="color:var(--text-dim);font-size:11px;font-style:italic;">${escapeHtml(m.keterangan)}</div>` : ''}</td>
        <td style="${td}">${escapeHtml(MITRA_JENIS_LABEL[m.jenis] || m.jenis || '-')}</td>
        <td style="${td}"><span style="font-size:11px;padding:3px 8px;border-radius:999px;background:${bg};color:${fg};white-space:nowrap;">${OJEK_STATUS_LABEL[vs] || vs}</span>${m.active ? '' : '<div style="font-size:11px;color:var(--text-faint);">nonaktif</div>'}</td>
        <td style="${td}">${Number(m.ojek_aktif) || 0} / ${Number(m.ojek_pending) || 0} / ${Number(m.ojek_ditangguhkan) || 0}</td>
        <td style="${td}"><span style="${baru > 0 ? 'color:#DC2626;font-weight:800;' : ''}">${baru}</span> / ${Number(m.laporan_total) || 0}</td>
        <td style="${td}">${Number(m.klik_7_hari) || 0} / ${Number(m.klik_30_hari) || 0}</td>
        <td style="${td}">${Number(m.jumlah_akun) || 0} akun<div style="color:var(--text-faint);font-size:11px;">login: ${fmt(m.terakhir_login)}</div></td>
        <td style="${td}"><div style="display:flex;gap:4px;flex-wrap:wrap;">
          ${vs !== 'verified' ? `<button ${b} onclick="window.__adminMitraSetStatus('${m.id}','verified')">✔ Setujui</button>` : ''}
          ${vs !== 'suspended' ? `<button ${b} onclick="window.__adminMitraSetStatus('${m.id}','suspended')">⏸ Tangguhkan</button>` : ''}
          <button ${b} onclick="window.__adminSwitchTab('ojek')">Detail</button></div></td>
      </tr>`;
    }).join('')}</tbody></table></div>`;
}

window.__adminMitraFilter = function (key, value) {
  adminMitraFilter[key] = value;
  renderAdminMitraTable();
};
window.__adminMitraReload = function () { loadAdminMitra(); };
window.__adminMitraSetStatus = async function (id, status) {
  const m = adminMitraData.find(x => x.id === id);
  const q = status === 'suspended'
    ? `Tangguhkan mitra "${m ? m.name : ''}"? Mitra dan SEMUA ojek di dalamnya langsung hilang dari pembeli.`
    : `Setujui mitra "${m ? m.name : ''}" tampil ke pembeli?`;
  if (!confirm(q)) return;
  try {
    await callAdminAction('save_ojek_group', undefined, { group: { id, verification_status: status } });
    ojekCache.ts = 0;
    await Promise.all([loadAdminMitra(), loadAdminOjek()]);
  } catch (e) { alert('Gagal mengubah status mitra: ' + e.message); }
};

async function loadAdminOjek() {
  const dEl = document.getElementById('admin-ojek-drivers');
  if (!dEl) return;
  const gEl = document.getElementById('admin-ojek-groups');
  const rEl = document.getElementById('admin-ojek-reports');
  try {
    adminOjekData = await callAdminAction('list_ojek');
  } catch (e) {
    const msg = /Aksi tidak dikenal|action dan vendor_id/.test(e.message)
      ? 'Edge function admin-action belum diperbarui (aksi list_ojek belum dikenal). Pasang ojek_metrics.ts dulu.'
      : 'Gagal memuat: ' + escapeHtml(e.message);
    const html = `<span style="color:#f87171;font-size:11.5px;">${msg}</span>`;
    dEl.innerHTML = html; gEl.innerHTML = html; rEl.innerHTML = html;
    return;
  }
  const { drivers = [], groups = [], reports = [] } = adminOjekData;
  try { adminMitraData = (await callAdminAction('list_mitra')).mitra || []; } catch (e) { /* label wilayah saja; abaikan */ }
  const ogSel = document.getElementById('oj-group');
  if (ogSel) {
    const keep = ogSel.value;
    ogSel.innerHTML = '<option value="">' + (groups.some(g => g.active) ? 'Pilih mitra…' : 'Belum ada mitra aktif — buat dulu di bawah') + '</option>' +
      groups.filter(g => g.active).map(g => `<option value="${g.id}" ${g.id === keep ? 'selected' : ''}>${escapeHtml(g.name)}${(adminMitraData.find(x => x.id === g.id) || {}).wilayah ? ' · ' + escapeHtml((adminMitraData.find(x => x.id === g.id) || {}).wilayah.split(', ')[0]) : ''}</option>`).join('');
  }
  const fmt = (d) => new Date(d).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  const btn = 'class="follow-btn"';
  const sup = adminRole !== 'staff';

  dEl.innerHTML = drivers.length ? drivers.map(d => {
    const [bg, fg] = OJEK_STATUS_COLOR[d.status] || OJEK_STATUS_COLOR.pending;
    const tampil = d.status === 'verified' && d.consent_show_at;
    return `
    <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <span style="font-weight:700;font-size:12.5px;">🛵 ${escapeHtml(d.name)}</span>
        <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:${bg};color:${fg};white-space:nowrap;">${OJEK_STATUS_LABEL[d.status] || d.status}</span>
      </div>
      <div style="font-size:11px;color:var(--text-dim);">📱 ${escapeHtml(d.whatsapp)}${d.plate_number ? ' · ' + escapeHtml(d.plate_number) : ''}</div>
      <div style="font-size:11px;color:var(--text-faint);">📍 ${escapeHtml(ojekRegionLabel(d.region_id))} · dibuat ${fmt(d.created_at)}</div>
      ${d.group_id ? `<div style="font-size:11px;color:var(--text-faint);">💬 Grup: ${escapeHtml((groups.find(x => x.id === d.group_id) || {}).name || '(grup dihapus)')}</div>` : ''}
      <div style="font-size:11px;color:${d.consent_show_at ? 'var(--text-faint)' : '#B45309'};">${d.consent_show_at ? '✅ Setuju tampil (' + fmt(d.consent_show_at) + (d.consent_by ? ', dicatat ' + escapeHtml(d.consent_by) : '') + ')' : '⚠️ Belum ada persetujuan tampil'}${d.consent_note ? '<br>📝 ' + escapeHtml(d.consent_note) : ''}</div>
      <div style="font-size:11px;font-weight:600;color:${tampil ? '#15803D' : 'var(--text-faint)'};">${tampil ? '👀 Tampil ke pembeli' : '🙈 Tidak tampil ke pembeli'}</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:2px;">
        ${d.status !== 'verified' ? `<button ${btn} onclick="window.__adminOjekSetStatus('${d.id}','verified')">✔ Verifikasi</button>` : ''}
        ${d.status !== 'suspended' ? `<button ${btn} onclick="window.__adminOjekSetStatus('${d.id}','suspended')">⏸ Tangguhkan</button>` : ''}
        ${d.status === 'suspended' ? `<button ${btn} onclick="window.__adminOjekSetStatus('${d.id}','pending')">↩ Ke Menunggu</button>` : ''}
        <button ${btn} onclick="window.__adminOjekConsent('${d.id}', ${d.consent_show_at ? 'false' : 'true'})">${d.consent_show_at ? 'Cabut persetujuan' : 'Catat persetujuan'}</button>
        ${sup ? `<button ${btn} style="color:#f87171;" onclick="window.__adminOjekDelete('${d.id}')">🗑 Hapus</button>` : ''}
      </div>
    </div>`;
  }).join('') : '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada ojek.</div>';

  const coords = adminOjekData.coordinators || [];
  gEl.innerHTML = groups.length ? groups.map(g => {
    const cos = coords.filter(c => c.group_id === g.id);
    const mt = adminMitraData.find(x => x.id === g.id) || {};
    const jenisIcon = { grup: '💬', rw: '🏘️', rt: '🏠', lainnya: '🤝' }[g.jenis] || '💬';
    const vs = g.verification_status || 'verified';
    const [vbg, vfg] = OJEK_STATUS_COLOR[vs] || OJEK_STATUS_COLOR.pending;
    const memberCount = drivers.filter(d => d.group_id === g.id).length;
    return `
    <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;${g.active ? '' : 'opacity:.65;'}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <span style="font-weight:700;font-size:12.5px;">${jenisIcon} ${escapeHtml(g.name)}</span>
        <span style="display:flex;gap:4px;">
          <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:var(--surface-2);color:var(--text-dim);border:1px solid var(--stroke);">${escapeHtml(MITRA_JENIS_LABEL[g.jenis] || 'Grup WA')}</span>
          <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:${vbg};color:${vfg};">${OJEK_STATUS_LABEL[vs] || vs}</span>
          <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:${g.active ? '#DCFCE7' : '#F3F4F6'};color:${g.active ? '#15803D' : '#6B7280'};">${g.active ? 'Aktif' : 'Nonaktif'}</span>
        </span>
      </div>
      ${g.service_area ? `<div style="font-size:11px;color:var(--text-dim);">🏘️ ${escapeHtml(g.service_area)}</div>` : ''}
      <div style="font-size:11px;color:var(--text-faint);">👥 ${memberCount}/${g.max_drivers || 20} ojek tercatat di aplikasi</div>
      ${g.keterangan ? `<div style="font-size:11px;color:var(--text-dim);font-style:italic;">🗒️ ${escapeHtml(g.keterangan)}</div>` : ''}
      <div style="font-size:11px;color:var(--text-faint);">🗺️ ${escapeHtml(mt.wilayah || 'wilayah baku belum diisi')}</div>
      <div style="font-size:11px;color:var(--text-faint);">🧑‍💼 Akun pengelola (${cos.length}/${MITRA_MAX_AKUN})${cos.length ? '' : ': belum ada'}</div>
      ${cos.map(co => `<div style="font-size:11px;color:var(--text-dim);display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;align-items:center;border-top:1px dashed var(--stroke);padding-top:5px;">
        <span><b>${escapeHtml(co.name)}</b> (${escapeHtml(co.whatsapp)}) · ${co.status === 'active' ? 'aktif' : '<span style="color:#DC2626;">ditangguhkan</span>'} · ${co.terms_accepted_at ? 'ketentuan disetujui' : '<span style="color:#B45309;">belum setuju ketentuan</span>'}${co.last_login_at ? ' · masuk ' + fmt(co.last_login_at) : ''}</span>
        ${sup ? `<span style="display:flex;gap:4px;">
          <button ${btn} onclick="window.__adminResetCoordPin('${co.id}')">🔑 Reset PIN</button>
          <button ${btn} onclick="window.__adminCoordStatus('${co.id}','${co.status === 'active' ? 'suspended' : 'active'}')">${co.status === 'active' ? 'Nonaktifkan' : 'Aktifkan'}</button></span>` : ''}
      </div>`).join('')}
      ${g.wa_link ? `<div style="font-size:11px;color:var(--text-faint);word-break:break-all;">🔗 ${escapeHtml(g.wa_link)}</div>` : ''}
      <div style="font-size:11px;color:var(--text-faint);">📍 ${escapeHtml(ojekRegionLabel(g.region_id))}</div>
      ${g.admin_note ? `<div style="font-size:11px;color:var(--text-dim);">📝 ${escapeHtml(g.admin_note)}</div>` : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        ${vs !== 'verified' ? `<button ${btn} onclick="window.__adminGroupVerify('${g.id}','verified')">✔ Setujui grup</button>` : ''}
        ${vs !== 'suspended' ? `<button ${btn} onclick="window.__adminGroupVerify('${g.id}','suspended')">⏸ Tangguhkan grup</button>` : ''}
        ${sup && cos.length < MITRA_MAX_AKUN ? `<button ${btn} onclick="window.__adminCreateCoord('${g.id}')">➕ Tambah akun pengelola</button>` : ''}
        <button ${btn} onclick="window.__adminOjekGroupActive('${g.id}', ${g.active ? 'false' : 'true'})">${g.active ? 'Nonaktifkan' : 'Aktifkan'}</button>
        ${sup ? `<button ${btn} style="color:#f87171;" onclick="window.__adminOjekGroupDelete('${g.id}')">🗑 Hapus</button>` : ''}
      </div>
    </div>`;
  }).join('') : '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada grup.</div>';

  const nameOf = (r) => {
    if (r.ojek_id) { const d = drivers.find(x => x.id === r.ojek_id); return '🛵 ' + (d ? d.name : '(ojek dihapus)'); }
    const g = groups.find(x => x.id === r.group_id); return '💬 ' + (g ? g.name : '(grup dihapus)');
  };
  rEl.innerHTML = reports.length ? reports.map(r => `
    <div class="vendor-card" style="flex-direction:column;align-items:stretch;gap:6px;${r.status === 'baru' ? 'border-color:#f87171;' : ''}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <span style="font-weight:700;font-size:12.5px;">${escapeHtml(nameOf(r))}</span>
        <span style="font-size:11px;padding:3px 8px;border-radius:999px;background:${r.status === 'baru' ? '#FEE2E2' : r.status === 'diproses' ? '#FEF3C7' : '#DCFCE7'};color:${r.status === 'baru' ? '#DC2626' : r.status === 'diproses' ? '#B45309' : '#15803D'};">${r.status}</span>
      </div>
      <div style="font-size:11.5px;color:var(--brand);font-weight:600;">${OJEK_REASON_LABEL[r.reason] || escapeHtml(r.reason)}</div>
      ${r.detail ? `<div style="font-size:11px;color:var(--text-dim);white-space:pre-wrap;">${escapeHtml(r.detail)}</div>` : ''}
      <div style="font-size:11px;color:var(--text-faint);">${new Date(r.created_at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>
      ${r.status !== 'selesai' ? `<div style="display:flex;gap:6px;">
        ${r.status === 'baru' ? `<button ${btn} onclick="window.__adminOjekReportStatus('${r.id}','diproses')">Tandai Diproses</button>` : ''}
        <button ${btn} onclick="window.__adminOjekReportStatus('${r.id}','selesai')">Tandai Selesai</button>
      </div>` : ''}
    </div>`).join('') : '<div style="color:var(--text-faint);font-size:11.5px;">Belum ada laporan ojek. 👍</div>';
}

window.__adminSaveOjek = async function () {
  const errEl = document.getElementById('oj-error');
  const name = document.getElementById('oj-name').value.trim();
  const wa = document.getElementById('oj-wa').value.trim();
  const plate = document.getElementById('oj-plate').value.trim();
  const groupId = document.getElementById('oj-group').value || null;
  const consent = document.getElementById('oj-consent').checked;
  const verified = document.getElementById('oj-verified').checked;
  if (!name || !wa) { errEl.textContent = 'Nama dan nomor WhatsApp wajib diisi.'; return; }
  if (!groupId) { errEl.textContent = 'Pilih mitra dulu. Wilayah ojek mengikuti wilayah mitra.'; return; }
  if (verified && !consent) { errEl.textContent = 'Ojek baru tampil ke pembeli kalau persetujuan tampil juga dicentang.'; return; }
  errEl.textContent = 'Menyimpan...';
  try {
    await callAdminAction('save_ojek_driver', undefined, {
      driver: { name, whatsapp: wa, plate_number: plate, group_id: groupId, consent_confirmed: consent, status: verified ? 'verified' : 'pending' },
    });
    ['oj-name', 'oj-wa', 'oj-plate'].forEach(id => { document.getElementById(id).value = ''; });
    document.getElementById('oj-consent').checked = false;
    document.getElementById('oj-verified').checked = false;
    errEl.textContent = '';
    showToast('Ojek disimpan 🛵');
    ojekCache.ts = 0; // paksa muat ulang data ojek pembeli
    await loadAdminOjek();
  } catch (e) { errEl.textContent = 'Gagal menyimpan: ' + e.message; }
};

window.__adminOjekSetStatus = async function (id, status) {
  const d = adminOjekData.drivers.find(x => x.id === id);
  if (status === 'verified' && d && !d.consent_show_at) {
    if (!confirm('Ojek ini belum tercatat setuju ditampilkan, jadi belum akan tampil ke pembeli. Tetap verifikasi?')) return;
  }
  try {
    await callAdminAction('save_ojek_driver', undefined, { driver: { id, status } });
    ojekCache.ts = 0;
    await loadAdminOjek();
  } catch (e) { alert('Gagal mengubah status: ' + e.message); }
};

window.__adminOjekConsent = async function (id, on) {
  if (!on && !confirm('Cabut persetujuan tampil? Ojek ini langsung hilang dari pembeli.')) return;
  try {
    await callAdminAction('save_ojek_driver', undefined, { driver: { id, consent_confirmed: on } });
    ojekCache.ts = 0;
    await loadAdminOjek();
  } catch (e) { alert('Gagal mengubah persetujuan: ' + e.message); }
};

window.__adminOjekDelete = async function (id) {
  const d = adminOjekData.drivers.find(x => x.id === id);
  if (!confirm(`Hapus ojek "${d ? d.name : ''}"? Tidak bisa dibatalkan.`)) return;
  try {
    await callAdminAction('delete_ojek_driver', undefined, { ojek_id: id });
    ojekCache.ts = 0;
    await loadAdminOjek();
  } catch (e) { alert('Gagal menghapus: ' + e.message); }
};

window.__adminSaveOjekGroup = async function () {
  const errEl = document.getElementById('og-error');
  const jenis = document.getElementById('og-jenis').value;
  const name = document.getElementById('og-name').value.trim();
  const link = document.getElementById('og-link').value.trim();
  const note = document.getElementById('og-note').value.trim();
  const area = document.getElementById('og-area').value.trim();
  const ket = document.getElementById('og-ket').value.trim();
  const wilayahKode = wilKodeAdmin('mt');
  if (!name) { errEl.textContent = 'Nama mitra wajib diisi.'; return; }
  if (jenis === 'grup' && !link) { errEl.textContent = 'Tautan grup WhatsApp wajib diisi untuk jenis grup.'; return; }
  if (link && !/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]+(\?[A-Za-z0-9=&_.-]*)?$/.test(link)) {
    errEl.textContent = 'Tautan harus berbentuk https://chat.whatsapp.com/kode-undangan'; return;
  }
  if (!wilayahKode) { errEl.textContent = 'Pilih wilayah baku sampai kecamatan.'; return; }
  const group = { name, jenis, wilayah_kode: wilayahKode, keterangan: ket, admin_note: note, service_area: area, active: true };
  if (link) group.wa_link = link;
  errEl.textContent = 'Menyimpan...';
  try {
    await callAdminAction('save_ojek_group', undefined, { group });
    ['og-name', 'og-link', 'og-note', 'og-area', 'og-ket'].forEach(id => { document.getElementById(id).value = ''; });
    wilResetAdmin('mt');
    errEl.textContent = '';
    showToast('Mitra disimpan 🤝');
    ojekCache.ts = 0;
    await loadAdminOjek();
  } catch (e) { errEl.textContent = 'Gagal menyimpan: ' + e.message; }
};

window.__adminOjekGroupActive = async function (id, active) {
  try {
    await callAdminAction('save_ojek_group', undefined, { group: { id, active } });
    ojekCache.ts = 0;
    await loadAdminOjek();
  } catch (e) { alert('Gagal mengubah grup: ' + e.message); }
};

window.__ojekShare = function (kind, mode) {
  const origin = window.location.origin;
  const text = kind === 'koordinator'
    ? `Halo, ini halaman koordinator grup ojek JajanDekat: ${origin}/koordinator.html\nMasuk dengan nomor WhatsApp dan PIN dari admin.`
    : `Halo, ini dashboard admin JajanDekat: ${origin}\nCara masuk: ketuk logo JajanDekat 5 kali, lalu masukkan password staf (diberikan terpisah). Buka tab Ojek.`;
  if (mode === 'wa') { window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener'); return; }
  const done = () => showToast('Disalin 📋');
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => prompt('Salin teks ini:', text));
  else prompt('Salin teks ini:', text);
};

function showCoordPin(name, wa, pin, isReset) {
  const el = document.getElementById('oj-coord-result');
  if (!el) return;
  const url = window.location.origin + '/koordinator.html';
  const msg = `Halo ${name}, ini akun pengelola mitra ojek di JajanDekat.\nBuka: ${url}\nNomor: ${wa}\nPIN: ${pin}\nSetelah masuk, segera ganti PIN. Jangan bagikan PIN ke siapa pun.\nAdmin JajanDekat tidak akan pernah meminta PIN-mu. Saat pertama masuk, kamu akan diminta menyetujui ketentuan pengelola.`;
  el.innerHTML = `
    <div class="vendor-hero" style="text-align:left;margin-bottom:12px;border:1.5px solid var(--brand);">
      <div style="font-weight:700;font-size:12.5px;">🔑 ${isReset ? 'PIN baru' : 'Akun koordinator dibuat'}: ${escapeHtml(name)}</div>
      <div style="font-family:monospace;font-size:22px;letter-spacing:4px;margin:6px 0;color:var(--brand);">${escapeHtml(pin)}</div>
      <div style="font-size:11px;color:#B45309;">PIN hanya tampil sekali. Kirim ke pengelola sekarang.</div>
      <a class="follow-btn" style="display:block;text-align:center;text-decoration:none;padding:10px;margin-top:8px;" target="_blank" rel="noopener" href="https://wa.me/${escapeHtml(wa)}?text=${encodeURIComponent(msg)}">Kirim lewat WhatsApp</a>
    </div>`;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

window.__adminGroupVerify = async function (id, status) {
  const g = adminOjekData.groups.find(x => x.id === id);
  const q = status === 'suspended'
    ? `Tangguhkan grup "${g ? g.name : ''}"? Grup dan SEMUA ojek di dalamnya langsung hilang dari pembeli.`
    : `Setujui grup "${g ? g.name : ''}" tampil ke pembeli?`;
  if (!confirm(q)) return;
  try {
    await callAdminAction('save_ojek_group', undefined, { group: { id, verification_status: status } });
    ojekCache.ts = 0;
    await loadAdminOjek();
  } catch (e) { alert('Gagal mengubah status grup: ' + e.message); }
};

window.__adminCreateCoord = async function (groupId) {
  const g = adminOjekData.groups.find(x => x.id === groupId);
  const name = (prompt(`Nama pengelola untuk mitra "${g ? g.name : ''}":`) || '').trim();
  if (!name) return;
  const wa = (prompt('Nomor WhatsApp pengelola (08xxxxxxxxxx):') || '').trim();
  if (!wa) return;
  try {
    const r = await callAdminAction('create_ojek_coordinator', undefined, { group_id: groupId, name, whatsapp: wa });
    const waNorm = wa.replace(/\D/g, '').replace(/^0/, '62').replace(/^8/, '628');
    showCoordPin(name, waNorm, r.new_pin, false);
    await loadAdminOjek();
  } catch (e) { alert('Gagal membuat akun: ' + e.message); }
};

window.__adminResetCoordPin = async function (coordId) {
  const c = (adminOjekData.coordinators || []).find(x => x.id === coordId);
  if (!confirm(`Reset PIN koordinator "${c ? c.name : ''}"? PIN lama langsung tidak berlaku.`)) return;
  try {
    const r = await callAdminAction('reset_ojek_coordinator_pin', undefined, { coordinator_id: coordId });
    showCoordPin(c ? c.name : '', c ? c.whatsapp : '', r.new_pin, true);
  } catch (e) { alert('Gagal reset PIN: ' + e.message); }
};

window.__adminCoordStatus = async function (coordId, status) {
  try {
    await callAdminAction('set_ojek_coordinator_status', undefined, { coordinator_id: coordId, status });
    await loadAdminOjek();
  } catch (e) { alert('Gagal mengubah status akun: ' + e.message); }
};

window.__adminOjekGroupDelete = async function (id) {
  const g = adminOjekData.groups.find(x => x.id === id);
  if (!confirm(`Hapus grup "${g ? g.name : ''}"? Tidak bisa dibatalkan.`)) return;
  try {
    await callAdminAction('delete_ojek_group', undefined, { group_id: id });
    ojekCache.ts = 0;
    await loadAdminOjek();
  } catch (e) { alert('Gagal menghapus: ' + e.message); }
};

window.__adminOjekReportStatus = async function (id, status) {
  try {
    await callAdminAction('update_ojek_report_status', undefined, { report_id: id, status });
    await loadAdminOjek();
  } catch (e) { alert('Gagal mengubah status laporan: ' + e.message); }
};

// ---- Metrik ----
window.__adminMetricsPeriod = function (days) {
  adminMetricsDays = days;
  document.querySelectorAll('[data-mdays]').forEach(b => b.classList.toggle('active', Number(b.dataset.mdays) === days));
  loadAdminMetrics();
};

async function loadAdminMetrics() {
  const el = document.getElementById('admin-metrics');
  if (!el) return;
  adminMetricsLoaded = true;
  el.innerHTML = '<div style="color:var(--text-faint);font-size:11.5px;">Memuat metrik...</div>';
  let m;
  try {
    m = await callAdminAction('get_metrics', undefined, { days: adminMetricsDays });
  } catch (e) {
    adminMetricsLoaded = false;
    const msg = /Aksi tidak dikenal|action dan vendor_id/.test(e.message)
      ? 'Edge function admin-action belum diperbarui (aksi get_metrics belum dikenal). Pasang ojek_metrics.ts dulu.'
      : 'Gagal memuat metrik: ' + escapeHtml(e.message);
    el.innerHTML = `<span style="color:#f87171;font-size:11.5px;">${msg}</span>`;
    return;
  }
  const n = (x) => Number(x || 0).toLocaleString('id-ID');
  const t = m.totals || {};
  const g = (k) => t[k] || { events: 0, devices: 0 };
  const ojekOpen = g('ojek_button_click');
  const reach = g('ojek_wa_open').events + g('ojek_group_click').events;
  const rate = ojekOpen.events ? Math.round((reach / ojekOpen.events) * 100) : 0;

  const card = (label, main, sub) => `
    <div class="vendor-hero" style="padding:12px 8px;text-align:center;margin:0;">
      <div style="font-family:'Poppins';font-weight:800;font-size:20px;color:var(--brand);">${main}</div>
      <div style="font-size:11px;font-weight:600;margin-top:2px;">${label}</div>
      ${sub ? `<div style="font-size:11px;color:var(--text-faint);margin-top:2px;">${sub}</div>` : ''}
    </div>`;

  const daily = m.daily || [];
  const maxOpen = Math.max(1, ...daily.map(d => d.app_open || 0));
  const bars = daily.map(d => `<div title="${d.date}: ${d.app_open} buka app, ${d.ojek_button_click} klik ojek" style="flex:1;min-width:2px;background:var(--brand);border-radius:2px 2px 0 0;height:${Math.max(3, Math.round((d.app_open / maxOpen) * 100))}%;opacity:${d.app_open ? 1 : .25};"></div>`).join('');

  const listBlock = (title, rows, fmtRow, empty) => `
    <div class="section-label" style="font-size:11px;color:var(--brand);">${title}</div>
    <div class="vendor-hero" style="text-align:left;margin-bottom:12px;padding:10px 14px;">
      ${rows.length ? rows.map((r, i) => `<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;padding:5px 0;${i ? 'border-top:1px solid var(--stroke);' : ''}">${fmtRow(r)}</div>`).join('') : `<div style="color:var(--text-faint);font-size:11.5px;">${empty}</div>`}
    </div>`;

  const VK = { view: 'Profil dilihat', wa: 'Buka WhatsApp pedagang', chat: 'Chat', route: 'Rute' };
  const vRows = Object.entries(m.vendor_events || {}).sort((a, b) => b[1].events - a[1].events);

  el.innerHTML = `
    ${m.truncated ? '<div style="font-size:11px;color:#B45309;background:#FEF3C7;border-radius:10px;padding:8px 10px;margin-bottom:10px;">Data sangat banyak, hanya sebagian yang dihitung. Pilih periode lebih pendek untuk angka akurat.</div>' : ''}
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:14px;">
      ${card('Perangkat unik', n(m.unique_devices), m.days + ' hari')}
      ${card('Buka app', n(g('app_open').events), n(g('app_open').devices) + ' perangkat')}
      ${card('Dari push', n(g('push_open').events), n(g('push_open').devices) + ' perangkat')}
      ${card('Klik 🛵 Ojek', n(ojekOpen.events), n(ojekOpen.devices) + ' perangkat')}
      ${card('Buka WA ojek', n(g('ojek_wa_open').events), n(g('ojek_wa_open').devices) + ' perangkat')}
      ${card('Klik grup', n(g('ojek_group_click').events), n(g('ojek_group_click').devices) + ' perangkat')}
    </div>
    <div style="font-size:11.5px;color:var(--text-dim);margin-bottom:12px;">Dari yang membuka lembar ojek, <b>${rate}%</b> lanjut menghubungi ojek atau grup. ${m.ojek_reports_baru ? `<b style="color:#DC2626;">${n(m.ojek_reports_baru)} laporan ojek baru</b> menunggu di tab Ojek.` : ''}</div>

    <div class="section-label" style="font-size:11px;color:var(--brand);">📅 Buka app per hari</div>
    <div class="vendor-hero" style="text-align:left;margin-bottom:12px;padding:12px 14px;">
      <div style="display:flex;align-items:flex-end;gap:2px;height:80px;">${bars}</div>
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-faint);margin-top:4px;"><span>${daily[0] ? daily[0].date : ''}</span><span>puncak ${n(maxOpen === 1 && !daily.some(d => d.app_open) ? 0 : maxOpen)}/hari</span><span>${daily.length ? daily[daily.length - 1].date : ''}</span></div>
    </div>

    ${listBlock('📍 Wilayah teratas (perangkat)', m.top_regions || [], r => `<span>${escapeHtml(r.name)}</span><b>${n(r.devices)}</b>`, 'Belum ada data wilayah.')}
    ${listBlock('🛵 Ojek paling sering dihubungi', m.top_ojek || [], r => `<span>${escapeHtml(r.name)}</span><b>${n(r.wa_opens)}×</b>`, 'Belum ada.')}
    ${listBlock('💬 Grup paling sering diklik', m.top_groups || [], r => `<span>${escapeHtml(r.name)}</span><b>${n(r.clicks)}×</b>`, 'Belum ada.')}
    ${listBlock('🏪 Interaksi pedagang', vRows, ([k, v]) => `<span>${VK[k] || escapeHtml(k)}</span><span><b>${n(v.events)}</b> <span style="color:var(--text-faint);font-size:11px;">(${n(v.devices)} perangkat)</span></span>`, 'Belum ada.')}
  `;
}

async function callAdminAction(action, vendorId, extra = {}) {
  const { data, error } = await sb.functions.invoke('admin-action', {
    body: { password: adminPasswordCache, action, vendor_id: vendorId, ...extra },
  });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) {}
    throw new Error(msg);
  }
  if (data && data.error) throw new Error(data.error);
  return data;
}

window.__adminResetPin = async function (id, name) {
  try {
    const result = await callAdminAction('reset_pin', id);
    const adaCabang = (adminVendorData || []).some(x => x.id === id ? !!x.cabang_dari || (adminVendorData || []).some(y => y.cabang_dari === id) : false);
    alert(`PIN baru untuk "${name}": ${result.new_pin}\n\nSampaikan ke pedagangnya lewat WhatsApp.${adaCabang ? '\n\nPIN ini berlaku untuk lapak utama dan semua cabangnya.' : ''}`);
    renderAdminDashboard();
  } catch (e) {
    alert('Gagal reset: ' + e.message);
  }
};

window.__adminSetPremium = async function (id, months, silent) {
  try {
    const result = await callAdminAction('set_premium_duration', id, { months });
    const untilStr = new Date(result.premium_until).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    if (!silent) { alert(`Premium diaktifkan sampai ${untilStr}.`); renderAdminDashboard(); }
  } catch (e) {
    alert('Gagal mengaktifkan Premium: ' + e.message);
    throw e;
  }
};

window.__adminCancelPremium = async function (id) {
  if (!confirm('Cabut status Premium pedagang ini?')) return;
  try {
    await callAdminAction('cancel_premium', id);
    renderAdminDashboard();
  } catch (e) {
    alert('Gagal mencabut Premium: ' + e.message);
  }
};

window.__adminSetPromo = async function (id, days, silent) {
  try {
    const result = await callAdminAction('set_promo_duration', id, { days });
    const untilStr = new Date(result.promo_until).toLocaleString('id-ID', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
    if (!silent) { alert(`🔥 Promo diaktifkan sampai ${untilStr}.`); renderAdminDashboard(); }
  } catch (e) {
    alert('Gagal mengaktifkan promo: ' + e.message);
    throw e;
  }
};

window.__adminCancelPromo = async function (id) {
  if (!confirm('Cabut status Promo pedagang ini?')) return;
  try {
    await callAdminAction('cancel_promo', id);
    renderAdminDashboard();
  } catch (e) {
    alert('Gagal mencabut promo: ' + e.message);
  }
};

window.__adminRemovePhoto = async function (id) {
  try {
    await callAdminAction('remove_photo', id);
    renderAdminDashboard();
  } catch (e) {
    alert('Gagal hapus foto: ' + e.message);
  }
};

window.__adminDeleteVendor = async function (id, name) {
  const jmlCabang = (adminVendorData || []).filter(x => x.cabang_dari === id).length;
  const extra = jmlCabang ? `\n\nLapak ini punya ${jmlCabang} cabang. Semua cabangnya ikut terhapus.` : '';
  if (!confirm(`Yakin hapus akun "${name}"? Ini tidak bisa dibatalkan.${extra}`)) return;
  try {
    await callAdminAction('delete_vendor', id);
    renderAdminDashboard();
  } catch (e) {
    alert('Gagal hapus: ' + e.message);
  }
};

// ---------- INIT ----------
async function init() {
  if (initError) {
    renderError('Tidak bisa membuat koneksi ke Supabase. Cek internet Anda, lalu tarik layar ke bawah untuk refresh halaman ini.');
    return;
  }
  if (!isConfigured) { renderSetupNeeded(); return; }
  let initStep = 'mulai';
  try {
    const liburPromise = loadLiburNasional(); // paralel dengan ambil data pedagang; gagal pun tidak memblokir
    initStep = 'ambil data pedagang';
    vendors = (await fetchVendors()).map(normalizeExpiry);
    await liburPromise;
    initStep = 'ambil data ikutan';
    const followList = await fetchFollows();
    followedIds = new Set(followList);
    initStep = 'ambil data wilayah';
    await fetchRegions();
    await getBuyerRegion().catch(() => {}); // wilayah pembeli dari cache (kalau ada), dipakai filter pengumuman
    jdTrack('app_open', { regionId: buyerRegionId });
    if (new URLSearchParams(location.search).get('src') === 'push') jdTrack('push_open', { regionId: buyerRegionId });
    jdLoadOjek(); // tidak perlu ditunggu; tombol ojek baru muncul kalau wilayah ini punya data ojek
    initStep = 'ambil pengumuman';
    announcements = await fetchAnnouncements();
    initStep = 'ambil banner';
    banners = (await fetchBanners()) || [];
    bannersFetchedAt = Date.now();
    scheduleBannerRefresh();
    // Ketuk notifikasi saat tab sudah terbuka -> Service Worker minta tab ini navigasi ke tujuannya
    // (lihat notificationclick di sw.js); tanpa listener ini, tab cuma ke-fokus tanpa berpindah halaman.
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data && event.data.type === 'PUSH_NOTIFICATION_CLICK' && event.data.url) {
          jdTrack('push_open', { regionId: buyerRegionId });
          openInternalLink(event.data.url);
        }
      });
    }
    ensurePushSubscription({ silent: true }); // izin sudah diberikan sebelumnya -> segarkan langganan & wilayahnya
    loadKnownTagSuggestions(); // tidak perlu ditunggu, isi belakangan pas render form pendaftaran
    subscribeRealtime();
    startGlobalChatWatch();
    startReviewAlertWatch();
    tryLocateBuyer();
    if (navigator.onLine) flushVendorQueue(true);

    // Auto-follow kalau buka link/scan QR ajakan pedagang (?follow=KODE)
    const followCode = new URLSearchParams(location.search).get('follow');
    if (followCode) {
      referralCodeFromLink = followCode; // simpan di memori, dipakai lagi kalau nanti daftar jadi pedagang
      const target = vendors.find(v => v.id.toUpperCase().startsWith(followCode.toUpperCase()));
      if (target && !followedIds.has(target.id)) {
        followedIds.add(target.id);
        await toggleFollowDb(target.id, false, true);
        showToast(`Kamu sekarang mengikuti ${target.name}! 🎉`);
      }
      // Bersihkan URL supaya tidak follow ulang kalau di-refresh
      history.replaceState(null, '', location.pathname);
    }

    // Shortcut app & link dari notifikasi:
    //   ?view=peta | ?view=cari | ?view=favorit | ?view=akun | ?mode=pedagang
    //   ?vendor=ID (fokus ke pedagang di peta) | ?toko=slug-toko | ?artikel=slug | ?ann=ID (pengumuman)
    const urlParams = new URLSearchParams(location.search);
    const wantMode = urlParams.get('mode');
    const wantView = urlParams.get('view');
    const wantVendor = urlParams.get('vendor');
    const wantToko = urlParams.get('toko');
    const wantArtikel = urlParams.get('artikel');
    const wantAnn = urlParams.get('ann');

    if (wantMode === 'pedagang') {
      mode = 'pedagang';
      btnPedagang.classList.add('active');
      btnPembeli.classList.remove('active');
      renderPedagang();
    } else if (wantVendor) {
      openVendorFromLink(wantVendor);
    } else if (wantToko) {
      openTokoFromLink(wantToko);
    } else if (wantArtikel) {
      openArtikelFromLink(wantArtikel);
    } else if (wantAnn) {
      openAnnouncementFromLink(wantAnn);
    } else if (['peta', 'cari', 'favorit', 'akun'].includes(wantView)) {
      bottomView = wantView;
      setNavActive(wantView);
      renderPembeli();
    } else {
      renderPembeli();
    }

    if (wantMode || wantView || wantVendor || wantToko || wantArtikel || wantAnn || urlParams.get('src')) {
      history.replaceState(null, '', location.pathname);
    }

    // Kalau ini kunjungan pertama, tampilkan onboarding saja (isinya sudah mencakup
    // panduan penggunaan) — modal "Panduan Penggunaan" otomatis baru dicek setelahnya
    // supaya tidak numpuk 2 overlay sekaligus di atas kunjungan pertama.
    const isFirstVisit = !localStorage.getItem('jd_onboarding_seen');
    if (isFirstVisit) {
      maybeShowOnboarding();
    } else {
      maybeShowGuideOnFirstVisit();
    }
  } catch (e) {
    console.error(e);
    renderError('Terjadi kesalahan saat memuat data (tahap: ' + initStep + '). Detail: ' + (e && e.message ? e.message : 'tidak diketahui') + '. Tarik layar ke bawah untuk mencoba lagi.');
  }
}
// ---------- TOMBOL INSTAL APLIKASI (PWA) ----------
// ---------- UPDATE LOKASI BERKALA (biar posisi di peta ikut bergerak, bukan statis) ----------
// Catatan: kegagalan di sini dulu diam-diam (cuma console.error), sekarang dicatat
// ke kolom location_error_message/location_error_at di tabel vendors, supaya admin
// bisa lihat dari panel admin siapa yang lokasinya berhenti update dan kenapa.
async function reportLocationError(vendorId, message) {
  console.error('Gagal update lokasi berkala:', message);
  try {
    await sb.from('vendors').update({
      location_error_message: message,
      location_error_at: new Date().toISOString(),
    }).eq('id', vendorId);
  } catch (e) { console.error('Gagal simpan error lokasi ke server:', e); }
}

setInterval(() => {
  if (mode !== 'pedagang' || !myVendorId) return;
  const v = vendors.find(v => v.id === myVendorId);
  if (!v || !v.active) return;
  if (myVendorPin === null) { reportLocationError(v.id, 'PIN belum terisi di sesi ini (belum ada aksi yang minta PIN sejak app dibuka)'); return; }
  if (!navigator.geolocation) { reportLocationError(v.id, 'Browser tidak mendukung geolocation'); return; }
  navigator.geolocation.getCurrentPosition(async (pos) => {
    const { latitude, longitude } = pos.coords;
    try {
      await sb.rpc('update_vendor_location', { p_vendor_id: v.id, p_pin: myVendorPin, p_lat: latitude, p_lng: longitude });
      v.lat = latitude; v.lng = longitude;
    } catch (e) {
      reportLocationError(v.id, 'RPC update_vendor_location gagal: ' + (e && e.message ? e.message : 'tidak diketahui'));
    }
  }, (err) => {
    reportLocationError(v.id, 'Izin/GPS gagal (kode ' + (err && err.code) + '): ' + (err && err.message ? err.message : 'tidak diketahui'));
  }, { timeout: 8000 });
}, 5 * 60 * 1000); // tiap 5 menit

// ---------- JEJAK RUTE PEDAGANG (opsional; hanya dengan izin pedagang; dikunci PIN) ----------
// Posisi dikirim ke RPC jd_log_vendor_point ±tiap 60 detik HANYA saat: pedagang sudah memberi izin, status "sedang jualan",
// layar app terbuka, dan PIN sudah terisi di sesi ini. Server memeriksa ulang semuanya (izin, aktif, PIN, batas 1 titik/20 dtk).
let jdTrackConsent = null;   // null = belum dicek di sesi ini, true/false = hasil dari server
let jdTrackBusy = false;
let jdTrackChecking = false;

function jdTrackStateHtml() {
  if (jdTrackConsent === true) return '<span class="pd-pill on">Aktif — posisi dicatat saat status "sedang jualan"</span>';
  if (jdTrackConsent === false) return '<span class="pd-pill">Tidak aktif</span>';
  return '<span class="pd-pill">Belum diatur</span>';
}
function jdTrackRefreshCard() {
  const el = document.getElementById('jd-track-state');
  if (el) el.innerHTML = jdTrackStateHtml();
  const wr = document.getElementById('jd-wake-row');
  if (wr) wr.innerHTML = jdWakeRowHtml();
  jdWakeSync();
}

async function jdTrackLoadConsent() {
  if (jdTrackChecking || !myVendorId || myVendorPin === null) return;
  jdTrackChecking = true;
  try {
    const { data, error } = await sb.rpc('jd_get_track_consent', { p_vendor_id: myVendorId, p_pin: myVendorPin });
    jdTrackConsent = error ? false : !!data; // gagal -> anggap tidak ada izin (aman)
    jdTrackRefreshCard();
  } catch (e) { jdTrackConsent = false; }
  finally { jdTrackChecking = false; }
}

window.__openTrackConsent = async function (vendorId) {
  let pin = myVendorPin;
  if (pin === null) {
    pin = prompt('Masukkan PIN akun Anda:');
    if (pin === null) return;
    pin = pin.trim();
  }
  const { data, error } = await sb.rpc('jd_get_track_consent', { p_vendor_id: vendorId, p_pin: pin });
  if (error) { showToast('PIN salah atau gagal memuat. Coba lagi.'); return; }
  myVendorPin = pin;
  jdTrackConsent = !!data;
  jdTrackRefreshCard();

  document.getElementById('jd-track-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'jd-track-overlay';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:230;display:flex;align-items:flex-end;justify-content:center;';
  const on = jdTrackConsent === true;
  overlay.innerHTML = `
    <div style="background:var(--surface);width:100%;max-width:480px;border-radius:20px 20px 0 0;padding:20px;max-height:85vh;overflow-y:auto;box-sizing:border-box;">
      <div style="font-family:'Poppins';font-weight:700;font-size:15px;margin-bottom:6px;">🧭 Catat Rute Jualan Saya</div>
      <div style="font-size:12px;color:var(--text-dim);line-height:1.6;margin-bottom:12px;">
        <b>Yang dicatat:</b> posisi GPS Anda sekitar tiap 1 menit, <b>hanya saat status "sedang jualan"</b> dan app terbuka. Tidak dicatat saat Anda tidak jualan.<br><br>
        <b>Untuk apa:</b> mengenali jalur dan jam Anda biasa lewat (dalam kotak area ±100 m), supaya fitur rute dan perkiraan jam lewat di JajanDekat makin baik. Pembeli tidak bisa melihat garis jejak Anda.<br><br>
        <b>Disimpan:</b> titik mentah 30 hari, setelah itu hanya rekap per kotak area, hari, dan jam.<br><br>
        <b>Anda yang menentukan:</b> izin bisa dicabut kapan saja. Mencabut izin <b>menghapus semua jejak dan rekap</b> Anda.
      </div>
      <div style="font-size:12px;margin-bottom:12px;">Status sekarang: ${on ? '✅ <b>Aktif</b>' : '⚪ <b>Tidak aktif</b>'}</div>
      <div style="display:flex;gap:10px;">
        <button onclick="document.getElementById('jd-track-overlay').remove()" style="flex:1;padding:11px;border-radius:10px;border:1px solid var(--stroke);background:transparent;color:var(--text-dim);font-weight:600;">Tutup</button>
        <button onclick="window.__setTrackConsent('${vendorId}', ${on ? 'false' : 'true'})" style="flex:2;padding:11px;border-radius:10px;border:none;background:${on ? '#B91C1C' : 'var(--brand)'};color:#fff;font-weight:700;">${on ? 'Matikan & hapus jejak' : 'Saya setuju, aktifkan'}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
};

window.__setTrackConsent = async function (vendorId, on) {
  if (jdTrackBusy) return;
  jdTrackBusy = true;
  try {
    const { error } = await sb.rpc('jd_set_track_consent', { p_vendor_id: vendorId, p_pin: myVendorPin || '', p_on: on });
    if (error) throw error;
    jdTrackConsent = on;
    document.getElementById('jd-track-overlay')?.remove();
    jdTrackRefreshCard();
    showToast(on ? 'Jejak rute diaktifkan.' : 'Jejak rute dimatikan dan semua jejak dihapus.');
  } catch (e) {
    console.error('Izin jejak rute gagal disimpan:', e);
    showToast('Gagal menyimpan pilihan. Coba lagi.');
  } finally { jdTrackBusy = false; }
};

setInterval(() => {
  if (mode !== 'pedagang' || !myVendorId || myVendorPin === null) return;
  if (jdTrackConsent === null) { jdTrackLoadConsent(); return; }
  if (jdTrackConsent !== true) return;
  if (document.visibilityState !== 'visible' || !navigator.geolocation) return;
  const v = vendors.find(x => x.id === myVendorId);
  if (!v || !v.active) return;
  navigator.geolocation.getCurrentPosition((pos) => {
    const c = pos.coords;
    if (c.accuracy != null && c.accuracy > 100) return; // GPS terlalu kasar, buang
    sb.rpc('jd_log_vendor_point', {
      p_vendor_id: v.id, p_pin: myVendorPin, p_lat: c.latitude, p_lng: c.longitude, p_acc: c.accuracy != null ? c.accuracy : null,
    }).then(({ error }) => { if (error) console.warn('Jejak rute gagal:', error.message); });
  }, () => {}, { enableHighAccuracy: false, maximumAge: 30000, timeout: 8000 });
}, 60 * 1000);

// ---------- JAGA LAYAR TETAP MENYALA (opsional, agar jejak rute rapat) ----------
// Browser menghentikan GPS saat layar mati / app di latar belakang. Wake Lock menahan layar tetap menyala selama
// pedagang sedang jualan, sudah mengizinkan jejak rute, dan memilih opsi ini. Dilepas otomatis kalau salah satu syarat hilang.
const JD_WAKE_PREF_KEY = 'jd_wakelock_on';
let jdWakeLock = null;
let jdWakeBusy = false;

function jdWakeSupported() { return 'wakeLock' in navigator; }
function jdWakePref() { try { return localStorage.getItem(JD_WAKE_PREF_KEY) === '1'; } catch (e) { return false; } }

function jdWakeRowHtml() {
  if (jdTrackConsent !== true) return '';
  if (!jdWakeSupported()) {
    return '<div style="font-size:11px;color:var(--text-faint);margin-bottom:10px;">Browser/HP ini tidak mendukung opsi "jaga layar tetap menyala".</div>';
  }
  return `<label style="display:flex;gap:8px;align-items:flex-start;font-size:12px;margin-bottom:10px;cursor:pointer;">
    <input type="checkbox" ${jdWakePref() ? 'checked' : ''} onchange="window.__toggleWakeLock(this.checked)" style="width:16px;height:16px;flex-shrink:0;margin-top:1px;" />
    <span><b>Jaga layar tetap menyala saat jualan</b><br><span style="font-size:11px;color:var(--text-faint);line-height:1.5;">Jejak jadi lebih rapat, tapi baterai lebih boros. Cocok kalau HP dipasang di gerobak atau sedang dicas.</span></span>
  </label>`;
}

async function jdWakeSync() {
  if (!jdWakeSupported() || jdWakeBusy) return;
  const v = myVendorId ? vendors.find(x => x.id === myVendorId) : null;
  const want = jdWakePref() && jdTrackConsent === true && mode === 'pedagang' && !!v && !!v.active && document.visibilityState === 'visible';
  jdWakeBusy = true;
  try {
    if (want && !jdWakeLock) {
      jdWakeLock = await navigator.wakeLock.request('screen');
      jdWakeLock.addEventListener('release', () => { jdWakeLock = null; });
    } else if (!want && jdWakeLock) {
      await jdWakeLock.release();
      jdWakeLock = null;
    }
  } catch (e) {
    jdWakeLock = null; // ditolak (mis. mode hemat daya) -> coba lagi di putaran berikutnya
  } finally { jdWakeBusy = false; }
}

window.__toggleWakeLock = function (on) {
  try { localStorage.setItem(JD_WAKE_PREF_KEY, on ? '1' : '0'); } catch (e) {}
  jdWakeSync();
  showToast(on ? 'Layar akan tetap menyala selama Anda jualan.' : 'Layar kembali normal.');
};

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') jdWakeSync(); });
setInterval(jdWakeSync, 15 * 1000);

// ---------- PENGINGAT "MASIH JUALAN?" (tiap 1 jam, selama app tetap terbuka) ----------
setInterval(async () => {
  if (mode !== 'pedagang' || !myVendorId) return;
  const v = vendors.find(v => v.id === myVendorId);
  if (!v || !v.active) return;
  const masihJualan = confirm(`Masih jualan di sini, "${v.name}"?\n\nTekan OK kalau masih, Batal kalau sudah selesai (biar pembeli tidak salah datang).`);
  if (!masihJualan) {
    try {
      await setVendorStatus(v.id, false);
      // Foto asli terakhir tetap disimpan sebagai default, tidak dihapus di sini.
      v.active = false; v.active_until = null;
      renderPedagang();
      showToast('Status diubah jadi Selesai Jualan. Sampai jumpa lagi! 👋');
    } catch (e) { console.error(e); }
  }
}, 60 * 60 * 1000); // tiap 1 jam

// ---------- PENGINGAT "SAATNYA BUKA LAPAK" (cek tiap menit, sesuai jam pilihan pedagang) ----------
setInterval(() => {
  if (mode !== 'pedagang' || !myVendorId) return;
  const v = vendors.find(v => v.id === myVendorId);
  if (!v || v.active || !v.reminder_time) return;

  const now = new Date();
  const nowHHMM = now.toTimeString().slice(0, 5); // "HH:MM"
  const reminderHHMM = v.reminder_time.slice(0, 5);
  if (nowHHMM !== reminderHHMM) return;

  const todayKey = `jd_reminder_shown_${v.id}_${now.toISOString().slice(0, 10)}`;
  if (localStorage.getItem(todayKey)) return;
  localStorage.setItem(todayKey, '1');

  playSound('bel-mangkuk');
  showToast(`🔔 Sudah jam ${reminderHHMM} — saatnya buka lapak, ${v.name}!`);
  if ('Notification' in window && Notification.permission === 'granted') {
    try { new Notification('JajanDekat', { body: `Sudah jam ${reminderHHMM} — saatnya buka lapak, ${v.name}! 🔔`, icon: 'icons/lainnya.png' }); } catch (e) {}
  }
}, 60 * 1000); // tiap 1 menit

// Widget instal: maskot mengintip dari tepi kanan (bergantian cowok & cewek),
// maskot jempol muncul setelah instal berhasil. Hanya tampil kalau app bisa dipasang.
let deferredInstallPrompt = null;
const isStandaloneApp = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIOSDevice = /iphone|ipad|ipod/i.test(navigator.userAgent);
const INSTALL_DISMISS_KEY = 'jd_install_widget_dismissed_at';
const INSTALL_HIDE_MS = 24 * 60 * 60 * 1000; // setelah ditutup, muncul lagi 24 jam kemudian
const INSTALL_MASCOTS = ['icons/install-wave.webp', 'icons/install-girl.webp'];
const INSTALL_MASCOT_THUMB = 'icons/install-thumb.webp';

function installWidgetRecentlyDismissed() {
  try {
    const t = parseInt(localStorage.getItem(INSTALL_DISMISS_KEY) || '0', 10);
    return t && (Date.now() - t) < INSTALL_HIDE_MS;
  } catch (e) { return false; }
}

function showInstallSuccess() {
  const wrap = document.getElementById('install-widget');
  if (!wrap || wrap.dataset.done) return;
  wrap.dataset.done = '1';
  const slide = wrap.querySelector('.jd-iw-slide');
  const img = wrap.querySelector('.jd-iw-img');
  const bubble = wrap.querySelector('.jd-iw-bubble');
  wrap.classList.add('done');
  slide.style.animation = 'none';
  slide.style.transform = 'translateX(0)';
  img.src = INSTALL_MASCOT_THUMB;
  bubble.textContent = 'Mantap! Sudah terpasang';
  setTimeout(() => { wrap.remove(); }, 3400);
}

function mountInstallWidget() {
  if (isStandaloneApp || installWidgetRecentlyDismissed()) return null;
  if (document.getElementById('install-widget')) return document.getElementById('install-widget');

  if (!document.getElementById('install-widget-style')) {
    const st = document.createElement('style');
    st.id = 'install-widget-style';
    st.textContent = `
      #install-widget { position:fixed; top:54%; right:max(0px, calc((100vw - 440px) / 2)); width:160px;
        overflow:hidden; z-index:85; pointer-events:none; padding-top:6px; }
      #install-widget .jd-iw-slide { position:relative; display:flex; flex-direction:column; align-items:flex-end;
        pointer-events:auto; cursor:pointer; -webkit-tap-highlight-color:transparent;
        animation: jdIwPeek 7s ease-in-out infinite; transform:translateX(112%); }
      #install-widget .jd-iw-img { display:block; height:116px; width:auto; margin-right:8px;
        filter:drop-shadow(0 6px 8px rgba(0,0,0,.28)); animation: jdIwBob 2.4s ease-in-out infinite; }
      #install-widget .jd-iw-bubble { position:relative; margin:0 6px 8px 0; background:#fff; color:var(--brand);
        border:2px solid var(--brand); border-radius:14px; padding:6px 11px; font:800 12.5px/1.2 'Inter',sans-serif;
        white-space:nowrap; box-shadow:0 4px 10px rgba(0,0,0,.18); animation: jdIwPop 2s ease-in-out infinite; }
      #install-widget .jd-iw-bubble:after { content:""; position:absolute; right:30px; bottom:-8px; width:12px; height:12px;
        background:#fff; border-right:2px solid var(--brand); border-bottom:2px solid var(--brand); transform:rotate(45deg); }
      #install-widget .jd-iw-x { position:absolute; top:-2px; left:8px; width:22px; height:22px; border:none; border-radius:50%;
        background:rgba(40,40,40,.78); color:#fff; font-size:12px; line-height:22px; padding:0; cursor:pointer; }
      #install-widget.done .jd-iw-img { height:128px; }
      #install-widget.done .jd-iw-bubble { color:#1B8A3A; border-color:#1B8A3A; animation:none; }
      #install-widget.done .jd-iw-bubble:after { border-color:#1B8A3A; }
      #install-widget.done .jd-iw-x { display:none; }
      @keyframes jdIwPeek { 0%,10% { transform:translateX(112%); } 22%,74% { transform:translateX(0); } 86%,100% { transform:translateX(112%); } }
      @keyframes jdIwBob { 0%,100% { transform:translateY(0); } 50% { transform:translateY(-5px); } }
      @keyframes jdIwPop { 0%,100% { transform:scale(1); } 50% { transform:scale(1.07); } }
      @media (prefers-reduced-motion: reduce) {
        #install-widget .jd-iw-slide { animation:none; transform:translateX(0); }
        #install-widget .jd-iw-img, #install-widget .jd-iw-bubble { animation:none; }
      }
    `;
    document.head.appendChild(st);
  }

  let idx = 0;
  try { idx = parseInt(localStorage.getItem('jd_install_mascot_idx') || '0', 10) || 0; } catch (e) {}

  const wrap = document.createElement('div');
  wrap.id = 'install-widget';
  wrap.innerHTML = `
    <div class="jd-iw-slide" role="button" tabindex="0" aria-label="Instal aplikasi JajanDekat">
      <div class="jd-iw-bubble">Instal yuk!</div>
      <img class="jd-iw-img" alt="Maskot JajanDekat" src="${INSTALL_MASCOTS[idx % INSTALL_MASCOTS.length]}">
      <button class="jd-iw-x" type="button" aria-label="Tutup">✕</button>
    </div>
  `;
  const slide = wrap.querySelector('.jd-iw-slide');
  const img = wrap.querySelector('.jd-iw-img');

  slide.addEventListener('animationiteration', (e) => {
    if (e.animationName !== 'jdIwPeek') return;
    idx++;
    try { localStorage.setItem('jd_install_mascot_idx', String(idx)); } catch (err) {}
    img.src = INSTALL_MASCOTS[idx % INSTALL_MASCOTS.length];
  });

  const doInstall = async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice && choice.outcome === 'accepted') showInstallSuccess();
    } else if (isIOSDevice) {
      alert('Ketuk tombol Bagikan di Safari, lalu pilih "Tambahkan ke Layar Utama".');
    }
  };
  slide.addEventListener('click', doInstall);
  slide.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); doInstall(); } });
  wrap.querySelector('.jd-iw-x').addEventListener('click', (ev) => {
    ev.stopPropagation();
    try { localStorage.setItem(INSTALL_DISMISS_KEY, String(Date.now())); } catch (err) {}
    wrap.remove();
  });

  document.body.appendChild(wrap);
  return wrap;
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  mountInstallWidget();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  showInstallSuccess();
});

if (isIOSDevice) mountInstallWidget();

init();
