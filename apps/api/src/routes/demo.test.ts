import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { issueSession } from "../auth.js";

afterEach(() => vi.unstubAllEnvs());

it("replays authenticated sandbox fixtures in order and starts fresh on each request", async () => {
  vi.stubEnv("PACTLINE_AUTH_SECRET", "demo-replay-test-secret");
  const app = createApp();
  const url = "http://pactline.test/api/demo/replay?path=out-of-order";
  expect((await app.request(url)).status).toBe(401);

  const { token } = issueSession({ actor: "judge", role: "VIEWER" });
  const headers = { Authorization: `Bearer ${token}` };
  const first = await app.request(url, { headers });
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const output = await first.json() as { frames: Array<{ receivedAt: string }> };
  expect(output).toMatchObject({
    synthetic: true,
    path: "out-of-order",
    frames: [
      { file: "01-vendor-delay.json", outcome: "stored" },
      { file: "11-out-of-order.json", outcome: "out_of_order" },
    ],
  });
  expect(output.frames[1]!.receivedAt > output.frames[0]!.receivedAt).toBe(true);
  expect(await (await app.request(url, { headers })).json()).toEqual(output);
  expect((await app.request("http://pactline.test/api/demo/replay?path=__proto__", { headers })).status).toBe(404);
});
