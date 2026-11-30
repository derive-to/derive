import { describe, expect, it, vi } from "vitest"
import {
  callModelFromGateway,
  catalogFromGateway,
  libraryGateway,
  openAiGateway,
} from "../src/lib/model-catalog"
import { openAiCompatModel } from "../src/lib/model-openai"

// The OPENAI-COMPATIBLE adapter. Everything here is the mapping between the two wire formats,
// which is the only place a provider swap can go quietly wrong: a mangled request still gets a
// 200 back from some providers, and a mis-read response looks like "the model said nothing".
//
// `fetchImpl` is injected, so this runs with no key and no network.

const capture = () => {
  const seen: { url: string; init: RequestInit; body: Record<string, unknown> }[] = []
  const impl = (async (url: string, init: RequestInit) => {
    seen.push({ url, init, body: JSON.parse(String(init.body)) })
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "hi there", tool_calls: [] }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }) as unknown as typeof fetch
  return { seen, impl }
}

const model = (impl: typeof fetch, baseUrl = "https://gw.example.com/v1") =>
  openAiCompatModel({
    apiKey: "k-123",
    baseUrl,
    model: "deepseek-ai/DeepSeek-V4-Flash",
    fetchImpl: impl,
  })

describe("the request it builds", () => {
  it("posts to /chat/completions with a bearer token", async () => {
    const { seen, impl } = capture()
    await model(impl)({ system: "be helpful", messages: [], tools: [] })
    expect(seen[0]?.url).toBe("https://gw.example.com/v1/chat/completions")
    expect((seen[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer k-123")
  })

  it("sends the system prompt as a MESSAGE, not a top-level field", async () => {
    // The difference that makes this a separate client rather than a base-url switch. Sent as a
    // top-level `system` (Anthropic's shape) it is silently ignored and the model loses its
    // instructions entirely.
    const { seen, impl } = capture()
    await model(impl)({
      system: "be helpful",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
    })
    expect(seen[0]?.body.system).toBeUndefined()
    expect(seen[0]?.body.messages).toEqual([
      { role: "system", content: "be helpful" },
      { role: "user", content: "hello" },
    ])
  })

  it("maps tools to the function shape, and omits them entirely when there are none", async () => {
    const { seen, impl } = capture()
    await model(impl)({ system: "s", messages: [], tools: [] })
    expect(seen[0]?.body.tools).toBeUndefined()

    const withTools = capture()
    await model(withTools.impl)({
      system: "s",
      messages: [],
      tools: [{ name: "svc.read", description: "read", params: { type: "object" } }],
    })
    expect(withTools.seen[0]?.body.tools).toEqual([
      {
        type: "function",
        function: { name: "svc.read", description: "read", parameters: { type: "object" } },
      },
    ])
  })
})

describe("direct OpenAI Luna", () => {
  it("uses Responses with medium reasoning, function tools, and no response storage", async () => {
    const seen: Record<string, unknown>[] = []
    const urls: string[] = []
    const impl = (async (url: string, init: RequestInit) => {
      urls.push(String(url))
      seen.push(JSON.parse(String(init.body)))
      return new Response(
        JSON.stringify({
          id: "resp_local",
          object: "response",
          created_at: 1,
          model: "gpt-6-luna",
          status: "completed",
          output: [
            {
              type: "function_call",
              id: "fc_local",
              call_id: "call_local",
              name: "find",
              arguments: '{"query":"Atlas"}',
              status: "completed",
            },
          ],
          usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch
    const result = await openAiCompatModel({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "k",
      model: "openai/gpt-6-luna",
      fetchImpl: impl,
    })({
      system: "Read only",
      messages: [{ role: "user", content: "Find Atlas" }],
      tools: [
        {
          name: "find",
          description: "Find an artifact",
          params: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      ],
    })
    expect(result.costUsd).toBeCloseTo(0.0000052)
    expect(urls).toEqual(["https://api.openai.com/v1/responses"])
    expect(seen[0]?.model).toBe("gpt-6-luna")
    expect(seen[0]?.reasoning).toEqual({ effort: "medium" })
    expect(seen[0]?.store).toBe(false)
    expect(seen[0]?.tools).toEqual([
      {
        type: "function",
        name: "find",
        description: "Find an artifact",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        strict: false,
      },
    ])
    expect(seen[0]?.provider).toBeUndefined()
    expect(result.toolUses).toEqual([{ id: "call_local", name: "find", input: { query: "Atlas" } }])
  })

  it("offers only Luna and does not expose gateway library additions", () => {
    const gateway = openAiGateway("k")
    const catalog = catalogFromGateway(gateway)
    expect(catalog?.options).toEqual([{ id: "openai/gpt-6-luna", label: "Chat", isDefault: true }])
    expect(libraryGateway(gateway)).toBeUndefined()
    expect(catalog?.resolve("deepseek/deepseek-v4-flash-0731")).toBeNull()
    expect(openAiGateway(" ")).toBeUndefined()
  })
})

describe("gateway provider routing", () => {
  const routedBody = async (gateway: Parameters<typeof callModelFromGateway>[0]) => {
    const { seen, impl } = capture()
    vi.stubGlobal("fetch", impl)
    try {
      await callModelFromGateway(
        gateway,
        gateway.model,
      )({
        system: "s",
        messages: [],
        tools: [],
      })
      return seen[0]?.body
    } finally {
      vi.unstubAllGlobals()
    }
  }

  it("offers hosted Luna without replacing the configured default or duplicating it", () => {
    const catalog = catalogFromGateway({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "k",
      model: "deepseek/deepseek-v4-flash-0731",
      alsoModels: "other,openai/gpt-6-luna,openai/gpt-6-luna",
    })
    expect(catalog?.options.map((option) => option.id)).toEqual([
      "deepseek/deepseek-v4-flash-0731",
      "other",
      "openai/gpt-6-luna",
    ])
    expect(catalog?.resolve()?.id).toBe("deepseek/deepseek-v4-flash-0731")
    expect(catalog?.resolve("openai/gpt-6-luna")?.label).toBe("Chat")
    expect(catalog?.resolve("missing")).toBeNull()
    expect(
      catalogFromGateway({
        baseUrl: "https://gateway.test/v1",
        apiKey: "k",
        model: "custom",
      })?.options.map((option) => option.id),
    ).toEqual(["custom"])
  })

  it("adds Luna to an older hosted deployment and keeps one inherited Luna default", () => {
    for (const model of ["deepseek/deepseek-v4-flash-0731", "openai/gpt-6-luna"]) {
      const catalog = catalogFromGateway({
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "k",
        model,
      })
      expect(catalog?.options.filter((option) => option.id === "openai/gpt-6-luna")).toHaveLength(1)
      expect(catalog?.options.filter((option) => option.isDefault)).toHaveLength(1)
      expect(catalog?.resolve()?.id).toBe(model)
    }
  })

  it("sends Luna medium to OpenAI rather than the legacy DeepSeek provider pool", async () => {
    const body = await routedBody({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "k",
      model: "openai/gpt-6-luna",
      autoProviders: "DeepInfra,DigitalOcean,BaseTen,CoreWeave,Together,Cloudflare",
      providers: "DeepInfra,Novita,GMICloud",
    })
    expect(body?.model).toBe("openai/gpt-6-luna")
    expect(body?.reasoning).toEqual({ enabled: true, effort: "medium" })
    expect(body?.provider).toEqual({ only: ["OpenAI"], allow_fallbacks: false })
  })

  it("auto-routes inside an allowlist using latency plus a throughput floor", async () => {
    const body = await routedBody({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "k",
      model: "deepseek/deepseek-v4-flash-0731",
      autoProviders: " DeepInfra,DigitalOcean,DeepInfra, BaseTen ",
      // Automatic routing takes precedence over the old fixed order during migration.
      providers: "Novita,GMICloud",
    })
    expect(body?.reasoning).toEqual({ enabled: false })
    expect(body?.provider).toEqual({
      only: ["DeepInfra", "DigitalOcean", "BaseTen"],
      sort: "latency",
      preferred_min_throughput: { p50: 50 },
      allow_fallbacks: true,
    })
  })

  it("keeps the existing fixed provider order when automatic routing is unset", async () => {
    const body = await routedBody({
      baseUrl: "https://gw.test/v1",
      apiKey: "k",
      model: "m",
      providers: "provider-a,provider-b",
    })
    expect(body?.provider).toEqual({
      order: ["provider-a", "provider-b"],
      allow_fallbacks: true,
    })
  })

  it("gives an OpenRouter-hosted model the bounded public read tool belt", async () => {
    const body = await routedBody({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "k",
      model: "deepseek/deepseek-v4-flash-0731",
    })
    expect(body?.tools).toEqual([
      {
        type: "openrouter:web_search",
        parameters: {
          engine: "auto",
          max_results: 5,
          max_total_results: 10,
          max_uses: 2,
        },
      },
      {
        type: "openrouter:web_fetch",
        parameters: {
          engine: "openrouter",
          max_uses: 2,
          max_content_tokens: 20_000,
        },
      },
      { type: "openrouter:datetime" },
    ])
    expect(body?.max_tool_calls).toBe(5)
  })

  it("combines OpenRouter server tools with Derive's ordinary function tools", async () => {
    const { seen, impl } = capture()
    vi.stubGlobal("fetch", impl)
    try {
      await callModelFromGateway(
        {
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "k",
          model: "m",
        },
        "m",
      )({
        system: "s",
        messages: [],
        tools: [{ name: "read", description: "read a workspace document", params: {} }],
      })
    } finally {
      vi.unstubAllGlobals()
    }
    const tools = seen[0]?.body.tools as { type?: string; function?: { name?: string } }[]
    expect(tools.map((tool) => tool.type)).toEqual([
      "function",
      "openrouter:web_search",
      "openrouter:web_fetch",
      "openrouter:datetime",
    ])
    expect(tools[0]?.function?.name).toBe("read")
  })

  it("does not send OpenRouter-only tools to another compatible gateway", async () => {
    const body = await routedBody({
      baseUrl: "https://api.fireworks.ai/inference/v1",
      apiKey: "k",
      model: "accounts/fireworks/models/deepseek-v4-flash",
    })
    expect(body?.tools).toBeUndefined()
    expect(body?.max_tool_calls).toBeUndefined()
  })
})

describe("the response it reads", () => {
  const reply = (payload: unknown, status = 200) =>
    (async () =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch

  it("returns text and marks the turn done", async () => {
    const res = await model(
      reply({ choices: [{ message: { content: "the answer" }, finish_reason: "stop" }] }),
    )({ system: "s", messages: [], tools: [] })
    expect(res.text).toBe("the answer")
    expect(res.toolUses).toEqual([])
  })

  it("parses tool calls, whose arguments arrive as a JSON STRING", async () => {
    // Anthropic hands back a parsed object; this format hands back a string. Forgetting to parse
    // it gives every tool a string where it expects args, which fails deep inside the tool.
    const res = await model(
      reply({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: "c1", function: { name: "svc.read", arguments: '{"q":"x"}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    )({ system: "s", messages: [], tools: [] })
    expect(res.toolUses).toEqual([{ id: "c1", name: "svc.read", input: { q: "x" } }])
    expect(res.text).toBe("")
  })

  it("survives malformed tool arguments rather than crashing the run", async () => {
    const res = await model(
      reply({
        choices: [
          {
            message: {
              tool_calls: [{ id: "c1", function: { name: "svc.read", arguments: "{oops" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    )({ system: "s", messages: [], tools: [] })
    // Empty input, and the tool reports its own failure back to the model — which the loop
    // already handles — instead of taking the whole run down here.
    expect(res.toolUses).toEqual([{ id: "c1", name: "svc.read", input: {} }])
  })

  it("THROWS on a non-2xx, so the loop can treat it as retryable", async () => {
    // Same contract as the Anthropic client: a 429 or 5xx has not spent the expensive part yet,
    // so it must surface as a thrown (retryable) error rather than an empty turn.
    await expect(
      model(reply({ error: "rate limited" }, 429))({ system: "s", messages: [], tools: [] }),
    ).rejects.toThrow(/model call failed \(429\)/)
  })

  it("THROWS on a truncated reply rather than pasting raw JSON as the answer", async () => {
    // The failure this prevents: a long document hits the ceiling mid-<revision>, the block has
    // no closing tag, the turn reads it as prose, and the user gets 30KB of JSON in a chat
    // bubble while the document is silently untouched.
    await expect(
      model(
        reply({
          choices: [
            { message: { content: '<revision>{"content":"# Half a doc' }, finish_reason: "length" },
          ],
        }),
      )({ system: "s", messages: [], tools: [] }),
    ).rejects.toThrow(/token ceiling/)
  })
})

// SDK tool calls and results reach the gateway without a legacy message format.
describe("a tool call survives translation to chat-completions", () => {
  const capture = async () => {
    let sent: { messages: Record<string, unknown>[] } | undefined
    const call = openAiCompatModel({
      baseUrl: "https://gw.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl: (async (_u: string, init: RequestInit) => {
        sent = JSON.parse(String(init.body))
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }) as unknown as typeof fetch,
    })
    await call({
      system: "s",
      messages: [
        { role: "user", content: "read the weather" },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "t1", toolName: "wx_get", input: { city: "London" } },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "t1",
              toolName: "wx_get",
              output: { type: "text", value: '{"temperature_c":19.8}' },
            },
          ],
        },
      ],
      tools: [{ name: "wx_get", description: "d", params: {} }],
    })
    return sent?.messages ?? []
  }

  it("the assistant turn carries tool_calls with JSON-STRING arguments", async () => {
    const assistant = (await capture()).find((m) => m.role === "assistant") as {
      tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[]
    }
    expect(assistant?.tool_calls).toHaveLength(1)
    expect(assistant?.tool_calls?.[0]?.id).toBe("t1")
    expect(assistant?.tool_calls?.[0]?.type).toBe("function")
    expect(assistant?.tool_calls?.[0]?.function.name).toBe("wx_get")
    // A STRING, not an object — the one detail that silently breaks a strict gateway.
    expect(assistant?.tool_calls?.[0]?.function.arguments).toBe('{"city":"London"}')
  })

  it("the result comes back as its own role:tool message, keyed to the call", async () => {
    const tool = (await capture()).find((m) => m.role === "tool")
    expect(tool).toBeTruthy()
    expect(tool?.tool_call_id).toBe("t1")
    expect(tool?.content).toBe('{"temperature_c":19.8}')
  })

  it("nothing is silently emptied — the regression that caused this", async () => {
    const msgs = await capture()
    // Before the fix BOTH of these were `{content: ""}`, and the model was left asking into a
    // void until the loop ran out of turns.
    expect(msgs.filter((m) => m.content === "")).toHaveLength(0)
    expect(JSON.stringify(msgs)).toContain("19.8")
  })
})

// ---- Streaming ------------------------------------------------------------
// `onDelta` is additive: without it the adapter must behave exactly as it always has, and with
// it the RETURNED ModelTurn must be identical to what the buffered path would have produced.
// That equivalence is the whole safety argument for streaming, so it is what these assert.

/** A fake SSE response built from raw `data:` frames, chunked at awkward boundaries on purpose. */
const sseResponse = (frames: string[], splitEvery = 7) => {
  const wire = frames.map((f) => `data: ${f}\n\n`).join("")
  const bytes = new TextEncoder().encode(wire)
  return new Response(
    new ReadableStream({
      start(controller) {
        // Deliberately split mid-frame so the reader's buffering is exercised, not bypassed.
        for (let i = 0; i < bytes.length; i += splitEvery)
          controller.enqueue(bytes.slice(i, i + splitEvery))
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

const streamImpl = (frames: string[]) => {
  const seen: Record<string, unknown>[] = []
  const impl = (async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(String(init.body)))
    return sseResponse(frames)
  }) as unknown as typeof fetch
  return { seen, impl }
}

const textFrames = [
  JSON.stringify({ choices: [{ delta: { content: "Hel" } }] }),
  JSON.stringify({ choices: [{ delta: { content: "lo, " } }] }),
  JSON.stringify({ choices: [{ delta: { content: "world" } }] }),
  JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { cost: 0.002 } }),
  "[DONE]",
]

describe("streaming", () => {
  it("asks for a stream (and usage) only when onDelta is passed", async () => {
    const { seen, impl } = streamImpl(textFrames)
    await model(impl)({ system: "s", messages: [], tools: [], onDelta: () => {} })
    expect(seen[0]?.stream).toBe(true)
    expect(seen[0]?.stream_options).toEqual({ include_usage: true })
  })

  it("emits text as it arrives, and returns the SAME reply the buffered path would", async () => {
    const got: string[] = []
    const { impl } = streamImpl(textFrames)
    const turn = await model(impl)({
      system: "s",
      messages: [],
      tools: [],
      onDelta: (t) => got.push(t),
    })
    expect(got).toEqual(["Hel", "lo, ", "world"])
    // The deltas are a view; the RETURN VALUE is the answer, and it is whole.
    expect(turn.text).toBe("Hello, world")
    expect(got.join("")).toBe(turn.text)
    expect(turn.costUsd).toBe(0.002)
  })

  it("reassembles tool calls split across frames, and never streams their fragments", async () => {
    const got: string[] = []
    const { impl } = streamImpl([
      JSON.stringify({ choices: [{ delta: { content: "checking" } }] }),
      JSON.stringify({
        choices: [
          { delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "wx_get" } }] } },
        ],
      }),
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] } }],
      }),
      JSON.stringify({
        choices: [
          { delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"London"}' } }] } },
        ],
      }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "[DONE]",
    ])
    const turn = await model(impl)({
      system: "s",
      messages: [],
      tools: [],
      onDelta: (t) => got.push(t),
    })
    // Only prose was streamed — a half-written JSON argument is not showable and never emitted.
    expect(got).toEqual(["checking"])
    expect(turn.toolUses).toEqual([{ id: "t1", name: "wx_get", input: { city: "London" } }])
  })

  it("still detects truncation, which streaming must not hide", async () => {
    const { impl } = streamImpl([
      JSON.stringify({ choices: [{ delta: { content: "half a doc" } }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] }),
      "[DONE]",
    ])
    await expect(
      model(impl)({ system: "s", messages: [], tools: [], onDelta: () => {} }),
    ).rejects.toThrow(/token ceiling/)
  })
})

describe("streaming failure modes", () => {
  it("a stream that just stops yields what arrived, and the contract above re-asks", async () => {
    // No finish_reason, no [DONE] — a gateway died, a proxy timed out, the last chunk was
    // dropped. The hand-rolled parser threw here. The SDK owns transport termination now, and at
    // its level this is INDISTINGUISHABLE from the [DONE]-only stream in the test below, which is
    // legal and has to keep working. Given that choice: tolerating a cut stream costs one
    // incomplete answer, while rejecting [DONE]-only streams would break every turn on exactly
    // the hand-rolled gateways this adapter exists to reach.
    //
    // The guard that carries the weight still holds — an EXPLICIT `length` throws (above). A
    // silently cut stream lands as an incomplete reply, which the revision contract rejects and
    // re-asks for, rather than as a finished document.
    const { impl } = streamImpl([
      JSON.stringify({ choices: [{ delta: { content: "Here is the fir" } }] }),
    ])
    const turn = await model(impl)({ system: "s", messages: [], tools: [], onDelta: () => {} })
    expect(turn.text).toBe("Here is the fir")
  })

  it("refuses an unaddressed tool-call fragment rather than stapling it onto another call", async () => {
    // Defaulting a missing index to 0 stapled one call's arguments onto another, so BOTH tools
    // then ran wrong: one with a foreign input, one with {}. The SDK is STRICTER than the parser
    // it replaces — a fragment that opens a call without an id is rejected outright — so the
    // turn now fails retryably instead of running two tools on wrong inputs. Same invariant,
    // enforced harder: arguments never land on a call that did not ask for them.
    const { impl } = streamImpl([
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "a" } }] } }],
      }),
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ index: 1, id: "t2", function: { name: "b" } }] } }],
      }),
      JSON.stringify({
        choices: [{ delta: { tool_calls: [{ function: { arguments: '{"x":1}' } }] } }],
      }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "[DONE]",
    ])
    await expect(
      model(impl)({ system: "s", messages: [], tools: [], onDelta: () => {} }),
    ).rejects.toThrow()
  })

  it("falls back to a buffered request when the gateway refuses to stream", async () => {
    // "OpenAI-compatible" is a wire format, not a guarantee: plenty of gateways 400 on the
    // unknown stream_options field. Streaming must never break a request that worked before.
    const bodies: Record<string, unknown>[] = []
    const impl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      bodies.push(body)
      if (body.stream) return new Response("unknown field stream_options", { status: 400 })
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "buffered reply" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch
    const turn = await model(impl)({ system: "s", messages: [], tools: [], onDelta: () => {} })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]?.stream).toBe(true)
    expect(bodies[1]?.stream).toBeUndefined()
    expect(turn.text).toBe("buffered reply") // the person loses the animation, not the answer
  })

  it("gives up on a stream that opens, sends nothing, and never closes — and falls back", async () => {
    // The shape reproduced live against a real gateway (2026-08-03, PR #633): the connection
    // opens, the SDK's stream never yields another chunk, never fires onError, never resolves
    // stream.text/toolCalls/finishReason/finalStep — nothing. A `for await` over that hangs
    // forever with no error to catch, which is exactly what left a chat turn on "Working…" with
    // no answer and no failure. This must not depend on the model call's own abortSignal (120s)
    // actually firing against a given gateway; it is the backstop for when it does not.
    vi.useFakeTimers()
    try {
      const bodies: Record<string, unknown>[] = []
      const impl = (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        bodies.push(body)
        if (body.stream) {
          // Opens and never enqueues, never closes, never errors.
          return new Response(new ReadableStream({ start() {} }), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          })
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "buffered reply" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }) as unknown as typeof fetch
      const turnPromise = model(impl)({
        system: "s",
        messages: [],
        tools: [],
        onDelta: () => {},
      })
      // Past the model call's own 120s abort AND this file's 130s stream deadline — whichever
      // mechanism actually rescues it, the turn must settle rather than hang.
      await vi.advanceTimersByTimeAsync(131_000)
      const turn = await turnPromise
      expect(bodies).toHaveLength(2)
      expect(bodies[0]?.stream).toBe(true)
      expect(bodies[1]?.stream).toBeUndefined()
      expect(turn.text).toBe("buffered reply")
    } finally {
      vi.useRealTimers()
    }
  })

  it("parses a JSON answer even when it was asked to stream", async () => {
    // A gateway that ignores `stream` and replies with ordinary JSON. Parsing that as SSE finds
    // no data: frames and would produce a silent empty reply.
    const impl = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "plain json" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch
    const turn = await model(impl)({ system: "s", messages: [], tools: [], onDelta: () => {} })
    expect(turn.text).toBe("plain json")
  })
})
