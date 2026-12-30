const packById=id=>state.versions.find(v=>v.id===id);
const currentPack=()=>packById(state.config.selected_version_id);
const modsPack=()=>packById($("modsVersionSelect").value);
const packOptions=[
  ["update_client","Проверять файлы перед запуском",true],
  ["close_on_launch","Сворачивать лаунчер после запуска",false],
  ["smooth_game","Сглаживать фризы через настройки Java",true],
  ["launch_scene","Показывать экран запуска",true],
  ["mod_scan","Искать обновления модов при открытии",true],
  ["mod_deps","Проверять зависимости модов",true]
];
function showShelf(v){
  const note=v?.profile_note||"";
  $("profileNote").textContent=note;
  $("profileNote").classList.toggle("hidden",!note);
  const own=v?.launch_overrides?.update_client;
  const check=$("updateClientChk");
  check.checked=own??(state.config.update_client!==false);
  check.disabled=own!=null;
  check.parentElement.title=own==null?"Общая настройка":"Измените это в параметрах сборки";
  $("homeShelf").classList.toggle("hidden",!state.versions.length);
  const pins=favorites();
  const items=orderedVersions("recent").sort((a,b)=>Number(pins.has(b.id))-Number(pins.has(a.id)));
  $("shelfItems").replaceChildren(...items.slice(0,5).map(pack=>{
    const row=document.createElement("button"),title=document.createElement("strong"),sub=document.createElement("small");
    row.dataset.pack=pack.id;
    row.setAttribute("aria-pressed",String(pack===v));
    title.textContent=(pins.has(pack.id)?"★ ":"")+pack.name;
    sub.textContent=versionShortLabel(pack)+(pack.status==="installing"?" · установка":pack.status==="error"?" · ошибка":"");
    row.title=pack.name;row.append(title,sub);
    row.onclick=async()=>{
      if(pack===currentPack())return;
      const r=await state.api.select_version(pack.id);
      if(!r.ok)return toast("Не удалось выбрать сборку",r.error,"error");
      state.config.selected_version_id=pack.id;
      renderHome();renderVersionsList();
    };
    return row;
  }));
}
function openPackSettings(v){
  if(!v)return;
  $("profileTitle").textContent=v.name;
  $("profileDialog").dataset.pack=v.id;
  $("profileText").value=v.profile_note||"";
  $("profileFields").replaceChildren(...packOptions.map(([key,title,def])=>{
    const label=document.createElement("label"),select=document.createElement("select");
    select.className="select";select.name=key;
    select.add(new Option("Общее · "+((state.config[key]??def)?"вкл":"выкл"),""));
    select.add(new Option("Включено","true"));select.add(new Option("Выключено","false"));
    select.value=String(v.launch_overrides?.[key]??"");
    label.append(title,select);return label;
  }));
  $("profileDialog").showModal();
}
async function savePackSettings(){
  const v=packById($("profileDialog").dataset.pack);
  if(!v)return;
  const patch={profile_note:$("profileText").value.trim(),launch_overrides:{}};
  for(const field of $("profileFields").querySelectorAll("select")){
    if(field.value)patch.launch_overrides[field.name]=field.value==="true";
  }
  const r=await state.api.update_version_profile(v.id,patch);
  if(!r.ok){$("profileError").textContent=r.error;return}
  Object.assign(v,patch);
  $("profileDialog").close();renderHome();
  if(state.currentView==="mods"&&v===modsPack())loadContentList("mods");
  toast("Параметры сохранены",v.name,"success");
}
function modTools(v){
  const rows=[...$("modsList").querySelectorAll(".content-row")];
  const sets=v?.mod_sets||[];
  $("modTools").classList.toggle("hidden",!v);
  const select=$("modSet"),prev=select.value;
  select.replaceChildren(...sets.map(s=>new Option(s.name,s.id)));
  if(!sets.length)select.add(new Option("Нет наборов",""));
  if(sets.some(s=>s.id===prev))select.value=prev;
  select.disabled=$("applySet").disabled=$("removeSet").disabled=!sets.length;
  $("saveSet").disabled=!rows.length;
  $("modStats").textContent="Включено "+rows.filter(r=>!r.classList.contains("disabled")).length+" из "+rows.length;
}
function sortMods(){
  const rows=[...$("modsList").querySelectorAll(".content-row")];
  const order=$("modOrder").value;
  rows.sort((a,b)=>{
    const d=order==="size"?Number(b.dataset.size)-Number(a.dataset.size):
      order==="enabled"?Number(a.classList.contains("disabled"))-Number(b.classList.contains("disabled")):0;
    return d||a.querySelector(".content-title").textContent.localeCompare(b.querySelector(".content-title").textContent,"ru",{numeric:true});
  });
  if(rows.length)$("modsList").append(...rows);
  applyListFilter("mods");
}
function modMatches(row){
  switch($("modFilter").value){
    case "on":return !row.classList.contains("disabled");
    case "off":return row.classList.contains("disabled");
    case "update":return !!row.querySelector(".cl-upd-btn");
    default:return true;
  }
}
async function saveModSet(){
  const v=packById($("setDialog").dataset.pack);
  if(!v)return;
  const r=await state.api.save_mod_set(v.id,$("setName").value);
  if(!r.ok){$("setError").textContent=r.error;return}
  v.mod_sets=r.sets;
  $("setDialog").close();
  if(v===modsPack()){modTools(v);$("modSet").value=r.sets.at(-1).id}
  toast("Набор сохранён",r.sets.at(-1).name,"success");
}
async function manageModSet(remove){
  const v=modsPack(),set=v?.mod_sets?.find(s=>s.id===$("modSet").value);
  if(!set)return;
  if(!await askConfirm((remove?"Забыть":"Применить")+" «"+set.name+"»?",remove?
    "Удалится только запись набора. Файлы модов останутся на месте.":
    "Будет восстановлено состояние известных файлов в сборке «"+v.name+"». Новые файлы останутся без изменений."))return;
  const r=remove?await state.api.remove_mod_set(v.id,set.id):await state.api.apply_mod_set(v.id,set.id);
  if(!r.ok)toast("Не удалось изменить набор",r.error,"error");
  else if(remove)v.mod_sets=r.sets;
  else toast("Набор применён","Изменено файлов: "+r.changed+" · Не найдено: "+r.missing,"success");
  if(v===modsPack()){
    if(remove)modTools(v);
    else loadContentList("mods");
  }
}
function bindPacks(){
  $("homeProfile").onclick=()=>openPackSettings(currentPack());
  $("homeWorlds").onclick=()=>openPackSection("worlds");
  $("shelfLibrary").onclick=()=>switchView("versions");
  $("shelfAdd").onclick=()=>$("homeCreateVersionBtn").click();
  $("modProfile").onclick=()=>openPackSettings(modsPack());
  $("profileCancel").onclick=()=>$("profileDialog").close();
  $("profileDialog").onclose=()=>{$("profileError").textContent=""};
  $("profileForm").onsubmit=e=>{e.preventDefault();savePackSettings()};
  $("modFilter").onchange=()=>{
    if($("modFilter").value==="update")decorateContentList("mods",true);
    applyListFilter("mods");
  };
  $("modOrder").onchange=sortMods;
  $("saveSet").onclick=()=>{
    $("setName").value="";$("setError").textContent="";
    $("setDialog").dataset.pack=modsPack().id;
    $("setDialog").showModal();
  };
  $("setCancel").onclick=()=>$("setDialog").close();
  $("setForm").onsubmit=e=>{e.preventDefault();saveModSet()};
  $("applySet").onclick=()=>manageModSet(false);
  $("removeSet").onclick=()=>manageModSet(true);
}
