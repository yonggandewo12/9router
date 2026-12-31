import { describe, expect, it } from "vitest";
import { getCapabilitiesForModel, aggregateComboCapabilities } from "../../open-sse/providers/capabilities.js";

describe("getCapabilitiesForModel", () => {

  it("reports DeepSeek V4.1-Flash ids as vision-capable without dropping their thinking/context", () => {
    const v41 = { vision: true, reasoning: true, thinkingFormat: "deepseek", contextWindow: 1000000, maxOutput: 384000 };
    expect(getCapabilitiesForModel(undefined, "deepseek-v4.1-flash")).toMatchObject(v41);
    expect(getCapabilitiesForModel("opencode-go", "deepseek-v4.1-flash")).toMatchObject(v41);
    expect(getCapabilitiesForModel("openrouter", "deepseek/deepseek-v4.1-flash")).toMatchObject(v41);
    // "deepseek-flash" is the GA id for V4.1-Flash on the DeepSeek API; the pattern it
    // used to fall through to gives it 128K/64K, which the exact entry keeps.
    expect(getCapabilitiesForModel("opencode-go", "deepseek-flash")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "deepseek",
      contextWindow: 128000,
      maxOutput: 64000,
    });
    // the superseded text-only Flash id stays text-only
    expect(getCapabilitiesForModel("opencode-go", "deepseek-v4-flash").vision).toBe(false);
    // Space-separated / dotless Blablador-style IDs match V4.1 vision + 1M context
    for (const id of [
      "DeepSeek V4.1 Flash 1214 - fast reasoning & coding, 1M context",
      "DeepSeek V4.1 Flash 1214 - fast reasoning & coding, 1M context at HZDR",
      "DeepSeek V4.1 Flash - fast reasoning & coding, 1M context",
      "DeepSeek_V4.1_Flash_1214",
      "alias-deepseek-v41-flash-booster",
    ]) {
      expect(getCapabilitiesForModel("Blablador", id)).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "deepseek",
        contextWindow: 1000000,
      });
    }
    // Space-separated DeepSeek V4 Pro / Flash stay text-only with 1M context
    for (const id of ["DeepSeek V4 Pro", "DeepSeek V4 Flash"]) {
      expect(getCapabilitiesForModel("Blablador", id)).toMatchObject({
        vision: false,
        reasoning: true,
        thinkingFormat: "deepseek",
        contextWindow: 1000000,
      });
    }
  });
  const claudeSonnet5Expected = {
    contextWindow: 1000000,
    maxOutput: 128000,
    thinkingFormat: "claude-adaptive",
    reasoning: true,
    vision: true,
    search: true,
  };

  const kiroGpt56Expected = {
    contextWindow: 272000,
    maxOutput: 128000,
    thinkingFormat: "openai",
    reasoning: true,
    vision: true,
    search: true,
  };

  it("reports Kiro Claude Opus 5 variants as 1M adaptive-thinking models", () => {
    for (const model of [
      "claude-opus-5",
      "anthropic/claude-opus-5",
      "claude-opus-5-thinking",
      "claude-opus-5-agentic",
      "claude-opus-5-thinking-agentic",
    ]) {
      expect(getCapabilitiesForModel("kiro", model)).toMatchObject(claudeSonnet5Expected);
    }
  });

  it("reports Claude Fable 5.2 as a permanent adaptive-thinking model", () => {
    expect(getCapabilitiesForModel("claude", "claude-fable-5-2")).toMatchObject({
      ...claudeSonnet5Expected,
      thinkingCanDisable: false,
    });
  });

  it("reports Kiro Claude Opus 4.8 as a 1M context model", () => {
    expect(getCapabilitiesForModel("kiro", "claude-opus-4.8").contextWindow).toBe(1000000);
    expect(getCapabilitiesForModel("kiro", "anthropic/claude-opus-4.8").contextWindow).toBe(1000000);
    expect(getCapabilitiesForModel("kiro", "claude-opus-4-8").contextWindow).toBe(1000000);
    expect(getCapabilitiesForModel("kiro", "claude-opus-4.8-thinking").contextWindow).toBe(1000000);
    expect(getCapabilitiesForModel("kiro", "claude-opus-4-8-thinking").contextWindow).toBe(1000000);
  });

  it("reports Kiro Claude Sonnet 5 as a 1M adaptive-thinking model", () => {
    expect(getCapabilitiesForModel("kiro", "claude-sonnet-5")).toMatchObject(claudeSonnet5Expected);
    expect(getCapabilitiesForModel("kiro", "anthropic/claude-sonnet-5")).toMatchObject(claudeSonnet5Expected);
    expect(getCapabilitiesForModel("kiro", "claude-sonnet-5-thinking")).toMatchObject(claudeSonnet5Expected);
    expect(getCapabilitiesForModel("kiro", "claude-sonnet-5-agentic")).toMatchObject(claudeSonnet5Expected);
    expect(getCapabilitiesForModel("kiro", "claude-sonnet-5-thinking-agentic")).toMatchObject(claudeSonnet5Expected);
  });

  it("reports Kiro GPT 5.6 models with the Kiro 272k context window", () => {
    expect(getCapabilitiesForModel("kiro", "gpt-5.6-sol")).toMatchObject(kiroGpt56Expected);
    expect(getCapabilitiesForModel("kiro", "openai/gpt-5.6-sol")).toMatchObject(kiroGpt56Expected);
    expect(getCapabilitiesForModel("kiro", "gpt-5.6-terra-thinking")).toMatchObject(kiroGpt56Expected);
    expect(getCapabilitiesForModel("kiro", "gpt-5.6-luna-agentic")).toMatchObject(kiroGpt56Expected);
    expect(getCapabilitiesForModel("kiro", "gpt-5.6-sol-thinking-agentic")).toMatchObject(kiroGpt56Expected);
  });

  it("reports Codex GPT 6.0 Astra as a vision and thinking capable model", () => {
    expect(getCapabilitiesForModel("codex", "gpt-6-astra")).toMatchObject({
      vision: true,
      reasoning: true,
      search: true,
      thinkingFormat: "openai",
      contextWindow: 272000,
      maxOutput: 128000,
    });
  });

  it("CommandCode v4.1-flash is vision + effort capable", () => {
    expect(getCapabilitiesForModel("commandcode", "deepseek/deepseek-v4.1-flash")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "commandcode",
      thinkingEffortSupported: true,
    });
  });

  it("CommandCode MiniMax-M3 is vision capable", () => {
    expect(getCapabilitiesForModel("commandcode", "MiniMaxAI/MiniMax-M3").vision).toBe(true);
  });

  it("CommandCode text-only DeepSeek V4 Flash stays non-vision", () => {
    expect(getCapabilitiesForModel("commandcode", "deepseek/deepseek-v4-flash").vision).toBe(false);
    expect(getCapabilitiesForModel("commandcode", "deepseek/deepseek-v4-flash")).toMatchObject({
      reasoning: true,
      thinkingFormat: "commandcode",
      thinkingEffortSupported: true,
    });
  });

  it("resolves provider overrides through the short alias, not just the id", () => {
    // /api/models and the dashboard hand us the wire alias ("ca"); a table keyed
    // by id alone silently degraded every CodeArts model to the 200K/64K floor.
    for (const model of ["GLM-5.2", "openpangu-2.0-pro", "glm-5.2-sft-harmony"]) {
      expect(getCapabilitiesForModel("ca", model))
        .toEqual(getCapabilitiesForModel("codearts", model));
    }
    // 65535 is what the live agent catalog publishes for this row
    // (`model_parameters.max_tokens`), re-read 2026-11-07.
    expect(getCapabilitiesForModel("ca", "openpangu-2.0-flash")).toMatchObject({
      reasoning: true,
      contextWindow: 524288,
      maxOutput: 65535,
    });
  });
});

