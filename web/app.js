"use strict";

function waitForApi() {
  return new Promise((resolve) => {
    if (window.nexusHost && window.nexusHost.api) return resolve(window.nexusHost.api);
    window.addEventListener("nexusHostready", () => resolve(window.nexusHost.api), { once: true });
  });
}

const $ = (id) => document.getElementById(id);
const state = {
  api: null, config: {}, accounts: { accounts: [], selected: null }, versions: [],
  currentView: "home", editingVersionId: null, editingAccountId: null,
};

function toast(title, body, kind = "info", ttl = 4200) {
  const stack = $("toastStack");
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = `<div class="toast-title">${escapeHtml(title)}</div><div>${escapeHtml(body || "")}</div>`;
  stack.appendChild(el);
  setTimeout(() => el.remove(), ttl);
}
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
function fmtSize(bytes) {
  if (!bytes) return "0 Б";
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " МБ";
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " КБ";
  return bytes + " Б";
}

/* Иконки из набора в index.html (вместо эмодзи) */
function icon(name) {
  return `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

/* ---------------- Лица аккаунтов (из их скинов) ---------------- */
const _skinCache = new Map();   // accountId -> {data_url, has_custom}
const _faceCache = new Map();   // skin data_url -> face data_url

async function getAccountSkin(accountId, force = false) {
  if (!force && _skinCache.has(accountId)) return _skinCache.get(accountId);
  try {
    const res = await state.api.get_account_skin(accountId);
    if (res && res.ok) {
      _skinCache.set(accountId, res);
      return res;
    }
  } catch (e) { /* без скина просто покажем инициалы */ }
  return null;
}

/* Вырезает лицо (8×8 + слой шапки) из текстуры скина — так же, как это
   делает сама игра в списке игроков. */
function faceFromSkin(skinDataUrl) {
  if (_faceCache.has(skinDataUrl)) return Promise.resolve(_faceCache.get(skinDataUrl));
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = 8; c.height = 8;
      const ctx = c.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8);
      ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8);
      const url = c.toDataURL("image/png");
      _faceCache.set(skinDataUrl, url);
      resolve(url);
    };
    img.onerror = () => resolve(null);
    img.src = skinDataUrl;
  });
}

async function setAccountFace(el, account) {
  if (!el) return;
  el.dataset.faceFor = account ? account.id : "";
  if (!account) { el.style.backgroundImage = ""; el.classList.remove("has-face"); return; }
  const skin = await getAccountSkin(account.id);
  if (!skin) return;
  const face = await faceFromSkin(skin.data_url);
  if (el.dataset.faceFor !== account.id) return; // аккаунт успели сменить, пока грузили
  if (face) {
    el.style.backgroundImage = `url('${face}')`;
    el.classList.add("has-face");
  }
}

function attachAccountFaces(container) {
  container.querySelectorAll("[data-face]").forEach((el) => {
    const acc = state.accounts.accounts.find((a) => a.id === el.dataset.face);
    setAccountFace(el, acc);
  });
}

/* Общая confirm-модалка вместо window.confirm — чтобы стиль был единым */
function askConfirm(title, text, action="Да, удалить") {
  $("confirmYes").textContent=action;
  return new Promise((resolve) => {
    $("confirmTitle").textContent = title;
    $("confirmText").textContent = text;
    $("confirmModal").classList.remove("hidden");
    const onYes = () => { cleanup(); resolve(true); };
    const onNo = () => { cleanup(); resolve(false); };
    function cleanup() {
      $("confirmModal").classList.add("hidden");
      $("confirmYes").removeEventListener("click", onYes);
      $("confirmNo").removeEventListener("click", onNo);
    }
    $("confirmYes").addEventListener("click", onYes);
    $("confirmNo").addEventListener("click", onNo);
  });
}

async function init() {
  state.api = await waitForApi();
  const boot = await state.api.bootstrap();
  state.config = boot.config;
  setupProfileTools(boot.memory);
  state.accounts = boot.accounts;
  state.versions = boot.versions;
  $("appVersion").textContent = boot.app_version;
  bindLauncherUpdates(boot);

  const bootReady=checkLauncher();
  $("runChecks").onclick=()=>checkLauncher(true);
  $("fastLaunchChk").checked=state.config.fast_launch!==false;
  $("fastLaunchChk").onchange=()=>persistPreferences({fast_launch:$("fastLaunchChk").checked});
  applyPreferences();
  bindNav();
  bindHome();bindPacks();bindBundles();
  bindVersions();
  bindAccounts();
  bindContentManagers();
  bindQuickAdd();
  bindSkins(); setupGui(); bindSpeedLimits(); setupStudio();
  bindSettings();
  bindLogs();
  bindCrashModal();
  bindJavaPicker();
  bindNewVersionsModal();
  bindContentInfoModal();
  bindBrowseModal();
  bindImageViewer();
  bindWipeAllData();

  renderHome();
  renderVersionsList();
  renderAccountsList();
  refreshContentVersionSelects();

  window.onNexusEvent = handleNexusEvent;
  setupConvenience();
  (await bootReady)();
  setupSmoothness();
  setupTour(boot.preview_tour,boot.open_bundle);
  if(boot.open_bundle) {switchView("bundles");openBundleFile(true)}
  loadLatestVersionStrip();
  loadVersionStats();
}

// Заставка ждёт сигнала, что интерфейс готов (или причину, почему нет)
/* закрашенная часть ползунков */
function syncRangeFill(el) {
  const min = Number(el.min || 0), max = Number(el.max || 100);
  el.style.setProperty("--fill", ((Number(el.value) - min) / (max - min || 1) * 100) + "%");
}
document.addEventListener("input", (e) => { if (e.target.matches && e.target.matches('input[type="range"]')) syncRangeFill(e.target); });
function syncAllRanges() { document.querySelectorAll('input[type="range"]').forEach(syncRangeFill); }

init().then(() => { syncAllRanges(); setTimeout(syncAllRanges, 500); }).then(
  () => { try { window.nexusHost.api.ui_ready(); } catch (e) {} },
  (err) => { try { window.nexusHost.api.ui_failed(String(err && err.stack || err)); } catch (e) {} },
);

/* ============================================================ Навигация */
// Всё, что лежит в папке версии, собрано под одним пунктом «Контент»
const CONTENT_VIEWS = ["quickadd", "mods", "resourcepacks", "worlds", "shaders", "datapacks", "screenshots"];

function bindNav() {
  $("queueVersions").onclick = () => switchView("versions");
  $("queueCreate").onclick = () => $("homeCreateVersionBtn").click();
  $("homeChoose").onclick = openVersionPicker;
  $("versionSearch").oninput = filterVersions;
  $("libraryFilter").onchange = filterVersions;
  $("libraryOrder").onchange = renderVersionsList;
  if (window.nexusNative) {
    $("openBackups").classList.remove("hidden");
    $("openBackups").onclick = () => state.api.open_backups();
  }
  document.addEventListener("keydown", e => {
    if ($("finder").open || !e.ctrlKey || e.altKey || document.querySelector(".modal-backdrop:not(.hidden)")) return;
    if (e.code === "KeyK") {
      e.preventDefault(); switchView("versions"); $("versionSearch").focus(); $("versionSearch").select();
    } else if (e.code === "KeyJ") {
      e.preventDefault(); switchView("downloads");
    }
  });
  $("homeProgressWrap").onclick = () => switchView(launchProgress ? "logs" : "downloads");
  $("homeProgressWrap").onkeydown = e => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.currentTarget.click(); }
  };
  $("screenshotsVersionSelect").addEventListener("change", loadScreenshots);
  $("screenshotsFolderBtn").addEventListener("click", () => state.api.open_screenshots_folder($("screenshotsVersionSelect").value));
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('[data-nav-group="content"]').forEach((btn) => {
    btn.addEventListener("click", () => switchView(state.lastContentView || "quickadd"));
  });
}
function switchView(view) {
  if(view==="skins") view="accounts";
  if(state.currentView==="store"&&view!=="store")stopStoreFetch();
  state.currentView = view;
  if(view!=="home")$("guiBack").classList.add("hidden");
  rememberView(view);
  const isContent = CONTENT_VIEWS.includes(view);
  if (isContent) state.lastContentView = view;
  document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  document.querySelectorAll('[data-nav-group="content"]').forEach((b) => b.classList.toggle("active", isContent));
  $("contentSubnav").classList.toggle("hidden", !isContent);
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
  if(view==="settings")refreshMemory();
  if(view==="servers") syncRealmProfiles();
  if(view==="bundles") refreshBundles();
  if (view === "logs") renderLogsFromCache();
  if (view === "screenshots") { refreshScreenshotVersions(); loadScreenshots(); }
  if (view === "accounts") renderAccountDetails();
  else if (_skinViewer) _skinViewer.renderPaused = true;  // не грузим видеокарту, пока раздел скрыт
  // Список версий в контент-разделах мог устареть (версия создана/удалена
  // после открытия программы) — обновляем при каждом заходе в раздел.
  if (view === "datapacks") {
    refreshContentVersionSelects();
    loadDatapackWorlds();
  } else if (CONTENT_CONFIGS[view] && !(view==="mods"&&$("tourDialog").open)) {
    refreshContentVersionSelects();
    loadContentList(view);
  }
}

function refreshScreenshotVersions() {
  const sel = $("screenshotsVersionSelect"), prev = sel.value;
  sel.innerHTML = state.versions.map(v => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.name)}</option>`).join("") || '<option value="">Нет версий</option>';
  sel.value = state.versions.some(v => v.id === prev) ? prev : (state.config.selected_version_id || (state.versions[0] && state.versions[0].id) || "");
}
async function loadScreenshots() {
  const id = $("screenshotsVersionSelect").value, grid = $("screenshotsGrid");
  if (!id) { grid.innerHTML = '<div class="muted">Сначала создайте версию</div>'; return; }
  const res = await state.api.list_screenshots(id);
  if(id!==$("screenshotsVersionSelect").value)return;
  if(!res?.ok){grid.textContent=res?.error||"Ошибка чтения скриншотов";return;}
  const items = res && res.ok ? res.items : [];
  grid.innerHTML = items.length ? items.map((x,i) => `<article class="screenshot-card"><img loading="lazy" data-index="${i}" alt="${escapeHtml(x.name)}"><div class="screenshot-actions"><span title="${escapeHtml(x.name)}">${escapeHtml(x.name)}</span><button class="btn btn-ghost ss-copy">Копировать</button><button class="btn btn-ghost ss-save">Сохранить</button><button class="btn btn-ghost danger ss-delete">Удалить</button></div></article>`).join("") : '<div class="muted">Снимков пока нет. Нажмите F2 в Minecraft, чтобы сделать скриншот.</div>';
  const getData = (i, thumb=false) => state.api.get_screenshot_data(id, items[i].name, thumb);
  const observer = new IntersectionObserver(entries => entries.forEach(async e => { if (!e.isIntersecting) return; observer.unobserve(e.target); const i=Number(e.target.dataset.index); const r=await getData(i,true); if(r.ok) e.target.src=r.data_url; }));
  grid.querySelectorAll(".screenshot-card").forEach((card, i) => {
    observer.observe(card.querySelector("img"));
    card.querySelector("img").onclick = async () => { const r=await getData(i); if(r.ok){ $("imageViewerImg").src=r.data_url; $("imageViewerCaption").textContent=items[i].name; $("imageViewer").classList.remove("hidden"); } };
    card.querySelector(".ss-copy").onclick = async () => { const r=await getData(i); if(r.ok) { const blob=await (await fetch(r.data_url)).blob(); await navigator.clipboard.write([new ClipboardItem({[blob.type]:blob})]); } };
    card.querySelector(".ss-save").onclick = async () => { const r=await state.api.save_screenshot_as(id, items[i].name); if(r && r.error) alert(r.error); };
    card.querySelector(".ss-delete").onclick = async () => { if (await askConfirm("Удалить скриншот?", items[i].name)) { await state.api.delete_screenshot(id, items[i].name); loadScreenshots(); } };
  });
}

/* ============================================================ Настройки внешнего вида */
function applyTheme() {
  const theme = state.config.theme || "dark";
  const mode = theme === "system"
    ? (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : (theme === "light" ? "light" : "dark");
  document.documentElement.setAttribute("data-mode", mode);
  if(state.config.wall_mode==="theme")refreshWallpaper();
  document.documentElement.setAttribute("data-theme", mode === "dark" ? "violet" : "light-violet");
}
function setAccentColor(color) {
  if (!/^#[0-9a-f]{6}$/i.test(String(color || ""))) return;
  const root = document.documentElement;
  const [r, g, b] = color.slice(1).match(/../g).map(x => parseInt(x, 16));
  const luminance = [r, g, b].reduce((sum, c, i) => sum + [0.2126, 0.7152, 0.0722][i] *
    (c <= 10 ? c / 3294.6 : ((c / 255 + 0.055) / 1.055) ** 2.4), 0);
  root.style.setProperty("--on-accent", luminance > 0.179 ? "#080912" : "#ffffff");
  root.style.setProperty("--accent", color);
  root.style.setProperty("--accent-hover", `color-mix(in srgb, ${color} 84%, #000)`);
  root.style.setProperty("--accent-edge", `color-mix(in srgb, ${color} 68%, #000)`);
  root.style.setProperty("--accent-text", `color-mix(in srgb, ${color} 64%, var(--ink))`);
  root.style.setProperty("--accent-soft", `color-mix(in srgb, ${color} 14%, transparent)`);
}
if (window.matchMedia) {
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  const updateSystemTheme = () => { if (state.config && state.config.theme === "system") applyTheme(); };
  if (systemTheme.addEventListener) systemTheme.addEventListener("change", updateSystemTheme);
  else if (systemTheme.addListener) systemTheme.addListener(updateSystemTheme);
}
function setRadius(px) {
  const r = Number(px);
  document.documentElement.style.setProperty("--radius-lg", r + "px");
  document.documentElement.style.setProperty("--radius-md", Math.max(r - 4, 0) + "px");
  document.documentElement.style.setProperty("--radius-sm", Math.max(r - 8, 0) + "px");
}
function applyPreferences() {
  document.documentElement.setAttribute("data-density", state.config.density || "comfortable");
  document.documentElement.setAttribute("data-anim", state.config.animations === false ? "off" : "on");
  setRadius(state.config.radius ?? 10);
  applyTheme();
  setAccentColor(state.config.accent_color || "#FF8A3D");
  document.documentElement.classList.toggle("gradient-background", !!state.config.gradient_bg);
  refreshWallpaper(true);
}

/* ============================================================ Главный экран */
function bindHome() {
  $("versionPickerBtn").addEventListener("click", openVersionPicker);
  $("accountPickerBtn").addEventListener("click", openAccountPicker);
  $("versionPickerClose").addEventListener("click", () => $("versionPickerModal").classList.add("hidden"));
  $("accountPickerClose").addEventListener("click", () => $("accountPickerModal").classList.add("hidden"));
  $("updateClientChk").addEventListener("change", (e) => {
    state.config.update_client = e.target.checked;
    $("checkUpdateSettingsChk").checked = e.target.checked;
    state.api.set_config({ update_client: e.target.checked });
  });
  $("gameListBtn").onclick=showSessions;
  $("closeSessions").onclick=()=>$("gameSessions").close();
  $("anotherGame").onclick=()=>{
    const id=$("sessionProfile").value;
    if(!id||runningGames.has(id)||!state.accounts.selected)return;
    $("gameSessions").close();
    beginLaunch(id,state.accounts.selected,null);
  };
  $("playBtn").addEventListener("click", onPlayClick);

  $("homeEditVersionBtn").addEventListener("click", () => {
    if (state.config.selected_version_id) openVersionDetails(state.config.selected_version_id);
  });
  $("homeModsBtn").addEventListener("click", () => openPackSection("mods"));
  $("homeOpenFolderBtn").addEventListener("click", () => {
    if (state.config.selected_version_id) state.api.open_version_folder(state.config.selected_version_id);
  });
  $("homeCreateVersionBtn").addEventListener("click", () => {
    switchView("versions");
    openVersionModal(null);
  });
}

/* Короткая подпись версии: «Minecraft 1.20.1» или «1.20.1 + Fabric» */
function versionShortLabel(v) {
  if (!v) return "";
  return v.loader && v.loader !== "vanilla"
    ? `${v.mc_version} + ${LOADER_LABELS[v.loader] || v.loader}`
    : `Minecraft ${v.mc_version}`;
}

function renderHome() {
  paintInstallDock();
  const version = state.versions.find((v) => v.id === state.config.selected_version_id);
  const account = state.accounts.accounts.find((a) => a.id === state.accounts.selected);

  // ---- панель запуска (низ окна) ----
  $("versionPickerLabel").textContent = version ? version.name : "Версия не выбрана";
  $("versionPickerSub").textContent = version ? versionShortLabel(version) : "Нажмите, чтобы выбрать";
  const warnIcon = $("versionWarnIcon");
  const issues = version ? (version.issues || []) : [];
  let warnText = "";
  if (version && version.status === "error") warnText = "Ошибка установки: " + issues.join("; ");
  else if (version && version.status === "installing") warnText = "Версия ещё устанавливается";
  else if (issues.length) warnText = issues.join("; ");
  warnIcon.classList.toggle("hidden", !warnText);
  warnIcon.title = warnText;

  $("accountPickerLabel").textContent = account ? account.username : "Аккаунт не выбран";
  $("accountPickerSub").textContent = account ? account.type==="ely" ? elyLabel(account) : (account.skin_path ? "офлайн, свой скин" : "офлайн-аккаунт") : "Нажмите, чтобы выбрать";
  setAccountFace($("dockAccountFace"), account);
  showShelf(version);

  const ready = version && version.status === "ready" && account;
  if (!_launching) {
    const current=runningGames.get(version?.id);
    $("playBtn").classList.toggle("is-running",!!current);
    $("playBtn").textContent=current?"Управлять":"Играть";
    $("playBtn").disabled = !ready&&!current;
    $("playStatus").textContent = current?(current.ready?"Игра запущена":"Запускается Minecraft…"):!version ? "Выберите версию" : !account ? "Выберите аккаунт" :
      version.status === "installing" ? "Версия устанавливается…" :
      version.status === "error" ? "У версии есть ошибка установки — откройте её настройки" : "Всё готово";
  }

  // ---- главный экран ----
  $("homeVersionTitle").textContent = version ? version.name : (state.versions.length ? "Выберите версию" : "Пока нет версий");
  const lead = $("homeVersionLead");
  if (lead) {
    lead.textContent = !version ? (state.versions.length ? "Выберите установленную сборку." : "Создайте первую сборку и добавьте аккаунт.")
      : version.status === "installing" ? "Ход установки можно посмотреть в загрузках."
      : version.status === "error" ? "Установка прервана. Откройте раздел «Версии», чтобы продолжить."
      : !account ? "Выберите аккаунт на нижней панели." : "Можно начинать игру";
  }
  $("homeChoose").classList.toggle("hidden", !!version || !state.versions.length);
  $("homeActions").classList.toggle("hidden", !version);
  $("homeCreateVersionBtn").classList.toggle("hidden", !!state.versions.length);
  const meta = [];
  if (version) {
    meta.push(`<span class="tag">Minecraft ${escapeHtml(version.mc_version)}</span>`);
    if (version.loader && version.loader !== "vanilla") {
      const icon = LOADER_ICON_FILES[version.loader];
      meta.push(`<span class="tag">${icon ? `<span class="tag-icon" style="background-image:url('${icon}')"></span>` : ""}${escapeHtml(LOADER_LABELS[version.loader] || version.loader)}${version.loader_version ? " " + escapeHtml(version.loader_version) : ""}</span>`);
    }
    if (version.java_major) meta.push(`<span class="tag">Java ${escapeHtml(version.java_major)}</span>`);
    meta.push(`<span class="tag">${escapeHtml(version.ram_mb)} МБ памяти</span>`);
    statsTags(version.id).slice(0, 2).forEach((t) => meta.push(`<span class="tag">${escapeHtml(t)}</span>`));
    if (warnText) meta.push(`<span class="tag tag-warn" title="${escapeHtml(warnText)}">Есть проблема — наведите</span>`);
  }
  $("homeVersionMeta").innerHTML = meta.join("");

  updateHomeBanner(version ? version.mc_version : null);
}

/* ---------------- Баннеры версий (minecraft.wiki) ---------------- */
const _bannerCache = new Map(); // mc_version -> {url, exact} | null (в процессе загрузки)

async function getVersionBanner(mcVersion) {
  if (!mcVersion) return null;
  if (_bannerCache.has(mcVersion)) return _bannerCache.get(mcVersion);
  try {
    const res = await state.api.get_version_banner(mcVersion);
    const result = res.ok ? { url: res.url, exact: res.exact } : null;
    _bannerCache.set(mcVersion, result);
    return result;
  } catch (e) {
    return null;
  }
}

let _homeBannerRequestId = 0;
async function updateHomeBanner(mcVersion) {
  const requestId = ++_homeBannerRequestId;
  const thumb = $("dockVersionThumb");
  if (!thumb) return;
  if (!mcVersion) { thumb.style.backgroundImage = ""; return; }
  const banner = await getVersionBanner(mcVersion);
  if (requestId !== _homeBannerRequestId) return; // выбор версии уже сменился, пока грузили
  thumb.style.backgroundImage = banner && banner.url ? `url('${banner.url}')` : "";
}

async function loadLatestVersionStrip() {
  const idEl = $("latestVersionId");
  if (!idEl) return;
  try {
    const res = await state.api.get_latest_version_id();
    if (!res.ok) return;
    idEl.textContent = res.id;
    const banner = await getVersionBanner(res.id);
    $("latestVersionThumb").style.backgroundImage = banner && banner.url ? `url('${banner.url}')` : "";
  } catch (e) { /* необязательный элемент — тихо пропускаем при сбое сети */ }
}

/* ---------------- Вес версии, дата создания, последняя игра ---------------- */
let _versionStats = {};
async function loadVersionStats() {
  try {
    const res = await state.api.get_version_stats();
    if (res && res.ok) { _versionStats = res.stats || {}; renderVersionsList(); renderHome(); }
  } catch (e) { /* необязательные данные */ }
}
function statsTags(id) {
  const st = _versionStats[id];
  if (!st) return [];
  const out = [];
  if (st.size) out.push(fmtSize(st.size));
  out.push(st.last_played ? `Играли ${humanTimeAgo(st.last_played)}` : "Ещё не запускали");
  if (st.created) out.push(`Создана ${humanTimeAgo(st.created)}`);
  return out;
}

/* Относительное время "N часов/дней назад" по ISO-дате */
function humanTimeAgo(isoString) {
  try {
    const then = typeof isoString === "number" ? (isoString < 1e12 ? isoString * 1000 : isoString) : new Date(isoString).getTime();
    if (!isFinite(then)) return "";
    const now = Date.now();
    const diffSec = Math.max(0, Math.floor((now - then) / 1000));
    if (diffSec < 60) return "только что";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} мин. назад`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours} ч. назад`;
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays < 30) return `${diffDays} дн. назад`;
    const diffMonths = Math.floor(diffDays / 30);
    if (diffMonths < 12) return `${diffMonths} мес. назад`;
    return `${Math.floor(diffMonths / 12)} г. назад`;
  } catch (e) {
    return "";
  }
}

/* Общая функция: находит все .row-banner-thumb[data-mc] внутри контейнера и
   асинхронно подгружает для них баннер (с кэшем) — используется и в
   пикере версий, и в списке "Версии". */
async function attachBannerThumbs(container) {
  const thumbs = [...container.querySelectorAll(".row-banner-thumb[data-mc]")];
  await Promise.all(thumbs.map(async (el) => {
    const banner = await getVersionBanner(el.dataset.mc);
    if (banner && banner.url) {
      el.style.backgroundImage = `url('${banner.url}')`;
      if (!banner.exact) {
        el.classList.add("approx-banner");
        el.title = "Точного баннера для этой версии нет — показан баннер ближайшей версии";
      }
    }
  }));
}

function openVersionPicker() {
  const list = $("versionPickerList");
  if (!state.versions.length) {
    $("noVersionMatch").classList.add("hidden");
    list.innerHTML = `<div class="muted" style="padding:20px;text-align:center;">Нет версий — создайте в разделе «Версии»</div>`;
  } else {
    list.innerHTML = orderedVersions("favorite").map((v) => `
      <div class="row-card ${v.id === state.config.selected_version_id ? "selected" : ""}" data-id="${v.id}">
        <div class="row-banner-thumb" data-mc="${escapeHtml(v.mc_version)}"></div>
        <div class="row-main">
          <div class="row-title">${favorites().has(v.id) ? "★ " : ""}<span class="row-title-text">${escapeHtml(v.name)}</span><span class="status-dot status-${v.status}"></span></div>
          <div class="row-sub">${escapeHtml(versionShortLabel(v))}</div>
        </div>
        ${v.id === state.config.selected_version_id ? `<span class="row-check">${icon("check")}</span>` : ""}
      </div>`).join("");
    list.querySelectorAll(".row-card").forEach((row) => {
      row.addEventListener("click", async () => {
        await state.api.select_version(row.dataset.id);
        state.config.selected_version_id = row.dataset.id;
        if(state.currentView==="servers")syncRealmProfiles(row.dataset.id);
        renderHome();
        $("versionPickerModal").classList.add("hidden");
      });
    });
    attachBannerThumbs(list);
  }
  $("versionPickerModal").classList.remove("hidden");
}

function openAccountPicker() {
  const list = $("accountPickerList");
  if (!state.accounts.accounts.length) {
    list.innerHTML = `<div class="muted" style="padding:20px;text-align:center;">Нет аккаунтов — создайте в разделе «Аккаунты»</div>`;
  } else {
    list.innerHTML = state.accounts.accounts.map((a) => `
      <div class="row-card ${a.id === state.accounts.selected ? "selected" : ""}" data-id="${a.id}">
        <div class="row-icon" data-face="${a.id}">${escapeHtml(a.username.slice(0, 2).toUpperCase())}</div>
        <div class="row-main"><div class="row-title">${escapeHtml(a.username)}</div><div class="row-sub">${a.type==="ely"?elyLabel(a):a.skin_path ? "свой скин" : "скин по умолчанию"}</div></div>
        ${a.id === state.accounts.selected ? `<span class="row-check">${icon("check")}</span>` : ""}
      </div>`).join("");
    attachAccountFaces(list);
    list.querySelectorAll(".row-card").forEach((row) => {
      row.addEventListener("click", async () => {
        await state.api.select_account(row.dataset.id);
        state.accounts.selected = row.dataset.id;
        renderAccountsList();
        renderHome();
        $("accountPickerModal").classList.add("hidden");
      });
    });
  }
  $("accountPickerModal").classList.remove("hidden");
}

