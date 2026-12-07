import { describe, expect, it } from "vite-plus/test";

import {
  deriveAuthClientMetadata,
  isDirectNumericLoopbackRequest,
  resolveSessionCookieName,
} from "./utils.ts";

it("requires a numeric loopback host, loopback peer, and no proxy headers", () => {
  const input = (host: string, remoteAddress: string, forwarded?: string) =>
    ({
      headers: { host, ...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }) },
      source: { remoteAddress },
    }) as never;
  expect(isDirectNumericLoopbackRequest(input("127.0.0.1:3773", "::ffff:127.0.0.1"))).toBe(true);
  expect(isDirectNumericLoopbackRequest(input("[::1]:3773", "::1"))).toBe(true);
  expect(isDirectNumericLoopbackRequest(input("localhost:3773", "127.0.0.1"))).toBe(false);
  expect(isDirectNumericLoopbackRequest(input("127.0.0.1:3773", "192.0.2.1"))).toBe(false);
  expect(isDirectNumericLoopbackRequest(input("127.0.0.1:3773", "127.0.0.1", "127.0.0.1"))).toBe(
    false,
  );
});

describe("deriveAuthClientMetadata", () => {
  it("records the forwarded client address of a request proxied by Tailscale Serve", () => {
    const metadata = deriveAuthClientMetadata({
      request: {
        headers: {
          "x-forwarded-for": "100.64.0.2",
          "x-forwarded-host": "host-a.tailnet-name.ts.net",
          "x-forwarded-proto": "https",
        },
        source: { remoteAddress: "127.0.0.1" },
      } as never,
    });

    expect(metadata.ipAddress).toBe("100.64.0.2");

    const direct = deriveAuthClientMetadata({
      request: {
        headers: { "x-forwarded-for": "100.64.0.2" },
        source: { remoteAddress: "192.168.1.20" },
      } as never,
    });
    expect(direct.ipAddress).toBe("192.168.1.20");
  });
});

describe("session cookie isolation", () => {
  it("isolates loopback web servers by port and server state", () => {
    const first = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "127.0.0.1",
      instanceKey: "/tmp/t3-agent-one",
      environmentId: "environment-one",
      development: true,
    });
    const second = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "127.0.0.1",
      instanceKey: "/tmp/t3-agent-two",
      environmentId: "environment-two",
      development: true,
    });

    expect(first).toMatch(/^t3_session_5775_[a-f0-9]{12}$/);
    expect(second).toMatch(/^t3_session_5775_[a-f0-9]{12}$/);
    expect(first).not.toBe(second);
  });

  // regression: #8085 isolate remote web session cookies
  it("isolates remote web servers by server state", () => {
    const first = resolveSessionCookieName({
      mode: "web",
      port: 3773,
      host: "192.168.1.50",
      instanceKey: "/srv/t3-one",
      environmentId: "environment-one",
      development: false,
    });
    const second = resolveSessionCookieName({
      mode: "web",
      port: 5775,
      host: "192.168.1.50",
      instanceKey: "/srv/t3-two",
      environmentId: "environment-two",
      development: false,
    });

    expect(first).toMatch(/^t3_session_[a-f0-9]{12}$/);
    expect(second).toMatch(/^t3_session_[a-f0-9]{12}$/);
    expect(first).not.toBe(second);
  });
});
