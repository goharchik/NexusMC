let speedQueue = Promise.resolve();
function bindSpeedLimits(){
  const panels = [$("speedSettings"),$("downloadSpeedPanel")];
  function sync(){
    const bytes=state.config.download_limit_bps||0;
    const unit=bytes && bytes<1048576 ? 1024 : 1048576;
    for(const panel of panels){
      panel.querySelector("strong").textContent=bytes ? (bytes/unit).toLocaleString("ru-RU",{maximumFractionDigits:5})+(unit===1024?" КБ/с":" МБ/с") : "Без ограничений";
      panel.querySelector("input").value=bytes ? String(bytes/unit).replace(".",",") : "";
      panel.querySelector("select").value=unit;
      for(const b of panel.querySelectorAll("[data-rate]")) b.setAttribute("aria-pressed",Number(b.dataset.rate)===bytes);
    }
  }
  function save(bytes){
    speedQueue=speedQueue.then(async()=>{
      const r=await state.api.set_config({download_limit_bps:bytes});
      if(!r.ok) throw Error(r.error);
      state.config.download_limit_bps=bytes;
      sync();
    }).catch(e=>{sync();toast("Не удалось изменить скорость",e.message,"error")});
  }
  for(const panel of panels){
    panel.innerHTML='<div class="speed-head"><span class="settings-label">Лимит скорости скачивания</span><strong></strong></div>'+
      '<form><button type="button" class="btn btn-sm" data-rate="0">Без ограничений</button>'+
      [0.5,1,5,10].map(n=>'<button type="button" class="btn btn-sm" data-rate="'+n*1048576+'">'+(n===0.5?"512 КБ/с":n+" МБ/с")+'</button>').join("")+
      '<input class="text-input" placeholder="Своя" inputmode="decimal" aria-label="Скорость скачивания"><select class="select" aria-label="Единица скорости"><option value="1024">КБ/с</option><option value="1048576">МБ/с</option></select><button class="btn btn-sm btn-accent">Применить</button></form>';
    for(const b of panel.querySelectorAll("[data-rate]")) b.onclick=()=>save(Number(b.dataset.rate));
    panel.querySelector("form").onsubmit=e=>{
      e.preventDefault();
      const raw=panel.querySelector("input").value.trim().replace(",",".");
      const bytes=Number(raw)*Number(panel.querySelector("select").value);
      if(!/^\d*\.?\d+$/.test(raw)||bytes<1024||bytes>1073741824) return toast("Проверьте скорость","Укажите от 1 КБ/с до 1024 МБ/с","error");
      save(Math.round(bytes));
    };
  }
  sync();
}