const runningGames=new Map();
let launchProfile=null;
let _gameRunning = false;
function renderSessions(){
  _gameRunning=runningGames.size>0;
  document.documentElement.classList.toggle("playing-game",_gameRunning);
  updateFrameMode();
  $("gameListBtn").classList.toggle("hidden",!_gameRunning);
  $("gameListBtn").textContent="Запущено игр: "+runningGames.size+"  ›";
  if(!_gameRunning)$("gameSessions").close();
  const select=$("sessionProfile"),previous=select.value||state.config.selected_version_id;
  const choices=state.versions.filter(v=>v.status==="ready"&&!runningGames.has(v.id));
  select.replaceChildren(...choices.map(v=>new Option(v.name+" · "+v.mc_version,v.id)));
  if(choices.some(v=>v.id===previous))select.value=previous;
  if(!choices.length)select.add(new Option("Нет свободных версий",""));
  const account=state.accounts.accounts.find(a=>a.id===state.accounts.selected);
  $("sessionAccount").textContent=account?"Аккаунт для запуска · "+account.username:"Сначала выберите аккаунт на нижней панели";
  $("anotherGame").disabled=!choices.length||!account||_launching;
  select.disabled=!choices.length;
  $("gameRows").replaceChildren(...Array.from(runningGames.values(),g=>{
    const row=document.createElement("article");
    const text=document.createElement("div"),title=document.createElement("strong"),sub=document.createElement("small");
    title.textContent=g.name||"Minecraft";
    sub.textContent=[g.username,g.ready?"В игре":"Запускается","PID "+g.pid].filter(Boolean).join(" · ");
    text.append(title,sub);
    const stop=document.createElement("button");
    stop.className="btn btn-sm "+(g.force?"btn-danger":"btn-ghost");
    stop.textContent=g.force?"Завершить принудительно":g.closing?"Закрываем…":"Остановить";
    stop.disabled=!!g.closing;
    stop.onclick=async()=>{
      if(g.force){
        $("gameSessions").close();
        const ok=await askConfirm("Завершить игру принудительно?","Несохранённые данные в «"+g.name+"» могут быть потеряны.");
        showSessions();
        if(!ok||runningGames.get(g.version_id)!==g)return;
      }
      g.closing=true;stop.disabled=true;
      const r=await state.api.stop_game(g.version_id,g.pid,!!g.force).catch(e=>({ok:false,error:String(e)}));
      if(runningGames.get(g.version_id)!==g)return;
      if(!r.ok){g.closing=false;sub.textContent=r.error;stop.disabled=false;return}
      g.force=false;renderSessions();
      setTimeout(()=>{if(runningGames.get(g.version_id)===g){g.force=true;g.closing=false;renderSessions()}},8000);
    };
    row.append(text,stop);return row;
  }));
}
function showSessions(){
 renderSessions();
 if(_gameRunning&&!$("gameSessions").open)$("gameSessions").showModal();
}

let _gameReady = false;
let _launching = false;
let _launchToken = 0;

function showLaunching(message) {
  const btn = $("playBtn");
  const status = $("playStatus");
  btn.disabled = true;
  btn.classList.add("is-launching");
  btn.textContent = "Запуск…";
  status.classList.add("is-launching");
  status.textContent = message || "Minecraft запускается…";
}

function markGameReady() {
  if (_gameReady) return;
  _gameReady = true;
  _launching = false;
  renderSessions();
  $("playBtn").classList.remove("is-launching");
  $("playStatus").classList.remove("is-launching");
  renderHome();
}

async function beginLaunch(versionId, accountId, joinServer) {
  const account=state.accounts.accounts.find(a=>a.id===accountId);
  if(account?.type==="ely"&&!elyActive.has(accountId)){openEly(account.username);return}
  if(runningGames.has(versionId)){showSessions();return}
  if (_launching) {
    toast("Игра уже запускается", "Дождитесь запуска процесса Minecraft", "info");
    return;
  }
  launchProfile=versionId;
  _launching = true;
  _gameReady = false;
  const token = ++_launchToken;
  startScene(versionId);
  showLaunching((packById(versionId)?.launch_overrides?.update_client??state.config.update_client) !== false ? "Проверяем файлы и запускаем…" : "Minecraft запускается…");
  let res;
  try {
    res = await state.api.launch_game(versionId, accountId, joinServer || null);
  } catch (err) {
    res = { ok: false, error: String(err) };
  }
  if (token !== _launchToken) return;
  launchProgress = null;
  paintInstallDock();
  if (!res.ok) {
    _launching = false;
    hideScene(); toast("Не удалось запустить", res.error, "error", 7000);
    $("playBtn").classList.remove("is-launching");
    $("playStatus").classList.remove("is-launching");
    $("playBtn").textContent = "Играть";
    $("playBtn").disabled = false;
    $("playStatus").textContent = "";
    launchProfile=null; renderHome();return;
  }
  if (!_gameReady && !runningGames.has(versionId)) showLaunching("Процесс запущен, ждём окно Minecraft…");
}


async function onPlayClick() {
  const version = state.versions.find((v) => v.id === state.config.selected_version_id);
  const accountId = state.accounts.selected;
  if(runningGames.has(version?.id))return showSessions();
  if (!version || !accountId) return;

  await beginLaunch(version.id, accountId, null);
}

function openPackSection(view, versionId) {
  const id = versionId || state.config.selected_version_id;
  if (!id) return;
  refreshContentVersionSelects();
  const cfg = CONTENT_CONFIGS[view];
  if (cfg) {
    const sel = $(cfg.selectId);
    if (sel) sel.value = id;
  }
  switchView(view);
}

async function playVersion(id) {
  const v = state.versions.find((x) => x.id === id);
  if (!v || v.status !== "ready") {
    toast("Версия не готова", "Дождитесь установки или откройте карточку и продолжите её.", "info");
    return;
  }
  if (!state.accounts.selected) {
    toast("Нужен аккаунт", "Выберите ник внизу окна, затем нажмите «Играть».", "info");
    return;
  }
  if (state.config.selected_version_id !== id) {
    await state.api.select_version(id);
    state.config.selected_version_id = id;
    renderVersionsList();
    renderHome();
  }
  switchView("home");
  onPlayClick();
}

async function repairVersion(id) {
  if (!id) return;
  const r = await state.api.repair_version(id);
  if (r.ok) {
    const v = state.versions.find((x) => x.id === id);
    if (v) { v.status = "installing"; v.issues = []; }
    renderVersionsList();
    renderHome();
    toast("Проверка запущена", "Сверяем и докачиваем повреждённые файлы — прогресс в разделе «Версии»", "success");
  } else {
    toast("Не удалось запустить проверку", r.error || "", "error");
  }
}

/* ============================================================ Менеджер версий */
const LOADER_LABELS = { vanilla: "Vanilla", fabric: "Fabric", forge: "Forge", neoforge: "NeoForge", optifine: "OptiFine" };
let _vmStep = 0;
let _vmJavaChoice = null;
let _javaPickerForVm = false;
function setVmStep(step) {
  _vmStep = Math.max(0, Math.min(2, Number(step) || 0));
  document.querySelectorAll("[data-vm-panel]").forEach((p) => p.classList.toggle("active", Number(p.dataset.vmPanel) === _vmStep));
  document.querySelectorAll("[data-vm-step]").forEach((b) => {
    const n = Number(b.dataset.vmStep);
    b.classList.toggle("active", n === _vmStep);
    b.classList.toggle("done", n < _vmStep);
    b.setAttribute("aria-current", n === _vmStep ? "step" : "false");
  });
  $("versionModalBack").classList.toggle("hidden", _vmStep === 0);
  $("versionModalNext").classList.toggle("hidden", _vmStep === 2);
  $("versionModalSave").classList.toggle("hidden", _vmStep !== 2);
  $("versionModalSave").textContent = state.editingVersionId ? "Сохранить" : "Создать версию";
}

function bindVersions() {
  $("addVersionBtn").addEventListener("click", () => openVersionModal(null));
  $("versionModalClose").addEventListener("click", closeVersionModal);
  $("versionModalCancel").addEventListener("click", closeVersionModal);
  $("versionModalSave").addEventListener("click", saveVersionModal);
  $("versionModalBack").addEventListener("click", () => setVmStep(_vmStep - 1));
  $("versionModalNext").addEventListener("click", () => {
    if (_vmStep === 1 && !$("vmMcVersion").value) { toast("Выберите версию", "Сначала выберите версию Minecraft", "error"); return; }
    setVmStep(_vmStep + 1);
  });
  document.querySelectorAll("[data-vm-step]").forEach((b) => b.addEventListener("click", () => setVmStep(Number(b.dataset.vmStep))));
  $("vmChooseJavaBtn").addEventListener("click", () => openJavaPicker(true));
  $("vmAutoJavaBtn").addEventListener("click", () => {
    _vmJavaChoice = null;
    $("vmJavaInfo").textContent = "Подходящая версия будет выбрана автоматически.";
    $("vmAutoJavaBtn").classList.add("hidden");
  });
  $("vmRam").addEventListener("input", (e) => { $("vmRamValue").textContent = e.target.value; });
  $("vmLaunchPreset").addEventListener("change", applyVmLaunchPreset);
  $("vmMcSearchInput").addEventListener("input", debounce(renderMcVersionList, 150));
  $("vmAdvancedToggle").addEventListener("click", () => {
    const block = $("vmAdvancedBlock");
    block.classList.toggle("hidden");
    $("vmAdvancedToggle").textContent = block.classList.contains("hidden") ? "Дополнительные настройки ▾" : "Дополнительные настройки ▴";
  });
  $("vmCloneFrom").addEventListener("change", () => {
    const src = state.versions.find((v) => v.id === $("vmCloneFrom").value);
    if (!src) return;
    // Наследуем настройки выбранной версии — пользователь сразу видит их
    // в полях и может поправить перед созданием, а не гадает, что унаследовалось.
    setRam("vmRam",src.ram_mb || 4096);
    $("vmRamValue").textContent = $("vmRam").value;
    $("vmWindowWidth").value = src.window_width || "";
    $("vmWindowHeight").value = src.window_height || "";
    $("vmQuickJoinServer").value = src.quick_join_server || "";
    $("vmExtraJvmArgs").value = src.extra_jvm_args || "";
    $("vmFullscreen").checked = !!src.fullscreen;
    if (src.window_width || src.window_height || src.quick_join_server || src.extra_jvm_args) {
      $("vmAdvancedBlock").classList.remove("hidden");
      $("vmAdvancedToggle").textContent = "Дополнительные настройки ▴";
    }
  });

  $("vmTypeChips").querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      const active = $("vmTypeChips").querySelectorAll(".chip.active");
      // Не даём снять последний активный фильтр — иначе список версий будет пустым
      if (chip.classList.contains("active") && active.length === 1) return;
      chip.classList.toggle("active");
      await loadMcVersionsIntoSelect();
      if (!applyLoadersFromCache($("vmMcVersion").value)) await refreshAvailableLoaders();
    });
  });
  $("vmLoaderChips").querySelectorAll(".loader-chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      if (chip.classList.contains("chip-disabled")) return;
      const loader = chip.dataset.loader;

      $("vmLoaderChips").querySelectorAll(".loader-chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      $("vmLoaderVersionWrap").classList.toggle("hidden", loader === "vanilla");
      if (loader !== "vanilla") loadLoaderVersions(loader);
    });
  });
  $("vmMcVersion").addEventListener("change", async () => {
    await refreshAvailableLoaders();
    const active = document.querySelector("#vmLoaderChips .loader-chip.active");
    const loader = active ? active.dataset.loader : "vanilla";
    if (loader !== "vanilla") loadLoaderVersions(loader);
  });

  $("versionDetailsClose").addEventListener("click", () => $("versionDetailsModal").classList.add("hidden"));
  $("versionDetailsPlay").addEventListener("click", () => {
    $("versionDetailsModal").classList.add("hidden");
    playVersion(state.editingVersionId);
  });
  $("versionDetailsMods").addEventListener("click", () => {
    $("versionDetailsModal").classList.add("hidden");
    openPackSection("mods", state.editingVersionId);
  });
  $("versionDetailsFolder").addEventListener("click", async () => {
    await state.api.open_version_folder(state.editingVersionId);
  });
  $("versionDetailsJava").addEventListener("click", () => openJavaPicker());
  $("versionDetailsContinue").addEventListener("click", () => { $("versionDetailsModal").classList.add("hidden"); continueInstall(state.editingVersionId); });
  $("versionDetailsCancelInstall").addEventListener("click", () => { $("versionDetailsModal").classList.add("hidden"); cancelInstall(state.editingVersionId); });
  $("versionDetailsRepair").addEventListener("click", () => {
    $("versionDetailsModal").classList.add("hidden");
    repairVersion(state.editingVersionId);
  });
  $("versionDetailsEdit").addEventListener("click", () => {
    $("versionDetailsModal").classList.add("hidden");
    openVersionModal(state.editingVersionId);
  });
  $("versionDetailsDelete").addEventListener("click", async () => {
    const ok = state.config.confirm_delete === false || await askConfirm("Удалить версию?", "Файлы (моды, миры) тоже будут удалены безвозвратно.");
    if (!ok) return;
    const r = await state.api.delete_version_profile(state.editingVersionId, true);
    if (r.ok) {
      state.versions = state.versions.filter((v) => v.id !== state.editingVersionId);
      renderVersionsList();
      refreshContentVersionSelects();
      $("versionDetailsModal").classList.add("hidden");
      toast("Удалено", "Версия удалена", "success");
    }
  });
}

const MC_TYPE_LABELS = {
  release: "Релиз", snapshot: "Снапшот", old_beta: "Бета", old_alpha: "Альфа",
};
const LOADER_ICON_FILES = { fabric: "icon/fabric.png", forge: "icon/forge.png", neoforge: "icon/neoforge.png", optifine: "icon/optifine.png" };

let _mcVersionsCache = [];


let catalogRequest, catalogReady=false, catalogAt=0;
async function loadMcVersionsIntoSelect() {
  const list=$("vmMcVersionList");
  if (_mcVersionsCache.length && Date.now()-catalogAt<300000) return renderMcVersionList();
  if (!catalogRequest) {
    list.onscroll=null;
    list.textContent="Загрузка…";
    catalogReady=false;
    catalogRequest=state.api.get_mojang_versions([],true).then(res=>{
      if(!res.ok) throw Error(res.error || "Каталог Minecraft недоступен");
      _mcVersionsCache=res.versions;
      catalogAt=Date.now();
      state.api.get_mojang_versions([]).then(full=>{
        if(!full.ok) throw Error(full.error);
        _mcVersionsCache=full.versions;
        catalogReady=true;
        renderMcVersionList(true);
        applyLoadersFromCache($("vmMcVersion").value);
      }).catch(()=>{catalogAt=0;$("vmLoaderHint").textContent="Не удалось обновить список загрузчиков"});
    }).catch(e=>{list.textContent=String(e);_mcVersionsCache=[]}).finally(()=>catalogRequest=null);
  }
  await catalogRequest;
  if(_mcVersionsCache.length)renderMcVersionList();
}

function renderMcVersionList(keepScroll=false) {
  const listEl = $("vmMcVersionList");
  const query = ($("vmMcSearchInput").value || "").toLowerCase().trim();


  const types=[...document.querySelectorAll("#vmTypeChips .chip.active")].map(c=>c.dataset.type);
  const items=_mcVersionsCache.filter(v=>(!types.length || types.includes(v.type) || (v.is_april_fools && types.includes("april_fools"))) && v.id.toLowerCase().includes(query));
  listEl.onscroll=null;
  if(keepScroll!==true) listEl.scrollTop=0;

  if (!items.length) {
    listEl.innerHTML = `<div class="muted" style="padding:12px;">Ничего не найдено</div>`;
    return;
  }

  const height=38;
  let previous=-1;
  function paint(){
    const first=Math.max(0,Math.floor(listEl.scrollTop/height)-6);
    if(first===previous)return;
    previous=first;
    const end=Math.min(items.length,first+24);
    listEl.innerHTML='<div style="height:'+first*height+'px"></div>'+items.slice(first,end).map((v) => {
    const typeKey = v.is_april_fools ? "april_fools" : v.type;
    const typeLabel = v.is_april_fools ? "1 апр." : (MC_TYPE_LABELS[v.type] || v.type);
    const loaderIcons = (v.available_loaders || []).map((loader) => {
      const file = LOADER_ICON_FILES[loader];
      return file
        ? `<span class="mc-version-loader-icon" style="background-image:url('${file}')" title="${escapeHtml(loader)}"></span>`
        : "";
    }).join("");
    return `
      <div class="mc-version-row ${v.id === $("vmMcVersion").value ? "selected" : ""}" data-id="${escapeHtml(v.id)}">
        <span class="mc-version-type type-${typeKey}">${escapeHtml(typeLabel)}</span>
        <span class="mc-version-id">${escapeHtml(v.id)}</span>
        <span class="mc-version-loaders">${loaderIcons}</span>
      </div>`;
    }).join("")+'<div style="height:'+(items.length-end)*height+'px"></div>';
  }
  paint();
  listEl.onscroll=paint;
  listEl.onclick=async event=>{
      const row=event.target.closest(".mc-version-row");
      if(!row)return;
      $("vmMcVersion").value = row.dataset.id;
      listEl.querySelectorAll(".mc-version-row").forEach((r) => r.classList.remove("selected"));
      row.classList.add("selected");
      updateVmBanner(row.dataset.id);
      if (!applyLoadersFromCache(row.dataset.id)) await refreshAvailableLoaders();
      const active = document.querySelector("#vmLoaderChips .loader-chip.active");
      const loader = active ? active.dataset.loader : "vanilla";
      if (loader !== "vanilla") loadLoaderVersions(loader);
  };
}

function applyLoadersFromCache(mcVersion, prefer) {
  const row = _mcVersionsCache.find((v) => v.id === mcVersion);
  if (!row || !catalogReady) return false;
  const available = new Set(["vanilla", ...(row.available_loaders || [])]);
  const chips = $("vmLoaderChips").querySelectorAll(".loader-chip");
  let activeStillValid = false;
  chips.forEach((c) => {
    const isAvailable = available.has(c.dataset.loader);
    c.classList.toggle("chip-disabled", !isAvailable);
    c.title = isAvailable ? "" : `${LOADER_LABELS[c.dataset.loader] || c.dataset.loader} недоступен для этой версии Minecraft`;
    if (c.classList.contains("active") && isAvailable) activeStillValid = true;
  });
  if (prefer && available.has(prefer)) {
    chips.forEach((c) => c.classList.toggle("active", c.dataset.loader === prefer));
  } else if (!activeStillValid) {
    chips.forEach((c) => c.classList.toggle("active", c.dataset.loader === "vanilla"));
  }
  const active = document.querySelector("#vmLoaderChips .loader-chip.active");
  const loader = active ? active.dataset.loader : "vanilla";
  $("vmLoaderVersionWrap").classList.toggle("hidden", loader === "vanilla");
  $("vmLoaderHint").textContent = available.size <= 1 ? "Для этой версии Minecraft доступен только Vanilla" : "";
  return true;
}

async function refreshAvailableLoaders() {
  const mcVersion = $("vmMcVersion").value;
  const chips = $("vmLoaderChips").querySelectorAll(".loader-chip");
  if (!mcVersion) return;

  const res = await state.api.get_available_loaders(mcVersion);
  if (!res.ok || mcVersion!==$("vmMcVersion").value || applyLoadersFromCache(mcVersion)) return;
  const available = new Set(res.loaders);
  let activeStillValid = false;
  chips.forEach((c) => {
    const isAvailable = available.has(c.dataset.loader);
    c.classList.toggle("chip-disabled", !isAvailable);
    c.title = isAvailable ? "" : `${LOADER_LABELS[c.dataset.loader]} недоступен для этой версии Minecraft`;
    if (c.classList.contains("active") && isAvailable) activeStillValid = true;
  });
  if (!activeStillValid) {
    chips.forEach((c) => c.classList.toggle("active", c.dataset.loader === "vanilla"));
    $("vmLoaderVersionWrap").classList.add("hidden");
  }
  $("vmLoaderHint").textContent = available.size <= 1 ? "Для этой версии Minecraft доступен только Vanilla" : "";
}

async function loadLoaderVersions(loader) {
  const mcVersion = $("vmMcVersion").value;
  if (!mcVersion) return;
  const sel = $("vmLoaderVersion");
  sel.dataset.target=loader+"/"+mcVersion;
  $("vmLoaderHint").textContent=loader==="optifine"?"С официального сайта OptiFine. Автовыбор предпочитает стабильный выпуск.":"";
  sel.innerHTML = `<option value="">Рекомендуемая (автоматически)</option><option disabled>Загрузка…</option>`;
  const res = await state.api.get_loader_versions_for_mc(mcVersion, loader);
  if(sel.dataset.target!==loader+"/"+mcVersion||$("vmMcVersion").value!==mcVersion)return;
  if (!res.ok || !res.items.length) {
    sel.innerHTML = `<option value="">Рекомендуемая (автоматически)</option>`;
    return;
  }
  sel.innerHTML = `<option value="">Рекомендуемая (автоматически)</option>` +
    res.items.map((it) => `<option value="${it.version}">${escapeHtml(it.label)}</option>`).join("");
}

