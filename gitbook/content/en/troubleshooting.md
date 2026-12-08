# Troubleshooting

Common issues and solutions when using 9Router.

---

## "Language model did not provide messages"

**Problem:** Request fails with empty response or error message.

**Causes:**
- Provider quota exhausted
- API key invalid or expired
- Model not available

**Solutions:**

1. **Check quota status:**
   ```
   Dashboard → Providers → View quota tracker
   ```
   If quota is exhausted, wait for reset or switch provider.

2. **Use combo fallback:**
   ```
   Dashboard → Combos → Create fallback chain
   Example: cc/claude-opus → glm/glm-4.7 → if/kimi-k2
   ```

3. **Verify provider connection:**
   ```
   Dashboard → Providers → Reconnect if needed
   ```

---

## Rate Limiting

**Problem:** "Rate limit exceeded" or "Too many requests" errors.

**Causes:**
- Subscription quota depleted (5-hour/daily/weekly limits)
- API rate limits hit
- Too many concurrent requests

**Solutions:**

1. **Check reset time:**
   ```
   Dashboard → Quota Tracking → View reset countdown
   ```

2. **Switch to cheap tier:**
   ```
   Use: glm/glm-4.7 ($0.6/1M tokens)
        minimax/MiniMax-M2.1 ($0.20/1M tokens)
   ```

3. **Add fallback combo:**
   ```
   Dashboard → Combos → Add backup models
   Primary: cc/claude-opus (subscription)
   Backup: glm/glm-4.7 (cheap)
   Emergency: if/kimi-k2 (free)
   ```

---

## OAuth Token Expired

**Problem:** "Unauthorized" or "Token expired" errors.

**Causes:**
- OAuth token expired (auto-refresh failed)
- Provider session invalidated
- Network issues during refresh

**Solutions:**

1. **Auto-refresh (default):**
   9Router automatically refreshes tokens. Wait 30 seconds and retry.

2. **Manual reconnect:**
   ```
   Dashboard → Providers → [Provider Name] → Reconnect
   → Complete OAuth flow again
   ```

3. **Check provider status:**
   Verify provider service is online (Claude Code, Codex, etc.)

---

## High Costs

**Problem:** Unexpected high usage or costs.

**Causes:**
- Using expensive models unnecessarily
- No fallback to cheaper tiers
- Large context windows

**Solutions:**

1. **Check usage stats:**
   ```
   Dashboard → Usage Stats → View token consumption
   → Identify high-cost models
   ```

2. **Switch to cheaper models:**
   ```
   Replace: cc/claude-opus ($20-100/month subscription)
   With: glm/glm-4.7 ($0.6/1M tokens)
         minimax/MiniMax-M2.1 ($0.20/1M tokens)
   ```

3. **Use free tier:**
   ```
   if/kimi-k2-thinking (FREE)
   qw/qwen3-coder-plus (FREE)
   kr/claude-sonnet-4.5 (FREE)
   gc/gemini-3-flash-preview (FREE 180K/month)
   ```

4. **Optimize prompts:**
   - Reduce context size
   - Use streaming for long responses
   - Cache common prompts

---

## Connection Refused

**Problem:** "ECONNREFUSED" or "Cannot connect to localhost:20128".

**Causes:**
- 9Router not running
- Port 20128 blocked
- Firewall blocking connection

**Solutions:**

1. **Start 9Router:**
   ```bash
   9router
   ```
   Dashboard should open at http://localhost:3000

2. **Verify port 20128:**
   ```bash
   # Check if port is listening
   lsof -i :20128
   
   # Or on Windows
   netstat -ano | findstr :20128
   ```

3. **Check firewall:**
   - macOS: System Settings → Network → Firewall
   - Windows: Windows Defender Firewall → Allow app
   - Linux: `sudo ufw allow 20128`

4. **Use cloud endpoint:**
   If localhost doesn't work (e.g., Cursor IDE):
   ```
   Endpoint: https://9router.com/v1
   ```

---

## Dashboard Not Opening

**Problem:** Dashboard doesn't load at http://localhost:3000.

**Causes:**
- Port 3000 already in use
- 9Router crashed
- Browser cache issues

**Solutions:**

1. **Check if 9Router is running:**
   ```bash
   # Check process
   ps aux | grep 9router
   
   # Check port 3000
   lsof -i :3000
   ```

2. **Kill conflicting process:**
   ```bash
   # macOS/Linux
   lsof -ti:3000 | xargs kill -9
   
   # Windows
   netstat -ano | findstr :3000
   taskkill /PID <PID> /F
   ```

3. **Restart 9Router:**
   ```bash
   # Stop
   pkill -f 9router
   
   # Start
   9router
   ```

4. **Clear browser cache:**
   - Chrome: Ctrl+Shift+Delete → Clear cache
   - Try incognito mode

5. **Check firewall settings:**
   Ensure port 3000 is not blocked.

---

## Model Not Found

**Problem:** "Model not found" or "Invalid model" errors.

**Causes:**
- Provider not connected
- Model ID typo
- Provider inactive

**Solutions:**

1. **Verify provider connection:**
   ```
   Dashboard → Providers → Check status (green = active)
   ```

2. **Check model ID format:**
   ```
   Correct: cc/claude-opus-4-5-20251101
   Wrong: claude-opus-4-5-20251101
   
   Format: [provider-prefix]/[model-name]
   ```

3. **List available models:**
   ```bash
   curl http://localhost:20128/v1/models \
     -H "Authorization: Bearer your-api-key"
   ```

4. **Reconnect provider:**
   ```
   Dashboard → Providers → [Provider] → Reconnect
   ```

---

## Slow Response

**Problem:** Requests take too long or timeout.

