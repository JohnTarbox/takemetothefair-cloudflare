/**
 * OPE-1832 — main-app calls go over the service binding, a write is never sent
 * twice, and the CI check finds a bare `fetch()` to the main app.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mainAppFetchUrl } from "../src/main-app-fetch.js";
import { bareMainAppFetches } from "../../scripts/check-main-app-fetch.js";

const URL_ = "https://meetmeatthefair.com/api/x";
const publicFetch = vi.fn(async () => new Response("public"));
afterEach(() => {
  vi.unstubAllGlobals();
  publicFetch.mockClear();
});
const env = (fetchImpl: (r: Request) => Promise<Response>) => ({ MAIN_APP: { fetch: fetchImpl } });

describe("mainAppFetchUrl", () => {
  it("sends method, headers and body over the binding, not the public URL", async () => {
    vi.stubGlobal("fetch", publicFetch);
    let seen: Request | undefined;
    const res = await mainAppFetchUrl(
      env(async (r) => {
        seen = r;
        return new Response("bound");
      }),
      URL_,
      { method: "POST", headers: { "X-Internal-Key": "k" }, body: "{}" }
    );
    expect(await res.text()).toBe("bound");
    expect(publicFetch).not.toHaveBeenCalled();
    expect(seen?.method).toBe("POST");
    expect(seen?.headers.get("x-internal-key")).toBe("k");
    expect(await seen?.text()).toBe("{}");
  });

  it("uses the public URL when there is no binding", async () => {
    vi.stubGlobal("fetch", publicFetch);
    await mainAppFetchUrl({ MAIN_APP_URL: "https://meetmeatthefair.com" }, URL_, {
      method: "POST",
    });
    expect(publicFetch).toHaveBeenCalledWith(URL_, { method: "POST" });
  });

  it("retries a read, and never re-sends a write, when the binding throws", async () => {
    vi.stubGlobal("fetch", publicFetch);
    const broken = env(async () => {
      throw new Error("binding down");
    });
    expect(await (await mainAppFetchUrl(broken, URL_)).text()).toBe("public");
    publicFetch.mockClear();
    await expect(mainAppFetchUrl(broken, URL_, { method: "POST" })).rejects.toThrow("binding down");
    expect(publicFetch).not.toHaveBeenCalled();
  });
});

describe("check-main-app-fetch", () => {
  it("finds an inline URL, a URL built first, and a URL object", () => {
    expect(
      bareMainAppFetches(
        [
          "const a = await fetch(`${env.MAIN_APP_URL}/api/a`, {});",
          "const url = new URL(`${env.MAIN_APP_URL}/api/b`);",
          "const b = await fetch(url.toString());",
        ].join("\n")
      )
    ).toEqual([1, 3]);
  });

  it("ignores a bound call, the helper, and a fetch to another site", () => {
    expect(
      bareMainAppFetches(
        [
          "const url = `${env.MAIN_APP_URL}/api/a`;",
          "const r = env.MAIN_APP ? await env.MAIN_APP.fetch(q(url)) : await fetch(url);",
          "const s = await mainAppFetchUrl(env, url);",
          "const other = 'https://example.org'; await fetch(other);",
        ].join("\n")
      )
    ).toEqual([]);
  });
});