async function openVersionModal(versionId) {
  state.editingVersionId = versionId;
  const entry = versionId ? state.versions.find((v) => v.id === versionId) : null;
  $("versionModalTitle").textContent = entry ? "Редактирование версии" : "Новая версия";
  $("vmName").value = entry ? entry.name : "";
  setRam("vmRam",entry ? entry.ram_mb : (state.config.max_ram_default || 4096));
  refreshMemory();
  $("vmRamValue").textContent = $("vmRam").value;
  _vmJavaChoice = entry && entry.java_path ? { path: entry.java_path, major: entry.java_major || null } : null;
  $("vmJavaInfo").textContent = _vmJavaChoice
    ? `Выбрана Java ${_vmJavaChoice.major || ""} · ${_vmJavaChoice.path}`
    : "Подходящая версия будет выбрана автоматически.";
  $("vmAutoJavaBtn").classList.toggle("hidden", !_vmJavaChoice);
  $("vmFullscreen").checked = !!(entry && entry.fullscreen);

  // Дополнительные настройки: разрешение окна, быстрый вход на сервер,
  // доп. аргументы JVM — новые поля создания/редактирования версии.
  $("vmWindowWidth").value = entry && entry.window_width ? entry.window_width : (!entry && state.config.default_window_width ? state.config.default_window_width : "");
  $("vmWindowHeight").value = entry && entry.window_height ? entry.window_height : (!entry && state.config.default_window_height ? state.config.default_window_height : "");
  $("vmQuickJoinServer").value = entry && entry.quick_join_server ? entry.quick_join_server : "";
  $("vmExtraJvmArgs").value = entry && entry.extra_jvm_args ? entry.extra_jvm_args : "";
  $("vmLaunchPreset").value = "custom";
  $("vmAdvancedBlock").classList.add("hidden");
  $("vmAdvancedToggle").textContent = "Дополнительные настройки ▾";

  // "Клонировать версию" имеет смысл только при СОЗДАНИИ новой версии
  $("vmCloneWrap").classList.toggle("hidden", !!entry);
  if (!entry) {
    $("vmCloneFrom").innerHTML = `<option value="">Не клонировать — настроить с нуля</option>` +
      state.versions.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.name)}</option>`).join("");
    $("vmCloneFrom").value = "";
  }

  document.querySelectorAll("#vmTypeChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.type === "release"));
  $("vmMcSearchInput").value="";
  $("vmMcVersion").value=entry?.mc_version||"";
  setVmStep(0);
  $("versionModal").classList.remove("hidden");
  await loadMcVersionsIntoSelect();
  if (entry) $("vmMcVersion").value = entry.mc_version;
  updateVmBanner($("vmMcVersion").value || null);
  applyLoadersFromCache($("vmMcVersion").value, entry ? entry.loader : "vanilla");

  document.querySelectorAll("#vmLoaderChips .loader-chip").forEach((c) => c.classList.toggle("active", c.dataset.loader === (entry ? entry.loader : "vanilla")));
  $("vmLoaderVersionWrap").classList.toggle("hidden", !entry || entry.loader === "vanilla");
  if (entry && entry.loader!=="vanilla") {
    loadLoaderVersions(entry.loader).then(() => { $("vmLoaderVersion").value = entry.loader_version || ""; });
  }

  const lockStructural = !!entry;
  ["vmMcVersion", "vmLoaderChips"].forEach((id) => {
    const el = $(id);
    el.style.pointerEvents = lockStructural ? "none" : "auto";
    el.style.opacity = lockStructural ? "0.5" : "1";
  });
  $("versionModalSave").textContent = entry ? "Сохранить" : "Создать версию";
}
function closeVersionModal() { $("versionModal").classList.add("hidden"); }

function readVmAdvancedFields() {
  const w = parseInt($("vmWindowWidth").value, 10);
  const h = parseInt($("vmWindowHeight").value, 10);
  return {
    extra_jvm_args: $("vmExtraJvmArgs").value.trim(),
    window_width: Number.isFinite(w) && w > 0 ? w : null,
    window_height: Number.isFinite(h) && h > 0 ? h : null,
    quick_join_server: $("vmQuickJoinServer").value.trim() || null,
    fullscreen: $("vmFullscreen").checked,
  };
}

function applyVmLaunchPreset() {
  const preset = $("vmLaunchPreset").value;
  const settings = {
    balanced: { ram: 4096, args: "" },
    performance: { ram: 6144, args: "-XX:+UseG1GC" },
    light: { ram: 2048, args: "" },
  }[preset];
  if (!settings) return;
  $("vmRam").value = settings.ram;
  $("vmRamValue").textContent = $("vmRam").value;
  drawMemory();
  $("vmExtraJvmArgs").value = settings.args;
}

async function saveVersionModal() {
  const name = $("vmName").value.trim();
  const ram = parseInt($("vmRam").value, 10);
  const advanced = readVmAdvancedFields();

  if (state.editingVersionId) {
    const r = await state.api.update_version_profile(state.editingVersionId, { name: name || undefined, ram_mb: ram, ...advanced });
    if (r.ok) {
      const idx = state.versions.findIndex((v) => v.id === state.editingVersionId);
      state.versions[idx] = r.version;
      renderVersionsList();
      closeVersionModal();
      toast("Сохранено", "Версия обновлена", "success");
    }
    return;
  }

  const mcVersion = $("vmMcVersion").value;
  if (!mcVersion) { toast("Выберите версию", "Версия Minecraft не выбрана", "error"); return; }
  const activeLoaderChip = document.querySelector("#vmLoaderChips .loader-chip.active");
  const loader = activeLoaderChip ? activeLoaderChip.dataset.loader : "vanilla";
  const loaderVersion = loader!=="vanilla" && $("vmLoaderVersion").dataset.target===loader+"/"+mcVersion ? $("vmLoaderVersion").value||null : null;
  const cloneFrom = $("vmCloneFrom").value || null;

  $("versionModalSave").disabled = true;
  const res = await state.api.create_version_profile({
    name, mc_version: mcVersion, loader, loader_version: loaderVersion,
    ram_mb: ram, java_path: _vmJavaChoice ? _vmJavaChoice.path : null, clone_from: cloneFrom, ...advanced,
  });
  $("versionModalSave").disabled = false;

  if (res.ok) {
    inspectedVersionId=res.version.id;state.versions.push(res.version);
    renderVersionsList();
    refreshContentVersionSelects();
    closeVersionModal();
    switchView("downloads");toast("Установка начата",res.version.name,"success");
  } else {
    toast("Ошибка", res.error, "error");
  }
}

const favorites = () => new Set(state.config.favorite_versions || []);
function orderedVersions(mode) {
  const fav = favorites();
  return [...state.versions].sort((a,b) => {
    if (mode === "name") return a.name.localeCompare(b.name, "ru", {numeric:true});
    if (mode === "recent") return String(_versionStats[b.id]?.last_played || b.last_played || "").localeCompare(String(_versionStats[a.id]?.last_played || a.last_played || ""));
    if (mode === "size") return (_versionStats[b.id]?.size || 0) - (_versionStats[a.id]?.size || 0);
    return Number(fav.has(b.id)) - Number(fav.has(a.id));
  });
}
const backingUp = new Set();
async function backupWorlds(id) {
  if (backingUp.has(id)) return;
  backingUp.add(id); renderVersionsList();
  try {
    const res = await state.api.backup_worlds(id);
    if (res.ok) toast("Миры сохранены", "ZIP-архив доступен в папке «Копии миров».", "success");
    else toast("Копия не создана", res.error, "error");
  } catch (e) { toast("Копия не создана", e.message, "error"); }
  finally { backingUp.delete(id); renderVersionsList(); }
}
function filterVersions() {
  const query = $("versionSearch").value.trim().toLowerCase();
  const rows = document.querySelectorAll("#versionsList .version-row-card");
  let matches = 0;
  const byId = new Map(state.versions.map(v=>[v.id,v]));
  const filter = $("libraryFilter").value, pinned=favorites();
  rows.forEach(row => {
    const v = byId.get(row.dataset.id);
    if(!v){row.classList.add("hidden");return}
    const show = (filter === "all" || (filter === "favorite" ? pinned.has(v.id) : filter === v.status)) && [v.name, v.mc_version, v.loader, v.loader_version].join(" ").toLowerCase().includes(query);
    row.classList.toggle("hidden", !show);
    if (show) matches++;
  });
  $("noVersionMatch").classList.toggle("hidden", !rows.length || !!matches);
  inspectVisibleVersion();
}

async function cancelInstall(id) {
  const r = await state.api.cancel_install(id);
  if (r.ok && window.nexusNative) {toast("Останавливаем загрузку","Скачанные файлы сохранятся","info");return;}
  if (r.ok) toast("Отменяем установку", "Остановим на ближайшем шаге и уберём версию", "info");
  else toast("Не получилось", r.error || "", "error");
}
async function continueInstall(id) {
  const r = await state.api.repair_version(id);
  if (r.ok) {
    const v = state.versions.find((x) => x.id === id);
    if (v) { v.status = "installing"; v.issues = []; }
    renderVersionsList(); renderHome();switchView("downloads");
    toast("Продолжаем установку", "Уже скачанное не качается заново", "success");
  } else toast("Не получилось", r.error || "", "error");
}
const deletingInstalls=new Set();
async function removeFailedVersion(id) {
  if(deletingInstalls.has(id))return;
  const v = state.versions.find((x) => x.id === id);
  const ok = await askConfirm("Удалить версию?", `Установка «${v?.name||""}» будет остановлена. Папка версии, включая миры, моды и настройки, будет удалена без возможности восстановления.`);
  if (!ok) return;
  if(!state.versions.some(x=>x.id===id))return;
  deletingInstalls.add(id);paintQueue();
  const r = await state.api.delete_version_profile(id,true,true).catch(e=>({ok:false,error:String(e)}));
  if(r.pending)return;
  deletingInstalls.delete(id);
  if(!r.ok){paintQueue();return toast("Не удалось удалить",r.error,"error")}
  installs.delete(id);pausedInstalls.delete(id);
  if (r.ok) {
    state.versions = state.versions.filter((x) => x.id !== id);
    if (state.config.selected_version_id === id) state.config.selected_version_id = null;
    renderVersionsList(); renderHome(); refreshContentVersionSelects();
    $("versionDetailsModal").classList.add("hidden");
  }
}

function openVersionDetails(versionId) {
  state.editingVersionId = versionId;
  const v = state.versions.find((x) => x.id === versionId);
  if (!v) return;
  const statusLabels = { ready: "Готова к игре", installing: "Устанавливается", error: "Ошибка установки" };
  const fields = [
    ["Minecraft", v.mc_version],
    ["Загрузчик", (LOADER_LABELS[v.loader] || v.loader) + (v.loader_version ? " " + v.loader_version : "")],
    ["Java", v.java_major ? `Java ${v.java_major}` : "определится при установке"],
    ["Память", `${v.ram_mb} МБ`],
    ["Состояние", statusLabels[v.status] || v.status],
  ];
  if (v.window_width && v.window_height) fields.push(["Окно", `${v.window_width}×${v.window_height}`]);
  if (v.quick_join_server) fields.push(["Сразу на сервер", v.quick_join_server]);
  const st = _versionStats[v.id];
  if (st) {
    fields.push(["Весит", fmtSize(st.size)]);
    fields.push(["Последняя игра", st.last_played ? new Date(st.last_played).toLocaleString("ru-RU") : "ещё не запускали"]);
    if (st.created) fields.push(["Создана", new Date(st.created).toLocaleString("ru-RU")]);
  }
  $("versionDetailsContinue").classList.toggle("hidden", v.status !== "error");
  $("versionDetailsPlay").classList.toggle("hidden", v.status !== "ready");
  $("versionDetailsCancelInstall").classList.toggle("hidden", v.status !== "installing");
  $("versionDetailsTitle").textContent = v.name;
  $("versionDetailsBody").innerHTML = `
    <div class="content-info-grid">${fields.map(([l, val]) => `
      <div class="content-info-field">
        <div class="content-info-field-label">${escapeHtml(l)}</div>
        <div class="content-info-field-value">${escapeHtml(val)}</div>
      </div>`).join("")}
    </div>
    ${v.issues && v.issues.length ? `<div class="notice">${escapeHtml(v.issues.join(" "))}</div>` : ""}`;
  $("versionDetailsModal").classList.remove("hidden");
}

/* ============================================================ Менеджер аккаунтов */
function bindAccounts() {
  $("addAccountBtn").addEventListener("click", () => openAccountModal(null));
  $("accountSearch").addEventListener("input", debounce(renderAccountsList, 100));
  $("accountSort").addEventListener("change", renderAccountsList);
  $("accountRandomBtn").addEventListener("click", () => {
    const names = ["Pixel", "Craft", "Nexus", "Block", "Quartz", "Creeper", "Miner", "Ender"];
    $("accountNameInput").value = `${names[Math.floor(Math.random() * names.length)]}${Math.floor(100 + Math.random() * 900)}`;
    $("accountNameInput").focus();
  });
  $("accountModalClose").addEventListener("click", () => $("accountModal").classList.add("hidden"));
  $("accountModalCancel").addEventListener("click", () => $("accountModal").classList.add("hidden"));
  $("accountModalSave").addEventListener("click", saveAccountModal);
}
function openAccountModal(accountId) {
  state.editingAccountId = accountId;
  const acc = accountId ? state.accounts.accounts.find((a) => a.id === accountId) : null;
  $("accountModalTitle").textContent = acc ? "Изменить ник" : "Новый аккаунт";
  $("accountNameInput").value = acc ? acc.username : "";
  $("accountBatchInput").value = "";
  $("accountBatchWrap").classList.toggle("hidden", !!acc);
  $("accountRenameHint").classList.toggle("hidden", !acc);
  $("accountModal").classList.remove("hidden");
}
async function saveAccountModal() {
  const username = $("accountNameInput").value.trim();
  if (state.editingAccountId) {
    const r = await state.api.update_account(state.editingAccountId, username);
    if (r.ok) {
      const idx = state.accounts.accounts.findIndex((a) => a.id === state.editingAccountId);
      state.accounts.accounts[idx] = r.account;
      renderAccountsList(); renderHome();
      $("accountModal").classList.add("hidden");
      toast("Сохранено", "Аккаунт обновлён", "success");
    } else toast("Ошибка", r.error, "error");
    return;
  }
  const names = [...new Set([username, ...$("accountBatchInput").value.split(/[\r\n,;\s]+/)].map((n) => n.trim()).filter(Boolean))];
  if (!names.length) { toast("Введите ник", "Укажите один или несколько ников", "error"); return; }
  const added = [], rejected = [];
  for (const name of names) {
    const r = await state.api.create_account(name);
    if (r.ok) added.push(r.account); else rejected.push(`${name}: ${r.error}`);
  }
  if (added.length) {
    state.accounts.accounts.push(...added);
    if (!state.accounts.selected) { state.accounts.selected = added[0].id; await state.api.select_account(added[0].id); }
    renderAccountsList(); renderHome();
    $("accountModal").classList.add("hidden");
    toast(`Добавлено аккаунтов: ${added.length}`, rejected.length ? rejected.slice(0, 2).join(" · ") : "Готово к выбору", rejected.length ? "info" : "success");
  } else toast("Не удалось добавить", rejected.slice(0, 2).join(" · ") || "Проверьте введённые ники", "error");
}
function renderAccountsList() {
  if(state.currentView==="accounts") renderAccountDetails();
  const list = $("accountsList");
  if (!state.accounts.accounts.length) {
    list.innerHTML = `<div class="muted" style="padding:30px;text-align:center;">Нажмите «Новый аккаунт».</div>`;
    return;
  }
  const query = ($("accountSearch").value || "").trim().toLowerCase();
  const sort = $("accountSort").value;
  let accounts = state.accounts.accounts.filter((a) => a.username.toLowerCase().includes(query));
  accounts.sort((a, b) => sort === "name" ? a.username.localeCompare(b.username) : sort === "recent" ? state.accounts.accounts.indexOf(b) - state.accounts.accounts.indexOf(a) : Number(b.id === state.accounts.selected) - Number(a.id === state.accounts.selected));
  if (!accounts.length) { list.innerHTML = `<div class="muted account-empty">По запросу «${escapeHtml(query)}» ничего не найдено.</div>`; return; }
  list.innerHTML = accounts.map((a) => {
    const selected = a.id === state.accounts.selected;
    return `
    <button type="button" class="row-card ${selected ? "selected" : ""}" data-id="${a.id}">
      <div class="row-icon" data-face="${a.id}">${escapeHtml(a.username.slice(0, 2).toUpperCase())}</div>
      <div class="row-main">
        <div class="row-title"><span class="row-title-text">${escapeHtml(a.username)}</span>${selected ? `<span class="status-pill status-ready">Активен</span>` : ""}</div>
        <div class="row-sub">${a.type==="ely"?elyLabel(a):a.skin_path ? "Свой скин" : "Скин по умолчанию"}</div>
      </div>
    </button>`;
  }).join("");
  attachAccountFaces(list);
  list.querySelectorAll(".row-card").forEach(row=>row.onclick=async()=>{
    const result=await state.api.select_account(row.dataset.id);
    if(!result.ok) return toast("Ошибка выбора",result.error,"error");
    state.accounts.selected=row.dataset.id;
    renderAccountsList(); renderHome();
  });
}

function renderAccountDetails(){
  const a=state.accounts.accounts.find(a=>a.id===state.accounts.selected)||state.accounts.accounts[0];
  state.skinsAccountId=a?.id||null;
  const panel=$("profileActions");
  panel.replaceChildren();
  $("view-skins").querySelector(".skin-layout").classList.toggle("hidden",!a||a.type==="ely");
  if(!a){
    ++_skinLoadToken;
    if(_skinViewer) _skinViewer.renderPaused=true;
    panel.textContent="Добавьте аккаунт, чтобы выбрать скин и увидеть персонажа в 3D.";
    return;
  }
  if(a.type!=="ely")onSkinsViewShown();
  panel.innerHTML=`<strong>${escapeHtml(a.username)}</strong>
    <button class="btn btn-ghost btn-sm copy-account-btn">Копировать ник</button>
    <button class="btn btn-ghost btn-sm edit-btn">Изменить ник</button>
    <button class="icon-btn del-btn" title="Удалить аккаунт">${icon("trash")}</button>`;
  panel.querySelector(".copy-account-btn").onclick=async()=>{
    try{await navigator.clipboard.writeText(a.username);toast("Ник скопирован",a.username,"success")}
    catch{toast("Не удалось скопировать",a.username,"error")}
  };
  if(a.type==="ely"){
    const edit=panel.querySelector(".edit-btn");
    edit.textContent="Войти заново";
    edit.onclick=()=>openEly(a.username);
    const skins=document.createElement("button");
    skins.className="btn btn-ghost btn-sm";
    skins.textContent="Скин на Ely.by";
    skins.onclick=()=>state.api.open_url("https://ely.by/");
    panel.append(skins);
  }else panel.querySelector(".edit-btn").onclick=()=>openAccountModal(a.id);
  panel.querySelector(".del-btn").onclick=async()=>{
    if(state.config.confirm_delete!==false && !await askConfirm("Удалить аккаунт?",`Аккаунт «${a.username}» будет удалён.`))return;
    const r=await state.api.delete_account(a.id);
    if(!r.ok)return toast("Ошибка удаления",r.error,"error");
    state.accounts.accounts=state.accounts.accounts.filter(x=>x.id!==a.id);
    if(state.accounts.selected===a.id)state.accounts.selected=state.accounts.accounts[0]?.id||null;
    renderAccountsList(); renderHome();
  };
}

/* ============================================================ Контент-менеджеры */
const CONTENT_CONFIGS = {
  mods: { listId: "modsList", selectId: "modsVersionSelect", addBtn: "modsAddBtn", folderBtn: "modsOpenFolderBtn", refreshBtn: "modsRefreshBtn", browseBtn: "modsBrowseBtn", kind: "mods", label: "Моды" },
  resourcepacks: { listId: "rpList", selectId: "rpVersionSelect", addBtn: "rpAddBtn", folderBtn: "rpOpenFolderBtn", refreshBtn: "rpRefreshBtn", browseBtn: "rpBrowseBtn", kind: "resourcepacks", label: "Ресурс-паки" },
  worlds: { listId: "worldsList", selectId: "worldsVersionSelect", addBtn: "worldsAddBtn", folderBtn: "worldsOpenFolderBtn", refreshBtn: "worldsRefreshBtn", kind: "saves", label: "Миры" },
  shaders: { listId: "shadersList", selectId: "shadersVersionSelect", addBtn: "shadersAddBtn", folderBtn: "shadersOpenFolderBtn", refreshBtn: "shadersRefreshBtn", browseBtn: "shadersBrowseBtn", kind: "shaderpacks", label: "Шейдеры" },
  // «Быстрое добавление» — тот же механизм, но тип контента переключается
  // прямо в разделе (моды / ресурс-паки / шейдеры), без перехода по вкладкам
  quickadd: { listId: "quickaddList", selectId: "quickaddVersionSelect", addBtn: "quickaddAddBtn", folderBtn: "quickaddFolderBtn", refreshBtn: "quickaddRefreshBtn", browseBtn: "quickaddBrowseBtn", kind: "mods", label: "Моды" },
};
CONTENT_CONFIGS.datapacks = { listId: "datapacksList", selectId: "datapacksVersionSelect", addBtn: "datapacksAddBtn", folderBtn: "datapacksOpenFolderBtn", refreshBtn: "datapacksRefreshBtn", browseBtn: "datapacksBrowseBtn", kind: "datapacks:", label: "Датапаки" };
const KIND_LABELS = { mods: "Моды", resourcepacks: "Ресурс-паки", shaderpacks: "Шейдеры", saves: "Миры", datapacks: "Датапаки" };
const baseKind = (k) => String(k).split(":")[0];

/* ---------------- Датапаки: сначала мир ---------------- */
async function loadDatapackWorlds() {
  const cfg = CONTENT_CONFIGS.datapacks;
  const versionId = $("datapacksVersionSelect").value;
  const picker = $("datapacksWorldPicker");
  if (!versionId) { picker.innerHTML = ""; $("datapacksList").innerHTML = `<div class="muted">Сначала создайте версию</div>`; return; }
  const res = await state.api.list_worlds(versionId);
  if(versionId!==$("datapacksVersionSelect").value)return;
  if(!res?.ok){picker.replaceChildren(); $("datapacksList").textContent=res?.error||"Ошибка чтения миров";return;}
  const worlds = (res && res.ok) ? res.worlds : [];
  const current = cfg.kind.split(":")[1];
  const chosen = worlds.find((w) => w.folder === current) ? current : (worlds[0] ? worlds[0].folder : "");
  cfg.kind = "datapacks:" + chosen;
  const disabled = !chosen;
  ["datapacksAddBtn", "datapacksBrowseBtn", "datapacksOpenFolderBtn"].forEach((id) => { $(id).disabled = disabled; });
  if (!worlds.length) {
    picker.innerHTML = "";
    $("datapacksWorldCurrent").innerHTML = "";
    contentPrompt($("datapacksList"),"globe","Сначала добавьте мир","Датапаки устанавливаются в конкретный мир.","Перейти к мирам",()=>{
      switchView("worlds");$("worldsVersionSelect").value=versionId;loadContentList("worlds");
    });
    return;
  }
  picker.innerHTML = worlds.map((w) => `
    <button class="world-card ${w.folder === chosen ? "active" : ""}" data-world="${escapeHtml(w.folder)}" title="${escapeHtml(w.folder)}">
      <div class="world-icon" ${w.icon_data_url ? `style="background-image:url('${w.icon_data_url}')"` : ""}></div>
      <div class="world-name">${escapeHtml(w.folder)}</div>
    </button>`).join("");
  picker.querySelectorAll(".world-card").forEach((b) => b.addEventListener("click", () => {
    cfg.kind = "datapacks:" + b.dataset.world;
    loadDatapackWorlds();
  }));
  const w = worlds.find((x) => x.folder === chosen);
  $("datapacksWorldCurrent").innerHTML = `<span class="world-icon" ${w.icon_data_url ? `style="background-image:url('${w.icon_data_url}')"` : ""}></span><span>Мир: ${escapeHtml(w.folder)}</span>`;
  loadContentList("datapacks");
}

function refreshContentVersionSelects() {
  Object.values(CONTENT_CONFIGS).forEach((cfg) => {
    const sel = $(cfg.selectId);
    const prev = sel.value;
    sel.innerHTML = state.versions.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join("")
      || `<option value="">Нет версий</option>`;
    // По умолчанию — та версия, что выбрана на панели запуска
    const fallback = state.config.selected_version_id;
    if (prev && state.versions.some((v) => v.id === prev)) sel.value = prev;
    else if (fallback && state.versions.some((v) => v.id === fallback)) sel.value = fallback;
  });
}

function bindQuickAdd() {
  document.querySelectorAll("#quickaddKindChips .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll("#quickaddKindChips .chip").forEach((c) => c.classList.toggle("active", c === chip));
      CONTENT_CONFIGS.quickadd.kind = chip.dataset.kind;
      CONTENT_CONFIGS.quickadd.label = KIND_LABELS[chip.dataset.kind] || chip.dataset.kind;
      loadContentList("quickadd");
    });
  });
}

function bindContentManagers() {
  Object.entries(CONTENT_CONFIGS).forEach(([key, cfg]) => {
    $(cfg.selectId).addEventListener("change", () => (key === "datapacks" ? loadDatapackWorlds() : loadContentList(key)));
    $(cfg.addBtn).addEventListener("click", async () => {
      const versionId = $(cfg.selectId).value;
      if (!versionId) { toast("Нет версии", "Сначала создайте версию в разделе «Версии»", "error"); return; }
      try {
        const r = await state.api.add_content_files(versionId, cfg.kind);
        if (r.ok) {
          const parts = [];
          if (r.added) parts.push(`добавлено: ${r.added}`);
          if (r.already_present) parts.push(`уже были: ${r.already_present}`);
          if (r.errors && r.errors.length) parts.push(`ошибок: ${r.errors.length}`);
          const summary = parts.join(", ") || "ничего не изменилось";
          const kind = (r.errors && r.errors.length && !r.added) ? "error" : "success";
          toast(r.added || r.already_present ? "Готово" : "Не удалось добавить", summary, kind);
          if (r.errors && r.errors.length) console.warn("Ошибки при добавлении файлов:", r.errors);
          loadContentList(key);
        }
        else if (r.cancelled) {
          // Раньше при "отмене" мы вообще ничего не показывали — но
          // nexusHost иногда возвращает "пусто" из-за внутреннего сбоя
          // передачи результата между потоками, даже если файлы реально
          // были выбраны. Теперь клик по кнопке ВСЕГДА даёт видимый отклик.
          toast("Файлы не выбраны", "Диалог закрыт без выбора — если вы выбирали файлы, попробуйте ещё раз", "error");
        }
        else toast("Ошибка", r.error || "Не удалось добавить файлы", "error");
      } catch (err) {
        // Раньше необработанное исключение здесь означало, что кнопка
        // выглядела так, будто "ничего не делает" — теперь всегда есть
        // видимая обратная связь.
        toast("Ошибка", String(err), "error");
      }
    });
    $(cfg.folderBtn).addEventListener("click", async () => {
      const versionId = $(cfg.selectId).value;
      if (!versionId) return;
      try {
        const r = await state.api.open_content_folder(versionId, cfg.kind);
        if (r && !r.ok) toast("Ошибка", r.error || "Не удалось открыть папку", "error");
      } catch (err) {
        toast("Ошибка", String(err), "error");
      }
    });
    $(cfg.refreshBtn).addEventListener("click", () => loadContentList(key));
    if (cfg.browseBtn) {
      $(cfg.browseBtn).addEventListener("click", () => {
        const versionId = $(cfg.selectId).value;
        if (!versionId) { toast("Нет версии", "Сначала создайте версию в разделе «Версии»", "error"); return; }
        openBrowseModal(key, cfg, versionId);
      });
    }
  });
}

/* ============================================================ Поиск/установка через Modrinth */
let _browseState = { key: null, cfg: null, versionId: null, query: "", offset: 0, loading: false, selectedHit: null, mode: "search", total: 0 };
function readBrowseFavorites() {
  try { return JSON.parse(localStorage.getItem("nexusmc.modrinthFavorites") || "{}"); }
  catch (_) { return {}; }
}
function writeBrowseFavorite(hit, remove = false) {
  const favorites = readBrowseFavorites();
  if (remove) delete favorites[hit.project_id];
  else favorites[hit.project_id] = hit;
  try { localStorage.setItem("nexusmc.modrinthFavorites", JSON.stringify(favorites)); } catch (_) {}
  updateBrowseFavoritesCount();
}
function updateBrowseFavoritesCount() {
  $("browseFavoritesCount").textContent = Object.keys(readBrowseFavorites()).length;
}
function setBrowseMode(mode) {
  _browseState.mode = mode;
  document.querySelectorAll("[data-browse-mode]").forEach((b) => b.classList.toggle("active", b.dataset.browseMode === mode));
  $("browseSearchInput").placeholder = mode === "favorites" ? "Поиск в избранном…" : "Название мода, автора или описание…";
  $("browseFilters").classList.toggle("hidden", mode === "favorites");
  $("browseSortSelect").disabled = mode === "favorites";
  runBrowseSearch(true);
}
function openBrowseModal(key, cfg, versionId) {
  _browseState = { key, cfg, versionId, query: "", offset: 0, loading: false, selectedHit: null, mode: "search", total: 0 };
  $("browseModalTitle").textContent = `Modrinth · ${cfg.label}`;
  $("browseSearchInput").value = "";
  $("browseSortSelect").value = "relevance";
  $("browseLimitSelect").value = "20";
  $("browseMatchVersion").checked = true;
  $("browseMatchLoader").checked = true;
  $("browseOpenSource").checked = false;
  $("browseEnvironmentSelect").value = "";
  $("browseMinDownloads").value = "0";
  const entry = state.versions.find((v) => v.id === versionId);
  $("browseContextInfo").textContent = entry
    ? `${entry.mc_version}${entry.loader !== "vanilla" ? " · " + (LOADER_LABELS[entry.loader] || entry.loader) : ""}`
    : "Совместимость не ограничена";
  $("browseResultsList").innerHTML = "";
  updateBrowseFavoritesCount();
  setBrowseMode("search");
  closeBrowseDetail();
  $("browseModal").classList.remove("hidden");
}

function closeBrowseDetail() {
  $("browseDetailContent").classList.add("hidden");
  $("browseDetailEmpty").classList.remove("hidden");
  $("browseVersionsInline").innerHTML = "";
  $("browseAutoMatchStatus").textContent = "";
  $("browseAutoMatchStatus").className = "muted browse-automatch-status";
  $("browseProgressWrap").classList.add("hidden");
}

function renderBrowseHits(hits) {
  const list = $("browseResultsList");
  hits.forEach((hit) => {
    const row = document.createElement("div");
    row.className = "browse-result-row";
    row.dataset.projectId = hit.project_id;
    const desc = (hit.description || "").length > 110 ? hit.description.slice(0, 110) + "…" : (hit.description || "");
    const isFavorite = !!readBrowseFavorites()[hit.project_id];
    row.innerHTML = `
      <div class="browse-result-icon" style="${hit.icon_url ? `background-image:url('${hit.icon_url}')` : ""}"></div>
      <div class="browse-result-main">
        <div class="browse-result-title">${escapeHtml(hit.title)}</div>
        <div class="browse-result-desc">${escapeHtml(desc)}</div>
        <div class="browse-result-meta">\u2193 ${fmtNumber(hit.downloads)}${hit.author ? " · " + escapeHtml(hit.author) : ""}${hit.follows ? " · \u2605 " + fmtNumber(hit.follows) : ""}</div>
      </div>
      <button class="browse-fav-btn ${isFavorite ? "active" : ""}" title="${isFavorite ? "Убрать из избранного" : "В избранное"}" aria-label="${isFavorite ? "Убрать из избранного" : "В избранное"}">${isFavorite ? "\u2605" : "\u2606"}</button>`;
    row.addEventListener("click", () => selectBrowseHit(hit, row));
    row.querySelector(".browse-fav-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      const wasFavorite = !!readBrowseFavorites()[hit.project_id];
      writeBrowseFavorite(hit, wasFavorite);
      const btn = row.querySelector(".browse-fav-btn");
      btn.classList.toggle("active", !wasFavorite);
      btn.textContent = wasFavorite ? "\u2606" : "\u2605";
      btn.title = wasFavorite ? "В избранное" : "Убрать из избранного";
      btn.setAttribute("aria-label", btn.title);
      if (_browseState.mode === "favorites" && wasFavorite) row.remove();
    });
    list.appendChild(row);
  });
}

async function runBrowseSearch(reset) {
  if (_browseState.loading && !reset) return;
  if (reset) {
    _browseState.offset = 0;
    _browseState.loading = false;
    _browseState.requestId = (_browseState.requestId || 0) + 1;
  }
  const requestId = _browseState.requestId || 0;
  _browseState.query = $("browseSearchInput").value.trim();
  const list = $("browseResultsList");
  const limit = Number($("browseLimitSelect").value) || 20;
  if (_browseState.mode === "favorites") {
    const query = _browseState.query.toLowerCase();
    const hits = Object.values(readBrowseFavorites()).filter((h) =>
      !query || `${h.title} ${h.author || ""} ${h.description || ""}`.toLowerCase().includes(query));
    const shown = Math.min(hits.length, reset ? limit : _browseState.offset + limit);
    if (reset) list.innerHTML = "";
    if (!hits.length) list.innerHTML = `<div class="browse-empty-state"><b>Избранное пока пусто</b><span>Нажмите \u2606 на карточке проекта, чтобы сохранить его здесь.</span></div>`;
    else renderBrowseHits(hits.slice(reset ? 0 : _browseState.offset, shown));
    _browseState.offset = shown;
    $("browseResultCount").textContent = `${shown} в избранном`;
    $("browseLoadMore").classList.toggle("hidden", shown >= hits.length);
    return;
  }
  if (reset) list.innerHTML = `<div class="browse-empty-state">Ищем проекты…</div>`;
  _browseState.loading = true;
  $("browseLoadMore").disabled = true;
  $("browseLoadMore").textContent = "Загружаем…";
  try {
    const res = await state.api.browse_content({
      kind: _browseState.cfg.kind, query: _browseState.query,
      version_id: _browseState.versionId, offset: _browseState.offset,
      index: $("browseSortSelect").value, limit,
      match_version: $("browseMatchVersion").checked,
      match_loader: $("browseMatchLoader").checked,
      environment: $("browseEnvironmentSelect").value,
      min_downloads: Number($("browseMinDownloads").value) || 0,
      open_source: $("browseOpenSource").checked,
    });
    if (requestId !== _browseState.requestId) return;
    _browseState.loading = false;
    if (!res.ok) { list.innerHTML = `<div class="browse-empty-state">Ошибка поиска: ${escapeHtml(res.error || "Неизвестная ошибка")}</div>`; return; }
    if (reset) list.innerHTML = "";
    _browseState.total = Number(res.total_hits) || 0;
    if (!res.hits.length && reset) list.innerHTML = `<div class="browse-empty-state"><b>Ничего не найдено</b><span>Попробуйте изменить запрос или ослабить фильтры.</span></div>`;
    else renderBrowseHits(res.hits);
    _browseState.offset += res.hits.length;
    $("browseResultCount").textContent = `${fmtNumber(_browseState.offset)} из ${fmtNumber(_browseState.total)}`;
    $("browseLoadMore").classList.toggle("hidden", _browseState.offset >= _browseState.total);
  } catch (err) {
    if (requestId !== _browseState.requestId) return;
    _browseState.loading = false;
    list.innerHTML = `<div class="browse-empty-state">Ошибка поиска: ${escapeHtml(String(err))}</div>`;
  } finally {
    if (requestId === _browseState.requestId) {
      $("browseLoadMore").disabled = false;
      $("browseLoadMore").textContent = "Показать ещё";
    }
  }
}

function fmtNumber(n) {
  n = Number(n) || 0;
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

function bindBrowseModal() {
  $("browseModalClose").addEventListener("click", () => $("browseModal").classList.add("hidden"));
  $("browseSearchInput").addEventListener("input", debounce(() => runBrowseSearch(true), 350));
  $("browseClearBtn").addEventListener("click", () => { $("browseSearchInput").value = ""; runBrowseSearch(true); $("browseSearchInput").focus(); });
  $("browseLoadMore").addEventListener("click", () => runBrowseSearch(false));
  $("browseResultsList").addEventListener("scroll", (e) => {
    const el = e.target;
    if (_browseState.mode === "search" && el.scrollTop + el.clientHeight > el.scrollHeight - 200) runBrowseSearch(false);
  });
  document.querySelectorAll("[data-browse-mode]").forEach((b) => b.addEventListener("click", () => setBrowseMode(b.dataset.browseMode)));
  ["browseSortSelect", "browseLimitSelect", "browseMatchVersion", "browseMatchLoader", "browseOpenSource", "browseEnvironmentSelect", "browseMinDownloads"].forEach((id) => {
    $(id).addEventListener("change", () => runBrowseSearch(true));
  });
  $("browseResetFilters").addEventListener("click", () => {
    $("browseSortSelect").value = "relevance"; $("browseLimitSelect").value = "20";
    $("browseMatchVersion").checked = true; $("browseMatchLoader").checked = true;
    $("browseOpenSource").checked = false; $("browseEnvironmentSelect").value = "";
    $("browseMinDownloads").value = "0"; runBrowseSearch(true);
  });

  $("browseAutoMatchBtn").addEventListener("click", () => autoMatchBrowseVersion());

  document.querySelectorAll("#browseFilterChips .chip").forEach((chip) => {
    chip.addEventListener("click", async () => {
      document.querySelectorAll("#browseFilterChips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      await loadBrowseVersionsForSelected(chip.dataset.filter === "all");
    });
  });
}

/* Выбор проекта слева -> подробности справа (как в NexusBlue) */
async function selectBrowseHit(hit, rowEl) {
  _browseState.selectedHit = hit;
  document.querySelectorAll("#browseResultsList .browse-result-row").forEach((r) => r.classList.remove("selected"));
  if (rowEl) rowEl.classList.add("selected");

  $("browseDetailEmpty").classList.add("hidden");
  $("browseDetailContent").classList.remove("hidden");
  $("browseDetailIcon").style.backgroundImage = hit.icon_url ? `url('${hit.icon_url}')` : "none";
  $("browseDetailTitle").textContent = hit.title;
  $("browseDetailAuthor").textContent = hit.author ? `Автор: ${hit.author}` : "";
  $("browseDetailDesc").textContent = hit.description || "";
  $("browseDetailStats").innerHTML = `<span><b>${fmtNumber(hit.downloads)}</b> скачиваний</span>`;
  $("browseGallery").classList.add("hidden");
  $("browseDeps").classList.add("hidden");
  loadBrowseProjectDetails(hit);
  $("browseAutoMatchStatus").textContent = "";
  $("browseAutoMatchStatus").className = "muted browse-automatch-status";
  $("browseProgressWrap").classList.add("hidden");
  document.querySelectorAll("#browseFilterChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.filter === "current"));

  await loadBrowseVersionsForSelected(false);
}

async function loadBrowseVersionsForSelected(allVersions) {
  const hit = _browseState.selectedHit;
  if (!hit) return;
  const listEl = $("browseVersionsInline");
  listEl.innerHTML = `<div class="muted" style="padding:12px;">Загрузка версий…</div>`;
  try {
    const res = await state.api.get_browse_versions(hit.project_id, _browseState.versionId, allVersions, _browseState.cfg.kind);
    _browseState.lastVersionsRes = res;
    if (!res.ok) { listEl.innerHTML = `<div class="muted" style="padding:12px;">Ошибка: ${escapeHtml(res.error || "")}</div>`; return; }
    if (!res.versions.length) { listEl.innerHTML = `<div class="muted" style="padding:12px;">Нет доступных версий</div>`; return; }
    if (!allVersions && !res.matched_current) {
      listEl.innerHTML = `<div class="muted" style="padding:8px 2px;">Точного совпадения под нашу версию нет — показаны все версии проекта:</div>` +
        renderBrowseVersionRows(res.versions);
    } else {
      listEl.innerHTML = renderBrowseVersionRows(res.versions);
    }
    bindBrowseVersionButtons(res.versions);
    // что нужно, чтобы заработала лучшая подходящая версия
    if (res.versions.length && (allVersions ? false : res.matched_current)) showBrowseDeps(res.versions[0]);
    else $("browseDeps").classList.add("hidden");
  } catch (err) {
    listEl.innerHTML = `<div class="muted" style="padding:12px;">Ошибка: ${escapeHtml(String(err))}</div>`;
  }
}

function renderBrowseVersionRows(versions) {
  return versions.map((v, idx) => `
    <div class="browse-version-row">
      <div class="browse-version-main">
        <div class="browse-version-name">${escapeHtml(v.name)}</div>
        <div class="browse-version-sub">${(v.game_versions || []).slice(0, 4).join(", ")}${v.loaders && v.loaders.length ? " · " + v.loaders.join(", ") : ""} · ${fmtSize(v.filesize)}</div>
      </div>
      <button class="btn btn-accent btn-sm browse-version-download" data-idx="${idx}">Скачать</button>
    </div>`).join("");
}

function bindBrowseVersionButtons(versions) {
  $("browseVersionsInline").querySelectorAll(".browse-version-download").forEach((btn) => {
    btn.addEventListener("click", () => installBrowsedVersion(versions[Number(btn.dataset.idx)]));
  });
}

/* "Подобрать на нашу версию" — честно сообщает, если совместимой версии нет */
async function autoMatchBrowseVersion() {
  const hit = _browseState.selectedHit;
  if (!hit) return;
  const statusEl = $("browseAutoMatchStatus");
  statusEl.className = "muted browse-automatch-status";
  statusEl.textContent = "Подбираем версию…";

  const res = await state.api.get_browse_versions(hit.project_id, _browseState.versionId, false, _browseState.cfg.kind);
  if (!res.ok) {
    statusEl.className = "muted browse-automatch-status fail";
    statusEl.textContent = "Ошибка: " + (res.error || "");
    return;
  }
  if (res.matched_current && res.versions.length) {
    statusEl.className = "muted browse-automatch-status ok";
    statusEl.textContent = `Найдена подходящая версия: ${res.versions[0].name} — начинаем загрузку…`;
    document.querySelectorAll("#browseFilterChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.filter === "current"));
    $("browseVersionsInline").innerHTML = renderBrowseVersionRows(res.versions);
    bindBrowseVersionButtons(res.versions);
    installBrowsedVersion(res.versions[0]);
  } else {
    const entry = state.versions.find((v) => v.id === _browseState.versionId);
    const target = entry ? `${entry.mc_version}${entry.loader !== "vanilla" ? " · " + (LOADER_LABELS[entry.loader] || entry.loader) : ""}` : "выбранную версию";
    statusEl.className = "muted browse-automatch-status fail";
    statusEl.textContent = `Совместимая версия под ${target} не найдена. Можно посмотреть все версии проекта ниже — но производитель мода их под нашу версию не выпускал.`;
  }
}

let _browseInstallDownloadId = null;
let _browseLastInstalled = null;

async function loadBrowseProjectDetails(hit) {
  let res;
  try { res = await state.api.get_browse_project(hit.project_id); } catch (e) { return; }
  if (!res || !res.ok || _browseState.selectedHit !== hit) return;
  const p = res.project;
  const author = p.author
    ? `<span>Автор: <button class="author-link" id="browseAuthorLink" title="Открыть страницу автора в браузере">${p.author.avatar_url ? `<span class="author-avatar" style="background-image:url('${p.author.avatar_url}')"></span>` : ""}${escapeHtml(p.author.name)}</button></span>`
    : "";
  $("browseDetailStats").innerHTML = `
    <span><b>${fmtNumber(p.downloads)}</b> скачиваний</span>
    <span><b>${fmtNumber(p.followers)}</b> подписчиков</span>
    ${author}
    <span><button class="author-link" id="browseProjectLink">Страница на Modrinth</button></span>`;
  $("browseDetailAuthor").textContent = "";
  const al = $("browseAuthorLink");
  if (al) al.addEventListener("click", () => state.api.open_url(p.author.url));
  $("browseProjectLink").addEventListener("click", () => state.api.open_url(p.url));
  const gal = $("browseGallery");
  if (p.gallery && p.gallery.length) {
    gal.innerHTML = p.gallery.map((g, i) => `<button class="gallery-thumb" data-i="${i}" title="${escapeHtml(g.title || "Скриншот")}" style="background-image:url('${g.url}')"></button>`).join("");
    gal.querySelectorAll(".gallery-thumb").forEach((b) => b.addEventListener("click", () => openImageViewer(p.gallery, Number(b.dataset.i))));
    gal.classList.remove("hidden");
  } else gal.classList.add("hidden");
}

/* ---------------- Скриншот на весь экран ---------------- */
let _viewer = { items: [], i: 0 };
function openImageViewer(items, i) {
  _viewer = { items, i };
  showViewerImage();
  $("imageViewer").classList.remove("hidden");
}
function showViewerImage() {
  const it = _viewer.items[_viewer.i];
  $("imageViewerImg").src = it.raw_url || it.url;
  $("imageViewerCaption").textContent = [it.title, `${_viewer.i + 1} из ${_viewer.items.length}`].filter(Boolean).join(" — ");
  $("imageViewerPrev").classList.toggle("hidden", _viewer.items.length < 2);
  $("imageViewerNext").classList.toggle("hidden", _viewer.items.length < 2);
}
function stepViewer(d) { _viewer.i = (_viewer.i + d + _viewer.items.length) % _viewer.items.length; showViewerImage(); }
function closeImageViewer() { $("imageViewer").classList.add("hidden"); $("imageViewerImg").src = ""; }
function bindImageViewer() {
  $("imageViewerClose").addEventListener("click", closeImageViewer);
  $("imageViewerPrev").addEventListener("click", (e) => { e.stopPropagation(); stepViewer(-1); });
  $("imageViewerNext").addEventListener("click", (e) => { e.stopPropagation(); stepViewer(1); });
  $("imageViewer").addEventListener("click", (e) => { if (e.target.id === "imageViewer") closeImageViewer(); });
  document.addEventListener("keydown", (e) => {
    if ($("imageViewer").classList.contains("hidden")) return;
    if (e.key === "Escape") closeImageViewer();
    else if (e.key === "ArrowLeft") stepViewer(-1);
    else if (e.key === "ArrowRight") stepViewer(1);
  });
}

/* ---------------- Зависимости: что нужно поставить, чтобы работало ---------------- */
function renderDepsBlock(el, res, versionId, onDone) {
  const deps = (res && res.deps) || [];
  const notes = (res && res.notes) || [];
  if (!deps.length && !notes.length) { el.classList.add("hidden"); return; }
  const missing = deps.filter((d) => !d.installed);
  el.classList.toggle("ok", !missing.length && !notes.length);
  el.innerHTML = `
    <div class="deps-notice-title">${missing.length || notes.length ? "Чтобы это заработало, нужно:" : "Всё нужное уже установлено"}</div>
    ${notes.map((n) => `<div class="deps-row"><span class="deps-name">${escapeHtml(n)}</span></div>`).join("")}
    ${deps.map((d) => `
      <div class="deps-row">
        <span class="deps-icon" ${d.icon_url ? `style="background-image:url('${d.icon_url}')"` : ""}></span>
        <span class="deps-name">${escapeHtml(d.title)}${d.required_by ? `<small>нужен для ${escapeHtml(d.required_by)}</small>` : ""}</span>
        ${d.installed ? `<span class="deps-ok">установлен</span>` : `<button class="btn btn-ghost btn-sm dep-install" data-id="${escapeHtml(d.project_id)}">Установить</button>`}
      </div>`).join("")}
    ${missing.length > 1 ? `<div class="deps-actions"><button class="btn btn-accent btn-sm dep-install-all">Установить всё нужное</button></div>` : ""}`;
  el.classList.remove("hidden");
  const install = async (ids, btn) => {
    if (btn) { btn.disabled = true; btn.textContent = "Ставим…"; }
    let total = 0; const errors = [];
    for (const id of ids) {
      const r = await state.api.install_dependency(versionId, id);
      if (r.ok) total += (r.installed || []).length; else errors.push(r.error);
    }
    if (errors.length) toast("Не всё удалось поставить", errors.join("; "), "error", 7000);
    if (total) toast("Установлено", `Модов добавлено: ${total} (вместе с их зависимостями)`, "success");
    onDone && onDone();
  };
  el.querySelectorAll(".dep-install").forEach((b) => b.addEventListener("click", () => install([b.dataset.id], b)));
  const all = el.querySelector(".dep-install-all");
  if (all) all.addEventListener("click", () => install(missing.map((d) => d.project_id), all));
}

async function showBrowseDeps(mrVersion) {
  const hit = _browseState.selectedHit;
  let res;
  try { res = await state.api.check_dependencies(_browseState.versionId, _browseState.cfg.kind, mrVersion.id); } catch (e) { return; }
  if (_browseState.selectedHit !== hit || !res || !res.ok) return;
  renderDepsBlock($("browseDeps"), res, _browseState.versionId, () => showBrowseDeps(mrVersion));
}

async function checkContentDeps(key) {
  const noticeId = { mods: "modsDepsNotice", shaders: "shadersDepsNotice" }[key];
  if (!noticeId) return;
  const versionId = $(CONTENT_CONFIGS[key].selectId).value;
  const el = $(noticeId);
  if (!versionId) { el.classList.add("hidden"); return; }
  let res;
  try { res = await state.api.check_installed_dependencies(versionId, CONTENT_CONFIGS[key].kind); } catch (e) { return; }
  if(versionId!==$(CONTENT_CONFIGS[key].selectId).value|| (key==="mods"&&modsPack()?.launch_overrides?.mod_deps===false))return;
  if (!res || !res.ok || (!res.missing.length && !res.notes.length)) { el.classList.add("hidden"); return; }
  res.deps = res.missing;  // в разделе показываем только недостающее
  renderDepsBlock(el, res, versionId, () => { loadContentList("mods"); checkContentDeps(key); });
}

async function installBrowsedVersion(version) {
  _browseLastInstalled = version;
  const downloadId = "browse_" + Math.random().toString(36).slice(2, 10);
  _browseInstallDownloadId = downloadId;
  $("browseProgressWrap").classList.remove("hidden");
  $("browseProgressFill").style.width = "0%";
  $("browseProgressText").textContent = "Начало загрузки…";

  const res = await state.api.install_browsed_item(_browseState.versionId, _browseState.cfg.kind, downloadId, version.filename, version.file_url);
  if (!res.ok) {
    toast("Ошибка", res.error || "Не удалось начать загрузку", "error");
    $("browseProgressWrap").classList.add("hidden");
  }
}

function handleBrowseDownloadEvent(payload) {
  if (payload.id !== _browseInstallDownloadId) return;
  if (payload.status === "progress") {
    const pct = Math.round((payload.progress || 0) * 100);
    $("browseProgressFill").style.width = pct + "%";
    $("browseProgressText").textContent = `Загрузка… ${pct}%`;
  } else if (payload.status === "done") {
    $("browseProgressFill").style.width = "100%";
    $("browseProgressText").textContent = "Готово!";
    toast("Установлено", "Файл добавлен", "success");
    if (_browseState.key) loadContentList(_browseState.key);
    // не закрываем окно сразу: сначала проверим, всё ли нужное для работы есть
    if (_browseLastInstalled && ["mods", "shaderpacks"].includes(baseKind(_browseState.cfg.kind))) {
      showBrowseDeps(_browseLastInstalled);
      $("browseProgressText").textContent = "Готово! Проверьте блок «Чтобы это заработало» выше.";
    } else {
      setTimeout(() => { $("browseModal").classList.add("hidden"); }, 900);
    }
  } else if (payload.status === "error") {
    $("browseProgressText").textContent = "Ошибка: " + payload.error;
    toast("Ошибка установки", payload.error, "error");
  }
}

function contentPrompt(list,symbol,title,hint,action,run){
  const block=document.createElement("div");
  block.className="content-prompt";
  block.innerHTML=icon(symbol)+"<strong></strong><p></p><button class='btn btn-ghost btn-sm'></button>";
  block.querySelector("strong").textContent=title;
  block.querySelector("p").textContent=hint;
  const button=block.querySelector("button");
  button.textContent=action;button.onclick=run;
  list.replaceChildren(block);
}
async function loadContentList(key) {
  const cfg = CONTENT_CONFIGS[key];
  const versionId = $(cfg.selectId).value;
  const list = $(cfg.listId);
  if (!versionId) { list.innerHTML = `<div class="muted">Сначала создайте версию во вкладке «Версии»</div>`; return; }
  const requestKind = cfg.kind;
  const request=cfg.request=(cfg.request||0)+1;
  list.innerHTML = `<div class="muted">Загрузка…</div>`;
  let res;
  try {
    res = await state.api.list_content(versionId, cfg.kind);
  } catch (err) {
    list.innerHTML = `<div class="muted">Не удалось прочитать папку: ${escapeHtml(String(err))}</div>`;
    return;
  }
  if (cfg.request!==request || $(cfg.selectId).value!==versionId || cfg.kind !== requestKind) return; // пока грузили, переключили тип в «Быстром добавлении»
  if (!res.ok) { list.innerHTML = `<div class="muted">Не удалось прочитать папку${res.error ? ": " + escapeHtml(res.error) : ""}</div>`; return; }
  if (!res.items.length) {
    const none = { mods: "модов", resourcepacks: "ресурс-паков", shaderpacks: "шейдеров", saves: "миров", datapacks: "датапаков" }[baseKind(cfg.kind)] || "файлов";
    const kind=baseKind(cfg.kind);
    const browse=!!cfg.browseBtn;
    contentPrompt(list,({mods:"cube",resourcepacks:"folder",saves:"globe",shaderpacks:"shirt",datapacks:"grid"})[kind]||"folder",
      "Пока нет "+none, browse?"Найдите проект в каталоге или добавьте файлы с компьютера.":"Выберите папку сохранения Minecraft на компьютере.",
      browse?"Открыть каталог":"Добавить мир",()=>kind==="datapacks"?$(cfg.browseBtn).click():browse?openStore(cfg.kind,versionId):$(cfg.addBtn).click());
    return;
  }

  const canToggle = cfg.kind !== "saves";
  list.innerHTML = res.items.map((it) => {
    const iconStyle = it.icon_data_url ? `style="background-image:url('${it.icon_data_url}')"` : "";
    return `
    <div class="content-row ${it.enabled ? "" : "disabled"}" data-filename="${escapeHtml(it.filename)}">
      <div class="content-icon" ${iconStyle}></div>
      <div class="content-main">
        <div class="content-title">${escapeHtml(it.name || it.filename)}</div>
        <div class="content-sub">
          ${it.version && it.version !== "?" ? `<span>v${escapeHtml(it.version)}</span>` : ""}
          ${it.mc_version_range ? `<span>для ${escapeHtml(it.mc_version_range)}</span>` : ""}
          <span>${fmtSize(it.size)}</span>
          ${it.enabled ? "" : `<span class="state-off">выключен</span>`}
        </div>
      </div>
      <div class="row-actions">
        ${key === "mods" && it.configurable ? `<button class="icon-btn cfg-btn" title="Настройки мода">${icon("gear")}</button>` : ""}
        ${canToggle ? `<button class="icon-btn toggle-btn" title="${it.enabled ? "Выключить (файл останется)" : "Включить"}">${icon(it.enabled ? "pause" : "play")}</button>` : ""}
        <button class="icon-btn del-btn" title="Удалить">${icon("trash")}</button>
      </div>
    </div>`;
  }).join("");

  if ((key==="mods" && modsPack()?.launch_overrides?.mod_deps!==false) || key==="shaders")checkContentDeps(key);
  list.querySelectorAll(".content-row").forEach((row, idx) => {
    const filename = row.dataset.filename;
    const item = res.items[idx];row.dataset.size=item.size||0;
    row.querySelector(".content-main").addEventListener("click", () => openContentInfoModal(item, cfg.kind));
    const cfgBtn = row.querySelector(".cfg-btn");
    if (cfgBtn) cfgBtn.addEventListener("click", (e) => { e.stopPropagation(); openModConfig(versionId, filename, item); });
    const toggleBtn = row.querySelector(".toggle-btn");
    if (toggleBtn) toggleBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const changed=await state.api.toggle_content(versionId, cfg.kind, filename);
      if(!changed.ok)toast("Не удалось переключить файл",changed.error,"error");
      loadContentList(key);
    });
    row.querySelector(".del-btn").addEventListener("click", async (e) => {
      e.stopPropagation();
      const ok = state.config.confirm_delete === false || await askConfirm("Удалить файл?", `«${filename}» будет удалён безвозвратно.`);
      if (!ok) return;
      await state.api.delete_content(versionId, cfg.kind, filename);
      loadContentList(key);
    });
  });
}

/* ============================================================ Настройки */
function bindLauncherUpdates(boot){
  const check=$("checkLauncherUpdate"),run=$("installLauncherUpdate"),auto=$("autoLauncher"),label=$("updateStatus");
  const tags={stable:"Релиз",rc:"Предрелиз",alpha:"Альфа",beta:"Бета",test:"Тест"};
  const {channel,build}=boot.release||{channel:"test",build:0};
  const badge=$("releaseBadge");
  badge.textContent=channel==="stable"?tags[channel]:"Тестовая · "+tags[channel];
  badge.dataset.channel=channel;
  $("releaseDetail").textContent="Сборка "+build+" · "+(channel==="stable"?"Стабильная версия":"Тестовый выпуск. Перед игрой сохраните копию миров.");
  const history=[[322,"1.1.0","stable","Вход через Ely.by, новая иконка и определение объёма ОЗУ. Каталог Modrinth загружается автоматически."],[321,"1.0.0","stable","Первый стабильный выпуск после тестирования ветки 3.x."],[320,"3.2.0","rc","Раздел обновлений и переход на новую нумерацию."],[310,"3.1.0","beta","Подписанные обновления через Cloudflare."],[0,"Ранние сборки","alpha","Первые версии интерфейса и установщика."]];
  for(const [id,title,kind,note] of history){
    if(id>build)continue;
    const row=document.createElement("article");
    row.innerHTML="<strong></strong><b></b><p class='hint'></p>";
    row.firstChild.textContent=title+(id===build?" · установлена":"");
    row.children[1].textContent=tags[kind];row.children[1].dataset.channel=kind;
    row.lastChild.textContent=note;$("releaseHistory").append(row);
  }
  let next="";
  auto.checked=state.config.auto_launcher!==false;
  auto.onchange=()=>persistPreferences({auto_launcher:auto.checked});
  async function refresh(background){
    if(check.disabled)return;
    check.disabled=true;run.classList.add("hidden");
    label.textContent="Проверяем и загружаем обновления…";
    try{
      const result=await state.api.check_launcher();
      if(!result.ok)throw Error(result.error);
      next=result.available?result.version:"";
      label.textContent=next?"Загружена версия "+next+" · "+tags[result.channel]:"Установлена актуальная версия";
      run.classList.toggle("hidden",!next);
      if(next&&background)toast("Доступна NexusMC "+next,"Откройте Настройки → Обновления","info",9000);
    }catch(e){label.textContent="Не удалось проверить обновления. "+e.message}
    finally{check.disabled=false}
  }
  check.onclick=()=>refresh(false);
  run.onclick=async()=>{
    if(!next||!await askConfirm("Обновить NexusMC до "+next+"?","Установщик проверен. Когда откроется мастер, закройте лаунчер и нажмите «Обновить».","Открыть мастер"))return;
    run.disabled=check.disabled=true;
    label.textContent="Проверяем установщик…";
    try{
      const r=await state.api.update_launcher(next);
      if(!r.ok)throw Error(r.error);
      label.textContent="Мастер открыт. Закройте лаунчер перед обновлением.";
    }catch(e){label.textContent=e.message}
    finally{run.disabled=check.disabled=false}
  };
  if(!boot.self_test&&window.nexusNative&&auto.checked)setTimeout(()=>{if(auto.checked)refresh(true)},4500);
}
function bindDeveloper(){
  let clicks=0, deadline=0, timer, pending=false;
  function hide(){
    clearInterval(timer);
    deadline=clicks=0;
    $("devTab").hidden=$("settingsTab-developer").hidden=$("importClient").hidden=true;
    $("devImports").checked=false;
    if($("devTab").classList.contains("active"))document.querySelector('[data-tab="general"]').click();
    else $("settingsSearch").oninput?.();
  }
  function tick(){
    const left=Math.ceil((deadline-Date.now())/1000);
    if(left<=0){
      hide();
      state.api.developer_mode("stop");
      toast("Сеанс разработчика завершён","Для входа снова нажмите логотип пять раз","info");
      return;
    }
    $("devClock").textContent=[Math.floor(left/60),left%60].map(n=>String(n).padStart(2,"0")).join(":");
  }
  $("devLogo").onclick=async()=>{
    if(pending)return;
    if(deadline){tick();if(!deadline)return}
    else{
      if(++clicks<5)return;
      clicks=0;
      pending=true;
      try{
        const r=await state.api.developer_mode("start");
        if(!r.remaining)return toast("Не удалось открыть режим",r.error||"","error");
        deadline=Date.now()+r.remaining;
        $("devTab").hidden=$("settingsTab-developer").hidden=false;
        $("devImports").checked=r.imports;
        $("importClient").hidden=!r.imports;
        tick();timer=setInterval(tick,1000);
      }finally{pending=false}
    }
    switchView("settings");
    $("devTab").click();
    $("devTab").scrollIntoView({block:"nearest"});
  };
  window.addEventListener("focus",()=>{if(deadline)tick()});
  $("devStop").onclick=()=>{hide();state.api.developer_mode("stop")};
  $("devImports").onchange=async e=>{
    const input=e.target;
    input.disabled=true;
    try{
      const r=await state.api.developer_mode("imports",input.checked);
      if(!deadline||!r.ok)return hide();
      input.checked=r.imports;
      $("importClient").hidden=!r.imports;
    }finally{input.disabled=false}
  };
  $("importClient").onclick=async()=>{
    const v=state.versions.find(v=>v.id===inspectedVersionId);
    if(!v||v.status!=="ready"||$("versionInspector").classList.contains("hidden"))return toast("Нужна установленная версия","Выберите готовую сборку слева","info");
    if(!await askConfirm("Свой клиент Minecraft "+v.mc_version,"Выберите клиентский JAR для Vanilla "+v.mc_version+". При запуске он сможет выполнять код на компьютере. Используйте только файлы, которым доверяете.","Выбрать JAR"))return;
    if(!deadline||!$("devImports").checked)return;
    $("importClient").disabled=true;
    try{
      const r=await state.api.import_client(v.id);
      if(r.cancelled)return;
      if(!r.ok)return toast("Ошибка импорта",r.error,"error",8000);
      state.versions.push(r.version);
      inspectedVersionId=r.version.id;
      $("versionSearch").value="";
      $("libraryFilter").value="all";
      renderVersionsList();renderHome();refreshContentVersionSelects();
      $("versionsList").querySelector('[aria-pressed="true"]')?.scrollIntoView({block:"nearest"});
      toast("Версия добавлена",r.version.name,"success");
    }finally{$("importClient").disabled=false}
  };
}
function bindSettings() {
  bindDeveloper();
  bindStorage();
  const proxy=$("gameProxy"), status=$("proxyStatus");
  function showProxy(value){
    proxy.value=value;
    status.textContent=value?"Адрес сохранён · "+value:"Прокси отключён";
  }
  showProxy(state.config.game_socks5||"");
  async function saveProxy(value){
    try{
      const r=await state.api.set_config({game_socks5:value});
      if(!r.ok)throw Error(r.error||"Не удалось сохранить адрес");
      state.config.game_socks5=value;
      showProxy(value);
    }catch(e){status.textContent=e.message}
  }
  $("proxySave").onclick=()=>saveProxy(proxy.value.trim());
  $("proxyOff").onclick=()=>saveProxy("");
  $("gameDirInput").value = state.config.game_dir_root || "";
  $("themeSelect").value = ["dark", "light", "system"].includes(state.config.theme) ? state.config.theme : "dark";
  $("themeSelect").addEventListener("change", (e) => {
    state.config.theme = e.target.value;
    applyTheme();
    state.api.set_config({ theme: e.target.value });
  });
  $("accentColorInput").value = state.config.accent_color || "#FF8A3D";
  $("accentColorInput").addEventListener("input", (e) => setAccentColor(e.target.value));
  $("accentColorInput").addEventListener("change", (e) => {
    state.config.accent_color = e.target.value;
    state.api.set_config({ accent_color: e.target.value });
  });
  $("accentResetBtn").addEventListener("click", () => {
    $("accentColorInput").value = "#FF8A3D";
    setAccentColor("#FF8A3D");
    state.config.accent_color = "#FF8A3D";
    state.api.set_config({ accent_color: "#FF8A3D" });
  });
  $("gameDirBrowse").addEventListener("click", async () => {
    const r = await state.api.choose_folder();
    if (r.ok) {
      $("gameDirInput").value = r.path;
      await state.api.set_config({ game_dir_root: r.path });
      toast("Сохранено", "Папка лаунчера обновлена", "success");
    }
  });

  $("radiusSlider").value = state.config.radius ?? 10;
  $("radiusValue").textContent = $("radiusSlider").value;
  $("radiusSlider").addEventListener("input", (e) => {
    $("radiusValue").textContent = e.target.value;
    setRadius(e.target.value);
  });
  $("radiusSlider").addEventListener("change", (e) => persistPreferences({radius:Number(e.target.value)}));

  document.querySelectorAll("#densityChips .chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.density === (state.config.density || "comfortable"));
    chip.addEventListener("click", () => {
      document.querySelectorAll("#densityChips .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      document.documentElement.setAttribute("data-density", chip.dataset.density);
      state.config.density=chip.dataset.density; state.api.set_config({ density: chip.dataset.density });
    });
  });

  setRam("defaultRamSlider",state.config.max_ram_default || 4096);
  $("defaultRamValue").textContent = $("defaultRamSlider").value;
  $("defaultRamSlider").addEventListener("input", (e) => { $("defaultRamValue").textContent = e.target.value; });
  $("defaultRamSlider").addEventListener("change", (e) => {state.config.max_ram_default=Number(e.target.value);state.api.set_config({max_ram_default:state.config.max_ram_default})});

  $("smoothGameChk").checked = state.config.smooth_game !== false;
  $("smoothGameChk").addEventListener("change", (e) => {
    state.config.smooth_game = e.target.checked;
    state.api.set_config({ smooth_game: e.target.checked });
  });

  const savedWidth = state.config.default_window_width || "";
  const savedHeight = state.config.default_window_height || "";
  const resolutionValue = savedWidth && savedHeight ? `${savedWidth}x${savedHeight}` : "";
  $("defaultResolutionSelect").value = resolutionValue;
  $("defaultResolutionSelect").addEventListener("change", (e) => {
    const [width, height] = e.target.value ? e.target.value.split("x").map(Number) : [null, null];
    state.config.default_window_width = width;
    state.config.default_window_height = height;
    state.api.set_config({ default_window_width: width, default_window_height: height });
  });
  $("checkUpdateSettingsChk").checked = state.config.update_client !== false;
  $("checkUpdateSettingsChk").addEventListener("change", (e) => {
    state.config.update_client = e.target.checked;
    showShelf(currentPack());
    state.api.set_config({ update_client: e.target.checked });
  });

  $("animationsChk").checked = state.config.animations !== false;
  $("animationsChk").addEventListener("change", (e) => {
    document.documentElement.setAttribute("data-anim", e.target.checked ? "on" : "off");
    state.config.animations=e.target.checked; state.api.set_config({ animations: e.target.checked });
  });

  $("gradientBgChk").checked = !!state.config.gradient_bg;
  $("gradientBgChk").addEventListener("change", e => {
    state.config.gradient_bg = e.target.checked;
    document.documentElement.classList.toggle("gradient-background", e.target.checked);
    state.api.set_config({gradient_bg:e.target.checked});
  });
  const pickWallpaper = async slot => {
    const r = await state.api.choose_wallpaper(slot);
    if (r && r.ok) {
      state.config[`wallpaper_${slot}`] = r.path;
      applyPreferences();
    }
  };
  $("wallpaperDayBtn").addEventListener("click", () => pickWallpaper("day"));
  $("wallpaperNightBtn").addEventListener("click", () => pickWallpaper("night"));
  $("wallpaperResetBtn").addEventListener("click", async () => {
    await state.api.reset_wallpaper("day"); await state.api.reset_wallpaper("night");
    state.config.wallpaper_day = state.config.wallpaper_night = null; applyPreferences();
  });

  $("closeOnLaunchChk").checked = !!state.config.close_on_launch;
  $("closeOnLaunchChk").addEventListener("change", (e) => state.api.set_config({ close_on_launch: e.target.checked }));

  $("confirmDeleteChk").checked = state.config.confirm_delete !== false;
  $("confirmDeleteChk").addEventListener("change", (e) => state.api.set_config({ confirm_delete: e.target.checked }));

  $("clearCacheBtn").addEventListener("click", async () => {
    if(!await askConfirm("Очистить кэш и временные файлы?","Следующая проверка ресурсов может занять больше времени. Сборки и миры сохранятся."))return;
    const r = await state.api.clear_launcher_cache();
    if (r.ok) {toast("Готово", "Кэш очищен", "success");if($("dataUsage").children.length)scanStorage()}
    else toast("Кэш не очищен",r.error,"error");
  });
  $("openLauncherFolderBtn").addEventListener("click", () => state.api.open_launcher_folder());

  bindSettingsTabs();
  bindKeybinds();
}

function bindSettingsTabs() {
  const symbols={general:"gear",gui:"grid",appearance:"shirt",minecraft:"cube",game:"play",smoothness:"pulse",optimization:"refresh",updates:"download",data:"folder",developer:"terminal"};
  $("settingsHeading").textContent="Общие";
  document.querySelectorAll(".settings-tab").forEach((tab) => {
    tab.insertAdjacentHTML("afterbegin",icon(symbols[tab.dataset.tab]));
    tab.setAttribute("aria-pressed",String(tab.classList.contains("active")));
    tab.addEventListener("click", () => {
      if(tab.hidden)return;
      document.querySelectorAll(".settings-tab").forEach((t) => t.classList.remove("active"));
      document.querySelectorAll(".settings-tab-page").forEach((p) => p.classList.remove("active"));
      tab.classList.add("active");
      $("settingsTab-" + tab.dataset.tab).classList.add("active");
      document.querySelectorAll(".settings-tab").forEach(t=>t.setAttribute("aria-pressed",String(t===tab)));
      $("view-settings").scrollTop=0;
      $("settingsHeading").textContent=tab.textContent.trim();
      if(tab.dataset.tab==="gui")syncGui();
      if(tab.dataset.tab==="data")refreshStorage();
      if(tab.dataset.tab==="minecraft"&&!$("tourDialog").open)onGameOptsShown();
    });
  });
}

/* ---------------- Переливающийся фон ---------------- */
/* ============================================================ Скины */
let _skinViewer = null;
let _skinAnim = "idle";
let _skinLoadToken = 0;

function skinIssue(message=""){
  $("skinIssue").hidden=!message;
  $("skinIssue").textContent=message;
}
function bindSkins() {
  $("skinAngles").onclick=e=>{
    if(!e.target.matches("button")||!_skinViewer)return;
    $("skinRotate").checked=false;
    _skinViewer.autoRotate=false;
    _skinViewer.camera.position.set(0,0,_skinViewer.camera.position.length());
    _skinViewer.controls.update();
    _skinViewer.playerObject.rotation.set(0,Number(e.target.dataset.angle)*Math.PI/180,0);
    $("skinZoom").dispatchEvent(new Event("input"));
  };
  document.querySelectorAll("#skinAnimChips .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll("#skinAnimChips .chip").forEach((c) => c.classList.toggle("active", c === chip));
      _skinAnim = chip.dataset.anim;
      applySkinAnimation();
    });
  });
  $("skinUploadBtn").addEventListener("click", uploadSkin);
  $("skinResetBtn").addEventListener("click", resetSkin);
  bindSkinBrowser();
  $("skinZoom").addEventListener("input", () => {
    if (_skinViewer) _skinViewer.zoom = 0.82 * Number($("skinZoom").value) / 100;
  });
  $("skinRotate").addEventListener("change", () => {
    if (_skinViewer) _skinViewer.autoRotate = $("skinRotate").checked;
  });
}

function ensureSkinViewer() {
  if (_skinViewer) return _skinViewer;
  if (!window.skinview3d) return null;
  try {
    _skinViewer = new skinview3d.SkinViewer({ canvas: $("skinCanvas"), width: 360, height: 460 });
    _skinViewer.fov = 45;
    _skinViewer.zoom = 0.82;
    _skinViewer.autoRotate = true;
    _skinViewer.autoRotateSpeed = 0.42;
    _skinViewer.autoRotate = $("skinRotate").checked;
    _skinViewer.zoom = 0.82 * Number($("skinZoom").value || 100) / 100;
    _skinViewer.controls.enableZoom = false;
    _skinViewer.controls.enablePan = false;
    fitSkinViewer();
    window.addEventListener("resize", debounce(fitSkinViewer, 120));
    applySkinAnimation();
  } catch (e) {
    // нет WebGL (очень старая видеокарта/драйвер) — показываем хотя бы 2D-текстуру
    _skinViewer = null;
    $("skinCurrentHint").textContent = "3D-просмотр недоступен на этом компьютере (нет WebGL).";
  }
  return _skinViewer;
}

/* Размер 3D-окна под высоту окна лаунчера — чтобы на минимальном размере
   (1040×680) кнопки анимаций не уезжали под панель запуска. */
function fitSkinViewer() {
  if (!_skinViewer) return;
  const stage = document.querySelector(".skin-stage");
  const h = Math.max(205, Math.min(490, window.innerHeight - 430));
  const available = stage ? Math.max(260, stage.clientWidth - 48) : 360;
  _skinViewer.setSize(Math.min(available, Math.round(h * 0.82)), h);
}

function applySkinAnimation() {
  if (!_skinViewer || !window.skinview3d) return;
  const map = {
    idle: () => new skinview3d.IdleAnimation(),
    walk: () => new skinview3d.WalkingAnimation(),
    run: () => new skinview3d.RunningAnimation(),
    wave: () => new skinview3d.WaveAnimation("right"),
  };
  _skinViewer.animation = (map[_skinAnim] || map.idle)();
}

function onSkinsViewShown() {
  const accounts = state.accounts.accounts;
  $("skinExport").disabled=!state.skinsAccountId;

  const has = accounts.length > 0;
  $("skinStageEmpty").classList.toggle("hidden", has);
  $("skinCanvas").style.visibility = has ? "visible" : "hidden";
  $("skinUploadBtn").disabled = !has;
  $("skinResetBtn").disabled = !has;
  if (!has) {
    $("skinCurrentLabel").textContent = "Нет аккаунтов";
    $("skinAccountBadge").textContent = "НЕТ АККАУНТОВ";
    $("skinCurrentHint").textContent = "Скин привязан к аккаунту — создайте его во вкладке «Аккаунты».";
    $("skinTexturePreview").style.removeProperty("--tex");
    return;
  }
  const viewer = ensureSkinViewer();
  if (viewer) viewer.renderPaused = false;
  requestAnimationFrame(fitSkinViewer);
  loadSkinIntoViewer();
}

async function loadSkinIntoViewer(force = false) {
  const accountId = state.skinsAccountId;
  const account = state.accounts.accounts.find((a) => a.id === accountId);
  if (!account) return;
  skinIssue();
  const token = ++_skinLoadToken;
  $("skinTexturePreview").style.backgroundImage="none";
  const skin = await getAccountSkin(accountId, force);
  if (token !== _skinLoadToken) return;
  if(!skin?.data_url){$("skinCurrentLabel").textContent="Скин недоступен";return skinIssue("Не удалось прочитать скин. Проверьте файл или загрузите PNG заново.")}

  $("skinCurrentLabel").textContent = skin.has_custom ? "Свой скин" : "Стандартный скин";
  $("skinAccountBadge").textContent = account.username;
  $("skinAngles").hidden=!_skinViewer;
  if (_skinViewer) $("skinCurrentHint").textContent = "Поверните персонажа мышью.";
  faceFromSkin(skin.data_url).then(face=>{if(token===_skinLoadToken) $("skinTexturePreview").style.backgroundImage=`url("${face||skin.data_url}")`});
  $("skinResetBtn").disabled = !skin.has_custom;
  if (_skinViewer) {
    try {
      await _skinViewer.loadSkin(skin.data_url, { model: "auto-detect" });
    } catch (e) { if(token===_skinLoadToken)skinIssue("Не удалось показать модель. "+String(e.message||e)) }
  }
}

function afterSkinChanged(accountId, hasCustom) {
  _skinCache.delete(accountId);
  const acc = state.accounts.accounts.find((a) => a.id === accountId);
  if (acc) acc.skin_path = hasCustom ? "custom" : null;
  loadSkinIntoViewer(true);
  renderAccountsList();
  renderHome();
}

async function uploadSkin() {
  const accountId = state.skinsAccountId;
  if (!accountId) return;
  try {
    const r = await state.api.set_account_skin_file(accountId);
    if (r.ok) {
      afterSkinChanged(accountId, true);
      toast("Скин загружен", "В игре он появится при следующем запуске этим аккаунтом", "success");
    } else if (!r.cancelled) {
      skinIssue(r.error || "Нужен PNG 64×64 или 64×32");
    }
  } catch (err) {
    skinIssue("Не удалось загрузить скин. "+String(err));
  }
}

async function resetSkin() {
  const accountId = state.skinsAccountId;
  if (!accountId) return;
  const r = await state.api.reset_account_skin(accountId);
  if (r.ok) {
    afterSkinChanged(accountId, false);
    toast("Вернули Стива", "Со следующего запуска в игре снова стандартный скин", "success");
  } else {
    toast("Не получилось", r.error || "", "error");
  }
}

/* ============================================================ Логи */
let _logBuffer = [],pendingLogs=0,logFrame;
function scheduleLogs(){
  if(logFrame||document.hidden||state.currentView!=="logs")return;
  logFrame=setTimeout(()=>{
    logFrame=null;
    if(state.currentView!=="logs"||document.hidden||!pendingLogs)return;
    const el=$("logConsole");
    const follow=el.scrollHeight-el.scrollTop-el.clientHeight<48;
    const chunk=_logBuffer.slice(-Math.min(pendingLogs,5000));
    pendingLogs=0;
    el.insertAdjacentHTML("beforeend",logMarkup(chunk));
    while(el.childElementCount>5000)el.firstElementChild.remove();
    if(follow)el.scrollTop=el.scrollHeight;
  },200);
}
document.addEventListener("visibilitychange",scheduleLogs);
function logMarkup(lines){
  return lines.map(l=>'<div class="log-line log-'+l.level+'">'+escapeHtml(l.line)+'</div>').join("");
}
function bindLogs() {
  $("saveLogsBtn").addEventListener("click", async () => {
    const r = await state.api.save_logs_as();
    if (r.ok) toast("Сохранено", r.path, "success");
    else if (!r.cancelled) toast("Ошибка", r.error, "error");
  });
  $("openLogConsoleBtn").addEventListener("click", async () => {
    const r = await state.api.open_log_console();
    if (!r.ok) toast("Не удалось открыть консоль", r.error || "", "error");
  });
  $("clearLogsBtn").addEventListener("click", () => { _logBuffer = []; renderLogsFromCache(); });
}
function renderLogsFromCache() {
  const el = $("logConsole");
  pendingLogs=0;
  el.innerHTML=logMarkup(_logBuffer.slice(-5000));
  el.scrollTop = el.scrollHeight;
}
function appendLog(line, level, rerender = true) {
  _logBuffer.push({ line, level });
  pendingLogs++;
  if (_logBuffer.length > 5200) _logBuffer.splice(0,200);
  if (rerender) scheduleLogs();
}

/* ============================================================ Crash modal */
let _lastCrashVersionId = null;
let _lastCrashReportPath = null;

function bindCrashModal() {
  $("crashClose").addEventListener("click", () => $("crashModal").classList.add("hidden"));
  $("crashViewLogs").addEventListener("click", () => {
    $("crashModal").classList.add("hidden");
    switchView("logs");
  });
  $("crashOpenReportBtn").addEventListener("click", async () => {
    if (!_lastCrashReportPath) return;
    const r = await state.api.open_report_file(_lastCrashReportPath);
    if (r && !r.ok) toast("Не удалось открыть", r.error || "", "error");
  });
  $("crashRepairBtn").addEventListener("click", async () => {
    if (!_lastCrashVersionId) return;
    const r = await state.api.repair_version(_lastCrashVersionId);
    $("crashModal").classList.add("hidden");
    if (r.ok) {
      const v = state.versions.find((x) => x.id === _lastCrashVersionId);
      if (v) v.status = "installing";
      renderVersionsList();
      toast("Проверка запущена", "Сверяем и докачиваем повреждённые файлы — прогресс в разделе «Версии»", "success");
    } else {
      toast("Не удалось запустить проверку", r.error || "", "error");
    }
  });
}

/* ============================================================ События NexusMC */
function handleNexusEvent(payload) {
  switch (payload.event) {
    case "store_install":
      modTransfer(payload);
      handleStoreEvent(payload);
      break;
    case "browse_download":
      modTransfer(payload);
      handleBrowseDownloadEvent(payload);
      break;
    case "install_progress": {
      installs.set(payload.version_id, payload);
      const v = state.versions.find(x => x.id === payload.version_id);
      if (v && v.status !== "installing") {
        v.status = "installing";
        renderVersionsList();
        renderHome();
      } else {
        paintVersionRows();
        paintInstallDock();
      }
      break;
    }
    case "install_done": {
      deletingInstalls.delete(payload.version_id);
      if(payload.status!=="cancelled")recordTransfer(state.versions.find(v=>v.id===payload.version_id)?.name || "Minecraft", payload);
      installs.delete(payload.version_id);
      pausedInstalls.delete(payload.version_id);
      if (payload.status === "cancelled") {
        state.versions = state.versions.filter((x) => x.id !== payload.version_id);
        if (state.config.selected_version_id === payload.version_id) state.config.selected_version_id = null;
        renderVersionsList(); renderHome(); refreshContentVersionSelects();
        toast("Установка отменена", "Версия удалена", "success");
        break;
      }
      const idx = state.versions.findIndex((x) => x.id === payload.version_id);
      if (idx >= 0)Object.assign(state.versions[idx],payload.patch||{},{status:payload.status,issues:payload.issues});
      renderVersionsList(); renderHome();
      loadVersionStats();
      if (payload.status === "ready") {
        const hasWarning = payload.issues && payload.issues.length;
        toast(hasWarning ? "Установлено с предупреждением" : "Установлено", hasWarning ? payload.issues.join(" ") : "Версия готова к запуску", hasWarning ? "error" : "success", hasWarning ? 8000 : 4200);
      } else {
        if (payload.issues?.[0]?.startsWith("Загрузка остановлена")) toast("Загрузка остановлена", "В разделе «Версии» можно продолжить скачивание.", "info");
        else toast("Ошибка установки", (payload.issues || []).join("; "), "error");
      }
      break;
    }
    case "log_lines": {
      // Приходит пакетом вместо одной строки
      // за раз — так поток чтения stdout игры никогда не блокируется на
      // ожидании обработки JS, и Minecraft не подвисает во время активного
      // вывода логов.
      const lines = payload.lines || [];
      const prefix=runningGames.size>1?"["+ (runningGames.get(payload.version_id)?.name||"Minecraft")+"] ":"";
      for (const item of lines) appendLog(prefix+item.line, item.level, false);
      if (lines.length) scheduleLogs();
      break;
    }
    case "launch_progress":
      if(payload.filename) $("launchAction").textContent=payload.filename;
      launchProgress = payload.done ? null : payload;
      paintInstallDock();
      break;
    case "launch_warning":
    case "skin_warning":
      toast(payload.event === "skin_warning" ? "Скин" : "Перед запуском", payload.message || "", "info", 6500);
      break;
    case "game_started":
      runningGames.set(payload.version_id,{...payload,ready:false});
      _launching=false;
      $("playBtn").classList.remove("is-launching");$("playStatus").classList.remove("is-launching");
      renderSessions();renderHome();
      break;
    case "launch_stage":
      if(payload.version_id!==launchProfile)break;
      updateScene(payload.step,payload.message);
      if (_launching && !_gameReady) showLaunching(payload.message || "Minecraft запускается…");
      break;
    case "game_window":
      if(runningGames.has(payload.version_id))runningGames.get(payload.version_id).ready=true;
      renderSessions();renderHome();
      if(payload.version_id!==launchProfile)break;
      finishScene();
      markGameReady();
      break;
    case "game_exit":
      runningGames.delete(payload.version_id);
      if(payload.version_id===launchProfile){
        launchProfile=null;hideScene();_launchToken++;_launching=false;_gameReady=false;
        $("playBtn").classList.remove("is-launching");$("playStatus").classList.remove("is-launching");
      }
      renderSessions();renderHome();
      loadVersionStats();
      break;
    case "game_crash": {
      const reason = payload.quick_exit
        ? `Игра закрылась почти сразу (через ${payload.elapsed} с) — окно, скорее всего, так и не открылось. Чаще всего это неподходящая версия Java или повреждённый загрузчик модов.`
        : `Игра аварийно завершилась во время игры (код ${payload.code}).`;
      $("crashText").textContent = reason;
      _lastCrashReportPath = payload.crash_report_path || payload.log_path || null;
      $("crashOpenReportBtn").classList.toggle("hidden", !_lastCrashReportPath);
      $("crashOpenReportBtn").textContent = payload.crash_report_path ? "Открыть отчёт о краше" : "Открыть файл лога";

      _lastCrashVersionId = payload.version_id || null;
      const diag = payload.diagnosis;
      const diagEl = $("crashDiagnosis");
      const repairBtn = $("crashRepairBtn");
      if (diag) {
        diagEl.textContent = "Вероятная причина: " + diag.message + (diag.line ? "\n\nИз журнала или отчёта\n"+diag.line : "");
        diagEl.classList.remove("hidden");
      } else {
        diagEl.textContent="Причина не определена. Откройте лог и проверьте последние строки с ERROR или Caused by.";diagEl.classList.remove("hidden");
      }
      repairBtn.classList.toggle("hidden", !(diag && diag.suggest_repair));

      $("crashModal").classList.remove("hidden");
      break;
    }
  }
}

/* ============================================================ Баннер версии (окно создания версии) */
// Обои по всему лаунчеру убраны по просьбе — теперь картинка версии
// показывается только здесь, поверх шапки окна создания/редактирования версии.
async function updateVmBanner(mcVersion) {
  const el = $("vmBanner");
  if (!el) return;
  if (!mcVersion) {
    el.style.backgroundImage = "";
    return;
  }
  const info = await getVersionBanner(mcVersion);
  el.style.backgroundImage = info && info.url ? `url('${info.url}')` : "";
}

/* ============================================================ Выбор Java */
async function openJavaPicker(forCreation = false) {
  const forNewProfile = forCreation || !state.editingVersionId;
  _javaPickerForVm = !!forCreation;
  $("javaPickerModal").classList.toggle("for-new-profile", forNewProfile);
  $("javaPickerModal").classList.remove("hidden");
  $("javaPickerList").innerHTML = `<div class="muted" style="padding:16px;">Поиск установленных версий…</div>`;
  const res = await state.api.list_installed_java();
  const list = $("javaPickerList");
  if (!res.ok || !res.java.length) {
    list.innerHTML = `<div class="muted" style="padding:16px;">Java пока не найдена — можно скачать нужную версию ниже.</div>`;
    return;
  }
  const v = state.versions.find((x) => x.id === state.editingVersionId);
  list.innerHTML = res.java.map((j) => `
    <div class="row-card ${v && v.java_path === j.path ? "selected" : ""}" data-path="${escapeHtml(j.path)}" data-major="${j.major || ""}">
      <div class="row-icon">${j.major || "?"}</div>
      <div class="row-main">
        <div class="row-title">Java ${j.major || "?"}</div>
        <div class="row-sub">${escapeHtml(j.source)} · ${escapeHtml(j.path)}</div>
      </div>
    </div>`).join("");
  list.querySelectorAll(".row-card").forEach((row) => {
    row.addEventListener("click", async () => {
      if (_javaPickerForVm || !state.editingVersionId) {
        _vmJavaChoice = { path: row.dataset.path, major: row.dataset.major || null };
        $("vmJavaInfo").textContent = `Выбрана Java ${_vmJavaChoice.major || ""} · ${_vmJavaChoice.path}`;
        $("vmAutoJavaBtn").classList.remove("hidden");
        $("javaPickerModal").classList.add("hidden");
        return;
      }
      const r = await state.api.update_version_profile(state.editingVersionId, { java_path: row.dataset.path });
      if (r.ok) {
        const idx = state.versions.findIndex((x) => x.id === state.editingVersionId);
        state.versions[idx] = r.version;
        toast("Готово", "Java для версии изменена", "success");
        $("javaPickerModal").classList.add("hidden");
        openVersionDetails(state.editingVersionId);
      } else {
        toast("Ошибка", r.error, "error");
      }
    });
  });
}

function bindJavaPicker() {
  $("javaPickerClose").addEventListener("click", () => $("javaPickerModal").classList.add("hidden"));
  $("javaCustomDownload").addEventListener("click", async () => {
    const major = parseInt($("javaCustomMajor").value, 10);
    if (!major || major < 8 || major > 30) { toast("Некорректно", "Укажите версию Java числом, например 17", "error"); return; }
    const btn = $("javaCustomDownload");
    btn.disabled = true;
    btn.textContent = "Скачивание…";
    const res = await state.api.download_java_version(major);
    btn.disabled = false;
    btn.textContent = "Скачать";
    if (res.ok) {
      if (_javaPickerForVm || !state.editingVersionId) {
        _vmJavaChoice = { path: res.path, major };
        $("vmJavaInfo").textContent = `Выбрана Java ${major} · ${res.path}`;
        $("vmAutoJavaBtn").classList.remove("hidden");
        toast("Готово", `Java ${major} будет использоваться для новой версии`, "success");
        $("javaPickerModal").classList.add("hidden");
        return;
      }
      const r = await state.api.update_version_profile(state.editingVersionId, { java_path: res.path, java_major: major });
      if (r.ok) {
        const idx = state.versions.findIndex((x) => x.id === state.editingVersionId);
        state.versions[idx] = r.version;
      }
      toast("Готово", `Java ${major} скачана и назначена этой версии`, "success");
      $("javaPickerModal").classList.add("hidden");
      openVersionDetails(state.editingVersionId);
    } else {
      toast("Ошибка", res.error, "error");
    }
  });
}

/* ============================================================ Уведомление о новых версиях */
async function checkNewVersionsNotice() {
  try {
    const res = await state.api.get_new_versions_since_last_visit();
    if (!res.ok || !res.items.length) return;
    const list = $("newVersionsList");
    list.innerHTML = res.items.map((it) => `
      <div class="row-card" style="cursor:default;">
        <div class="row-banner-thumb" data-mc="${escapeHtml(it.id)}"></div>
        <div class="row-main">
          <div class="row-title">${escapeHtml(it.id)}</div>
          <div class="row-sub">${it.type === "release" ? "Релиз" : it.type === "snapshot" ? "Снапшот" : escapeHtml(it.type)} · ${humanTimeAgo(it.release_time)}</div>
        </div>
      </div>`).join("");
    if(!$("tourDialog").open)$("newVersionsModal").classList.remove("hidden");
    attachBannerThumbs(list);
  } catch (e) { /* тихо игнорируем — это необязательное уведомление */ }
}

function bindNewVersionsModal() {
  $("newVersionsClose").addEventListener("click", () => $("newVersionsModal").classList.add("hidden"));
  $("newVersionsOk").addEventListener("click", () => $("newVersionsModal").classList.add("hidden"));
}

/* ============================================================ Окно информации о контенте */
const CONTENT_KIND_LABELS = { mods: "Мод", resourcepacks: "Ресурс-пак", saves: "Мир", shaderpacks: "Шейдер-пак", datapacks: "Датапак" };

function bindContentInfoModal() {
  $("contentInfoClose").addEventListener("click", () => $("contentInfoModal").classList.add("hidden"));
  $("contentInfoModal").addEventListener("click", (e) => {
    if (e.target.id === "contentInfoModal") $("contentInfoModal").classList.add("hidden");
  });
}

function openContentInfoModal(item, kind) {
  kind = baseKind(kind);
  $("contentInfoIcon").style.backgroundImage = item.icon_data_url ? `url('${item.icon_data_url}')` : "none";
  $("contentInfoName").textContent = item.name || item.filename;
  $("contentInfoAuthor").textContent = item.author ? `Автор: ${item.author}` : "";

  const fields = [];
  fields.push({ label: "Тип", value: CONTENT_KIND_LABELS[kind] || kind });
  if (item.version) fields.push({ label: "Версия", value: item.version });
  if (item.mc_version_range) fields.push({ label: "Версии Minecraft", value: item.mc_version_range });
  fields.push({ label: "Размер", value: fmtSize(item.size) });
  if (kind !== "saves") fields.push({ label: "Состояние", value: item.enabled ? "Включён" : "Выключен" });
  fields.push({ label: "Файл", value: item.filename });

  $("contentInfoGrid").innerHTML = fields.map((f) => `
    <div class="content-info-field">
      <div class="content-info-field-label">${escapeHtml(f.label)}</div>
      <div class="content-info-field-value">${escapeHtml(f.value)}</div>
    </div>`).join("");

  $("contentInfoDesc").textContent = item.description
    || (kind === "shaderpacks" ? "У большинства шейдер-паков нет файла с описанием — это нормально." : "Автор не добавил описание.");

  $("contentInfoModal").classList.remove("hidden");
}

/* ============================================================ Удаление всех данных */
function bindWipeAllData() {
  $("wipeAllDataBtn").addEventListener("click", async () => {
    const ok = await askConfirm(
      "Удалить все данные NexusMC?",
      "Будут безвозвратно удалены все версии, аккаунты, скины, настройки и скачанная Java. Это действие нельзя отменить."
    );
    if (!ok) return;
    const res = await state.api.wipe_all_data();
    if (res.ok) {
      toast("Готово", "Все данные удалены — перезагружаю интерфейс…", "success");
      setTimeout(() => location.reload(), 1200);
    } else {
      toast("Ошибка", res.error, "error");
    }
  });
}

/* ============================================================ Скины из интернета */
const _sb = { tab: "gallery", after: null, loading: false, token: 0 };

/* Рисует человечка спереди (16×32 пикселя) из текстуры скина 64×64 / 64×32 */
function renderSkinFront(canvas, src) {
  const img = new Image();
  img.onload = () => {
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, 16, 32);
    const modern = img.height >= 64;
    const part = (sx, sy, w, h, dx, dy) => ctx.drawImage(img, sx, sy, w, h, dx, dy, w, h);
    const mirror = (sx, sy, w, h, dx, dy) => {
      ctx.save(); ctx.translate(dx + w, dy); ctx.scale(-1, 1);
      ctx.drawImage(img, sx, sy, w, h, 0, 0, w, h); ctx.restore();
    };
    part(4, 20, 4, 12, 4, 20);                                 // правая нога
    modern ? part(20, 52, 4, 12, 8, 20) : mirror(4, 20, 4, 12, 8, 20);   // левая нога
    part(20, 20, 8, 12, 4, 8);                                 // тело
    part(44, 20, 4, 12, 0, 8);                                 // правая рука
    modern ? part(36, 52, 4, 12, 12, 8) : mirror(44, 20, 4, 12, 12, 8);  // левая рука
    part(8, 8, 8, 8, 4, 0);                                    // голова
    part(40, 8, 8, 8, 4, 0);                                   // шапка (внешний слой)
  };
  img.src = src;
}

function sbCard(item) {
  const el = document.createElement("div");
  el.className = "sb-card";
  el.innerHTML = `
    <div class="sb-preview"><canvas width="16" height="32"></canvas></div>
    <div class="sb-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
    <div class="sb-actions">
      <button class="btn btn-accent btn-sm sb-apply">Применить</button>
      <button class="btn btn-ghost btn-sm sb-dl" title="Скачать PNG">${icon("download")}</button>
    </div>`;
  renderSkinFront(el.querySelector("canvas"), item.data_url);
  el.querySelector(".sb-apply").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const accountId = state.skinsAccountId;
    if (!accountId) { toast("Нет аккаунта", "Сначала создайте аккаунт во вкладке «Аккаунты»", "error"); return; }
    btn.disabled = true;
    try {
      const r = await state.api.skin_apply_online(accountId, item.id);
      if (r && r.ok) {
        afterSkinChanged(accountId, true);
        toast("Скин применён", `«${item.name}» появится в игре при следующем запуске`, "success");
      } else {
        toast("Не получилось", (r && r.error) || "Ошибка", "error", 6000);
      }
    } catch (err) { toast("Ошибка", String(err), "error"); }
    btn.disabled = false;
  });
  el.querySelector(".sb-dl").addEventListener("click", async () => {
    try {
      const r = await state.api.skin_download_online(item.id, item.name);
      if (r && r.ok) toast("Скин сохранён", r.path, "success");
      else if (!r || !r.cancelled) toast("Не получилось", (r && r.error) || "Ошибка", "error", 6000);
    } catch (err) { toast("Ошибка", String(err), "error"); }
  });
  return el;
}

function sbSetStatus(text, isError = false) {
  const s = $("sbStatus");
  s.textContent = text || "";
  s.classList.toggle("error", !!isError);
  s.classList.toggle("hidden", !text);
}

async function sbLoadGallery(reset) {
  if (_sb.loading) return;
  _sb.loading = true;
  const token = ++_sb.token;
  if (reset) { _sb.after = null; $("sbGrid").innerHTML = ""; }
  $("sbMoreBtn").classList.add("hidden");
  sbSetStatus("Загружаем скины…");
  try {
    const r = await state.api.skin_gallery(reset ? null : _sb.after, 18);
    if (token !== _sb.token) return;
    if (!r || !r.ok) { sbSetStatus((r && r.error) || "Не удалось загрузить скины", true); return; }
    r.items.forEach((it) => $("sbGrid").appendChild(sbCard(it)));
    _sb.after = r.next || null;
    sbSetStatus($("sbGrid").children.length ? "" : "Скины не найдены");
    $("sbMoreBtn").classList.toggle("hidden", !_sb.after);
  } catch (err) {
    sbSetStatus("Ошибка загрузки: " + err, true);
  } finally { _sb.loading = false; }
}

async function sbRunSearch(query) {
  const q = (query ?? $("sbQuery").value).trim();
  if (!q) { sbSetStatus("Введите ник игрока, например Notch", true); return; }
  $("sbQuery").value = q;
  const token = ++_sb.token;
  $("sbGrid").innerHTML = "";
  $("sbMoreBtn").classList.add("hidden");
  sbSetStatus("Ищем…");
  try {
    const r = await state.api.skin_search(q);
    if (token !== _sb.token) return;
    if (!r || !r.ok) { sbSetStatus((r && r.error) || "Ничего не найдено", true); return; }
    r.items.forEach((it) => $("sbGrid").appendChild(sbCard(it)));
    let msg = "";
    if (!r.items.length) msg = "Игрок не найден";
    else if (r.missing && r.missing.length) msg = "Не найдены: " + r.missing.join(", ");
    sbSetStatus(msg, !r.items.length);
  } catch (err) { sbSetStatus("Ошибка поиска: " + err, true); }
}

function sbSwitchTab(tab) {
  _sb.tab = tab;
  document.querySelectorAll("#sbTabs .chip").forEach((c) => c.classList.toggle("active", c.dataset.tab === tab));
  $("sbSearchWrap").classList.toggle("hidden", tab !== "search");
  _sb.token++;
  $("sbGrid").innerHTML = "";
  $("sbMoreBtn").classList.add("hidden");
  if (tab === "gallery") { _sb.loading = false; sbLoadGallery(true); }
  else { sbSetStatus("Введите ник игрока — покажем его скин. Можно несколько через запятую."); $("sbQuery").focus(); }
}

function openSkinBrowser() {
  const acc = state.accounts.accounts.find((a) => a.id === state.skinsAccountId);
  if (!acc) { toast("Нет аккаунта", "Сначала создайте аккаунт во вкладке «Аккаунты»", "error"); return; }
  $("sbAccountName").textContent = acc.username;
  $("skinBrowserModal").classList.remove("hidden");
  sbSwitchTab(_sb.tab || "gallery");
}

function bindSkinBrowser() {
  $("skinOnlineBtn").addEventListener("click", openSkinBrowser);
  $("skinBrowserClose").addEventListener("click", () => $("skinBrowserModal").classList.add("hidden"));
  $("skinBrowserModal").addEventListener("click", (e) => { if (e.target.id === "skinBrowserModal") $("skinBrowserModal").classList.add("hidden"); });
  document.querySelectorAll("#sbTabs .chip").forEach((c) => c.addEventListener("click", () => sbSwitchTab(c.dataset.tab)));
  $("sbSearchForm").addEventListener("submit", (e) => { e.preventDefault(); sbRunSearch(); });
  document.querySelectorAll(".sb-suggest").forEach((b) => b.addEventListener("click", () => sbRunSearch(b.dataset.nick)));
  $("sbMoreBtn").addEventListener("click", () => sbLoadGallery(false));
}

/* ============================================================ Каталог Modrinth (v2) */
const STORE_KINDS = {
  mods: { label: "Моды", search: "Найти мод…" },
  resourcepacks: { label: "Ресурс-паки", search: "Найти ресурс-пак…" },
  shaderpacks: { label: "Шейдеры", search: "Найти шейдеры…" },
};
const STORE_CATEGORIES = {
  mods: [["", "Все"], ["optimization", "Оптимизация"], ["adventure", "Приключения"], ["technology", "Технологии"], ["magic", "Магия"], ["utility", "Утилиты"], ["decoration", "Декор"], ["worldgen", "Генерация мира"], ["equipment", "Снаряжение"], ["mobs", "Мобы"], ["storage", "Хранение"], ["food", "Еда"], ["library", "Библиотеки"]],
  resourcepacks: [["", "Все"], ["vanilla-like", "Ванильные"], ["realistic", "Реалистичные"], ["simplistic", "Простые"], ["cartoon", "Мультяшные"], ["fantasy", "Фэнтези"], ["16x", "16x"], ["32x", "32x"], ["64x", "64x"]],
  shaderpacks: [["", "Все"], ["vanilla-like", "Ванильные"], ["realistic", "Реалистичные"], ["fantasy", "Фэнтези"], ["cursed", "Странные"], ["low", "Лёгкие"], ["medium", "Средние"], ["high", "Мощные"]],
};
const _store = {
  kind: "mods", versionId: null, query: "", category: "", sort: "relevance", compat: true,
  offset: 0, total: 0, loading: false, requestId: 0, installed: new Map(), buttons: new Map(), ready: false,
};

function storeFavorites() { return readBrowseFavorites(); }

function storeCurrentEntry() { return state.versions.find((v) => v.id === _store.versionId); }

function onStoreShown() {
  if (!_store.ready) { bindStore(); _store.ready = true; }
  const sel = $("storeVersionSelect");
  const prev = _store.versionId || sel.value;
  sel.innerHTML = state.versions.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.name)}</option>`).join("") || `<option value="">Нет версий</option>`;
  const fallback = state.config.selected_version_id;
  if (prev && state.versions.some((v) => v.id === prev)) sel.value = prev;
  else if (fallback && state.versions.some((v) => v.id === fallback)) sel.value = fallback;
  _store.versionId = sel.value || null;
  storeRenderContext();
  storeRenderCategories();
  storeSearch(true);
}