**Causes:**
- Provider latency
- Network issues
- Large context/response
- Provider rate limiting

**Solutions:**

1. **Check provider status:**
   ```
   Dashboard → Providers → View latency stats
   ```

2. **Switch to faster model:**
   ```
   Fast: cc/claude-haiku-4-5 (Haiku is faster than Opus)
         gc/gemini-3-flash-preview
         qw/qwen3-coder-flash
   ```

3. **Use streaming:**
   ```json
   {
     "model": "cc/claude-opus-4-5",
     "messages": [...],
     "stream": true
   }
   ```

4. **Check network:**
   ```bash
   # Test latency
   ping api.anthropic.com
   ping api.openai.com
   ```

5. **Reduce context size:**
   - Trim message history
   - Use smaller prompts
   - Enable context pruning in CLI tool

---

## API Key Invalid

**Problem:** "Invalid API key" or "Authentication failed" errors.

**Causes:**
- Wrong API key copied
- API key expired
- API key not generated

**Solutions:**

1. **Regenerate API key:**
   ```
   Dashboard → Settings → API Keys → Generate New Key
   → Copy and use new key
   ```

2. **Verify key format:**
   ```
   Correct: 9r_xxxxxxxxxxxxxxxxxxxxxxxx
   Wrong: Missing 9r_ prefix
   ```

3. **Check key in CLI config:**
   ```bash
   # Cursor
   Settings → Models → OpenAI API Key
   
   # Cline
   Settings → API Key
   
   # Environment variable
   export OPENAI_API_KEY="9r_your_key"
   ```

4. **Test API key:**
   ```bash
   curl http://localhost:20128/v1/models \
     -H "Authorization: Bearer 9r_your_key"
   ```

---

## SSL / Certificate Errors on a Custom Node

**Problem:** A compatible node (or a custom embedding node) fails with `DEPTH_ZERO_SELF_SIGNED_CERT`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `CERT_HAS_EXPIRED` or `ERR_TLS_CERT_ALTNAME_INVALID`, while the same URL works in a browser.

**Causes:**
- The endpoint uses a private CA that the operating system does not trust
- The server sends an incomplete chain (leaf only, intermediate missing)
- The certificate does not cover the hostname in your Base URL (SAN mismatch)

**Solutions:**

1. **Add the endpoint's CA to that node** — open the node in the dashboard, expand **TLS / Certificate**, and paste the issuing CA (or drop a `.pem` / `.crt` / `.der` file). Several certificates in one paste are fine; a chain works.
   The CA is appended to the system trust store, so chain and hostname verification stay on and other endpoints are unaffected.
2. **Check the hostname** — `ERR_TLS_CERT_ALTNAME_INVALID` means the certificate does not cover the host in your Base URL. Fix the Base URL or reissue the certificate; a CA cannot repair a hostname mismatch.
3. **Last resort: skip verification for that node only** — turn on **Skip certificate verification**. Anyone on the network path can then impersonate that endpoint, so prefer the CA. The stored CA is kept and simply unused while the switch is on.
4. The **Check** button in the node dialog uses the same TLS settings you are editing, so an unsaved CA still verifies there.

Note: these settings do not travel through the Vercel relay, which terminates TLS at its own edge.

---

## `ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE` (SSL alert number 40) on an Intranet Endpoint

**Problem:** A compatible node on a corporate intranet / private gateway fails with `fetch failed (ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE)`, while `curl -k` against the same address works. Turning on **Skip certificate verification** changes nothing.

**Cause:**
- Alert 40 means the **server refused the TLS negotiation**, before any certificate was checked: the client and the server had no TLS parameter in common (elliptic curve group, cipher suite or protocol version). Since no certificate is verified at that point, skip-verification cannot influence it.
- Corporate gateways commonly support only P-256 (secp256r1) style groups. 9router used to narrow the outbound curve list down to X25519 alone (a workaround for a network that resets the ClientHello to `api.anthropic.com`), which left a P-256-only gateway with nothing in common — and the server answered with alert 40.

**Solutions:**
1. The curve set is now chosen per host: `anthropic.com` keeps the single-curve X25519 fingerprint, and every other endpoint gets the explicit classical set `X25519:P-256:P-384` — which reaches P-256-only gateways and avoids the PQ-hybrid group that Node's default list carries and some DPI resets. An intranet gateway therefore connects with no extra configuration.
2. A handshake-phase refusal (alert 40) still triggers one automatic retry with the other set: narrow → classical, classical → Node's own list (which adds P-521 and the hybrid group). Only **handshake-phase** refusals are retried (no request byte has been sent yet); a matching alert that arrives after the handshake does not replay the request. Requests whose caller owns the transport (DNS-pinned image fetches, protocol adapters) and streamed request bodies are never replayed either.
3. A learned curve set is remembered per host and lane and expires after 10 minutes, so one transient alert cannot change a host's policy for long; when both sets are refused, the extra handshake is skipped for 60 seconds.
4. If it still fails, pin the curve set with an environment variable and restart 9router (it is read once, at module load):
   ```bash
   NINEROUTER_TLS_ECDH_CURVE="X25519:P-256:P-384"
   ```
5. If even `curl -k` fails, the gateway itself is the problem (for example it requires an mTLS client certificate, or only speaks TLS 1.0/1.1) and has to be adjusted there.

**Note:** curve selection and the automatic switch only apply to the Node transport. Bun's fetch takes no curve option, and the Vercel relay terminates TLS at its own edge, so neither lane is affected.

---

## Need More Help?

- **GitHub Issues:** [github.com/decolua/9router/issues](https://github.com/decolua/9router/issues)
- **Documentation:** [9router.com/docs](https://9router.com/docs)
- **FAQ:** [faq.md](faq.md)
