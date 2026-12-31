import type { ComputerRef, ProcessEvent } from "@ardurbot/adapter-kit";
import {
  COMPUTER_IMAGE_DOWNLOAD_FAILED_CODE,
  ComputerEngineUnavailableError,
  ComputerImageDownloadError,
} from "@ardurbot/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DockerSandboxProvider,
  MAX_SANDBOX_ERROR_RESPONSE_BYTES,
  MAX_SANDBOX_SUCCESS_RESPONSE_BYTES,
  SCREEN_RELEASE_TIMEOUT_MS,
} from "./docker-sandbox.js";
import { isSandboxGoneError } from "./e2b-sandbox.js";

const context = {
  operationId: "docker-test",
  traceId: "docker-test",
  spaceId: "workspace",
  userId: "user",
  botId: "bot",
  screenLeaseId: "run-1:1",
  signal: new AbortController().signal,
};

describe("Docker sandbox", () => {
  it("inspects limits without booting and rejects stopped observations", async () => {
    const limits = {
      observedAt: new Date().toISOString(),
      cpuCores: 1.5,
      memoryBytes: null,
      processes: 100,
    };
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ running: true, appliedLimits: limits }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const computer: ComputerRef = {
      id: "computer",
      botId: "bot",
      kind: "docker",
      providerRef: "computer",
    };
    expect(await provider.appliedLimits(computer, context)).toEqual(limits);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://supervisor.test/computers/computer");
    fetchMock.mockImplementation(async () =>
      Response.json({ running: false, appliedLimits: limits }),
    );
    expect(await provider.appliedLimits(computer, context)).toBeNull();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("forwards streamed image progress before returning the provisioned computer", async () => {
    const progress = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                const encoder = new TextEncoder();
                controller.enqueue(
                  encoder.encode(
                    '{"type":"progress","percent":null}\n{"type":"progress","percent":',
                  ),
                );
                controller.enqueue(
                  encoder.encode('45}\n{"type":"result","value":{"id":"computer"}}\n'),
                );
                controller.close();
              },
            }),
            { headers: { "content-type": "application/x-ndjson" } },
          ),
      ),
    );
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const computer = await provider.provision(
      { botId: "bot", homePath: "/tmp/bot" },
      { ...context, onComputerImageProgress: progress },
    );
    expect(progress.mock.calls).toEqual([[null], [45]]);
    expect(computer.providerRef).toBe("computer");
  });

  it.each([
    ['{"type":"progress","percent":null}\n{"type":"result","value":{"ready":true}}\n', 200, true],
    ['{"type":"result","value":{"ready":false}}\n', 200, false],
    // A supervisor from an earlier version does not know the question.
    ["404 Not Found", 404, true],
  ])("asks for the image before a computer is given up (%s)", async (body, status, ready) => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      return new Response(body, { status, headers: { "content-type": "application/x-ndjson" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    await expect(provider.canProvision({ imageProfile: "developer" }, context)).resolves.toBe(
      ready,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe("http://supervisor.test/computers/image");
    expect(fetchMock.mock.calls[0]![1]?.body).toBe('{"imageProfile":"developer"}');
  });

  it("surfaces a streamed pull failure without accepting a computer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            `{"type":"error","code":"${COMPUTER_IMAGE_DOWNLOAD_FAILED_CODE}","reason":"network error","error":"registry diagnostic detail"}\n`,
            { headers: { "content-type": "application/x-ndjson" } },
          ),
      ),
    );
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const failure = await provider
      .provision({ botId: "bot", homePath: "/tmp/bot" }, context)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ComputerImageDownloadError);
    expect(failure).toMatchObject({ reason: "network error" });
    expect((failure as Error).message).not.toContain("diagnostic detail");
  });

  it("sends the bounded timeout to the supervisor and preserves its honest result", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({
        stdout: "partial output\n",
        stderr: "command timed out after 75 ms\n",
        code: 124,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const events: ProcessEvent[] = [];

    for await (const event of provider.execute(
      { id: "computer", botId: "bot", kind: "docker", providerRef: "computer" },
      { argv: ["sleep", "10"], timeoutMs: 75 },
      context,
    )) {
      events.push(event);
    }

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      argv: ["sleep", "10"],
      cwd: "/home/ardurbot",
      timeoutMs: 75,
    });
    expect(events).toEqual([
      { type: "stdout", data: "partial output\n" },
      { type: "stderr", data: "command timed out after 75 ms\n" },
      { type: "exit", code: 124 },
    ]);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      "x-ardurbot-bot-id": "bot",
      "x-ardurbot-screen-id": "bot",
    });
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      "x-request-id": expect.any(String),
      traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/),
    });
  });

  it("rejects a declared oversized success response without buffering it", async () => {
    const cancel = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new ReadableStream({ cancel }), {
            headers: { "content-length": String(MAX_SANDBOX_SUCCESS_RESPONSE_BYTES + 1) },
          }),
      ),
    );
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(
      provider.provision({ botId: "bot", homePath: "/tmp/bot" }, context),
    ).rejects.toThrow(`sandbox response exceeds ${MAX_SANDBOX_SUCCESS_RESPONSE_BYTES} bytes`);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("translates a 429 computer limit reached error from the supervisor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: "Computer limit reached for space (max: 5)" }, { status: 429 }),
      ),
    );
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(
      provider.provision({ botId: "bot", homePath: "/tmp/bot" }, context),
    ).rejects.toThrow("Computer limit reached for space (max: 5)");
  });

  it("stops a streamed file response at the caller-derived encoded limit", async () => {
    const cancel = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(1029));
              },
              cancel,
            }),
          ),
      ),
    );
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(
      provider.readFile(
        { id: "computer", botId: "bot", kind: "docker", providerRef: "computer" },
        "small.txt",
        context,
        { maxBytes: 1 },
      ),
    ).rejects.toThrow("sandbox response exceeds 1028 bytes");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("accepts a valid encoded envelope above the generic response cap", async () => {
    const maxBytes = 13 * 1024 * 1024;
    const encodedLimit = Math.ceil(maxBytes / 3) * 4 + 1024;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response('{"content":""}', {
            headers: { "content-length": String(encodedLimit) },
          }),
      ),
    );
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(
      provider.readFile(
        { id: "computer", botId: "bot", kind: "docker", providerRef: "computer" },
        "large.bin",
        context,
        { maxBytes },
      ),
    ).resolves.toEqual(new Uint8Array());
  });

  it("exports sign-ins but not the parts a browser downloads again", async () => {
    const big = 24 * 1024 * 1024;
    const profile = ".browser-profiles/chromium";
    const folders: Record<string, unknown[]> = {
      "": [
        { path: ".browser-profiles", kind: "dir", size: 0 },
        { path: "notes.txt", kind: "file", size: 5 },
      ],
      ".browser-profiles": [{ path: profile, kind: "dir", size: 0 }],
      [profile]: [
        { path: `${profile}/WasmTtsEngine`, kind: "dir", size: 0 },
        { path: `${profile}/component_crx_cache`, kind: "dir", size: 0 },
        { path: `${profile}/SingletonLock`, kind: "file", size: 0 },
        { path: `${profile}/Cookies`, kind: "file", size: 5 },
      ],
      [`${profile}/WasmTtsEngine`]: [
        { path: `${profile}/WasmTtsEngine/main.wasm`, kind: "file", size: big },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const query = new URL(input).searchParams;
        return query.get("mode") === "read"
          ? Response.json({ content: Buffer.from("bytes").toString("base64") })
          : Response.json(folders[query.get("path") ?? ""] ?? []);
      }),
    );
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const computer: ComputerRef = {
      id: "computer",
      botId: "bot",
      kind: "docker",
      providerRef: "computer",
    };
    const exported = async () => {
      const paths: string[] = [];
      for await (const file of provider.exportWorkspace(computer, context)) paths.push(file.path);
      return paths;
    };
    expect(await exported()).toEqual([`${profile}/Cookies`, "notes.txt"]);

    folders[""]!.push({ path: "film.mp4", kind: "file", size: big });
    await expect(exported()).rejects.toMatchObject({ reason: "too-large" });
  });

  it("releases this bot's screen assignment through the supervisor", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await provider.releaseScreen(
      { id: "computer", botId: "home-bot", kind: "docker", providerRef: "computer" },
      context,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "http://supervisor.test/computers/computer/screen",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({
          authorization: "Bearer test-token",
          "x-ardurbot-bot-id": "home-bot",
          "x-ardurbot-screen-id": "bot",
          "x-ardurbot-screen-lease-id": "run-1:1",
          "x-ardurbot-space-id": "workspace",
        }),
      }),
    );
  });

  it("still releases the screen after the run abort signal has fired", async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(null, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const abort = new AbortController();
    abort.abort();

    await expect(
      provider.releaseScreen(
        { id: "computer", botId: "home-bot", kind: "docker", providerRef: "computer" },
        { ...context, signal: abort.signal },
      ),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.signal).not.toBe(abort.signal);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  it("bounds screen release even when fetch ignores cancellation", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Promise<Response>(() => undefined),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    const pending = provider.releaseScreen(
      { id: "computer", botId: "home-bot", kind: "docker", providerRef: "computer" },
      context,
    );
    const rejected = expect(pending).rejects.toThrow("sandbox screen release timed out");
    await vi.advanceTimersByTimeAsync(SCREEN_RELEASE_TIMEOUT_MS);

    await rejected;
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("surfaces a supervisor failure from stop and destroy instead of swallowing it", async () => {
    const fetchMock = vi.fn(async () => Response.json({ error: "unauthorized" }, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "stale-token");
    const computer = {
      id: "computer",
      botId: "bot",
      kind: "docker",
      providerRef: "computer",
    } as const;

    await expect(provider.stop(computer, context)).rejects.toThrow(
      'sandbox stop failed: 401 {"error":"unauthorized"}',
    );
    await expect(provider.destroy(computer, context)).rejects.toThrow(
      'sandbox destroy failed: 401 {"error":"unauthorized"}',
    );

    fetchMock.mockImplementation(async () => new Response("boom", { status: 500 }));
    await expect(provider.stop(computer, context)).rejects.toThrow("sandbox stop failed: 500 boom");
    await expect(provider.destroy(computer, context)).rejects.toThrow(
      "sandbox destroy failed: 500 boom",
    );
  });

  it("does not buffer an oversized supervisor error body", async () => {
    const cancel = vi.fn();
    const fetchMock = vi.fn(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          status: 500,
          headers: { "content-length": String(MAX_SANDBOX_ERROR_RESPONSE_BYTES + 1) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const computer = {
      id: "computer",
      botId: "bot",
      kind: "docker",
      providerRef: "computer",
    } as const;

    await expect(provider.stop(computer, context)).rejects.toThrow("sandbox stop failed: 500");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("stops reading a streamed supervisor error at the byte limit", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(MAX_SANDBOX_ERROR_RESPONSE_BYTES + 1));
            },
          }),
          { status: 500 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(
      provider.stop(
        { id: "computer", botId: "bot", kind: "docker", providerRef: "computer" },
        context,
      ),
    ).rejects.toThrow("sandbox stop failed: 500");
  });

  it("treats a computer the supervisor no longer knows as already stopped and destroyed", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ error: "computer not found" }, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const computer = {
      id: "computer",
      botId: "bot",
      kind: "docker",
      providerRef: "computer",
    } as const;

    await expect(provider.stop(computer, context)).resolves.toBeUndefined();
    await expect(provider.destroy(computer, context)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("asks the supervisor to cancel orphaned run work when releasing a screen", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    await provider.releaseScreen(
      { id: "computer-1", botId: "bot", kind: "docker", providerRef: "computer-1" },
      { ...context, cancelRunWork: true },
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://supervisor.test/computers/computer-1/screen",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ "x-ardurbot-cancel-run-work": "1" }),
      }),
    );
  });
});

