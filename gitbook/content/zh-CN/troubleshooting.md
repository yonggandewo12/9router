# 故障排除

使用 9Router 时常见的问题与解决方案。

---

## "Language model did not provide messages"

**问题:** 请求失败,响应为空或返回错误。

**原因:**
- 提供商配额耗尽
- API key 无效或过期
- 模型不可用

**解决方案:**

1. **查看配额状态:**
   ```
   仪表盘 → 提供商 → 查看配额跟踪
   ```
   若配额耗尽,等待重置或切换提供商。

2. **使用组合回退:**
   ```
   仪表盘 → 组合 → 创建回退链
   示例: cc/claude-opus → glm/glm-4.7 → if/kimi-k2
   ```

3. **验证提供商连接:**
   ```
   仪表盘 → 提供商 → 必要时重新连接
   ```

---

## 速率限制

**问题:** 出现 "Rate limit exceeded" 或 "Too many requests" 错误。

**原因:**
- 订阅配额用完(5 小时/每日/每周限制)
- 触发了 API 速率限制
- 并发请求过多

**解决方案:**

1. **查看重置时间:**
   ```
   仪表盘 → 配额跟踪 → 查看重置倒计时
   ```

2. **切换到低价层:**
   ```
   使用: glm/glm-4.7 (每 1M tokens $0.6)
        minimax/MiniMax-M2.1 (每 1M tokens $0.20)
   ```

3. **添加回退组合:**
   ```
   仪表盘 → 组合 → 添加备用模型
   主力: cc/claude-opus (订阅)
   备用: glm/glm-4.7 (低价)
   应急: if/kimi-k2 (免费)
   ```

---

## OAuth Token 过期

**问题:** 出现 "Unauthorized" 或 "Token expired" 错误。

**原因:**
- OAuth token 过期(自动刷新失败)
- 提供商会话失效
- 刷新过程中出现网络问题

**解决方案:**

1. **自动刷新(默认):**
   9Router 会自动刷新 token。等待 30 秒后重试。

2. **手动重连:**
   ```
   仪表盘 → 提供商 → [提供商名称] → 重新连接
   → 再次完成 OAuth 流程
   ```

3. **检查提供商状态:**
   确认提供商服务在线(Claude Code、Codex 等)。

---

## 成本过高

**问题:** 出现意外的高用量或高成本。

**原因:**
- 不必要地使用了昂贵模型
- 没有回退到便宜层级
- 上下文窗口过大

**解决方案:**

1. **查看使用统计:**
   ```
   仪表盘 → 使用统计 → 查看 token 消耗
   → 找出高成本模型
   ```

2. **切换到更便宜的模型:**
   ```
   替换: cc/claude-opus ($20-100/月 订阅)
   为: glm/glm-4.7 (每 1M tokens $0.6)
       minimax/MiniMax-M2.1 (每 1M tokens $0.20)
   ```

3. **使用免费层:**
   ```
   if/kimi-k2-thinking (免费)
   qw/qwen3-coder-plus (免费)
   kr/claude-sonnet-4.5 (免费)
   gc/gemini-3-flash-preview (每月免费 180K)
   ```

4. **优化 prompt:**
   - 减少上下文大小
   - 长响应使用流式输出
   - 缓存常用 prompt

---

## 连接被拒绝

**问题:** 出现 "ECONNREFUSED" 或 "Cannot connect to localhost:20128"。

**原因:**
- 9Router 未运行
- 端口 20128 被阻止
- 防火墙拦截连接

**解决方案:**

1. **启动 9Router:**
   ```bash
   9router
   ```
   仪表盘应该在 http://localhost:3000 打开。

2. **检查端口 20128:**
   ```bash
   # 检查端口是否监听
   lsof -i :20128
   
   # Windows
   netstat -ano | findstr :20128
   ```

3. **检查防火墙:**
   - macOS: 系统设置 → 网络 → 防火墙
   - Windows: Windows Defender 防火墙 → 允许应用
   - Linux: `sudo ufw allow 20128`