describe("getCapabilitiesForModel — MiMo (<think>-tag reasoning, always-on)", () => {
  it("mimo-v2.5 has vision + reasoning + deepseek format, cannot disable", () => {
    const caps = getCapabilitiesForModel(null, "mimo-v2.5");
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("deepseek");
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("mimo-v2.5-pro has vision (matches *mimo*v2.5* pattern)", () => {
    const caps = getCapabilitiesForModel(null, "mimo-v2.5-pro");
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("deepseek");
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("xiaomi/mimo-v2.5-pro (vendor-prefixed) has vision", () => {
    const caps = getCapabilitiesForModel(null, "xiaomi/mimo-v2.5-pro");
    expect(caps.vision).toBe(true);
    expect(caps.thinkingFormat).toBe("deepseek");
  });

  it("mimo-omni-x has audioInput via the omni pattern", () => {
    const caps = getCapabilitiesForModel(null, "mimo-omni-x");
    expect(caps.vision).toBe(true);
    expect(caps.audioInput).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("generic mimo has vision + reasoning (fallback pattern)", () => {
    const caps = getCapabilitiesForModel(null, "mimo");
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingCanDisable).toBe(false);
  });
});

describe("getCapabilitiesForModel — Qwen max/plus vision", () => {
  it("qwen3.7-max has vision (*qwen*max* fires before *qwen3.7*)", () => {
    const caps = getCapabilitiesForModel(null, "qwen3.7-max");
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
  });

  it("Qwen3.6-Max-Preview has vision (case-insensitive pattern match)", () => {
    const caps = getCapabilitiesForModel(null, "Qwen3.6-Max-Preview");
    expect(caps.vision).toBe(true);
  });

  it("qwen3.7-plus has vision", () => {
    const caps = getCapabilitiesForModel(null, "qwen3.7-plus");
    expect(caps.vision).toBe(true);
  });

  it("qwen3.7 has vision from the qwen3.7 pattern", () => {
    const caps = getCapabilitiesForModel(null, "qwen3.7");
    expect(caps.vision).toBe(true);
  });

  it("qwq has no vision (thinking-only model)", () => {
    const caps = getCapabilitiesForModel(null, "qwq-32b");
    expect(caps.vision).toBe(false);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingCanDisable).toBe(false);
  });
});

describe("getCapabilitiesForModel — MiniMax M2.x vision", () => {
  it("minimax-m2.7 has vision", () => {
    const caps = getCapabilitiesForModel(null, "minimax-m2.7");
    expect(caps.vision).toBe(true);
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("minimax-m2.5 has vision", () => {
    const caps = getCapabilitiesForModel(null, "minimax-m2.5");
    expect(caps.vision).toBe(true);
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("MiniMax-M2.7 has vision (vendor prefix MiniMaxAI/ stripped by route)", () => {
    const caps = getCapabilitiesForModel(null, "MiniMaxAI/MiniMax-M2.7");
    expect(caps.vision).toBe(true);
  });

  it("minimax-m3 has vision (separate pattern)", () => {
    const caps = getCapabilitiesForModel(null, "minimax-m3");
    expect(caps.vision).toBe(true);
  });
});

describe("getCapabilitiesForModel — DeepSeek V4 text-only", () => {
  it("deepseek-v4-pro has no vision", () => {
    const caps = getCapabilitiesForModel(null, "deepseek-v4-pro");
    expect(caps.vision).toBe(false);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("deepseek");
  });

  it("deepseek-v4-flash has no vision", () => {
    const caps = getCapabilitiesForModel(null, "deepseek-v4-flash");
    expect(caps.vision).toBe(false);
    expect(caps.reasoning).toBe(true);
  });

  it("deepseek/deepseek-v4-pro (vendor-prefixed) has no vision", () => {
    const caps = getCapabilitiesForModel(null, "deepseek/deepseek-v4-pro");
    expect(caps.vision).toBe(false);
  });
});

describe("getCapabilitiesForModel — codebuddy-cn provider overrides", () => {
  it("deepseek-v4-pro via codebuddy-cn uses openai thinking format", () => {
    const caps = getCapabilitiesForModel("codebuddy-cn", "deepseek-v4-pro");
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.thinkingFormat).toBe("openai");
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("minimax-m3 via codebuddy-cn has vision (provider override)", () => {
    const caps = getCapabilitiesForModel("codebuddy-cn", "minimax-m3");
    expect(caps.vision).toBe(true);
    expect(caps.thinkingFormat).toBe("openai");
    expect(caps.thinkingCanDisable).toBe(false);
  });

  it("gateway routers are vision-capable at their published ceilings", () => {
    // Live probe 2026-10: every router answers image parts, and echoes the
    // backend it chose in the streamed model field (the pick is not stable —
    // mimo-v2.6-flash-free, glm-5.3-flash and kimi-k3 all showed up). auto keeps
    // the server's product-config numbers for the id; `default` publishes no row,
    // so it borrows auto's floor. The three WorkBuddy picker tiers publish 300K/48K.
    for (const id of ["auto", "default"]) {
      expect(getCapabilitiesForModel("codebuddy-cn", id)).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "openai",
        thinkingCanDisable: false,
        contextWindow: 256000,
        maxOutput: 32000,
      });
    }
    for (const id of ["fast-model", "balanced-model", "deep-model"]) {
      expect(getCapabilitiesForModel("codebuddy-cn", id)).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "openai",
        thinkingCanDisable: false,
        contextWindow: 300000,
        maxOutput: 48000,
      });
    }
  });

  it("unknown provider falls through to pattern matching", () => {
    const caps = getCapabilitiesForModel("unknown-provider", "mimo-v2.5");
    expect(caps.vision).toBe(true);
    expect(caps.thinkingFormat).toBe("deepseek");
  });

  it("opencode-go claude-haiku-5-5 uses adaptive thinking, other haiku ids stay budget", () => {
    // OpenCode Go rejects `thinking.type.enabled` for this model (400) and asks for
    // thinking.type.adaptive + output_config.effort, which claude-adaptive emits.
    const haiku55 = getCapabilitiesForModel("opencode-go", "claude-haiku-5-5");
    expect(haiku55.thinkingFormat).toBe("claude-adaptive");
    expect(haiku55.reasoning).toBe(true);
    expect(haiku55.vision).toBe(true);
    // The upstream catalog reports context_length 1000000 for this id; without the
    // explicit value the provider entry does NOT inherit MODEL_CAPABILITIES (it is
    // spread over DEFAULT_CAPABILITIES only) and the model shows 200k. maxOutput is
    // stated for the same reason: the override short-circuits before the catalog
    // overlay, so the synced catalog's 128000 would never be applied otherwise.
    expect(haiku55.contextWindow).toBe(1000000);
    expect(haiku55.maxOutput).toBe(128000);

    // The canonical 5.5 entry is adaptive everywhere else, while 4.5 keeps the
    // extended-thinking shape the haiku pattern describes.
    expect(getCapabilitiesForModel(undefined, "claude-haiku-5-5").thinkingFormat).toBe("claude-adaptive");
    expect(getCapabilitiesForModel("claude", "claude-haiku-5-5").thinkingFormat).toBe("claude-adaptive");
    expect(getCapabilitiesForModel("opencode-go", "claude-haiku-4-5-20251001").thinkingFormat).toBe("claude-budget");
  });

  it("commandcode claude-haiku-5-5 is pinned to the catalog limits, not the fallback", () => {
    // The commandcode branch returns 1M/384k for every unlisted model — for this id
    // that fallback happened to guess the context right, but only by accident: the
    // provider catalog (GET api.commandcode.ai/provider/v1/models) reports
    // context_length 1000000 with maxOutput 128000 (claude-haiku-4-5 stays 200000).
    // The explicit entry pins maxOutput and keeps thinking on the commandcode path.
    const caps = getCapabilitiesForModel("commandcode", "claude-haiku-5-5");
    expect(caps.contextWindow).toBe(1000000);
    expect(caps.maxOutput).toBe(128000);
    expect(caps.thinkingFormat).toBe("commandcode");
    expect(caps.vision).toBe(true);
    // the generic fallback still governs unlisted commandcode models
    expect(getCapabilitiesForModel("commandcode", "deepseek/deepseek-v4.1-flash")).toMatchObject({
      contextWindow: 1000000,
      maxOutput: 200000,
    });
  });
});

describe("OpenCode Free ids newer than the capability tables", () => {
  // ids missing here fall through to DEFAULT_CAPABILITIES (reasoning: false),
  // and applyThinking() then deletes the client's reasoning_effort — see #2690.
  // Modalities/limits are taken verbatim from models.dev.
  it("reports reasoning and the models.dev limits for space-bunny", () => {
    expect(getCapabilitiesForModel(undefined, "space-bunny-free")).toMatchObject({
      reasoning: true,
      thinkingFormat: "openai",
      contextWindow: 1048576,
      maxOutput: 524288,
    });
    expect(getCapabilitiesForModel("opencode-go", "space-bunny")).toMatchObject({
      reasoning: true,
      contextWindow: 1048576,
      maxOutput: 524288,
    });
  });

  it("drops the image modalities the OpenCode free lane refuses, keeping thinking and limits", () => {
    // Live 2026-10-18 against POST /inference/v1/chat/completions: an image part in a
    // chat request answers 400 "Provider returned error" 3/3 for both ids, while
    // deepseek-v4.1-flash-free accepts the same body. Declaring the modality would
    // buy a hard failure instead of the auto-strip (and would let a combo route an
    // image here). The provider override short-circuits before the pattern, so the
    // fields the pattern supplied have to survive it.
    for (const provider of ["opencode", "oc"]) {
      expect(getCapabilitiesForModel(provider, "space-bunny-free")).toMatchObject({
        vision: false,
        videoInput: false,
        reasoning: true,
        thinkingFormat: "openai",
        contextWindow: 1048576,
        maxOutput: 524288,
      });
      expect(getCapabilitiesForModel(provider, "mimo-v2.6-flash-free")).toMatchObject({
        vision: false,
        audioInput: false,
        videoInput: false,
        reasoning: true,
        // The free lane's MiMo route takes the OpenAI effort enum (probed live),
        // not Xiaomi's always-on `thinking` object the global pattern describes.
        thinkingFormat: "openai",
        thinkingCanDisable: true,
        contextWindow: 1048576,
        maxOutput: 131072,
      });
    }
    // Scoped to the free lane: the same ids keep their models.dev modalities elsewhere.
    expect(getCapabilitiesForModel("opencode-go", "space-bunny-free").vision).toBe(true);
    expect(getCapabilitiesForModel(undefined, "mimo-v2.6-flash-free").vision).toBe(true);
  });

  it("caps oc/deepseek-v4.1-flash-free at the real backend limit (~330k) instead of 1M", () => {
    const caps = getCapabilitiesForModel("opencode", "deepseek-v4.1-flash-free");
    // The OpenCode Free backend rejects requests above ~330k prompt tokens (issue #5097).
    // The published context_length must not exceed the real window, otherwise clients
    // (VS Code Copilot etc.) never compact and hard-fail mid-session.
    expect(caps.contextWindow).toBeLessThanOrEqual(330000);
    expect(caps.maxOutput).toBeLessThanOrEqual(caps.contextWindow);
    // Vision and reasoning should still be reported correctly.
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
  });

  it("keeps per-id modalities and limits instead of a generic floor", () => {
    // text-only, small context — a shared pattern rule would overstate both.
    expect(getCapabilitiesForModel(undefined, "big-pickle")).toMatchObject({
      reasoning: true,
      vision: false,
      contextWindow: 200000,
      maxOutput: 32000,
    });
    expect(getCapabilitiesForModel(undefined, "ring-2.6-1t-free")).toMatchObject({
      reasoning: true,
      vision: false,
      contextWindow: 262000,
      maxOutput: 66000,
    });
    expect(getCapabilitiesForModel(undefined, "exo-free")).toMatchObject({
      reasoning: true,
      vision: true,
      contextWindow: 1048576,
      maxOutput: 131072,
    });
  });
});

describe("custom-model ids that must not fall to the 200k floor", () => {
  it("resolves opencode-go/hy4-flash at its measured 1M window", () => {
    // Added to the dashboard as a custom model (absent from the registry), so only
    // this table can carry its limits. Measured 2026-12-08 on the live gateway:
    // 960,811 tokens accepted with a needle at the end, ~1.01M refused (400003).
    // Without the row the 200k default was published, and a combo containing it
    // advertised 200k to every client.
    expect(getCapabilitiesForModel("opencode-go", "hy4-flash")).toMatchObject({
      vision: true,
      reasoning: true,
      thinkingFormat: "openai",
      // "none" was accepted but still spent 93 reasoning tokens: not disableable.
      thinkingCanDisable: false,
      contextWindow: 1048576,
      maxOutput: 65536,
    });
  });

  it("resolves codebuddy-cn/hy4flash-free by its live (hyphenless) id", () => {
    // The account catalog publishes "hy4flash-free"; the static table only had the
    // hyphenated free-lane id, so the combo path read the 200k floor while the
    // per-provider listing (live catalog) already said 1M.
    expect(getCapabilitiesForModel("codebuddy-cn", "hy4flash-free")).toMatchObject({
      vision: true,
      reasoning: true,
      contextWindow: 960000,
      maxOutput: 64000,
    });
  });

  it("aggregates the reported combo to 1M, not the floor", () => {
    const alias = { ocg: "opencode-go", cbcn: "codebuddy-cn" };
    const seat = (s) => {
      const i = s.indexOf("/");
      return getCapabilitiesForModel(alias[s.slice(0, i)] || s.slice(0, i), s.slice(i + 1));
    };
    const combo = ["ocg/deepseek-v4.1-flash", "ocg/mimo-v2.6-flash", "ocg/hy4-flash", "cbcn/hy4flash-free"];
    expect(aggregateComboCapabilities(combo, null, seat).contextWindow).toBe(960000);
  });
});

describe("xiaohuanxiong catalog models are not published at the 200k floor", () => {
  it("resolves the three measured 1M windows", () => {
    // Measured 2026-12-11 through the live browser-auth lane: deepseek refused
    // above 1,048,576 with the upstream's own range error; glm and sensenova
    // accepted ~1.02M tokens with an end-of-prompt needle and refused ~1.05M.
    // sn-sensenova-6-9-flash re-measured 2026-12-14 through 9router: 1,048,575
    // accepted, 1,048,576 refused (upstream counts `prompt_tokens - 2000`).
    for (const id of ["sn-deepseek-v4-1-flash-1017", "sn-glm-5-3-flash", "sn-sensenova-6-8-flash", "sn-sensenova-6-9-flash"]) {
      const caps = getCapabilitiesForModel("xiaohuanxiong", id);
      expect(caps.contextWindow, id).toBe(1048576);
      expect(caps.reasoning || caps.vision, id).toBe(true);
    }
    // The catalog's published 256000 for SenseNova is contradicted by the live
    // probe (1,005,243 tokens accepted, needle found) — keep the measured value.
    expect(getCapabilitiesForModel("xiaohuanxiong", "sn-sensenova-6-8-flash").maxOutput).toBe(64000);
  });

  it("aggregates temp-models to 1M instead of 200k", () => {
    const seats = ["xhx/sn-sensenova-6-8-flash", "xhx/sn-deepseek-v4-1-flash-1017", "xhx/sn-glm-5-3-flash"];
    const seat = (s) => {
      const i = s.indexOf("/");
      return getCapabilitiesForModel(s.slice(0, i) === "xhx" ? "xiaohuanxiong" : s.slice(0, i), s.slice(i + 1));
    };
    expect(aggregateComboCapabilities(seats, null, seat).contextWindow).toBe(1048576);
  });
});