describe("Docker page browser", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the owned computer screen and lease instead of the generic exec endpoint", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true, title: "Fixture", url: "https://example.test" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    await provider.pageBrowser(
      { id: "computer", botId: "team-home", kind: "docker", providerRef: "computer" },
      { command: "snapshot" },
      context,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "http://supervisor.test/computers/computer/browser",
      expect.objectContaining({
        redirect: "error",
        signal: context.signal,
        body: JSON.stringify({ command: "snapshot" }),
        headers: expect.objectContaining({
          "x-ardurbot-bot-id": "team-home",
          "x-ardurbot-screen-lease-id": "run-1:1",
        }),
      }),
    );
  });
});

describe("Docker sandbox stopped containers", () => {
  const computer = {
    id: "computer",
    botId: "bot",
    kind: "docker" as const,
    providerRef: "computer",
  };

  function supervisorWith(status: Response | (() => Response)) {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/screen-mode") || url.includes("/computers/computer/files")) {
        return Response.json(
          { error: "(HTTP code 409) container stopped/paused - container computer is not running" },
          { status: 400 },
        );
      }
      if (url.endsWith("/computers/computer") && (init?.method ?? "GET") === "GET") {
        return typeof status === "function" ? status() : status;
      }
      throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("treats a control revoke on a stopped container as already released", async () => {
    const fetchMock = supervisorWith(() => Response.json({ id: "computer", running: false }));
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(provider.setScreenControl(computer, false, context, "lease-1")).resolves.toBe(
      undefined,
    );

    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "http://supervisor.test/computers/computer/screen-mode",
      "http://supervisor.test/computers/computer",
    ]);
  });

  it("reports a stopped container gone when granting interactive control", async () => {
    supervisorWith(() => Response.json({ id: "computer", running: false }));
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    const error = await provider.setScreenControl(computer, true, context, "lease-1").then(
      () => null,
      (error: unknown) => error,
    );

    expect(error).toBeInstanceOf(Error);
    expect(isSandboxGoneError(error)).toBe(true);
  });

  it("reports a stopped container gone instead of a blank screen", async () => {
    supervisorWith(() => Response.json({ id: "computer", running: false }));
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    const error = await provider
      .connectScreen(computer, { view: "stream", interactive: false }, context)
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(isSandboxGoneError(error)).toBe(true);
  });

  it("does not treat a supervisor lookup failure as a stopped container", async () => {
    // The supervisor answers 404 for any inspection error, not only a missing container.
    supervisorWith(() => Response.json({ error: "computer not found" }, { status: 404 }));
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(provider.setScreenControl(computer, false, context, "lease-1")).rejects.toThrow(
      /sandbox screen mode failed: 400/,
    );
    await expect(
      provider.connectScreen(computer, { view: "stream", interactive: false }, context),
    ).resolves.toMatchObject({ url: null });
  });

  it.each([
    ["listing", (p: DockerSandboxProvider) => p.listFiles(computer, "", context)],
    ["read", (p: DockerSandboxProvider) => p.readFile(computer, "a.md", context)],
    [
      "write",
      (p: DockerSandboxProvider) =>
        p.writeFile(computer, { path: "a.md", content: new Uint8Array() }, context),
    ],
  ])("reports a stopped container gone at a file %s, and only then", async (name, use) => {
    const outcome = (running: boolean) => {
      supervisorWith(() => Response.json({ id: "computer", running }));
      return use(new DockerSandboxProvider("http://supervisor.test", "test-token")).then(
        () => null,
        (error: unknown) => error as Error,
      );
    };

    expect(isSandboxGoneError(await outcome(false))).toBe(true);
    const other = await outcome(true);
    expect(isSandboxGoneError(other)).toBe(false);
    expect(other?.message).toContain(`sandbox file ${name} failed: 400`);
  });

  it("propagates cancellation raised while checking the container", async () => {
    const controller = new AbortController();
    supervisorWith(() => {
      controller.abort();
      throw controller.signal.reason;
    });
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
    const cancelable = { ...context, signal: controller.signal };

    await expect(
      provider.setScreenControl(computer, false, cancelable, "lease-1"),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("keeps a screen-mode failure on a live container an error", async () => {
    supervisorWith(() => Response.json({ id: "computer", running: true }));
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(provider.setScreenControl(computer, false, context, "lease-1")).rejects.toThrow(
      /sandbox screen mode failed: 400 .*is not running/,
    );
    await expect(
      provider.connectScreen(computer, { view: "stream", interactive: false }, context),
    ).resolves.toMatchObject({ url: null });
  });

  it("does not guess when the supervisor cannot describe the container", async () => {
    supervisorWith(() => new Response("upstream unavailable", { status: 502 }));
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");

    await expect(provider.setScreenControl(computer, false, context, "lease-1")).rejects.toThrow(
      /sandbox screen mode failed: 400/,
    );
    await expect(
      provider.connectScreen(computer, { view: "stream", interactive: false }, context),
    ).resolves.toMatchObject({ url: null });
  });
});

describe("Docker profiles and Podman engine", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("sends the selected engine socket and profile, and explains absent Standard tools", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      String(url).endsWith("/exec")
        ? Response.json({ stdout: "", stderr: "bash: line 1: git: command not found", code: 127 })
        : Response.json({ id: "podman-computer", resumed: false }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const provider = new DockerSandboxProvider("http://supervisor.test", "test-token", {
      name: "podman",
      socket: "/tmp/engine.sock",
    });
    const computer = await provider.provision(
      { botId: "bot", homePath: "/tmp/home", imageProfile: "developer" },
      context,
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toMatchObject({
      imageProfile: "developer",
    });
    expect(fetchMock.mock.calls[0]![1]!.headers).toMatchObject({
      "x-ardurbot-engine": "podman",
      "x-ardurbot-engine-socket": "/tmp/engine.sock",
    });
    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(
      { ...computer, imageProfile: "base" },
      { argv: ["bash", "-lc", "git status"] },
      context,
    ))
      events.push(event);
    expect(events).toContainEqual({
      type: "stderr",
      data: "git is not installed on this computer; ask the owner to switch it to the Developer profile",
    });
  });
});

