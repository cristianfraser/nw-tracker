import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseJsonWith } from "./json.js";

const schema = z.object({ name: z.string(), nested: z.object({ count: z.number() }) });

describe("parseJsonWith", () => {
  it("returns the schema's output for valid text", () => {
    expect(parseJsonWith(schema, '{"name":"a","nested":{"count":2}}', "sample file")).toEqual({ name: "a", nested: { count: 2 } });
  });

  it("names what was read and the missing field", () => {
    expect(() => parseJsonWith(schema, '{"nested":{"count":2}}', "sample file")).toThrow("sample file: name is required");
  });

  it("names the nested path of a wrong type", () => {
    expect(() => parseJsonWith(schema, '{"name":"a","nested":{"count":"x"}}', "sample file")).toThrow(/^sample file: nested\.count: /);
  });

  it("names what was read when the text is not JSON", () => {
    expect(() => parseJsonWith(schema, "{oops", "sample file")).toThrow(/^sample file: not valid JSON/);
  });

  it("names what was read when the value is the wrong type at the root", () => {
    expect(() => parseJsonWith(schema, "[]", "sample file")).toThrow(/^sample file: /);
  });
});
