import { DefaultExecutor } from "./default.js";
import { refreshXiaohuanxiongToken } from "../services/tokenRefresh/providers.js";

/**
 * 商汤小浣熊 — OpenAI-compatible bearer lane.
 *
 * DefaultExecutor's refresher table does not know this provider, so a 401 would
 * answer "cannot refresh" even though the browser login stored a refresh token.
 * Route it through the same handler REFRESH_HANDLERS uses.
 */
export class XiaohuanxiongExecutor extends DefaultExecutor {
  constructor() {
    super("xiaohuanxiong");
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials?.refreshToken) return false;
    return refreshXiaohuanxiongToken(credentials.refreshToken, log, proxyOptions);
  }
}

export default XiaohuanxiongExecutor;
