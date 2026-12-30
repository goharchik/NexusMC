// Sample in short bursts while the visible WebView is in use, never continuously at idle.
let updateFrameMode=()=>{};
function setupSmoothness(){
  const mode=$("frameMode"),limit=$("frameThreshold"),during=$("frameDuringGame"),retry=$("frameRetry");
  mode.value=["full","lite"].includes(state.config.ui_frame_mode)?state.config.ui_frame_mode:"auto";
  limit.value=String([20,30,40,50].includes(state.config.ui_frame_limit)?state.config.ui_frame_limit:30);
  during.checked=state.config.ui_lite_in_game===true;
  let request=0,start=null,count=0,slow=0,remaining=0,automatic=false,manual=false,lastEnd=-Infinity;
  function reset(){
    cancelAnimationFrame(request);
    request=0;start=null;count=0;slow=0;remaining=0;manual=false;
    retry.disabled=false;retry.textContent="Проверить заново";
  }
  function apply(){
    const game=during.checked&&runningGames.size>0;
    const lite=mode.value==="lite"||game||automatic;
    document.documentElement.classList.toggle("ui-lite",lite);
    $("frameThresholdRow").hidden=$("frameAutoHint").hidden=mode.value!=="auto";
    $("frameStatus").textContent=game?"Лёгкий режим на время игры":automatic?"Лёгкий режим включён из-за низкого FPS":lite?"Лёгкий режим включён":"Обычный режим";
    if(game||automatic)reset();
    retry.disabled=game||manual;
  }
  function sample(t){
    if(document.hidden){reset();return}
    if(start===null)start=t;
    else count++;
    const elapsed=t-start;
    if(elapsed>=1000){
      const fps=Math.round(count*1000/elapsed);
      $("frameValue").textContent=String(fps);
      slow=fps<Number(limit.value)?slow+1:0;
      start=t;count=0;
      if(mode.value==="auto"&&slow>=3){
        automatic=true;apply();
        toast("Включён лёгкий режим","Изменить режим можно в настройках плавности.","info");
        return;
      }
      if(--remaining<=0){lastEnd=t;reset();apply();return}
    }
    request=requestAnimationFrame(sample);
  }
  function measure(force=false){
    if(document.hidden||request||(during.checked&&runningGames.size))return;
    if(!force&&(mode.value!=="auto"||automatic||performance.now()-lastEnd<3000))return;
    remaining=5;
    if(force){manual=true;retry.disabled=true;retry.textContent="Измеряем FPS…";$("frameValue").textContent="—"}
    request=requestAnimationFrame(sample);
  }
  function change(){
    reset();automatic=false;apply();
    persistPreferences({ui_frame_mode:mode.value,ui_frame_limit:Number(limit.value),ui_lite_in_game:during.checked});
    measure();
  }
  mode.onchange=limit.onchange=during.onchange=change;
  retry.onclick=()=>{reset();automatic=false;apply();measure(true)};
  updateFrameMode=()=>{apply();measure()};
  document.addEventListener("visibilitychange",()=>{if(document.hidden)reset();else updateFrameMode()});
  for(const name of ["pointerdown","wheel","keydown","scroll"])document.addEventListener(name,()=>measure(),{capture:true,passive:true});
  updateFrameMode();
}
