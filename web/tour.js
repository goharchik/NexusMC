// The modal intercepts every tutorial action. Demo data lives only in the DOM.
const tourSteps=[
  ["home",'[data-view="accounts"]',"Добро пожаловать!","Нажмите «Аккаунты» в меню. Мы пройдём путь до запуска игры на учебном примере. Ваши сборки останутся без изменений."],
  ["accounts","#addAccountBtn","Добавьте игрока","Нажмите «Новый аккаунт». В обычном режиме здесь можно ввести свой ник."],
  ["accounts","mock","Создайте учебный аккаунт","Ник уже заполнен. Нажмите «Создать аккаунт». Учебный игрок появится на панели запуска.",["Новый аккаунт","Ник игрока","NexusPlayer","Создать аккаунт"]],
  ["accounts",'[data-view="versions"]',"Игрок выбран","Посмотрите на панель запуска. Теперь нажмите «Версии», чтобы добавить Minecraft."],
  ["versions","#addVersionBtn","Откройте мастер сборок","Нажмите «Новая версия». Для каждой сборки можно выбрать свой загрузчик, память и Java."],
  ["versions","mock","Создайте учебную сборку","Нажмите «Создать версию». Это демонстрация — файлы не скачаются.",["Новая версия","Minecraft 1.21.11 · Fabric · 4 ГБ","Учебный мир","Создать версию"]],
  ["versions",'[data-view="downloads"]',"Проверьте загрузки","Нажмите «Загрузки». При обычной установке здесь видны имя файла, скорость и оставшееся время."],
  ["downloads",'[data-nav-group="content"]',"Перейдите к модам","Учебная сборка готова. Нажмите «Контент», чтобы посмотреть, где искать моды."],
  ["mods","#modsBrowseBtn","Откройте каталог","Нажмите «Найти в Modrinth». Здесь можно выбрать моды для своей версии. В этом примере каталог работает без сети."],
  ["mods","mock","Попробуйте установить мод","Нажмите «Установить». В учебном режиме изменится только карточка на экране.",["Каталог Modrinth","Пример мода · Fabric","Sodium","Установить"]],
  ["mods",'[data-view="settings"]',"Откройте настройки","Мод добавлен в учебную сборку. Нажмите значок шестерёнки в главном меню."],
  ["settings",'[data-tab="minecraft"]',"Найдите параметры игры","Нажмите «Minecraft» слева. Там можно менять графику, звук и управление отдельно для каждой сборки."],
  ["settings",'[data-view="home"]',"Вернитесь на главную","В обычном режиме сохраните изменения кнопкой внизу. Сейчас нажмите «Главная»."],
  ["home","#playBtn","Попробуйте запуск","Нажмите «Играть». Minecraft не откроется. Учебная версия, мод и аккаунт сразу исчезнут."],
  ["home",null,"Обучение пройдено","Учебные данные убраны. Для настоящей игры выберите свой аккаунт и сборку. Повторить тур можно в настройках."]
];
let tourIndex=0,tourConfirm=false,tourOrigin,tourPreview=false;
const finalTourStep=()=>tourIndex===tourSteps.length-1;
function clearTourDemo(){
  document.querySelectorAll("[data-tutorial]").forEach(node=>node.remove());
  $("tourMock").hidden=true;$("tourMock").replaceChildren();
  delete $("app").dataset.demo;
}
function demoRow(parent,label,sub){
  const row=document.createElement("div");row.dataset.tutorial="true";
  const name=document.createElement("strong"),caption=document.createElement("small");
  name.textContent=label;caption.textContent=sub;
  row.append(name,caption);$(parent).prepend(row);
}
function showDemo(){
  clearTourDemo();
  if(finalTourStep())return;
  const [view,selector,,,mock]=tourSteps[tourIndex];
  $("app").dataset.demo=view;
  if(tourIndex>=3){
    demoRow("accountPickerBtn","NexusPlayer","Учебный аккаунт");
    if(view==="accounts")demoRow("accountsList","NexusPlayer","Учебный аккаунт · выбран");
  }
  if(tourIndex>=6){
    demoRow("versionPickerBtn","Учебный мир","1.21.11 · Fabric");
    if(view==="versions")demoRow("versionsList","Учебный мир","Fabric · готово");
    if(view==="downloads")demoRow("downloadQueue","Учебный мир","Демонстрация · 100% · готово");
    if(view==="mods")demoRow("modsList",tourIndex===10?"Sodium · установлен":"Учебный мир","Fabric · 1.21.11");
    if(view==="home")demoRow("homeVersionMeta","Учебный мир","NexusPlayer · Fabric · 1.21.11");
    if(tourIndex===12)demoRow("goGroups","Учебный мир · Видео","Прорисовка 16 чанков · Лимит 120 FPS");
  }
  if(selector==="mock"){
    const box=$("tourMock");box.hidden=false;
    for(const [i,tag] of ["h2","small","strong","button"].entries()){
      const el=document.createElement(tag);el.textContent=mock[i];
      if(i===3){el.className="btn btn-accent";el.onclick=advanceTour}
      box.append(el);
    }
  }
}
function positionTour(){
  if(!$("tourDialog").open)return;
  const card=$("tourCard"),ring=$("tourRing"),selector=tourSteps[tourIndex][1];
  const target=selector&&selector!=="mock"?document.querySelector(selector):null;
  const r=target?.getBoundingClientRect();
  const w=card.offsetWidth,h=card.offsetHeight;
  let x=(innerWidth-w)/2,y=(innerHeight-h)/2;
  const visible=!tourConfirm&&r?.width&&r.height&&r.bottom>0&&r.top<innerHeight;
  ring.hidden=!visible;
  if(visible){
    ring.setAttribute("aria-label",target.getAttribute("aria-label")||target.textContent.trim()||target.title);
    Object.assign(ring.style,{left:r.left-4+"px",top:r.top-4+"px",width:r.width+8+"px",height:r.height+8+"px"});
    if(r.bottom+22+h<innerHeight-12)y=r.bottom+22;
    else if(r.top-22-h>12)y=r.top-22-h;
    else if(r.left>w+40)x=r.left-22-w;
    else if(innerWidth-r.right>w+40)x=r.right+22;
    if(y!==(innerHeight-h)/2)x=r.left+(r.width-w)/2;
  }else if(!tourConfirm&&selector==="mock")x=innerWidth/2+12;
  card.style.left=Math.max(14,Math.min(innerWidth-w-14,x))+"px";
  card.style.top=Math.max(14,Math.min(innerHeight-h-14,y))+"px";
}
function drawTour(navigate=true){
  const [view,selector,title,body]=tourSteps[tourIndex];
  if(navigate){
    switchView(view);
    if(view==="settings")document.querySelector(tourIndex===12?'[data-tab="minecraft"]':'[data-tab="general"]').click();
    showDemo();
    if(selector&&selector!=="mock")document.querySelector(selector)?.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
  }
  $("tourMock").hidden=tourConfirm||selector!=="mock";
  $("tourStep").textContent=finalTourStep()?"Готово":"Шаг "+(tourIndex+1)+" из "+(tourSteps.length-1);
  $("tourPath").replaceChildren(...tourSteps.slice(0,-1).map((step,i)=>{
    const dot=document.createElement("span");
    dot.className=i<tourIndex?"passed":i===tourIndex?"current":"";
    dot.textContent=i<tourIndex?"✓":i+1;dot.title=step[2];return dot;
  }));
  $("tourTitle").textContent=tourConfirm?"Точно пропустить обучение?":title;
  $("tourBody").textContent=tourConfirm?"Учебные данные исчезнут. Повторить тур можно в настройках.":body;
  $("tourSkip").classList.toggle("hidden",tourConfirm||finalTourStep());
  $("tourPrev").classList.toggle("hidden",!tourConfirm&&(tourIndex===0||finalTourStep()));
  $("tourPrev").textContent=tourConfirm?"Продолжить обучение":"Назад";
  $("tourNext").classList.toggle("hidden",!tourConfirm&&!finalTourStep());
  $("tourNext").textContent=tourConfirm?"Да, пропустить":"Понятно, завершить";
  positionTour();
  const focus=tourConfirm?$("tourPrev"):finalTourStep()?$("tourNext"):selector==="mock"?$("tourMock").lastChild:$("tourRing");
  focus.focus({preventScroll:true});requestAnimationFrame(positionTour);
}
function startTour(preview=false){
  tourOrigin={view:state.currentView,tab:document.querySelector(".settings-tab.active")?.dataset.tab,content:state.lastContentView,search:$("settingsSearch").value,scroll:$("view-settings").scrollTop};
  tourPreview=preview;tourConfirm=false;
  const step=state.config.tour_step;
  tourIndex=!preview&&state.config.tour_format===2&&Number.isInteger(step)&&tourSteps[step]?step:0;
  $("tourDialog").showModal();drawTour();
}
function finishTour(){
  clearTourDemo();
  if(!tourPreview)persistPreferences({tour_finished:true,tour_step:0,tour_format:2});
  switchView(tourOrigin.view||"home");
  state.lastContentView=tourOrigin.content;
  document.querySelector('[data-tab="'+tourOrigin.tab+'"]')?.click();
  $("settingsSearch").value=tourOrigin.search;$("settingsSearch").oninput();
  $("view-settings").scrollTop=tourOrigin.scroll;
  $("tourDialog").close();
  if(tourOrigin.tab==="minecraft")onGameOptsShown();
  if(!tourPreview&&state.config.new_alerts!==false)checkNewVersionsNotice();
}
function advanceTour(){
  if(tourConfirm||finalTourStep()||!$("tourDialog").open)return;
  tourIndex++;
  if(!tourPreview)persistPreferences({tour_step:tourIndex,tour_format:2});
  drawTour();
}
function setupTour(force,defer=false){
  $("tourFromSettings").onclick=()=>startTour(true);
  $("tourRing").onclick=()=>{if(!tourSteps[tourIndex][4])advanceTour()};
  $("tourNext").onclick=()=>{if(tourConfirm||finalTourStep())finishTour()};
  $("tourPrev").onclick=()=>{
    if(tourConfirm){tourConfirm=false;drawTour(false);return}
    if(tourIndex>0){tourIndex--;if(!tourPreview)persistPreferences({tour_step:tourIndex,tour_format:2});drawTour()}
  };
  $("tourSkip").onclick=()=>{tourConfirm=true;drawTour(false)};
  $("tourDialog").oncancel=e=>{e.preventDefault();if(finalTourStep())return finishTour();tourConfirm=!tourConfirm;drawTour(false)};
  $("tourDialog").onkeydown=e=>{
    e.stopPropagation();
    if(e.ctrlKey&&["KeyP","KeyJ","KeyK"].includes(e.code))e.preventDefault();
  };
  window.addEventListener("resize",positionTour);
  new ResizeObserver(positionTour).observe($("tourCard"));
  if(!defer&&(force||!state.config.tour_finished))startTour(!!force);
  else if(state.config.new_alerts!==false)checkNewVersionsNotice();
}
