// Magpie 侧边栏沙盒页面带路页：将框架重定向到本地 page.service（默认 127.0.0.1:3498）。
(async () => {
  const DEFAULT_PORT = 3498;
  const words = {
    zh: {
      title: "模型指纹优选",
      connecting: "正在连接本地指纹优选服务…",
      stopped: (port) => `本地服务没有应答（127.0.0.1:${port}）。如果页面一直空白，请在本机浏览器打开：`,
      remote: (port) => `服务监听在运行 Magpie 那台机器的 127.0.0.1:${port}，请在本机打开或做端口转发。`,
      retry: "重试",
    },
    en: {
      title: "Fingerprint Guard",
      connecting: "Connecting to local Fingerprint Guard service...",
      stopped: (port) => `Service not answering (127.0.0.1:${port}). Try opening this address locally:`,
      remote: (port) => `Service listens on 127.0.0.1:${port} on the host running Magpie.`,
      retry: "Retry",
    },
  };

  const said = document.getElementById("said");
  const retry = document.getElementById("retry");
  const address = document.getElementById("address");

  let port = DEFAULT_PORT;
  let theme = "light";
  let lang = "zh";
  let service = "";

  const pickLang = (v) => (String(v || "").toLowerCase().startsWith("en") ? "en" : "zh");
  function applyLang(v) {
    lang = pickLang(v);
    const t = words[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = t.title;
    document.getElementById("title").textContent = t.title;
    said.textContent = t.connecting;
    retry.textContent = t.retry;
  }

  try {
    const current = await window.magpie?.ready;
    if (current) {
      theme = current.dark ? "dark" : "light";
      if (current.lang) lang = pickLang(current.lang);
    }
  } catch {
    // 独立打开或桥接未就绪时使用默认值
  }

  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {
    // 保持默认端口
  }

  try {
    const svc = window.magpie?.service;
    if (typeof svc === "string" && (/^https?:\/\//.test(svc) || svc.startsWith("/"))) {
      service = svc;
    }
  } catch {
    // 桌面模式直接走回环地址
  }

  applyLang(lang);

  const query = new URLSearchParams();
  query.set("theme", theme);
  query.set("lang", lang);
  query.set("embedded", "1");
  query.set("_", String(Date.now()));

  try {
    const provider = window.magpie?.context?.provider?.id || "";
    if (provider) query.set("provider", provider);
  } catch {
    // 无上下文
  }

  const go = (rawBase) => {
    const [pathPart, qsPart] = String(rawBase || "").split("?");
    const normPath = pathPart.endsWith("/") ? pathPart : `${pathPart}/`;
    const merged = new URLSearchParams(qsPart || "");
    for (const [k, v] of query.entries()) merged.set(k, v);
    location.replace(`${normPath}?${merged.toString()}`);
  };

  retry.hidden = false;
  retry.addEventListener("click", () => location.reload());

  let base = service;
  if (!base) {
    const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
    if (!local) {
      said.textContent = words[lang].remote(port);
      return;
    }
    base = `http://127.0.0.1:${port}/`;
    setTimeout(() => {
      said.textContent = words[lang].stopped(port);
      address.value = base;
      address.hidden = false;
      address.onclick = () => address.select();
    }, 5000);
  }

  try {
    window.magpie?.onAction?.((action) => {
      const id = action?.provider?.id;
      if (!id) return;
      query.set("provider", id);
      go(base);
    });
  } catch {
    // 旧版 Magpie 无菜单项事件
  }

  go(base);
})();