function storeRenderContext() {
  const e = storeCurrentEntry();
  $("storeContext").innerHTML = e
    ? `<span class="st-ctx-chip">${escapeHtml(e.mc_version)}</span>${e.loader && e.loader !== "vanilla" ? `<span class="st-ctx-chip accent">${escapeHtml(LOADER_LABELS[e.loader] || e.loader)}</span>` : ""}`
    : `<span class="st-ctx-chip">Нет версий</span>`;
}

function storeRenderCategories() {
  const cats = STORE_CATEGORIES[_store.kind] || [];
  $("storeCategories").innerHTML = cats.map(([id, name]) => `<button class="chip${_store.category === id ? " active" : ""}" data-cat="${id}">${name}</button>`).join("");
  $("storeCategories").querySelectorAll(".chip").forEach((c) => c.addEventListener("click", () => {
    _store.category = c.dataset.cat;
    storeRenderCategories();
    storeSearch(true);
  }));
}

function storeSetKind(kind) {
  _store.kind = kind;
  _store.category = "";
  document.querySelectorAll("#storeKindTabs .chip").forEach((c) => c.classList.toggle("active", c.dataset.kind === kind));
  $("storeQuery").placeholder = STORE_KINDS[kind].search;
  storeRenderCategories();
  storeSearch(true);
}

