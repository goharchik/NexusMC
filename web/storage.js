let storageTicket=0,javaDownload=false;
function dataSize(n){
  return n>=1073741824?(n/1073741824).toLocaleString("ru-RU",{maximumFractionDigits:2})+" ГБ":fmtSize(n);
}
async function storageFolder(key){
  const r=await state.api.open_storage(key);
  if(!r.ok)toast("Папка недоступна",r.error,"error");
}
async function scanStorage(){
  const button=$("dataScan"),box=$("dataUsage"),summary=$("dataSummary");
  if(button.disabled)return;
  button.disabled=true;box.replaceChildren();summary.textContent="Считаем файлы…";
  try{
    const r=await state.api.storage_usage();
    if(!r.ok){summary.textContent=r.error;return}
    const folders=r.folders.sort((a,b)=>b.bytes-a.bytes);
    const largest=folders[0]?.bytes||1;
    const cache=folders.filter(f=>["cache","temp"].includes(f.key)).reduce((n,f)=>n+f.bytes,0);
    summary.textContent="Кэш и временные файлы · "+dataSize(cache)+". Нажмите на строку, чтобы открыть папку.";
    for(const f of folders){
      const row=document.createElement("button");
      row.disabled=!f.exists;
      const label=document.createElement("span"),value=document.createElement("strong"),bar=document.createElement("meter");
      label.textContent=f.name+" · "+f.count.toLocaleString("ru-RU")+" ф.";
      value.textContent=(f.partial?"≥ ":"")+dataSize(f.bytes);
      if(f.partial)row.title="Некоторые файлы недоступны для чтения";
      bar.max=largest;bar.value=f.bytes;bar.setAttribute("aria-label",f.name);
      row.append(label,bar,value);row.onclick=()=>storageFolder(f.key);box.append(row);
    }
    button.textContent="Пересчитать";
  }finally{button.disabled=false}
}
function storageProfile(){return packById($("dataProfile").value)}
async function setProfileJava(v,j){
  if(!v)return;
  const r=await state.api.update_version_profile(v.id,{java_path:j?.path||null,java_major:j?.major||null});
  if(!r.ok)return toast("Не удалось изменить Java",r.error,"error");
  Object.assign(v,r.version);renderHome();renderVersionsList();
  toast(v.name,j?"Выбрана Java "+j.major:"Включён автоматический выбор","success");
  refreshStorage();
}
async function refreshStorage(){
  const ticket=++storageTicket,sel=$("dataProfile"),box=$("javaStorageList"),info=$("javaAdvice");
  const prev=sel.value||state.config.selected_version_id;
  sel.replaceChildren(...state.versions.map(v=>new Option(v.name,v.id)));
  if(packById(prev))sel.value=prev;
  const v=storageProfile();
  if(!v)sel.add(new Option("Нет сборок",""));
  sel.disabled=$("dataProfileFolder").disabled=!v;
  $("dataAuto").disabled=!v?.java_path;
  $("dataBackup").disabled=v?.status!=="ready";
  $("dataGetJava").hidden=true;
  box.textContent="Поиск Java…";
  info.textContent=v?"Сверяем версию Java с требованиями Minecraft…":"Создайте сборку, чтобы подобрать Java.";
  const [inventory,advice]=await Promise.all([state.api.list_installed_java(),v?state.api.java_advice(v.id):null]);
  if(ticket!==storageTicket)return;
  const installs=inventory.java||[], required=advice?.required;
  if(v&&required){
    const pinned=installs.find(j=>j.path===v.java_path);
    const manual=pinned?.major||v.java_major;
    const match=installs.find(j=>j.major===required);
    let status=advice.missing?"Выбранный файл не найден. Лаунчер попробует подобрать Java автоматически.":
      v.java_path?(manual?"Выбрана Java "+manual+(Number(manual)!==required?" — версия отличается от рекомендуемой.":"."):"Путь задан вручную. Версия не определена."):
      !inventory.ok?"Не удалось проверить установленные версии.":match?"Автовыбор · подходящая Java найдена.":"Автовыбор · Java будет скачана при запуске.";
    info.textContent="Minecraft "+v.mc_version+" · рекомендована Java "+required+". "+status;
    const download=$("dataGetJava");
    download.hidden=installs.some(j=>j.major===required&&j.source==="NexusMC");
    download.disabled=javaDownload;
    download.textContent=javaDownload?"Скачивание Java…":"Скачать Java "+required;
    download.onclick=async()=>{
      if(javaDownload)return;
      javaDownload=true;download.disabled=true;download.textContent="Скачивание Java…";
      try{
        const r=await state.api.download_java_version(required);
        toast(r.ok?"Java "+required+" установлена":"Ошибка загрузки",r.ok?"Доступна в списке Java.":r.error,r.ok?"success":"error");
      }finally{javaDownload=false;refreshStorage()}
    };
  }else if(v)info.textContent=advice?.error||"Требования пока неизвестны";
  box.replaceChildren();
  if(!installs.length)box.textContent=inventory.error||"Java не найдена. Лаунчер может установить её при запуске игры.";
  for(const j of installs){
    const row=document.createElement("div"),name=document.createElement("strong"),path=document.createElement("div"),actions=document.createElement("div");
    actions.className="data-actions";row.className="storage-runtime";
    name.textContent="Java "+j.major+" · "+j.source+(j.size?" · "+dataSize(j.size):"")+(j.major===required?" · подходит":"");
    path.textContent=j.path;path.className="hint";
    function button(text,fn){
      const b=document.createElement("button");b.className="btn btn-ghost btn-sm";b.textContent=text;b.onclick=fn;actions.append(b);return b;
    }
    if(v){
      const selected=v.java_path===j.path;
      const use=button(selected?"Выбрана":"Назначить сборке",async()=>{
        if(required&&required!==j.major&&!await askConfirm("Выбрать Java "+j.major+"?","Для этой сборки рекомендована Java "+required+". Игра может не запуститься."))return;
        await setProfileJava(v,j);
      });
      use.disabled=selected;
    }
    button("Копировать путь",async()=>{
      try{await navigator.clipboard.writeText(j.path);toast("Путь скопирован","", "success")}
      catch{toast("Скопируйте путь вручную",j.path,"info")}
    });
    if(j.source==="NexusMC")button("Удалить",async()=>{
      if(!await askConfirm("Удалить Java "+j.major+"?","Будет удалена только копия NexusMC. Для некоторых сборок её потребуется скачать снова."))return;
      const r=await state.api.delete_installed_java(j.major);
      if(!r.ok)toast("Не удалось удалить",r.error,"error");
      else refreshStorage();
    }).classList.add("danger");
    row.append(name,path,actions);box.append(row);
  }
}
function bindStorage(){
  $("dataProfile").onchange=refreshStorage;
  $("javaStorageRefresh").onclick=refreshStorage;
  $("dataScan").onclick=scanStorage;
  $("dataAuto").onclick=()=>setProfileJava(storageProfile(),null);
  $("dataBackup").onclick=()=>backupWorlds(storageProfile().id);
  $("dataProfileFolder").onclick=async()=>{
    const r=await state.api.open_version_folder(storageProfile().id);
    if(!r.ok)toast("Не удалось открыть папку",r.error,"error");
  };
  document.querySelectorAll("#settingsTab-data [data-folder]").forEach(b=>b.onclick=()=>storageFolder(b.dataset.folder));
}
