(() => {
  if (window !== window.top) return;
  let seq = 0;
  const pending = new Map();
  window.nexusReceive = msg => {
    if (msg.event) return window.onNexusEvent?.(msg.event);
    const task = pending.get(msg.id);
    if (!task) return;
    pending.delete(msg.id); clearTimeout(task.timer);
    if (msg.error) task.reject(new Error(msg.error));
    else task.resolve(msg.value);
  };
  window.nexusNative = true;
  window.nexusHost = {api:new Proxy({}, {
    get(_,method) {
      if (typeof method !== "string" || method === "then") return;
      return (...args) => new Promise((resolve,reject) => {
        const id = ++seq;
        const read = /^(storage_usage|java_advice|list_installed_java|startup_check|list_content|list_worlds|list_screenshots|get_game_options|content_scan|browse_content|get_browse_versions|skin_gallery|skin_search)$/;
        const timer = read.test(method) ? setTimeout(() => {
          if (pending.delete(id)) resolve({ok:false,error:"Время ожидания истекло. Повторите попытку."});
        }, 25000) : undefined;
        pending.set(id,{resolve,reject,timer});
        window.ipc.postMessage(JSON.stringify({id,method,args}));
      });
    }
  })};
})();