function openStore(kind, versionId) {
  const k = baseKind(kind);
  if (STORE_KINDS[k]) { _store.kind = k; _store.category = ""; }
  if (versionId) _store.versionId = versionId;
  switchView("store");
  document.querySelectorAll("#storeKindTabs .chip").forEach((c) => c.classList.toggle("active", c.dataset.kind === _store.kind));
  $("storeQuery").placeholder = STORE_KINDS[_store.kind].search;
}

async function storeLoadInstalled(rid) {
  if (!_store.versionId) { _store.installed = new Map(); return; }
  try {
    const r = await state.api.content_scan(_store.versionId, _store.kind);
    if (rid !== _store.requestId) return;
    _store.installed = new Map(r && r.ok ? Object.entries(r.installed || {}) : []);
    for(const card of document.querySelectorAll("#storeGrid [data-project]")){
      if(!_store.installed.has(card.dataset.project)) continue;
      const btn=card.querySelector(".st-install");
      btn.disabled=true; btn.textContent="Установлено ✓"; btn.className="btn btn-ghost is-installed st-install";
    }
  } catch (_) {}
}

function storeTimeAgo(iso) {
  if (!iso) return "";
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days < 1) return "сегодня";
  if (days < 30) return `${days} дн. назад`;
  if (days < 365) return `${Math.floor(days / 30)} мес. назад`;
  return `${Math.floor(days / 365)} г. назад`;
}

