// Magpie Bun 宿主入口：加载本模块后启动本地页面与后台检测服务。
// 约定：仅导出一个 default 对象，避免 Magpie 把工具函数误判为独立插件入口。
import { startService } from "./lib/server.mjs";

let started = null;

export default {
  id: "magpie-fingerprint-guard",
  server: async (input, options) => {
    if (!started) {
      const value = Number(options?.port);
      const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;
      started = startService({
        port,
        configDir: input?.directory,
        log: (level, message) => {
          try {
            input?.client?.app?.log?.({ body: { service: "fingerprint-guard", level, message } });
          } catch {
            // 日志不可用时静默忽略，不影响主服务。
          }
        },
      }).catch((err) => {
        started = null;
        throw err;
      });
    }
    await started;
    return {};
  },
};