it.each(["docker", "podman"] as const)(
  "preserves the supervisor's %s socket failure without exposing raw diagnostics",
  async (engine) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: "engine-unavailable", engine, socket: "/fixture/engine.sock" },
          { status: 503 },
        ),
      ),
    );
    try {
      const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
      await expect(provider.engineInfo(context)).rejects.toBeInstanceOf(
        ComputerEngineUnavailableError,
      );
      await expect(provider.engineInfo(context)).rejects.toThrow(
        `${engine === "podman" ? "Podman" : "Docker"} is not running or not reachable at /fixture/engine.sock. Start ${engine === "podman" ? "Podman" : "Docker Desktop"} and try again.`,
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ error: "private diagnostic" }, { status: 500 })),
      );
      await expect(provider.engineInfo(context)).rejects.toThrow("Computer engine is unavailable.");
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("runs Git observation through exec with read-only flags and the container workspace", async () => {
  const bodies: Array<{
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    outputLimit: number;
  }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe("http://supervisor.test/computers/computer/exec");
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ stdout: "", stderr: "fatal: not a git repository", code: 128 });
    }),
  );
  const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
  const computer: ComputerRef = {
    id: "computer",
    botId: "bot",
    kind: "docker",
    providerRef: "computer",
  };
  try {
    await expect(provider.gitChanges(computer, {}, context)).resolves.toEqual({
      kind: "not-repository",
    });
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(body.argv.slice(0, 3)).toEqual(["python3", "-I", "-c"]);
      expect(body.argv[4]).toBe(body.cwd);
      expect(body.env.GIT_OPTIONAL_LOCKS).toBe("0");
      expect(body.argv.join(" ")).not.toContain("sh -c");
      expect(body.outputLimit).toBeGreaterThan(0);
    }
    expect(bodies[0]?.cwd).toBe("/home/ardurbot");
    bodies.length = 0;
    await provider.gitChanges(computer, {}, { ...context, fileRoot: "bots/bot" });
    expect(bodies[0]?.cwd).toBe("/home/ardurbot/bots/bot");
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["request", "body"])(
  "bounds a stalled Git supervisor %s by the observation deadline",
  async (stage) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        if (stage === "request") return new Promise<Response>(() => {});
        return Promise.resolve(new Response(new ReadableStream({ start() {} })));
      }),
    );
    try {
      const provider = new DockerSandboxProvider("http://supervisor.test", "test-token");
      const computer: ComputerRef = {
        id: "computer",
        botId: "bot",
        kind: "docker",
        providerRef: "computer",
      };
      let result: unknown;
      const pending = provider.gitChanges(computer, {}, context).then((value) => {
        result = value;
      });
      await vi.advanceTimersByTimeAsync(4999);
      expect(signal?.aborted).toBe(false);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      await pending;
      expect(result).toEqual({ kind: "unavailable" });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);