function storeSkeleton(n = 6) {
  return Array.from({ length: n }, () => `<div class="st-card st-skel"><div class="st-icon"></div><div class="st-main"><div class="st-line w60"></div><div class="st-line"></div><div class="st-line w80"></div></div></div>`).join("");
}

function storeCard(hit) {
  const el = document.createElement("article");
  el.className = "st-card"; el.dataset.project=hit.project_id;
  const fav = !!storeFavorites()[hit.project_id];
  const inst = _store.installed.has(hit.project_id);
  const tags = (hit.categories || []).slice(0, 3).map((c) => `<span class="st-tag">${escapeHtml(c)}</span>`).join("");
  el.innerHTML = `
    <div class="st-icon" style="${hit.icon_url ? `background-image:url('${hit.icon_url}')` : ""}"></div>
    <div class="st-main">
      <div class="st-title">${escapeHtml(hit.title)}<span class="st-author">${hit.author ? "от " + escapeHtml(hit.author) : ""}</span></div>
      <p class="st-desc">${escapeHtml(hit.description || "")}</p>
      <div class="st-meta"><span>\u2193 ${fmtNumber(hit.downloads)}</span><span>\u2605 ${fmtNumber(hit.follows)}</span>${hit.date_modified ? `<span>обновлён ${storeTimeAgo(hit.date_modified)}</span>` : ""}</div>
      <div class="st-tags">${tags}</div>
    </div>
    <div class="st-side">
      <button class="st-fav ${fav ? "active" : ""}" title="${fav ? "Убрать из избранного" : "В избранное"}">${fav ? "\u2605" : "\u2606"}</button>
      <button class="btn ${inst ? "btn-ghost is-installed" : "btn-accent"} st-install" ${inst ? "disabled" : ""}>${inst ? "Установлено \u2713" : "Установить"}</button>
    </div>`;
  const btn = el.querySelector(".st-install");
  const pending=[..._store.buttons.values()].find(x=>x.projectId===hit.project_id&&x.versionId===_store.versionId&&x.btn);
  if(pending){btn.disabled=true;btn.textContent=pending.btn.textContent;pending.btn=btn}
  el.addEventListener("click", () => storeOpenDetail(hit));
  btn.addEventListener("click", (e) => { e.stopPropagation(); storeInstall(hit.project_id, btn); });
  el.querySelector(".st-fav").addEventListener("click", (e) => {
    e.stopPropagation();
    const was = !!storeFavorites()[hit.project_id];
    writeBrowseFavorite(hit, was);
    const f = e.currentTarget;
    f.classList.toggle("active", !was);
    f.textContent = was ? "\u2606" : "\u2605";
    if (_store.favoritesOnly && was) el.remove();
  });
  return el;
}

