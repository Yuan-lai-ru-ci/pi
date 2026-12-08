import { describe, expect, test } from "vitest";
import { parseSseDataLine } from "./core-client.ts";

describe("parseSseDataLine", () => {
  test("parses Core SSE data frames", () => {
    expect(parseSseDataLine('data: {"type":"ready","sessionId":"s1"}')).toEqual({ type: "ready", sessionId: "s1" });
  });

  test("ignores comments and blank lines", () => {
    expect(parseSseDataLine(": keep-alive")).toBeUndefined();
    expect(parseSseDataLine(" ")).toBeUndefined();
  });
});