4. **使用云端 endpoint:**
   如果 localhost 不行(例如 Cursor IDE):
   ```
   Endpoint: https://9router.com/v1
   ```

---

## 仪表盘无法打开

**问题:** 仪表盘无法在 http://localhost:3000 加载。

**原因:**
- 端口 3000 被占用
- 9Router 崩溃
- 浏览器缓存问题

**解决方案:**

1. **确认 9Router 是否运行:**
   ```bash
   # 检查进程
   ps aux | grep 9router
   
   # 检查端口 3000
   lsof -i :3000
   ```

2. **杀掉冲突进程:**
   ```bash
   # macOS/Linux
   lsof -ti:3000 | xargs kill -9
   
   # Windows
   netstat -ano | findstr :3000
   taskkill /PID <PID> /F
   ```

3. **重启 9Router:**
   ```bash
   # 停止
   pkill -f 9router
   
   # 启动
   9router
   ```

4. **清除浏览器缓存:**
   - Chrome: Ctrl+Shift+Delete → 清除缓存
   - 尝试无痕模式

5. **检查防火墙设置:**
   确认端口 3000 未被阻止。

---

## 模型未找到

**问题:** 出现 "Model not found" 或 "Invalid model" 错误。

**原因:**
- 提供商未连接
- 模型 ID 拼写错误
- 提供商未激活

**解决方案:**

1. **验证提供商连接:**
   ```
   仪表盘 → 提供商 → 检查状态(绿色 = 已激活)
   ```

2. **检查模型 ID 格式:**
   ```
   正确: cc/claude-opus-4-5-20251101
   错误: claude-opus-4-5-20251101
   
   格式: [provider-prefix]/[model-name]
   ```

3. **列出可用模型:**
   ```bash
   curl http://localhost:20128/v1/models \
     -H "Authorization: Bearer your-api-key"
   ```

4. **重新连接提供商:**
   ```
   仪表盘 → 提供商 → [提供商] → 重新连接
   ```

---

## 响应缓慢

**问题:** 请求耗时过长或超时。

**原因:**
- 提供商延迟
- 网络问题
- 上下文/响应过大
- 提供商速率限制

**解决方案:**

1. **查看提供商状态:**
   ```
   仪表盘 → 提供商 → 查看延迟统计
   ```

2. **切换到更快的模型:**
   ```
   快速: cc/claude-haiku-4-5 (Haiku 比 Opus 快)
         gc/gemini-3-flash-preview
         qw/qwen3-coder-flash
   ```

3. **使用流式响应:**
   ```json
   {
     "model": "cc/claude-opus-4-5",
     "messages": [...],
     "stream": true
   }
   ```

4. **检查网络:**
   ```bash
   # 测试延迟
   ping api.anthropic.com
   ping api.openai.com
   ```

5. **减小上下文:**
   - 精简消息历史
   - 使用更短的 prompt
   - 在 CLI 工具中启用上下文裁剪

---

## API Key 无效

**问题:** 出现 "Invalid API key" 或 "Authentication failed" 错误。

**原因:**
- 复制了错误的 API key
- API key 已过期
- 未生成 API key

**解决方案:**

1. **重新生成 API key:**
   ```
   仪表盘 → 设置 → API Keys → 生成新 Key
   → 复制并使用新 key
   ```

2. **检查 key 格式:**
   ```
   正确: 9r_xxxxxxxxxxxxxxxxxxxxxxxx
   错误: 缺少 9r_ 前缀
   ```

3. **检查 CLI 配置中的 key:**
   ```bash
   # Cursor
   Settings → Models → OpenAI API Key
   
   # Cline
   Settings → API Key
   
   # 环境变量
   export OPENAI_API_KEY="9r_your_key"
   ```

4. **测试 API key:**
   ```bash
   curl http://localhost:20128/v1/models \
     -H "Authorization: Bearer 9r_your_key"
   ```

---

## 自定义节点的 SSL / 证书错误

**问题：** 兼容节点（或自定义向量节点）报 `DEPTH_ZERO_SELF_SIGNED_CERT`、`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`、`CERT_HAS_EXPIRED` 或 `ERR_TLS_CERT_ALTNAME_INVALID`，但同一个 URL 在浏览器里可以打开。