const storePageSize=24;
function stopStoreFetch(){
  clearTimeout(_store.timer);
  _store.requestId++;
  _store.loading=false;
}
function storePageStatus(){
  const pages=Math.ceil(_store.items.length/storePageSize);
  $("storePager").classList.toggle("hidden",pages<=1);
  $("storePrev").disabled=!_store.page;
  $("storeNext").disabled=_store.page+1>=pages;
  $("storePage").textContent=`Страница ${_store.page+1} из ${pages}`;
  $("storeCount").textContent=`${_store.items.length.toLocaleString("ru-RU")} из ${_store.total.toLocaleString("ru-RU")}`+(_store.offset<_store.total?" · загружаем…":"");
}
function showStorePage(page){
  if(page<0||page*storePageSize>=_store.items.length)return;
  _store.page=page;
  const start=page*storePageSize;
  $("storeGrid").replaceChildren(..._store.items.slice(start,start+storePageSize).map(storeCard));
  $("storeScroll").scrollTop=0;
  storePageStatus();
}
async function storeSearch(reset) {
  if (!$("view-store") || _store.loading && !reset) return;
  const grid = $("storeGrid");
  if(reset){
    stopStoreFetch();
    _store.items=[];_store.seen=new Set();_store.page=0;
    $("storePager").classList.add("hidden");
  }else if(_store.favoritesOnly||state.currentView!=="store"||_store.query!==$("storeQuery").value.trim())return;
  $("storeMore").classList.add("hidden");
  if (reset) { $("storeCount").textContent=""; $("storeScroll").scrollTop=0; _store.offset = 0; _store.total = 0; grid.innerHTML = storeSkeleton(); $("storeMore").classList.add("hidden"); }
  const rid = _store.requestId;
  if(reset){ _store.installed.clear(); void storeLoadInstalled(rid); }
  if (!_store.versionId) { grid.innerHTML = `<div class="st-empty"><b>Сначала создайте версию</b><span>Каталог подбирает файлы под вашу версию игры.</span></div>`; return; }
  _store.query = $("storeQuery").value.trim();
  _store.loading = true;
  try {
    if (_store.favoritesOnly) {
      const q = _store.query.toLowerCase();
      const hits = Object.values(storeFavorites()).filter((h) => !q || `${h.title} ${h.author || ""} ${h.description || ""}`.toLowerCase().includes(q));
      grid.innerHTML = "";
      if (!hits.length) grid.innerHTML = `<div class="st-empty"><b>В избранном пусто</b><span>Нажмите \u2606 на карточке, чтобы сохранить проект.</span></div>`;

      if (rid !== _store.requestId) return;
      hits.forEach((h) => grid.appendChild(storeCard(h)));
      $("storeCount").textContent = `${hits.length} в избранном`;
      return;
    }
    const res = await state.api.browse_content({
        kind: _store.kind, query: _store.query, version_id: _store.versionId, offset: _store.offset, limit: reset?24:96, compact:true,
        index: $("storeSort").value, category: _store.category,
        match_version: _store.compat, match_loader: _store.compat,
      });
    if (rid !== _store.requestId) return;
    if (reset) grid.innerHTML = "";
    if(!res?.ok||!Array.isArray(res.hits))throw Error(res?.error||"Проверьте подключение к интернету");
    const previous=_store.items.length;
    for(const hit of res.hits){
      if(!hit.project_id||_store.seen.has(hit.project_id))continue;
      _store.seen.add(hit.project_id);
      _store.items.push(hit);
    }
    _store.offset+=res.hits.length;
    _store.total=Math.max(_store.items.length,Number(res.total_hits)||0);
    if(_store.items.length===previous)_store.total=_store.offset;
    if(!_store.items.length)grid.innerHTML='<div class="st-empty"><b>Ничего не найдено</b><span>Измените запрос или фильтры.</span></div>';
    else if(reset)showStorePage(0);
    else if(previous%storePageSize&&_store.page===Math.floor(previous/storePageSize)){
      const end=(_store.page+1)*storePageSize;
      grid.append(..._store.items.slice(previous,end).map(storeCard));
    }
    storePageStatus();
    if(_store.offset<_store.total){
      _store.timer=setTimeout(()=>{
        if(rid===_store.requestId&&state.currentView==="store")storeSearch(false);
      },1400);
    }
  } catch (err) {
    if(rid!==_store.requestId)return;
    if(!_store.items.length)grid.replaceChildren();
    $("storeCount").textContent=(_store.items.length?"Загружено "+_store.items.length+". ":"")+(err.message||"Нет связи с Modrinth");
    $("storeMore").classList.remove("hidden");
  } finally {
    if (rid === _store.requestId) _store.loading = false;
  }
}

/* ---- установка ---- */
async function storeInstall(projectId, btn, mrVersionId = null) {
  if (!_store.versionId) { toast("Нет версии", "Сначала создайте версию", "error"); return; }
  const id = "st_" + Math.random().toString(36).slice(2, 10);
  _store.buttons.set(id, { btn, projectId, versionId:_store.versionId, original: btn.textContent });
  btn.disabled = true;
  btn.textContent = "Подбираем…";
  try {
    const r = await state.api.store_install(_store.versionId, _store.kind, projectId, id, mrVersionId);
    if (!r || !r.ok) throw new Error((r && r.error) || "Не удалось начать установку");
  } catch (err) {
    btn.disabled = false; btn.textContent = _store.buttons.get(id).original; _store.buttons.delete(id);
    toast("Ошибка", String(err.message || err), "error", 6000);
  }
}

function handleStoreEvent(p) {
  const rec = _store.buttons.get(p.id);
  if (!rec) return;
  if (rec.onProgress) { rec.onProgress(p); return; }
  const { btn, projectId } = rec;
  if (p.status === "start") btn.textContent = p.stage || "Подбираем…";
  else if (p.status === "progress") btn.textContent = p.stage === "Загрузка" ? `Загрузка ${Math.round((p.progress || 0) * 100)}%` : (p.stage || "…");
  else if (p.status === "done") {
    _store.buttons.delete(p.id);
    if(rec.versionId===_store.versionId)_store.installed.set(projectId, { filename: p.filename });
    btn.textContent = "Установлено \u2713";
    btn.className = "btn btn-ghost is-installed st-install";
    btn.disabled = true;
    const extra = (p.installed || []).length - 1;
    toast("Установлено", `${p.filename}${extra > 0 ? ` + зависимостей: ${extra}` : ""}`, "success");
    if (p.failed_deps && p.failed_deps.length) toast("Не все зависимости поставились", p.failed_deps.join("; "), "error", 8000);
    if (state.currentView && CONTENT_CONFIGS[state.currentView]) loadContentList(state.currentView);
  } else if (p.status === "error") {
    _store.buttons.delete(p.id);
    btn.disabled = false; btn.textContent = rec.original;
    toast("Не удалось установить", p.error || "Ошибка", "error", 8000);
  }
}

/* ---- карточка проекта ---- */
async function storeOpenDetail(hit) {
  const m = $("storeDetailModal");
  m.classList.remove("hidden");
  $("sdIcon").style.backgroundImage = hit.icon_url ? `url('${hit.icon_url}')` : "none";
  $("sdTitle").textContent = hit.title;
  $("sdAuthor").textContent = hit.author ? `от ${hit.author}` : "";
  $("sdDesc").textContent = hit.description || "";
  $("sdStats").innerHTML = `<span><b>${fmtNumber(hit.downloads)}</b> скачиваний</span><span><b>${fmtNumber(hit.follows)}</b> подписчиков</span>`;
  $("sdGallery").innerHTML = "";
  $("sdVersions").innerHTML = `<div class="muted" style="padding:14px">Загружаем версии…</div>`;
  $("sdAll").checked = false;
  m.dataset.pid = hit.project_id;
  const loadVersions = async () => {
    const res = await state.api.get_browse_versions(hit.project_id, _store.versionId, $("sdAll").checked, _store.kind);
    if (m.dataset.pid !== hit.project_id) return;
    if (!res || !res.ok) { $("sdVersions").innerHTML = `<div class="muted" style="padding:14px">Ошибка: ${escapeHtml((res && res.error) || "")}</div>`; return; }
    if (!res.versions.length) { $("sdVersions").innerHTML = `<div class="muted" style="padding:14px">Нет доступных версий</div>`; return; }
    const warn = !$("sdAll").checked && !res.matched_current ? `<div class="sd-warn">Точного совпадения под вашу версию нет — показаны все версии проекта.</div>` : "";
    $("sdVersions").innerHTML = warn + res.versions.map((v, i) => `
      <div class="sd-ver">
        <div class="sd-ver-main"><b>${escapeHtml(v.name)}</b><small>${escapeHtml((v.game_versions || []).slice(0, 4).join(", "))}${v.loaders && v.loaders.length ? " \u00b7 " + escapeHtml(v.loaders.join(", ")) : ""} \u00b7 ${fmtSize(v.filesize)}</small></div>
        <button class="btn btn-accent btn-sm" data-i="${i}">Установить</button>
      </div>`).join("");
    $("sdVersions").querySelectorAll("button[data-i]").forEach((b) => b.addEventListener("click", () => {
      storeInstall(hit.project_id, b, res.versions[Number(b.dataset.i)].id);
    }));
  };
  $("sdAll").onchange = loadVersions;
  loadVersions();
  try {
    const pr = await state.api.get_browse_project(hit.project_id);
    if (m.dataset.pid !== hit.project_id || !pr || !pr.ok) return;
    const p = pr.project;
    $("sdStats").innerHTML = `<span><b>${fmtNumber(p.downloads)}</b> скачиваний</span><span><b>${fmtNumber(p.followers)}</b> подписчиков</span>${p.author ? `<span>Автор: <button class="author-link" id="sdAuthor2">${escapeHtml(p.author.name)}</button></span>` : ""}<span><button class="author-link" id="sdOpen">Открыть на Modrinth</button></span>`;
    if ($("sdAuthor2")) $("sdAuthor2").addEventListener("click", () => state.api.open_url(p.author.url));
    $("sdOpen").addEventListener("click", () => state.api.open_url(p.url));
    if (p.gallery && p.gallery.length) {
      $("sdGallery").innerHTML = p.gallery.map((g, i) => `<button class="gallery-thumb" data-i="${i}" style="background-image:url('${g.url}')"></button>`).join("");
      $("sdGallery").querySelectorAll(".gallery-thumb").forEach((b) => b.addEventListener("click", () => openImageViewer(p.gallery, Number(b.dataset.i))));
    }
  } catch (_) { /* подробности необязательны */ }
}

function bindStore() {
  const panel=$("storeFilters"),toggle=$("storeFilterBtn");
  toggle.onclick=()=>{
    panel.hidden=!panel.hidden;
    toggle.setAttribute("aria-expanded",String(!panel.hidden));
  };
  function filterLabel(){
    const n=Number(!!_store.category)+Number(!$("storeCompat").checked)+Number($("storeSort").selectedIndex!==0);
    toggle.textContent=n?"Фильтры · "+n:"Фильтры";
  }
  panel.onchange=filterLabel;
  $("storeCategories").addEventListener("click",filterLabel);
  $("storeKindTabs").addEventListener("click",filterLabel);
  $("storeReset").onclick=()=>{
    _store.category="";_store.compat=true;
    $("storeSort").selectedIndex=0;$("storeCompat").checked=true;
    storeRenderCategories();filterLabel();storeSearch(true);
  };
  document.querySelectorAll("#storeKindTabs .chip").forEach((c) => c.addEventListener("click", () => { _store.favoritesOnly = false; $("storeFavToggle").classList.remove("active"); storeSetKind(c.dataset.kind); }));
  $("storeVersionSelect").addEventListener("change", () => { _store.versionId = $("storeVersionSelect").value; storeRenderContext(); storeSearch(true); });
  $("storeQuery").addEventListener("input", debounce(() => {if(state.currentView==="store")storeSearch(true)}, 380));
  $("storeSort").addEventListener("change", () => storeSearch(true));
  $("storeCompat").addEventListener("change", () => { _store.compat = $("storeCompat").checked; storeSearch(true); });
  $("storeMore").onclick=()=>storeSearch(!_store.items.length);
  $("storePrev").onclick=()=>showStorePage(_store.page-1);
  $("storeNext").onclick=()=>showStorePage(_store.page+1);
  $("storeFavToggle").addEventListener("click", () => { _store.favoritesOnly = !_store.favoritesOnly; $("storeFavToggle").classList.toggle("active", _store.favoritesOnly); storeSearch(true); });
  $("storeFolderBtn").addEventListener("click", () => { if (_store.versionId) state.api.open_content_folder(_store.versionId, _store.kind); });

  $("storeDetailClose").addEventListener("click", () => $("storeDetailModal").classList.add("hidden"));
  $("storeDetailModal").addEventListener("click", (e) => { if (e.target.id === "storeDetailModal") $("storeDetailModal").classList.add("hidden"); });
}

/* ============================================================ Списки контента: обновления и поиск */
const _clScan = {};
function ensureListToolbar(key) {
  const cfg = CONTENT_CONFIGS[key];
  const list = $(cfg.listId);
  let tb = $("cl-tb-" + key);
  if (tb) return tb;
  tb = document.createElement("div");
  tb.id = "cl-tb-" + key;
  tb.className = "cl-toolbar";
  tb.innerHTML = `
    <div class="cl-search"><svg class="ic"><use href="#i-search"/></svg><input type="text" class="text-input" placeholder="Фильтр по названию\u2026" /></div>
    <span class="cl-count"></span>
    <div class="cl-spacer"></div>
    <button class="btn btn-ghost btn-sm cl-check">${icon("refresh")}Проверить обновления</button>
    <button class="btn btn-accent btn-sm cl-updall hidden">Обновить всё</button>`;
  list.parentNode.insertBefore(tb, list);
  tb.querySelector("input").addEventListener("input", () => applyListFilter(key));
  tb.querySelector(".cl-check").addEventListener("click", () => decorateContentList(key, true));
  tb.querySelector(".cl-updall").addEventListener("click", () => updateAllContent(key));
  return tb;
}

function applyListFilter(key) {
  const cfg = CONTENT_CONFIGS[key];
  const tb = $("cl-tb-" + key);
  if (!tb) return;
  const q = tb.querySelector("input").value.trim().toLowerCase();
  const rows = $(cfg.listId).querySelectorAll(".content-row");
  let shown = 0;
  rows.forEach((r) => {
    const ok = (key!=="mods"||modMatches(r))&&(!q || r.textContent.toLowerCase().includes(q) || (r.dataset.filename || "").toLowerCase().includes(q));
    r.classList.toggle("hidden", !ok);
    if (ok) shown++;
  });
  tb.querySelector(".cl-count").textContent = rows.length ? (q||shown!==rows.length ? `${shown} из ${rows.length}` : `${rows.length} шт.`) : "";
}

async function decorateContentList(key, force = false) {
  const cfg = CONTENT_CONFIGS[key];
  if (!cfg) return;
  const list = $(cfg.listId);
  const versionId = $(cfg.selectId).value;
  const hasRows = list.querySelector(".content-row");
  const tb = ensureListToolbar(key);
  if(key==="mods"){modTools(modsPack());sortMods()}
  tb.classList.toggle("hidden", !hasRows);
  applyListFilter(key);
  if (!hasRows || !versionId || cfg.kind === "saves") { tb.querySelector(".cl-updall").classList.add("hidden"); return; }
  const checkBtn = tb.querySelector(".cl-check");
  const token = (_clScan[key] = (_clScan[key] || 0) + 1);
  if(key==="mods"&&!force&&modsPack()?.launch_overrides?.mod_scan===false){
    checkBtn.disabled=false;checkBtn.lastChild.textContent="Проверить обновления";return;
  }
  checkBtn.disabled = true;
  checkBtn.lastChild.textContent = "Проверяем\u2026";
  let r;
  try { r = await state.api.content_scan(versionId, cfg.kind); } catch (_) { r = null; }
  if (token !== _clScan[key]||versionId!==$(cfg.selectId).value) return;
  checkBtn.disabled = false;
  checkBtn.lastChild.textContent = "Проверить обновления";
  if (!r || !r.ok) { if (force) toast("Не удалось проверить", (r && r.error) || "Нет связи с Modrinth", "error"); return; }
  const upd = new Map((r.updates || []).map((u) => [u.filename, u]));
  list.querySelectorAll(".content-row").forEach((row) => {
    const fn = row.dataset.filename;
    const info = r.files && r.files[fn];
    row.querySelectorAll(".cl-badge,.cl-upd-btn").forEach((n) => n.remove());
    const sub = row.querySelector(".content-sub");
    if (info) {
      const ic = row.querySelector(".content-icon");
      if (ic && !ic.style.backgroundImage && info.icon_url) ic.style.backgroundImage = `url('${info.icon_url}')`;
      const t = row.querySelector(".content-title");
      if (t && info.title && !row.dataset.titled) { t.title = fn; t.textContent = info.title; row.dataset.titled = "1"; }
      const b = document.createElement("span");
      b.className = "cl-badge ok"; b.textContent = "Modrinth \u2713"; b.title = "Файл опознан по контрольной сумме";
      sub.appendChild(b);
    }
    const u = upd.get(fn);
    if (u) {
      const b = document.createElement("span");
      b.className = "cl-badge new"; b.textContent = `Доступно ${u.latest.version_number || u.latest.name}`;
      sub.appendChild(b);
      const btn = document.createElement("button");
      btn.className = "btn btn-accent btn-sm cl-upd-btn";
      btn.textContent = "Обновить";
      btn.addEventListener("click", async (e) => {
        e.stopPropagation(); btn.disabled = true; btn.textContent = "0%";
        const uid = "up_" + Math.random().toString(36).slice(2, 10);
        _store.buttons.set(uid, { onProgress: (pp) => { if (pp.status === "progress") btn.textContent = Math.round((pp.progress || 0) * 100) + "%"; } });
        const res = await state.api.content_update(versionId, cfg.kind, fn, u.latest.id, uid);
        _store.buttons.delete(uid);
        if (res && res.ok) { toast("Обновлено", u.title, "success"); loadContentList(key); }
        else { btn.disabled = false; btn.textContent = "Обновить"; toast("Не удалось обновить", (res && res.error) || "", "error", 6000); }
      });
      row.querySelector(".row-actions").prepend(btn);
    }
  });
  const all = tb.querySelector(".cl-updall");
  all.classList.toggle("hidden", !upd.size);
  all.textContent = `Обновить всё (${upd.size})`;
  all._updates = [...upd.values()];
  if(key==="mods")sortMods();
  if (force) toast(upd.size ? "Есть обновления" : "Всё актуально", upd.size ? `Можно обновить: ${upd.size}` : "Новых версий для этой версии Minecraft нет", upd.size ? "info" : "success");
}

async function updateAllContent(key) {
  const cfg = CONTENT_CONFIGS[key];
  const all = $("cl-tb-" + key).querySelector(".cl-updall");
  const versionId = $(cfg.selectId).value;
  const items = all._updates || [];
  all.disabled = true;
  let ok = 0; const bad = [];
  for (let i = 0; i < items.length; i++) {
    all.textContent = `Обновляем ${i + 1}/${items.length}\u2026`;
    const uid = "upa_" + Math.random().toString(36).slice(2, 10);
    _store.buttons.set(uid, { onProgress: (pp) => { if (pp.status === "progress") all.textContent = `Обновляем ${i + 1}/${items.length} \u2014 ${Math.round((pp.progress || 0) * 100)}%`; } });
    const r = await state.api.content_update(versionId, cfg.kind, items[i].filename, items[i].latest.id, uid);
    _store.buttons.delete(uid);
    if (r && r.ok) ok++; else bad.push(items[i].title);
  }
  all.disabled = false;
  toast(bad.length ? "Обновлено частично" : "Всё обновлено", `Успешно: ${ok}${bad.length ? `, ошибки: ${bad.join(", ")}` : ""}`, bad.length ? "error" : "success", 6000);
  loadContentList(key);
}

/* ---- подключение ---- */
(function wireContentRework() {
  CONTENT_VIEWS.push("store");
  state.lastContentView = state.lastContentView || "store";
  const origSwitch = switchView;
  switchView = function (view) { origSwitch(view); if (view === "store") onStoreShown(); };
  const origLoad = loadContentList;
  loadContentList = async function(key) {
    const ticket=(_clScan[key]||0)+1;
    _clScan[key]=ticket;
    $("cl-tb-"+key)?.querySelector(".cl-updall")?.classList.add("hidden");
    if(key==="mods"){
      $("modTools").classList.add("hidden");$("modsDepsNotice").classList.add("hidden");
      if($("modFilter").value==="update")$("modFilter").value="all";
    }
    try { await origLoad(key); if(ticket!==_clScan[key])return; }
    catch (err) { $(CONTENT_CONFIGS[key].listId).textContent="Ошибка чтения. Обновите список. "+String(err); return; }
    void decorateContentList(key).catch(err=>console.warn(err));
  };
  const origOpen = openBrowseModal;
  openBrowseModal = function (key, cfg, versionId) {
    if (baseKind(cfg.kind) === "datapacks" || !STORE_KINDS[baseKind(cfg.kind)]) return origOpen(key, cfg, versionId);
    openStore(cfg.kind, versionId);
  };
})();

/* ============================================================ Проценты обновления/установки */
const installs = new Map();
const pausedInstalls = new Set();
let launchProgress = null;

function downloadSpeed(rate) {
  if (!rate) return "Замер…";
  const units = ["Б/с", "КБ/с", "МБ/с", "ГБ/с"];
  let unit = 0;
  while (rate >= 1024 && unit < units.length - 1) { rate /= 1024; unit++; }
  return "↓ " + rate.toLocaleString("ru-RU", { maximumFractionDigits: 1 }) + " " + units[unit];
}

function formatRemaining(seconds) {
  if (!seconds) return "Оценка времени…";
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds / 60) % 60;
  const time = hours ? hours + " ч " + minutes + " мин" :
    minutes ? minutes + " мин " + seconds % 60 + " с" : seconds + " с";
  return "Осталось ≈ " + time;
}

function paintTransfer(box, data, name = "") {
  const done = data.downloaded_bytes || 0, total = data.total_bytes;
  const ratio = total ? done / total : (data.progress || 0);
  const pct = ratio >= 1 ? 100 : Math.min(99, Math.max(0, Math.floor(ratio * 100)));
  box.querySelector(".progress-fill").style.width = pct + "%";
  const label = box.querySelector(".progress-text");
  const paused = pausedInstalls.has(data.version_id);
  const stage = paused ? "На паузе" : data.stage || "Установка";
  label.textContent = (total || data.downloaded_bytes == null ? pct + "% · " : "") + (name ? name + " · " : "") + stage;
  label.title = label.textContent;
  let summary = box.querySelector(".transfer-summary");
  if (!summary) {
    summary = document.createElement("div");
    summary.className = "transfer-summary";
    summary.innerHTML = "<strong></strong><span></span>";
    box.appendChild(summary);
  }
  summary.classList.toggle("hidden", !total && !done);
  const mb = n => (n / 1048576).toLocaleString("ru-RU", {minimumFractionDigits:1, maximumFractionDigits:1});
  summary.firstElementChild.textContent = total ? mb(done) + " из " + mb(total) + " МБ" : mb(done) + " МБ скачано";
  summary.lastElementChild.textContent = paused ? "На паузе" : !total ? "Уточняем объём…" : done >= total ? "Скачано" : formatRemaining(data.eta_seconds);
  let details = box.querySelector(".transfer-details");
  if (!details) {
    details = document.createElement("div");
    details.className = "transfer-details";
    details.innerHTML = '<span class="transfer-file"></span><span class="transfer-speed"></span>';
    box.appendChild(details);
  }
  details.classList.toggle("hidden", !data.filename);
  const file = details.firstElementChild;
  const path = data.filename || "";
  file.title = path;
  file.textContent = path.split("/").pop();
  details.lastElementChild.textContent = paused ? "" : path ? downloadSpeed(data.bytes_per_second) : "";
}

function paintQueue() {
  const queue = $("downloadQueue");
  const total=installs.size+paintUnfinished();
  $("emptyQueue").classList.toggle("hidden", !!total || recent.length>0);
  $("downloadCount").classList.toggle("hidden", !total);
  $("downloadCount").textContent = total;
  const cards = new Map([...queue.children].map(card => [card.dataset.id, card]));
  for (const [id, card] of cards) if (!installs.has(id)) card.remove();
  for (const [id, data] of installs) {
    let card = cards.get(id);
    if (!card) {
      card = document.createElement("article");
      card.dataset.id = id;
      card.className = "queue-card";
      card.innerHTML = '<header><h2></h2><button class="btn btn-ghost btn-sm">Отменить</button></header><div class="vr-progress"><div class="progress-text"></div><div class="progress-track"><div class="progress-fill"></div></div></div>';
      const stop = card.querySelector("button");
      stop.onclick = () => cancelInstall(id);
      if (window.nexusNative) {
        stop.textContent = "Остановить";
        const pause = document.createElement("button");
        pause.className = "btn btn-ghost btn-sm pause-download";
        stop.before(pause);
        if(!data.isMod){
          const del=document.createElement("button");
          del.className="btn btn-ghost btn-sm install-remove";
          del.textContent="Удалить";del.onclick=()=>removeFailedVersion(id);
          stop.after(del);
        }
        pause.onclick = async () => {
          pause.disabled = true;
          try {
            const next = !pausedInstalls.has(id);
            const res = await state.api.pause_install(id, next);
            if (res.ok && installs.has(id)) {
              if (next) pausedInstalls.add(id); else pausedInstalls.delete(id);
              paintInstallDock(); paintVersionRows();
            }
          } finally { pause.disabled = false; }
        };
      }
      queue.appendChild(card);
    }
    if(card.querySelector(".install-remove") && card.classList.contains("deleting")!==deletingInstalls.has(id)){
      const pending=deletingInstalls.has(id);card.classList.toggle("deleting",pending);
      for(const b of card.querySelectorAll("header button"))b.disabled=pending;
      card.querySelector(".install-remove").textContent=pending?"Удаляем…":"Удалить";
    }
    const pause = card.querySelector(".pause-download");
    if (pause) {
      pause.textContent = pausedInstalls.has(id) ? "Продолжить" : "Пауза";
      pause.classList.toggle("hidden", !pausedInstalls.has(id) && !data.filename && !data.stage?.startsWith("Скачивание"));card.classList.toggle("is-paused",pausedInstalls.has(id));
    }
    card.querySelector("h2").textContent = data.isMod ? data.title || data.filename : state.versions.find(v => v.id === id)?.name || "Minecraft";
    paintTransfer(card.querySelector(".vr-progress"), data);
  }
}

function paintInstallDock() {
  paintQueue();
  const box = $("homeProgressWrap");
  const id = installs.has(state.config.selected_version_id)
    ? state.config.selected_version_id : installs.keys().next().value;
  const data = launchProgress || installs.get(id);
  box.classList.toggle("hidden", !data);
  if (data) paintTransfer(box, data, launchProgress ? "" : data.isMod ? data.title : state.versions.find(v => v.id === id)?.name);
}

function paintVersionRows() {
  document.querySelectorAll("#versionInspector:not(.hidden)").forEach(row => {
    const data = installs.get(row.dataset.id);
    if (!data) return;
    let box = row.querySelector(".vr-progress");
    if (!box) {
      box = document.createElement("div");
      box.className = "vr-progress";
      box.innerHTML = '<div class="progress-text"></div><div class="progress-track"><div class="progress-fill"></div></div>';
      row.querySelector(".version-row-main").appendChild(box);
    }
    paintTransfer(box, data);
  });
}