**原因：**
- 端点使用了操作系统不信任的私有 CA
- 服务端下发的证书链不完整（只有叶子证书，缺中间证书）
- 证书没有覆盖你 Base URL 里的主机名（SAN 不匹配）

**解决办法：**

1. **为该节点添加端点 CA**——在仪表盘打开该节点，展开「TLS / 证书」，粘贴签发 CA（或拖入 `.pem` / `.crt` / `.der` 文件）。一次粘贴多张证书也可以，证书链同样有效。
   CA 是追加到系统信任库，证书链与域名仍会完整校验，其他端点不受影响。
2. **确认主机名**——`ERR_TLS_CERT_ALTNAME_INVALID` 表示证书没有覆盖 Base URL 中的主机名。请修正 Base URL 或重新签发证书；添加 CA 无法解决域名不匹配。
3. **最后手段：只对该节点跳过验证**——开启「跳过证书验证」。开启后链路上的任何人都可能冒充该端点，因此优先使用 CA。已保存的 CA 会被保留，只是在开关打开期间不使用。
4. 节点对话框里的「检查」按钮会使用你正在编辑的同一套 TLS 设置，所以尚未保存的 CA 也能在那里验证。

注意：这些设置不会作用于 Vercel 中转通道，该通道在自己的边缘结束 TLS。

---

## 内网端点报 `ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE`（SSL alert number 40）

**问题：** 企业内网 / 私有网关的兼容节点报 `fetch failed (ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE)`，而同一个地址用 `curl -k` 可以正常访问。开启「跳过证书验证」也不管用。

**原因：**
- alert 40 是**服务端拒绝了 TLS 协商**，发生在证书校验之前：双方没有共同的 TLS 参数（椭圆曲线组、加密套件或协议版本）。既然证书还没开始校验，「跳过证书验证」自然不会有任何影响。
- 企业网关常见只支持 P-256（secp256r1）一类的曲线组；9router 为了绕开某些网络对 `api.anthropic.com` 的 DPI 干扰，曾把出站连接的曲线组收窄成只有 X25519，于是与该网关没有共同曲线，服务端直接回 alert 40。

**解决办法：**
1. 当前版本按主机区分曲线组：`anthropic.com` 保留单曲线 X25519（防 DPI 指纹），其余端点使用显式古典组 `X25519:P-256:P-384`——既覆盖只认 P-256 的网关，也不含会被某些 DPI RST 的 PQ 混合组（Node 默认组里带它）。因此内网网关默认就能连上，不需要任何额外配置。
2. 握手阶段被拒（alert 40）时还会自动换另一组重试一次：窄组 → 古典组，古典组 → Node 默认组（多带 P-521 与混合组）。只对**握手阶段**的拒绝重试（业务请求一个字节都还没发出去），握手完成后才到达的同类告警不会重放；调用方自带传输（DNS 钉扎的图片下载、协议适配器）和流式请求体也不会重放。
3. 学会的曲线组按主机+通道记住并在 10 分钟后自动失效，避免一次偶发告警长期改变主机策略；两端都被拒绝时，60 秒内不再重复多付一次握手。
4. 若仍失败，可用环境变量指定曲线组后重启 9router（模块加载时读取一次）：
   ```bash
   NINEROUTER_TLS_ECDH_CURVE="X25519:P-256:P-384"
   ```
5. 若连 `curl -k` 也不通，那就是网关侧的问题（例如要求 mTLS 客户端证书，或只支持 TLS 1.0/1.1），需要在网关侧调整。

**说明：** 曲线选择与自动换组只作用于 Node 传输；Bun 的 fetch 不接受曲线参数，Vercel 中转在自己的边缘结束 TLS，这两条通道不受影响。

---

## 需要更多帮助?

- **GitHub Issues:** [github.com/decolua/9router/issues](https://github.com/decolua/9router/issues)
- **文档:** [9router.com/docs](https://9router.com/docs)
- **常见问题:** [faq.md](faq.md)