/* ============================================================ Настройки игры (options.txt) */
const GO_SOUND = [["master", "Общая громкость"], ["music", "Музыка"], ["record", "Проигрыватели"], ["weather", "Погода"], ["block", "Блоки"], ["hostile", "Враждебные существа"], ["neutral", "Дружелюбные существа"], ["player", "Игроки"], ["ambient", "Окружение"], ["voice", "Голоса"]];
const GO_LANGS = [["ru_ru", "Русский"], ["en_us", "English (US)"], ["uk_ua", "Українська"], ["be_by", "Беларуская"], ["kk_kz", "Қазақша"], ["de_de", "Deutsch"], ["fr_fr", "Français"], ["es_es", "Español"], ["it_it", "Italiano"], ["pl_pl", "Polski"], ["pt_br", "Português (BR)"], ["tr_tr", "Türkçe"], ["zh_cn", "简体中文"], ["ja_jp", "日本語"], ["ko_kr", "한국어"]];
const goPct = (v) => v + "%";
const GO_SCHEMA = [
  { group: "Видео", items: [
    { key: "renderDistance", label: "Дальность прорисовки", type: "range", min: 2, max: 32, step: 1, int: true, fmt: (v) => v + " чанк.", basic: true, def: 12 },
    { key: "simulationDistance", label: "Дальность симуляции", type: "range", min: 5, max: 32, step: 1, int: true, fmt: (v) => v + " чанк.", def: 12 },
    { key: "maxFps", label: "Лимит FPS", type: "range", min: 10, max: 260, step: 10, int: true, fmt: (v) => v >= 260 ? "Без ограничений" : v, basic: true, def: 120 },
    { key: "fov", label: "Поле зрения", type: "range", min: 30, max: 110, step: 1, dec: (r) => Math.round(parseFloat(r) * 40 + 70), enc: (v) => ((v - 70) / 40).toFixed(2), fmt: (v) => v + "\u00b0", basic: true, def: 70 },
    { key: "gamma", label: "Яркость", type: "range", min: 0, max: 100, step: 1, dec: (r) => Math.round(parseFloat(r) * 100), enc: (v) => (v / 100).toFixed(2), fmt: goPct, basic: true, def: 50 },
    { key: "guiScale", label: "Масштаб интерфейса", type: "select", options: [["0", "Авто"], ["1", "1"], ["2", "2"], ["3", "3"], ["4", "4"]], basic: true },
    { key: "graphicsMode", label: "Графика", type: "select", options: [["0", "Быстрая"], ["1", "Красивая"], ["2", "Сочная"]] },
    { key: "fancyGraphics", label: "Красивая графика", type: "toggle" },
    { key: "renderClouds", label: "Облака", type: "select", options: [["true", "Красивые"], ["fast", "Быстрые"], ["false", "Выключены"]], quoted: true },
    { key: "particles", label: "Частицы", type: "select", options: [["0", "Все"], ["1", "Уменьшенные"], ["2", "Минимальные"]] },
    { key: "biomeBlendRadius", label: "Сглаживание биомов", type: "select", options: [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [String(n), n === 0 ? "Выкл" : `${n * 2 + 1}\u00d7${n * 2 + 1}`]) },
    { key: "mipmapLevels", label: "Уровни mipmap", type: "range", min: 0, max: 4, step: 1, int: true, fmt: (v) => v === 0 ? "Выкл" : v, def: 4 },
    { key: "entityDistanceScaling", label: "Дальность прорисовки существ", type: "range", min: 50, max: 500, step: 25, dec: (r) => Math.round(parseFloat(r) * 100), enc: (v) => (v / 100).toFixed(2), fmt: goPct, def: 100 },
    { key: "enableVsync", label: "Вертикальная синхронизация", type: "toggle", basic: true },
    { key: "fullscreen", label: "Полноэкранный режим", type: "toggle", basic: true },
    { key: "entityShadows", label: "Тени существ", type: "toggle" },
    { key: "bobView", label: "Покачивание камеры", type: "toggle" },
  ] },
  { group: "Звук", items: GO_SOUND.map(([id, label]) => ({ key: "soundCategory_" + id, label, type: "range", min: 0, max: 100, step: 1, dec: (r) => Math.round(parseFloat(r) * 100), enc: (v) => (v / 100).toFixed(2), fmt: goPct, basic: id !== "voice", def: 100 })) },
  { group: "Управление", items: [
    { key: "mouseSensitivity", label: "Чувствительность мыши", type: "range", min: 0, max: 200, step: 1, dec: (r) => Math.round(parseFloat(r) * 200), enc: (v) => (v / 200).toFixed(3), fmt: goPct, basic: true, def: 100 },
    { key: "autoJump", label: "Автопрыжок", type: "toggle" },
    { key: "toggleSprint", label: "Бег переключателем", type: "toggle" },
    { key: "toggleCrouch", label: "Приседание переключателем", type: "toggle" },
  ] },
  { group: "Язык и интерфейс", items: [
    { key: "lang", label: "Язык игры", type: "select", options: GO_LANGS, basic: true },
    { key: "chatOpacity", label: "Непрозрачность чата", type: "range", min: 0, max: 100, step: 1, dec: (r) => Math.round(parseFloat(r) * 100), enc: (v) => (v / 100).toFixed(2), fmt: goPct, def: 100 },
    { key: "showSubtitles", label: "Субтитры звуков", type: "toggle" },
    { key: "attackIndicator", label: "Индикатор атаки", type: "select", options: [["0", "Выкл"], ["1", "Прицел"], ["2", "Панель"]] },
  ] },
];
const _go = { versionId: null, exists: false, raw: {}, changes: new Map(), items: [], ready: false, status: null };

const goUnq = (raw) => String(raw ?? "").replace(/^"(.*)"$/, "$1");
function goRead(item) {
  const raw = _go.raw[item.key];
  if (raw === undefined) return item.def ?? null;
  const v = goUnq(raw);
  if (item.type === "toggle") return v === "true";
  if (item.type === "select") return v;
  const n = item.dec ? item.dec(v) : parseFloat(v);
  return Number.isFinite(n) ? n : (item.def ?? item.min);
}
function goEncode(item, value) {
  let out;
  if (item.type === "toggle") out = value ? "true" : "false";
  else if (item.type === "select") out = String(value);
  else out = item.enc ? item.enc(value) : String(item.int ? Math.round(value) : value);
  const orig = _go.raw[item.key];
  if (item.quoted || (orig !== undefined && /^".*"$/.test(orig))) out = `"${out}"`;
  return out;
}

function goUpdateBar() {
  const n = _go.changes.size;
  $("goSaveBar").classList.toggle("hidden", n === 0);
  $("goDirtyCount").textContent = n === 1 ? "Изменена 1 настройка" : `Изменено настроек: ${n}`;
}

function goRender() {
  const wrap = $("goGroups");
  wrap.innerHTML = "";
  const locked = _go.status !== "ready";
  _go.items = [];
  GO_SCHEMA.forEach((g) => {
    const items = g.items.filter((it) => _go.exists ? _go.raw[it.key] !== undefined : it.basic);
    if (!items.length) return;
    const card = document.createElement("section");
    card.className = "go-card";
    card.innerHTML = `<h3 class="go-card-title">${escapeHtml(g.group)}</h3><div class="go-list"></div>`;
    const list = card.querySelector(".go-list");
    items.forEach((it) => {
      const cur = goRead(it);
      const row = document.createElement("div");
      row.className = "go-item go-" + it.type;
      let control;
      if (it.type === "range") {
        row.innerHTML = `<div class="go-label"><span>${escapeHtml(it.label)}</span><b class="go-val"></b></div><input type="range" class="slider" min="${it.min}" max="${it.max}" step="${it.step}" />`;
        control = row.querySelector("input");
        control.value = cur;
        const val = row.querySelector(".go-val");
        const paint = () => { val.textContent = it.fmt ? it.fmt(Number(control.value)) : control.value; control.style.setProperty("--fill", ((control.value - it.min) / (it.max - it.min)) * 100 + "%"); };
        paint();
        control.addEventListener("input", () => { paint(); goChange(it, Number(control.value), row); });
      } else if (it.type === "select") {
        const opts = it.options.slice();
        if (cur !== null && !opts.some(([v]) => v === String(cur))) opts.push([String(cur), String(cur)]);
        row.innerHTML = `<div class="go-label"><span>${escapeHtml(it.label)}</span></div><select class="select full-width">${opts.map(([v, l]) => `<option value="${escapeHtml(v)}">${escapeHtml(l)}</option>`).join("")}</select>`;
        control = row.querySelector("select");
        control.value = String(cur);
        control.addEventListener("change", () => goChange(it, control.value, row));
      } else {
        row.innerHTML = `<label class="toggle-row"><span>${escapeHtml(it.label)}</span><input type="checkbox" /></label>`;
        control = row.querySelector("input");
        control.checked = !!cur;
        control.addEventListener("change", () => goChange(it, control.checked, row));
      }
      control.disabled = locked;
      row._orig = it.type === "toggle" ? !!cur : cur;
      _go.items.push({ it, row, control });
      list.appendChild(row);
    });
    wrap.appendChild(card);
  });
  if (!wrap.children.length) wrap.innerHTML = `<div class="st-empty"><b>Нет доступных настроек</b><span>Запустите игру один раз, чтобы Minecraft создал файл options.txt.</span></div>`;
  goUpdateBar();
}

function goChange(it, value, row) {
  const same = value === row._orig;
  row.classList.toggle("changed", !same);
  if (same) _go.changes.delete(it.key); else _go.changes.set(it.key, goEncode(it, value));
  goUpdateBar();
}

async function goLoad() {
  const id = $("goVersionSelect").value;
  const ticket=_go.ticket=(_go.ticket||0)+1;
  $("goGroups").replaceChildren();
  _go.versionId = id || null;
  _go.changes = new Map();goUpdateBar();
  const notice = $("goNotice");
  notice.classList.add("hidden");
  if (!id) { $("goGroups").innerHTML = `<div class="st-empty"><b>Сначала создайте версию</b></div>`; goUpdateBar(); return; }
  let r;
  try { r = await state.api.get_game_options(id); } catch (e) { r = { ok: false, error: String(e) }; }
  if(ticket!==_go.ticket)return;
  if (!r || !r.ok) { $("goGroups").innerHTML = `<div class="st-empty"><b>Не удалось прочитать настройки</b><span>${escapeHtml((r && r.error) || "")}</span></div>`; goUpdateBar(); return; }
  _go.exists = r.exists; _go.raw = r.options || {}; _go.status = r.status;
  const msgs = [];
  if (r.status !== "ready") msgs.push("Версия ещё не скачана полностью — настройки станут доступны, когда установка закончится.");
  else if (!r.exists) msgs.push("Файл options.txt появится после первого запуска игры. Пока доступны основные настройки — они применятся при старте. Остальные откроются после первого запуска.");
  if (typeof _gameRunning !== "undefined" && _gameRunning) msgs.push("Игра сейчас запущена: при выходе она перезапишет файл, поэтому лучше менять настройки, когда игра закрыта.");
  if (msgs.length) { notice.innerHTML = msgs.map(escapeHtml).join("<br>"); notice.classList.remove("hidden"); }
  goRender();
}

async function goSave() {
  if (!_go.versionId || !_go.changes.size) return;
  const patch = Object.fromEntries(_go.changes);
  const btn = $("goSaveBtn");
  btn.disabled = true;
  try {
    const r = await state.api.set_game_options(_go.versionId, patch);
    if (r && r.ok) { toast("Настройки сохранены", "Они применятся при следующем запуске игры", "success"); await goLoad(); }
    else toast("Не удалось сохранить", (r && r.error) || "", "error", 6000);
  } catch (e) { toast("Ошибка", String(e), "error"); }
  btn.disabled = false;
}

function onGameOptsShown() {
  const sel = $("goVersionSelect");
  const prev = _go.versionId || sel.value;
  const keep=_go.changes?.size && sel.value===prev && state.versions.some(v=>v.id===prev);
  sel.innerHTML = state.versions.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.name)}</option>`).join("") || `<option value="">Нет версий</option>`;
  const fallback = state.config.selected_version_id;
  if (prev && state.versions.some((v) => v.id === prev)) sel.value = prev;
  else if (fallback && state.versions.some((v) => v.id === fallback)) sel.value = fallback;
  if (!_go.ready) {
    _go.ready = true;
    sel.addEventListener("change",async()=>{
      if(_go.changes.size && !await askConfirm("Сменить сборку?","Несохранённые изменения параметров Minecraft будут сброшены.")){
        sel.value=_go.versionId;return;
      }
      goLoad();
    });
    $("goSaveBtn").addEventListener("click", goSave);
    $("goResetBtn").addEventListener("click", goLoad);
    $("goOpenFileBtn").addEventListener("click", () => { if (_go.versionId) state.api.open_game_options_file(_go.versionId); });
  }
  if(!keep)goLoad();
}

(function wireGameOpts() {
  $("homeGameOptsBtn").addEventListener("click",async()=>{
    const selected=state.config.selected_version_id;
    if(selected && selected!==_go.versionId && _go.changes?.size && !await askConfirm("Сменить сборку?","Несохранённые изменения параметров Minecraft будут сброшены."))return;
    if(selected)_go.versionId=selected;
    switchView("settings");
    document.querySelector('[data-tab="minecraft"]').click();
  });
})();

/* ============================================================ Клавиши */
const CODE_TO_VK = { Backquote: 0xC0, Space: 0x20, Enter: 0x0D, Escape: 0x1B, Tab: 0x09 };
for (let i = 1; i <= 12; i++) CODE_TO_VK["F" + i] = 0x6F + i;
"ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").forEach((ch, i) => { CODE_TO_VK["Key" + ch] = 0x41 + i; });
"0123456789".split("").forEach((ch, i) => { CODE_TO_VK["Digit" + ch] = 0x30 + i; CODE_TO_VK["Numpad" + ch] = 0x60 + i; });
const VK_LABEL = {};
Object.keys(CODE_TO_VK).forEach((code) => {
  VK_LABEL[CODE_TO_VK[code]] = code.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Numpad/, "Num ");
});
VK_LABEL[0xC0] = "~";
let _kbTimer = null;

function vkLabel(vk) { return VK_LABEL[vk] || ("VK " + vk); }

function overlayHotkey() {
  const keys = (state.config.overlay_hotkey || [0x09, 0xC0]).map(Number).filter((n) => n >= 1 && n <= 254);
  return keys.length ? keys.slice(0, 2) : [0x09, 0xC0];
}

function overlayHotkeyLabel(keys) {
  return (keys || overlayHotkey()).map(vkLabel).join(" + ");
}

function paintOverlayHotkey() {
  const btn = $("overlayHotkeyBtn");
  if (btn && btn.dataset.arm !== "1") btn.textContent = overlayHotkeyLabel();
}

async function saveOverlayHotkey(keys) {
  const r = await state.api.save_overlay_hotkey(keys);
  if (r && r.ok) {
    state.config.overlay_hotkey = r.overlay_hotkey;
    paintOverlayHotkey();
  } else toast("Сочетание не сохранилось", (r && r.error) || "", "error");
}

function captureChord(button, onHit) {
  const prev = button.textContent;
  button.dataset.arm = "1";
  button.textContent = "Нажмите сочетание…";
  const held = new Set();
  const order = [];
  const stop = (apply) => {
    window.removeEventListener("keydown", onDown, true);
    window.removeEventListener("keyup", onUp, true);
    delete button.dataset.arm;
    if (!apply || !order.length) button.textContent = prev;
    else onHit(order.slice(0, 2));
  };
  const onDown = (e) => {
    if (e.key === "Escape") { e.preventDefault(); stop(false); return; }
    const vk = CODE_TO_VK[e.code];
    if (!vk || held.has(vk)) return;
    e.preventDefault();
    e.stopPropagation();
    held.add(vk);
    order.push(vk);
    if (order.length >= 2) stop(true);
  };
  const onUp = (e) => {
    const vk = CODE_TO_VK[e.code];
    if (vk) held.delete(vk);
    if (order.length && held.size === 0) stop(true);
  };
  window.addEventListener("keydown", onDown, true);
  window.addEventListener("keyup", onUp, true);
}

function bindKeybinds() {
  const chk = $("overlayChk");
  if (!chk) return;
  chk.checked = state.config.overlay_enabled !== false;
  chk.addEventListener("change", (e) => {
    state.config.overlay_enabled = e.target.checked;
    state.api.set_config({ overlay_enabled: e.target.checked });
  });
  paintOverlayHotkey();
  $("overlayHotkeyBtn").addEventListener("click", () => captureChord($("overlayHotkeyBtn"), saveOverlayHotkey));
  $("overlayHotkeyReset").addEventListener("click", () => saveOverlayHotkey([0x09, 0xC0]));
  $("keybindAddBtn").addEventListener("click", () => {
    const items = collectKeybinds();
    items.push({ id: "kb_" + Math.random().toString(36).slice(2, 10), name: "Новая клавиша", vk: 0x75, key_name: "F6", enabled: true, actions: [{ type: "command", text: "help" }] });
    state.config.keybinds = items;
    renderKeybinds();
    scheduleKeybindSave();
  });
  renderKeybinds();
}

function scheduleKeybindSave() {
  clearTimeout(_kbTimer);
  _kbTimer = setTimeout(persistKeybinds, 350);
}

function collectKeybinds() {
  return [...document.querySelectorAll("#keybindList .keybind-card")].map((card) => ({
    id: card.dataset.id,
    name: card.querySelector(".kb-name").value.trim() || "Клавиша",
    vk: Number(card.dataset.vk),
    key_name: card.dataset.keyName || vkLabel(Number(card.dataset.vk)),
    enabled: card.querySelector(".kb-on").checked,
    actions: [...card.querySelectorAll(".keybind-step")].map((step) => {
      const type = step.dataset.type;
      if (type === "wait") return { type, ms: Number(step.querySelector("input").value) || 200 };
      if (type === "key") return { type, vk: Number(step.dataset.vk), key_name: step.dataset.keyName || vkLabel(Number(step.dataset.vk)) };
      return { type, text: step.querySelector("input").value };
    }).filter((act) => act.type !== "key" || act.vk),
  })).filter((b) => b.vk);
}

async function persistKeybinds() {
  const items = collectKeybinds();
  const r = await state.api.save_keybinds(items);
  if (r && r.ok) state.config.keybinds = r.keybinds;
}

function captureKey(button, onHit) {
  const prev = button.textContent;
  button.textContent = "Нажмите клавишу…";
  const handler = (e) => {
    if (e.key === "Escape") {
      window.removeEventListener("keydown", handler, true);
      button.textContent = prev;
      return;
    }
    const vk = CODE_TO_VK[e.code];
    if (!vk) return;
    e.preventDefault();
    e.stopPropagation();
    window.removeEventListener("keydown", handler, true);
    if (overlayHotkey().includes(vk)) {
      button.textContent = prev;
      toast("Эта клавиша занята", overlayHotkeyLabel() + " открывает панель в игре", "info");
      return;
    }
    onHit(vk, vkLabel(vk));
  };
  window.addEventListener("keydown", handler, true);
}

function renderKeybinds() {
  const box = $("keybindList");
  if (!box) return;
  const items = state.config.keybinds || [];
  box.innerHTML = items.length ? items.map((b) => `
    <div class="keybind-card" data-id="${escapeHtml(b.id)}" data-vk="${b.vk}" data-key-name="${escapeHtml(b.key_name || vkLabel(b.vk))}">
      <div class="keybind-head">
        <input class="text-input kb-name" value="${escapeHtml(b.name || "")}" />
        <button class="btn btn-ghost kb-key" type="button">${escapeHtml(b.key_name || vkLabel(b.vk))}</button>
        <label class="toggle-row"><input type="checkbox" class="kb-on" ${b.enabled !== false ? "checked" : ""} /><span>включена</span></label>
        <button class="btn btn-ghost danger kb-del" type="button">Удалить</button>
      </div>
      ${(b.actions || []).map((act, i) => keybindStepHtml(act, i)).join("")}
      <div class="keybind-head" style="margin-top:8px;">
        <select class="select kb-kind">
          <option value="command">Команда в чат</option>
          <option value="chat">Сообщение в чат</option>
          <option value="key">Нажать клавишу</option>
          <option value="wait">Пауза</option>
        </select>
        <button class="btn btn-ghost kb-add" type="button">Добавить шаг</button>
      </div>
    </div>`).join("") : `<p class="hint">Пока нет своих клавиш. Например: F6 → команда home.</p>`;
  box.querySelectorAll(".keybind-card").forEach((card) => {
    card.querySelector(".kb-name").addEventListener("input", scheduleKeybindSave);
    card.querySelector(".kb-on").addEventListener("change", scheduleKeybindSave);
    card.querySelectorAll(".keybind-step input").forEach((input) => input.addEventListener("input", scheduleKeybindSave));
    card.querySelector(".kb-del").addEventListener("click", () => {
      state.config.keybinds = collectKeybinds().filter((b) => b.id !== card.dataset.id);
      renderKeybinds();
      scheduleKeybindSave();
    });
    card.querySelector(".kb-key").addEventListener("click", (e) => captureKey(e.currentTarget, (vk, name) => {
      card.dataset.vk = String(vk);
      card.dataset.keyName = name;
      e.currentTarget.textContent = name;
      scheduleKeybindSave();
    }));
    card.querySelectorAll(".kb-step-key").forEach((btn) => btn.addEventListener("click", (e) => captureKey(e.currentTarget, (vk, name) => {
      const step = btn.closest(".keybind-step");
      step.dataset.vk = String(vk);
      step.dataset.keyName = name;
      btn.textContent = name;
      scheduleKeybindSave();
    })));
    card.querySelectorAll(".kb-step-del").forEach((btn) => btn.addEventListener("click", () => {
      btn.closest(".keybind-step").remove();
      scheduleKeybindSave();
    }));
    card.querySelector(".kb-add").addEventListener("click", () => {
      const kind = card.querySelector(".kb-kind").value;
      const action = kind === "wait" ? { type: "wait", ms: 300 } : kind === "key" ? { type: "key", vk: 0x1B, key_name: "Escape" } : { type: kind, text: kind === "command" ? "spawn" : "привет" };
      const items = collectKeybinds();
      const mine = items.find((b) => b.id === card.dataset.id);
      if (mine) mine.actions.push(action);
      state.config.keybinds = items;
      renderKeybinds();
      scheduleKeybindSave();
    });
  });
}

function keybindStepHtml(act) {
  if (act.type === "wait") {
    return `<div class="keybind-step" data-type="wait"><span>Пауза, мс</span><input class="text-input" type="number" min="0" max="5000" value="${Number(act.ms) || 200}" /><button class="btn btn-ghost kb-step-del" type="button">×</button></div>`;
  }
  if (act.type === "key") {
    return `<div class="keybind-step" data-type="key" data-vk="${Number(act.vk) || 0}" data-key-name="${escapeHtml(act.key_name || vkLabel(act.vk))}"><span>Клавиша</span><button class="btn btn-ghost kb-step-key" type="button">${escapeHtml(act.key_name || vkLabel(act.vk))}</button><button class="btn btn-ghost kb-step-del" type="button">×</button></div>`;
  }
  const label = act.type === "chat" ? "Сообщение" : "Команда";
  return `<div class="keybind-step" data-type="${act.type === "chat" ? "chat" : "command"}"><span>${label}</span><input class="text-input" value="${escapeHtml(act.text || "")}" /><button class="btn btn-ghost kb-step-del" type="button">×</button></div>`;
}

/* ============================================================ Серверы */
/* ============================================================ Настройки мода */
let _modConfigCtx = null;

function bindModConfig() {
  const close = () => $("modConfigModal").classList.add("hidden");
  $("modConfigClose").addEventListener("click", close);
  $("modConfigCancel").addEventListener("click", close);
  $("modConfigSave").addEventListener("click", saveModConfig);
}

async function openModConfig(versionId, filename, item) {
  _modConfigCtx = { versionId, filename };
  $("modConfigTitle").textContent = item.name || filename;
  $("modConfigNote").textContent = item.mod_loader === "fabric" ? "Fabric: настройки открываются, потому что у мода есть ModMenu." : "Forge / NeoForge: правки записываются в файлы config и применятся при следующем запуске.";
  $("modConfigBody").innerHTML = `<div class="muted">Читаем файлы…</div>`;
  $("modConfigModal").classList.remove("hidden");
  const res = await state.api.get_mod_config(versionId, filename);
  if (!res.ok) { $("modConfigBody").innerHTML = `<div class="muted">${escapeHtml(res.error || "Не удалось прочитать")}</div>`; return; }
  if (res.note) $("modConfigNote").textContent = res.note;
  if (!res.files.length) {
    $("modConfigBody").innerHTML = `<div class="muted">${escapeHtml(res.note || "Файлов настроек пока нет.")}</div>`;
    return;
  }
  $("modConfigBody").innerHTML = res.files.map((file) => `
    <div class="mod-file" data-file="${escapeHtml(file.name)}">
      <h3>${escapeHtml(file.name)}</h3>
      ${file.fields.length ? file.fields.map((field) => modFieldHtml(field)).join("") : `<div class="muted">В файле нет простых полей, которые можно поменять отсюда.</div>`}
    </div>`).join("");
}

function modFieldHtml(field) {
  const label = escapeHtml(field.section ? field.section + " · " + field.key : field.key);
  const attrs = `data-section="${escapeHtml(field.section || "")}" data-key="${escapeHtml(field.key)}" data-kind="${escapeHtml(field.kind)}"`;
  if (field.kind === "bool") {
    return `<label class="mod-field"><span>${label}</span><input type="checkbox" ${attrs} ${field.value ? "checked" : ""} /></label>`;
  }
  const inputType = field.kind === "int" || field.kind === "float" ? "number" : "text";
  const step = field.kind === "float" ? ` step="any"` : "";
  return `<label class="mod-field"><span>${label}</span><input class="text-input" type="${inputType}"${step} ${attrs} value="${escapeHtml(field.value)}" /></label>`;
}

async function saveModConfig() {
  if (!_modConfigCtx) return;
  const files = [...document.querySelectorAll("#modConfigBody .mod-file")];
  let changed = 0;
  for (const file of files) {
    const updates = [...file.querySelectorAll("[data-key]")].map((input) => ({
      section: input.dataset.section || "",
      key: input.dataset.key,
      kind: input.dataset.kind,
      value: input.type === "checkbox" ? input.checked : input.value,
    }));
    if (!updates.length) continue;
    const r = await state.api.save_mod_config(_modConfigCtx.versionId, _modConfigCtx.filename, file.dataset.file, updates);
    if (!r.ok) { toast("Не сохранилось", r.error || file.dataset.file, "error"); return; }
    changed += r.changed || 0;
  }
  toast("Настройки мода", changed ? `Изменено полей: ${changed}. Они применятся при следующем запуске.` : "Изменений не было", "success");
  $("modConfigModal").classList.add("hidden");
}

bindServers();
bindModConfig();
